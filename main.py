
import os
import re
import html
import json
import time
import random
import sqlite3
import asyncio
import logging
import requests

from datetime import datetime, timedelta, timezone

from telegram import (
    Update, ChatPermissions, InlineKeyboardButton,
    InlineKeyboardMarkup
)
from telegram.constants import ChatType, ParseMode
from telegram.ext import (
    Application, CommandHandler, MessageHandler,
    CallbackQueryHandler, ContextTypes, filters
)

# ==========================================================
# SPONGY V4 - THE BEAST UPDATE
# ==========================================================

TOKEN = os.getenv("TELEGRAM_BOT_TOKEN")
OWNER_ID = int(os.getenv("SPONGY_OWNER_ID", "0") or 0)
OPENAI_API_KEY = os.getenv("OPENAI_API_KEY")
DB_FILE = "spongy.db"

GROUP_TYPES = (ChatType.GROUP, ChatType.SUPERGROUP)
WARN_LIMIT = 3
FLOOD_WINDOW = 8
FLOOD_LIMIT = 5

LINK_RE = re.compile(
    r"(?i)(https?://\S+|www\.\S+|t\.me/\S+|"
    r"(?:[a-z0-9-]+\.)+[a-z]{2,}(?:/\S*)?)"
)

logging.basicConfig(
    filename="spongy.log",
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(message)s"
)
logger = logging.getLogger("SPONGY")

# ==========================================================
# DATABASE
# ==========================================================

def db():
    con = sqlite3.connect(DB_FILE, timeout=30)
    con.execute("PRAGMA journal_mode=WAL")
    return con


def init_db():
    with db() as con:
        con.execute("""
        CREATE TABLE IF NOT EXISTS members(
            chat_id INTEGER,
            user_id INTEGER,
            username TEXT,
            name TEXT,
            warns INTEGER DEFAULT 0,
            messages INTEGER DEFAULT 0,
            PRIMARY KEY(chat_id,user_id)
        )""")

        con.execute("""
        CREATE TABLE IF NOT EXISTS settings(
            chat_id INTEGER PRIMARY KEY,
            antilink INTEGER DEFAULT 0,
            antispam INTEGER DEFAULT 0,
            welcome INTEGER DEFAULT 1,
            welcome_text TEXT DEFAULT '',
            rules TEXT DEFAULT 'Be respectful. No spam.',
            antiraid INTEGER DEFAULT 0,
            verify INTEGER DEFAULT 0
        )""")

        con.execute("""
        CREATE TABLE IF NOT EXISTS chats(
            chat_id INTEGER PRIMARY KEY,
            title TEXT
        )""")

        con.execute("""
        CREATE TABLE IF NOT EXISTS message_log(
            chat_id INTEGER,
            user_id INTEGER,
            stamp REAL,
            body TEXT
        )""")

        con.execute("""
        CREATE TABLE IF NOT EXISTS suggestions(
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            chat_id INTEGER,
            user_id INTEGER,
            suggestion TEXT,
            stamp TEXT
        )""")

        con.execute("""
        CREATE TABLE IF NOT EXISTS birthdays(
            user_id INTEGER,
            chat_id INTEGER,
            day INTEGER,
            month INTEGER,
            name TEXT,
            PRIMARY KEY(user_id,chat_id)
        )""")

        con.execute("""
        CREATE TABLE IF NOT EXISTS faqs(
            chat_id INTEGER,
            question TEXT,
            answer TEXT
        )""")

        con.execute("""
        CREATE TABLE IF NOT EXISTS globalbans(
            user_id INTEGER PRIMARY KEY,
            reason TEXT
        )""")

        con.execute("""
        CREATE TABLE IF NOT EXISTS scheduled(
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            chat_id INTEGER,
            run_at REAL,
            message TEXT,
            sent INTEGER DEFAULT 0
        )""")

        con.execute("""
        CREATE TABLE IF NOT EXISTS bot_settings(
            key TEXT PRIMARY KEY,
            value TEXT
        )""")

        con.commit()


def save_member(chat_id, user):
    if not user or user.is_bot:
        return

    with db() as con:
        con.execute("""
        INSERT INTO members(chat_id,user_id,username,name)
        VALUES(?,?,?,?)
        ON CONFLICT(chat_id,user_id) DO UPDATE SET
        username=excluded.username,name=excluded.name
        """, (
            chat_id, user.id, user.username or "",
            user.first_name or ""
        ))

        con.execute("""
        INSERT OR IGNORE INTO chats(chat_id,title)
        VALUES(?,?)
        """, (chat_id, str(chat_id)))


def get_setting(chat_id):
    defaults = {
        "antilink": 0,
        "antispam": 0,
        "welcome": 1,
        "welcome_text": "",
        "rules": "Be respectful. No spam.",
        "antiraid": 0,
        "verify": 0
    }

    with db() as con:
        row = con.execute(
            "SELECT * FROM settings WHERE chat_id=?",
            (chat_id,)
        ).fetchone()

        if not row:
            con.execute(
                "INSERT OR IGNORE INTO settings(chat_id) VALUES(?)",
                (chat_id,)
            )
            return defaults

        columns = [x[1] for x in con.execute(
            "PRAGMA table_info(settings)"
        ).fetchall()]

        return dict(zip(columns, row))


def set_setting(chat_id, key, value):
    allowed = {
        "antilink", "antispam", "welcome",
        "welcome_text", "rules", "antiraid", "verify"
    }
    if key not in allowed:
        return

    with db() as con:
        con.execute(
            "INSERT OR IGNORE INTO settings(chat_id) VALUES(?)",
            (chat_id,)
        )
        con.execute(
            f"UPDATE settings SET {key}=? WHERE chat_id=?",
            (value, chat_id)
        )


def add_warning(chat_id, user):
    save_member(chat_id, user)
    with db() as con:
        con.execute("""
        UPDATE members SET warns=warns+1
        WHERE chat_id=? AND user_id=?
        """, (chat_id, user.id))
        return con.execute("""
        SELECT warns FROM members
        WHERE chat_id=? AND user_id=?
        """, (chat_id, user.id)).fetchone()[0]


def reset_warns(chat_id, user_id):
    with db() as con:
        con.execute("""
        UPDATE members SET warns=0
        WHERE chat_id=? AND user_id=?
        """, (chat_id, user_id))


def owner_only(update):
    return bool(
        OWNER_ID and update.effective_user
        and update.effective_user.id == OWNER_ID
    )


def is_group(update):
    return bool(
        update.effective_chat
        and update.effective_chat.type in GROUP_TYPES
    )


async def is_admin(update, context):
    if not is_group(update):
        return False
    try:
        m = await context.bot.get_chat_member(
            update.effective_chat.id,
            update.effective_user.id
        )
        return m.status in ("administrator", "creator")
    except Exception:
        return False


async def require_admin(update, context):
    if not await is_admin(update, context):
        await update.effective_message.reply_text(
            "🚫 This command is for group administrators."
        )
        return False
    return True


async def target_user(update, context):
    msg = update.effective_message

    if msg.reply_to_message and msg.reply_to_message.from_user:
        return msg.reply_to_message.from_user

    if context.args and context.args[0].isdigit():
        try:
            m = await context.bot.get_chat_member(
                update.effective_chat.id,
                int(context.args[0])
            )
            return m.user
        except Exception:
            pass

    await msg.reply_text(
        "Reply to a user's message or provide their numeric Telegram ID."
    )
    return None


async def fetch_json(url):
    def get():
        r = requests.get(url, timeout=15)
        r.raise_for_status()
        return r.json()
    return await asyncio.to_thread(get)


# ==========================================================
# BASIC AND HELP
# ==========================================================

async def start(update, context):
    await update.effective_message.reply_text(
        "👑 WELCOME TO SPONGY V4!\n\n"
        "The Beast Update is here.\n"
        "Administration • Entertainment • Games • Protection\n\n"
        "Use /help to explore the command centre."
    )


async def help_command(update, context):
    text = """
👑 SPONGY V4 COMMAND CENTRE

📌 BASIC
/start
/help
/list
/about
/status

🐾 IMAGES
/dog
/cat
/fox
/bird
/anime
/waifu

🎭 ENTERTAINMENT
/meme
/gif
/joke
/fact
/quote
/truth
/dare
/8ball

😂 FUN
/slap
/hug
/kiss
/pat
/kill
/ship
/roast
/compliment

🎮 GAMES
/guess
/rps
/quiz

🛡 MODERATION
/kick
/ban
/unban
/mute
/unmute
/warn
/resetwarns
/promote
/demote
/admins
/tagall
/del
/purge

⚙ GROUP PROTECTION
/antilink on|off
/antispam on|off
/antiraid on|off
/verify on|off
/welcome on|off
/setwelcome
/rules
/setrules
/settings

📊 STATISTICS
/stats
/rank
/leaderboard

💬 COMMUNITY
/suggest
/poll
/faq
/setfaq
/ask

🎂 AUTOMATION
/birthday
/birthdays
/schedule

👑 OWNER
/owner
/ownerpanel
/broadcast
/maintenance
/logs
/backup
/globalban
/globalunban

🔧 UTILITIES
/id
/info
/ping
/report

SPONGY V4 — THE BEAST UPDATE 🔥
"""
    await update.effective_message.reply_text(text)


async def list_command(update, context):
    await help_command(update, context)


async def about(update, context):
    await update.effective_message.reply_text(
        "SPONGY is a multipurpose group-management, "
        "entertainment and automation bot. 👑"
    )


async def status(update, context):
    await update.effective_message.reply_text(
        "✅ SPONGY V4 is online!"
    )


# ==========================================================
# OWNER COMMANDS
# ==========================================================

async def owner(update, context):
    await update.effective_message.reply_text(
        "👑 SPONGY CREATOR 👑\n\n"
        "𝕷𝖔𝖗𝖉 𝕾𝖕𝖔𝖓𝖌𝖊𝕭𝖔𝖇\n\n"
        "『 THE LORD BEHIND SPONGY 』\n"
        "🔥 Creator • Founder • Master"
    )


async def ownerpanel(update, context):
    if not owner_only(update):
        return await update.effective_message.reply_text("Owner only.")
    await update.effective_message.reply_text(
        "👑 SPONGY OWNER PANEL\n\n"
        "/broadcast message\n"
        "/maintenance on|off\n"
        "/logs\n"
        "/backup\n"
        "/globalban USER_ID reason\n"
        "/globalunban USER_ID"
    )


async def broadcast(update, context):
    if not owner_only(update):
        return
    message = " ".join(context.args).strip()
    if not message:
        return await update.effective_message.reply_text(
            "Usage: /broadcast Your announcement"
        )

    with db() as con:
        chats = con.execute("SELECT chat_id FROM chats").fetchall()

    sent = 0
    failed = 0
    for (chat_id,) in chats:
        try:
            await context.bot.send_message(chat_id, message)
            sent += 1
        except Exception:
            failed += 1

    await update.effective_message.reply_text(
        f"📢 Broadcast finished.\nSent: {sent}\nFailed: {failed}"
    )


async def maintenance(update, context):
    if not owner_only(update):
        return
    if not context.args or context.args[0] not in ("on", "off"):
        return await update.effective_message.reply_text(
            "Usage: /maintenance on or /maintenance off"
        )
    with db() as con:
        con.execute("""
        INSERT INTO bot_settings(key,value) VALUES('maintenance',?)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value
        """, (context.args[0],))
    await update.effective_message.reply_text(
        "🔧 Maintenance " + context.args[0].upper()
    )


async def logs_command(update, context):
    if not owner_only(update):
        return
    try:
        with open("spongy.log", "rb") as f:
            f.seek(0, 2)
            size = f.tell()
            f.seek(max(0, size - 12000))
            data = f.read()
        await update.effective_message.reply_document(
            document=data, filename="spongy.log"
        )
    except Exception:
        await update.effective_message.reply_text("No logs available.")


async def backup(update, context):
    if not owner_only(update):
        return
    try:
        await update.effective_message.reply_document(
            document=open(DB_FILE, "rb"),
            filename="spongy_backup.db"
        )
    except Exception:
        await update.effective_message.reply_text("Backup failed.")


async def globalban(update, context):
    if not owner_only(update):
        return
    if not context.args or not context.args[0].isdigit():
        return await update.effective_message.reply_text(
            "Usage: /globalban USER_ID reason"
        )
    uid = int(context.args[0])
    reason = " ".join(context.args[1:]) or "No reason supplied"
    with db() as con:
        con.execute(
            "INSERT OR REPLACE INTO globalbans VALUES(?,?)",
            (uid, reason)
        )
    await update.effective_message.reply_text(
        f"🌍 User {uid} added to global ban list."
    )


async def globalunban(update, context):
    if not owner_only(update):
        return
    if not context.args or not context.args[0].isdigit():
        return await update.effective_message.reply_text(
            "Usage: /globalunban USER_ID"
        )
    with db() as con:
        con.execute(
            "DELETE FROM globalbans WHERE user_id=?",
            (int(context.args[0]),)
        )
    await update.effective_message.reply_text("Global ban removed.")


# ==========================================================
# GROUP SETTINGS
# ==========================================================

async def toggle_setting(update, context, key, label):
    if not await require_admin(update, context):
        return
    if not context.args or context.args[0] not in ("on", "off"):
        return await update.effective_message.reply_text(
            f"Usage: /{key} on or /{key} off"
        )
    value = int(context.args[0] == "on")
    set_setting(update.effective_chat.id, key, value)
    await update.effective_message.reply_text(
        f"✅ {label}: {'ON' if value else 'OFF'}"
    )


async def antilink(update, context):
    await toggle_setting(update, context, "antilink", "Anti-link")


async def antispam(update, context):
    await toggle_setting(update, context, "antispam", "Anti-spam")


async def antiraid(update, context):
    await toggle_setting(update, context, "antiraid", "Anti-raid")


async def verify_toggle(update, context):
    await toggle_setting(update, context, "verify", "Verification")


async def welcome_toggle(update, context):
    await toggle_setting(update, context, "welcome", "Welcome messages")


async def setwelcome(update, context):
    if not await require_admin(update, context):
        return
    value = " ".join(context.args).strip()
    if not value:
        return await update.effective_message.reply_text(
            "Usage: /setwelcome Welcome {name} to {group}"
        )
    set_setting(update.effective_chat.id, "welcome_text", value[:500])
    await update.effective_message.reply_text("Welcome message saved.")


async def rules(update, context):
    s = get_setting(update.effective_chat.id)
    await update.effective_message.reply_text("📜 GROUP RULES\n\n" + s["rules"])


async def setrules(update, context):
    if not await require_admin(update, context):
        return
    value = " ".join(context.args).strip()
    if not value:
        return await update.effective_message.reply_text(
            "Usage: /setrules Your rules"
        )
    set_setting(update.effective_chat.id, "rules", value[:3000])
    await update.effective_message.reply_text("Rules updated.")


async def settings(update, context):
    if not await require_admin(update, context):
        return
    s = get_setting(update.effective_chat.id)
    await update.effective_message.reply_text(
        "⚙ GROUP SETTINGS\n\n"
        f"Anti-link: {bool(s['antilink'])}\n"
        f"Anti-spam: {bool(s['antispam'])}\n"
        f"Anti-raid: {bool(s['antiraid'])}\n"
        f"Verification: {bool(s['verify'])}\n"
        f"Welcome: {bool(s['welcome'])}"
    )


# ==========================================================
# WELCOME AND VERIFICATION
# ==========================================================

async def new_members(update, context):
    chat = update.effective_chat
    message = update.effective_message
    s = get_setting(chat.id)

    for user in message.new_chat_members or []:
        if user.is_bot:
            continue

        save_member(chat.id, user)

        with db() as con:
            banned = con.execute(
                "SELECT 1 FROM globalbans WHERE user_id=?",
                (user.id,)
            ).fetchone()

        if banned:
            try:
                await context.bot.ban_chat_member(chat.id, user.id)
            except Exception:
                pass
            continue

        if s["verify"]:
            try:
                await context.bot.restrict_chat_member(
                    chat.id, user.id,
                    permissions=ChatPermissions(can_send_messages=False)
                )
                keyboard = InlineKeyboardMarkup([[
                    InlineKeyboardButton(
                        "✅ VERIFY ME",
                        callback_data=f"verify:{chat.id}:{user.id}"
                    )
                ]])
                await message.reply_text(
                    f"Welcome {user.first_name}! Press the button to verify.",
                    reply_markup=keyboard
                )
            except Exception:
                logger.exception("Verification restriction failed")
        elif s["welcome"]:
            template = s["welcome_text"] or (
                "👋 Welcome {name} to {group}!\nRead /rules."
            )
            text = template.replace(
                "{name}", user.first_name or "there"
            ).replace("{group}", chat.title or "the group")
            await message.reply_text(text)


async def verify_callback(update, context):
    query = update.callback_query
    await query.answer()

    try:
        _, chat_id, user_id = query.data.split(":")
        chat_id, user_id = int(chat_id), int(user_id)

        if query.from_user.id != user_id:
            return await query.answer(
                "This verification button is not for you.",
                show_alert=True
            )

        permissions = ChatPermissions(
            can_send_messages=True,
            can_send_audios=True,
            can_send_documents=True,
            can_send_photos=True,
            can_send_videos=True,
            can_send_video_notes=True,
            can_send_voice_notes=True,
            can_send_polls=True,
            can_send_other_messages=True,
            can_add_web_page_previews=True
        )

        await context.bot.restrict_chat_member(
            chat_id, user_id, permissions=permissions
        )
        await query.edit_message_text("✅ Verification complete. Welcome!")
    except Exception:
        logger.exception("Verification failed")
        await query.answer("Verification failed. Contact an admin.", show_alert=True)


# ==========================================================
# MODERATION AND MESSAGE PROTECTION
# ==========================================================

async def moderate(update, context):
    message = update.effective_message
    chat = update.effective_chat
    user = update.effective_user

    if not message or not is_group(update) or not user or user.is_bot:
        return

    save_member(chat.id, user)

    # Admins are exempt from automatic moderation.
    if await is_admin(update, context):
        return

    s = get_setting(chat.id)
    body = message.text or message.caption or ""

    has_link = bool(LINK_RE.search(body)) or any(
        e.type in ("url", "text_link")
        for e in (message.entities or []) + (message.caption_entities or [])
    )

    if s["antilink"] and has_link:
        try:
            await message.delete()
            await context.bot.send_message(
                chat.id,
                f"🚫 {user.first_name}, links are not allowed for members."
            )
        except Exception:
            logger.exception("Link deletion failed")
        return

    if s["antispam"] and body:
        now = time.time()
        with db() as con:
            con.execute(
                "DELETE FROM message_log WHERE stamp<?",
                (now - 20,)
            )
            con.execute(
                "INSERT INTO message_log VALUES(?,?,?,?)",
                (chat.id, user.id, now, body[:500])
            )
            count = con.execute("""
                SELECT COUNT(*) FROM message_log
                WHERE chat_id=? AND user_id=? AND stamp>?
            """, (chat.id, user.id, now - FLOOD_WINDOW)).fetchone()[0]

        if count >= FLOOD_LIMIT:
            try:
                await message.delete()
                await context.bot.restrict_chat_member(
                    chat.id, user.id,
                    permissions=ChatPermissions(can_send_messages=False),
                    until_date=datetime.now(timezone.utc) + timedelta(minutes=2)
                )
                await context.bot.send_message(
                    chat.id,
                    f"🚨 {user.first_name} muted for flooding."
                )
            except Exception:
                logger.exception("Anti-spam action failed")


async def kick(update, context):
    if not await require_admin(update, context):
        return
    target = await target_user(update, context)
    if not target:
        return
    try:
        await context.bot.ban_chat_member(update.effective_chat.id, target.id)
        await context.bot.unban_chat_member(update.effective_chat.id, target.id)
        await update.effective_message.reply_text("👢 Member kicked.")
    except Exception:
        await update.effective_message.reply_text("Couldn't kick member.")


async def ban(update, context):
    if not await require_admin(update, context):
        return
    target = await target_user(update, context)
    if not target:
        return
    try:
        await context.bot.ban_chat_member(update.effective_chat.id, target.id)
        await update.effective_message.reply_text("🔨 Member banned.")
    except Exception:
        await update.effective_message.reply_text("Couldn't ban member.")


async def unban(update, context):
    if not await require_admin(update, context):
        return
    if not context.args or not context.args[0].isdigit():
        return await update.effective_message.reply_text("Usage: /unban USER_ID")
    try:
        await context.bot.unban_chat_member(
            update.effective_chat.id, int(context.args[0])
        )
        await update.effective_message.reply_text("Member unbanned.")
    except Exception:
        await update.effective_message.reply_text("Couldn't unban member.")


async def mute(update, context):
    if not await require_admin(update, context):
        return
    target = await target_user(update, context)
    if not target:
        return

    raw = context.args[-1] if context.args and context.args[-1].isdigit() else "60"
    minutes = max(1, min(int(raw), 10080))

    try:
        await context.bot.restrict_chat_member(
            update.effective_chat.id, target.id,
            permissions=ChatPermissions(can_send_messages=False),
            until_date=datetime.now(timezone.utc) + timedelta(minutes=minutes)
        )
        await update.effective_message.reply_text(
            f"🔇 {target.first_name} muted for {minutes} minutes."
        )
    except Exception:
        await update.effective_message.reply_text("Couldn't mute member.")


async def unmute(update, context):
    if not await require_admin(update, context):
        return
    target = await target_user(update, context)
    if not target:
        return
    try:
        await context.bot.restrict_chat_member(
            update.effective_chat.id, target.id,
            permissions=ChatPermissions(
                can_send_messages=True,
                can_send_audios=True,
                can_send_documents=True,
                can_send_photos=True,
                can_send_videos=True,
                can_send_video_notes=True,
                can_send_voice_notes=True,
                can_send_polls=True,
                can_send_other_messages=True,
                can_add_web_page_previews=True
            )
        )
        await update.effective_message.reply_text("🔊 Member unmuted.")
    except Exception:
        await update.effective_message.reply_text("Couldn't unmute member.")


async def warn(update, context):
    if not await require_admin(update, context):
        return
    target = await target_user(update, context)
    if not target:
        return
    count = add_warning(update.effective_chat.id, target)
    text = f"⚠️ {target.first_name}: warning {count}/{WARN_LIMIT}"
    if count >= WARN_LIMIT:
        try:
            await context.bot.restrict_chat_member(
                update.effective_chat.id, target.id,
                permissions=ChatPermissions(can_send_messages=False),
                until_date=datetime.now(timezone.utc) + timedelta(minutes=60)
            )
            reset_warns(update.effective_chat.id, target.id)
            text += "\n🔇 Automatically muted for 60 minutes."
        except Exception:
            text += "\nAutomatic mute failed; check bot permissions."
    await update.effective_message.reply_text(text)


async def resetwarns(update, context):
    if not await require_admin(update, context):
        return
    target = await target_user(update, context)
    if target:
        reset_warns(update.effective_chat.id, target.id)
        await update.effective_message.reply_text("Warnings reset.")


async def promote(update, context):
    if not await require_admin(update, context):
        return
    target = await target_user(update, context)
    if not target:
        return
    try:
        await context.bot.promote_chat_member(
            update.effective_chat.id, target.id,
            can_delete_messages=True,
            can_restrict_members=True,
            can_invite_users=True,
            can_pin_messages=True
        )
        await update.effective_message.reply_text("⬆️ Member promoted.")
    except Exception:
        await update.effective_message.reply_text("Promotion failed.")


async def demote(update, context):
    if not await require_admin(update, context):
        return
    target = await target_user(update, context)
    if not target:
        return
    try:
        await context.bot.promote_chat_member(
            update.effective_chat.id, target.id,
            can_change_info=False,
            can_post_messages=False,
            can_edit_messages=False,
            can_delete_messages=False,
            can_invite_users=False,
            can_restrict_members=False,
            can_pin_messages=False,
            can_promote_members=False,
            can_manage_video_chats=False
        )
        await update.effective_message.reply_text("⬇️ Member demoted.")
    except Exception:
        await update.effective_message.reply_text("Demotion failed.")


async def admins(update, context):
    try:
        admins_list = await context.bot.get_chat_administrators(
            update.effective_chat.id
        )
        names = [
            "👑 " + html.escape(x.user.first_name)
            for x in admins_list
        ]
        await update.effective_message.reply_text(
            "🛡 GROUP ADMINS\n\n" + "\n".join(names),
            parse_mode=ParseMode.HTML
        )
    except Exception:
        await update.effective_message.reply_text("Couldn't get admins.")


async def delete_reply(update, context):
    if not await require_admin(update, context):
        return
    msg = update.effective_message
    if not msg.reply_to_message:
        return await msg.reply_text("Reply to a message and use /del.")
    try:
        await msg.reply_to_message.delete()
        await msg.delete()
    except Exception:
        await msg.reply_text("Couldn't delete message.")


async def purge(update, context):
    if not await require_admin(update, context):
        return
    msg = update.effective_message
    if not msg.reply_to_message:
        return await msg.reply_text("Reply to the oldest message and use /purge [count].")
    count = 20
    if context.args and context.args[0].isdigit():
        count = max(1, min(int(context.args[0]), 100))
    deleted = 0
    start_id = msg.reply_to_message.message_id
    for mid in range(start_id, start_id + count):
        try:
            await context.bot.delete_message(update.effective_chat.id, mid)
            deleted += 1
        except Exception:
            pass
    try:
        await msg.delete()
    except Exception:
        pass
    await context.bot.send_message(
        update.effective_chat.id,
        f"🧹 Deleted {deleted} messages."
    )


async def tagall(update, context):
    if not await require_admin(update, context):
        return
    with db() as con:
        members = con.execute(
            "SELECT user_id,name,username FROM members WHERE chat_id=?",
            (update.effective_chat.id,)
        ).fetchall()
    if not members:
        return await update.effective_message.reply_text("No recorded members.")
    mentions = [
        f'<a href="tg://user?id={uid}">{html.escape(name or username or "Member")}</a>'
        for uid, name, username in members
    ]
    for i in range(0, len(mentions), 35):
        await update.effective_message.reply_text(
            "📢 GROUP ANNOUNCEMENT\n\n" + " ".join(mentions[i:i+35]),
            parse_mode=ParseMode.HTML
        )


# ==========================================================
# STATISTICS AND RANKINGS
# ==========================================================

async def stats(update, context):
    if not is_group(update):
        return
    with db() as con:
        total = con.execute(
            "SELECT COUNT(*) FROM members WHERE chat_id=?",
            (update.effective_chat.id,)
        ).fetchone()[0]
        messages = con.execute(
            "SELECT SUM(messages) FROM members WHERE chat_id=?",
            (update.effective_chat.id,)
        ).fetchone()[0] or 0
    await update.effective_message.reply_text(
        f"📊 GROUP STATISTICS\n\n"
        f"Recorded members: {total}\n"
        f"Tracked messages: {messages}"
    )


async def rank(update, context):
    user = update.effective_user
    with db() as con:
        row = con.execute("""
        SELECT messages FROM members
        WHERE chat_id=? AND user_id=?
        """, (update.effective_chat.id, user.id)).fetchone()
        position = con.execute("""
        SELECT COUNT(*)+1 FROM members
        WHERE chat_id=? AND messages>?
        """, (update.effective_chat.id, row[0] if row else 0)).fetchone()[0]
    await update.effective_message.reply_text(
        f"🏅 YOUR RANK\nMessages: {row[0] if row else 0}\nPosition: #{position}"
    )


async def leaderboard(update, context):
    with db() as con:
        rows = con.execute("""
        SELECT name,messages FROM members
        WHERE chat_id=? ORDER BY messages DESC LIMIT 10
        """, (update.effective_chat.id,)).fetchall()
    if not rows:
        return await update.effective_message.reply_text("No activity recorded yet.")
    text = "🏆 SPONGY LEADERBOARD\n\n"
    for i, (name, count) in enumerate(rows, 1):
        text += f"{i}. {name or 'Member'} — {count}\n"
    await update.effective_message.reply_text(text)


async def track_message(update, context):
    user = update.effective_user
    chat = update.effective_chat
    if not user or user.is_bot or not is_group(update):
        return
    save_member(chat.id, user)
    with db() as con:
        con.execute("""
        UPDATE members SET messages=messages+1
        WHERE chat_id=? AND user_id=?
        """, (chat.id, user.id))


# ==========================================================
# GAMES AND SOCIAL
# ==========================================================

async def guess(update, context):
    if not context.args:
        context.user_data["guess_number"] = random.randint(1, 20)
        return await update.effective_message.reply_text(
            "🎯 I'm thinking of a number between 1 and 20. Use /guess NUMBER"
        )
    try:
        number = int(context.args[0])
        answer = context.user_data.get("guess_number")
        if answer is None:
            return await update.effective_message.reply_text(
                "Start a new game with /guess."
            )
        if number == answer:
            context.user_data.pop("guess_number", None)
            await update.effective_message.reply_text("🎉 Correct! You won!")
        elif number < answer:
            await update.effective_message.reply_text("Too low! Try again.")
        else:
            await update.effective_message.reply_text("Too high! Try again.")
    except ValueError:
        await update.effective_message.reply_text("Enter a number.")


async def rps(update, context):
    choices = ["rock", "paper", "scissors"]
    if not context.args or context.args[0].lower() not in choices:
        return await update.effective_message.reply_text(
            "Usage: /rps rock, /rps paper, or /rps scissors"
        )
    user_choice = context.args[0].lower()
    bot_choice = random.choice(choices)
    if user_choice == bot_choice:
        result = "It's a draw!"
    elif (user_choice, bot_choice) in [
        ("rock", "scissors"), ("paper", "rock"), ("scissors", "paper")
    ]:
        result = "You win! 🎉"
    else:
        result = "SPONGY wins! 😈"
    await update.effective_message.reply_text(
        f"You: {user_choice}\nSPONGY: {bot_choice}\n\n{result}"
    )


QUIZ = [
    ("What is the capital of France?", "paris"),
    ("How many days are in a week?", "7"),
    ("Which planet is known as the Red Planet?", "mars"),
    ("What is 5 x 6?", "30")
]


async def quiz(update, context):
    question, answer = random.choice(QUIZ)
    context.user_data["quiz_answer"] = answer
    await update.effective_message.reply_text(
        f"🧠 QUIZ\n\n{question}\n\nReply with /answer YOUR_ANSWER"
    )


async def answer(update, context):
    expected = context.user_data.get("quiz_answer")
    if not expected:
        return await update.effective_message.reply_text("Start with /quiz.")
    guess_text = " ".join(context.args).strip().lower()
    if guess_text == expected:
        context.user_data.pop("quiz_answer", None)
        await update.effective_message.reply_text("✅ Correct answer!")
    else:
        await update.effective_message.reply_text("❌ Not quite. Try again.")


async def roast(update, context):
    lines = [
        "Your Wi-Fi has more connection than your brain. 😂",
        "You're proof that loading screens can become people.",
        "Even autocorrect gave up on you.",
        "Your confidence is running on 2% battery."
    ]
    await update.effective_message.reply_text(random.choice(lines))


async def compliment(update, context):
    lines = [
        "You're a rare combination of confidence and good energy. ✨",
        "Your presence makes things better.",
        "You've got main-character energy. 👑",
        "Keep shining. You're doing better than you think."
    ]
    await update.effective_message.reply_text(random.choice(lines))


async def fun_action(update, context, verb):
    msg = update.effective_message
    target = (
        msg.reply_to_message.from_user.first_name
        if msg.reply_to_message and msg.reply_to_message.from_user
        else " ".join(context.args)
    )
    if not target:
        return await msg.reply_text("Reply to someone or give a name.")
    await msg.reply_text(f"{verb} {html.escape(target)}! 😂", parse_mode=ParseMode.HTML)


async def slap(u, c): await fun_action(u, c, "👋 Slaps")
async def hug(u, c): await fun_action(u, c, "🤗 Hugs")
async def kiss(u, c): await fun_action(u, c, "😘 Sends a fictional kiss to")
async def pat(u, c): await fun_action(u, c, "🫳 Pats")
async def kill(u, c): await fun_action(u, c, "🎮 Fictionally defeats")


async def ship(update, context):
    with db() as con:
        members = con.execute(
            "SELECT name FROM members WHERE chat_id=?",
            (update.effective_chat.id,)
        ).fetchall()
    if len(members) < 2:
        return await update.effective_message.reply_text("I need two recorded members.")
    a, b = random.sample(members, 2)
    await update.effective_message.reply_text(
        f"💘 {a[0]} ❤️ {b[0]}\nCompatibility: {random.randint(1,100)}%"
    )


# ==========================================================
# ENTERTAINMENT AND IMAGES
# ==========================================================

async def image_command(update, url, path, caption):
    try:
        value = await fetch_json(url)
        for part in path.split("."):
            value = value[int(part)] if part.isdigit() else value[part]
        await update.effective_message.reply_photo(value, caption=caption)
    except Exception:
        logger.exception("Image retrieval failed")
        await update.effective_message.reply_text("Couldn't fetch that image.")


async def dog(u,c):
    await image_command(u,"https://dog.ceo/api/breeds/image/random","message","🐶 Dog delivery")


async def cat(u,c):
    await image_command(u,"https://api.thecatapi.com/v1/images/search","0.url","🐱 Cat delivery")


async def fox(u,c):
    await image_command(u,"https://randomfox.ca/floof/","image","🦊 Fox delivery")


async def bird(u,c):
    await image_command(u,"https://some-random-api.com/animal/bird","image","🐦 Bird delivery")


async def anime(u,c):
    await image_command(u,"https://nekos.best/api/v2/neko","results.0.url","🌸 Anime picture")


async def waifu(u,c):
    await image_command(u,"https://api.waifu.pics/sfw/waifu","url","✨ Waifu delivery")


async def meme(update, context):
    try:
        data = await fetch_json("https://meme-api.com/gimme")
        if data.get("nsfw") or data.get("spoiler"):
            return await update.effective_message.reply_text("Try again for a safe meme.")
        await update.effective_message.reply_photo(data["url"], caption="😂 SPONGY MEME")
    except Exception:
        await update.effective_message.reply_text("Meme service unavailable.")


async def gif(update, context):
    try:
        data = await fetch_json("https://api.waifu.pics/sfw/wave")
        await update.effective_message.reply_animation(data["url"])
    except Exception:
        await update.effective_message.reply_text("GIF service unavailable.")


async def joke(update, context):
    try:
        data = await fetch_json("https://v2.jokeapi.dev/joke/Any?safe-mode")
        text = data["joke"] if data["type"] == "single" else (
            data["setup"] + "\n\n" + data["delivery"]
        )
        await update.effective_message.reply_text("😂 " + text)
    except Exception:
        await update.effective_message.reply_text("Joke service unavailable.")


async def fact(update, context):
    try:
        data = await fetch_json(
            "https://uselessfacts.jsph.pl/api/v2/facts/random?language=en"
        )
        await update.effective_message.reply_text("🧠 " + data["text"])
    except Exception:
        await update.effective_message.reply_text("Fact service unavailable.")


async def quote(update, context):
    try:
        data = await fetch_json("https://zenquotes.io/api/random")
        await update.effective_message.reply_text(
            "💭 " + data[0]["q"] + "\n— " + data[0]["a"]
        )
    except Exception:
        await update.effective_message.reply_text("Quote service unavailable.")


TRUTHS = [
    "What is your biggest fear?",
    "Who was your first crush?",
    "What's your most embarrassing moment?",
    "What is one secret you've never shared?",
    "Who makes you laugh the most?"
]

DARES = [
    "Send three random emojis.",
    "Tell a funny joke.",
    "Say something nice about someone here.",
    "Talk like a robot for one minute."
]


async def truth(update, context):
    await update.effective_message.reply_text("🔥 TRUTH\n\n" + random.choice(TRUTHS))


async def dare(update, context):
    await update.effective_message.reply_text("😈 DARE\n\n" + random.choice(DARES))


async def eightball(update, context):
    if not context.args:
        return await update.effective_message.reply_text(
            "Ask a question: /8ball Will I win?"
        )
    await update.effective_message.reply_text(
        "🎱 " + random.choice([
            "Absolutely yes!", "Definitely not.", "Maybe.",
            "Ask again later.", "Without a doubt!", "It looks promising!"
        ])
    )


# ==========================================================
# COMMUNITY: SUGGESTIONS, POLLS, FAQ AND AI
# ==========================================================

async def suggest(update, context):
    value = " ".join(context.args).strip()
    if not value:
        return await update.effective_message.reply_text(
            "Usage: /suggest Your idea"
        )
    with db() as con:
        con.execute("""
        INSERT INTO suggestions(chat_id,user_id,suggestion,stamp)
        VALUES(?,?,?,?)
        """, (
            update.effective_chat.id, update.effective_user.id,
            value[:1000], datetime.now().isoformat()
        ))
    await update.effective_message.reply_text(
        "💡 Suggestion saved. Thank you!"
    )


async def poll(update, context):
    if not context.args:
        return await update.effective_message.reply_text(
            "Usage: /poll Question | Option 1 | Option 2"
        )
    parts = " ".join(context.args).split("|")
    if len(parts) < 3:
        return await update.effective_message.reply_text(
            "Give a question and at least two options separated by |."
        )
    await context.bot.send_poll(
        update.effective_chat.id,
        question=parts[0].strip()[:300],
        options=[x.strip()[:100] for x in parts[1:11]],
        is_anonymous=False
    )


async def setfaq(update, context):
    if not await require_admin(update, context):
        return
    parts = " ".join(context.args).split("|", 1)
    if len(parts) != 2:
        return await update.effective_message.reply_text(
            "Usage: /setfaq question | answer"
        )
    with db() as con:
        con.execute(
            "INSERT INTO faqs(chat_id,question,answer) VALUES(?,?,?)",
            (update.effective_chat.id, parts[0].strip(), parts[1].strip())
        )
    await update.effective_message.reply_text("FAQ saved.")


async def faq(update, context):
    with db() as con:
        rows = con.execute(
            "SELECT question FROM faqs WHERE chat_id=?",
            (update.effective_chat.id,)
        ).fetchall()
    if not rows:
        return await update.effective_message.reply_text("No FAQs saved yet.")
    await update.effective_message.reply_text(
        "❓ FREQUENT QUESTIONS\n\n" + "\n".join("• " + x[0] for x in rows)
    )


async def ask(update, context):
    question = " ".join(context.args).strip()
    if not question:
        return await update.effective_message.reply_text(
            "Usage: /ask your question"
        )

    if OPENAI_API_KEY:
        try:
            def call_ai():
                response = requests.post(
                    "https://api.openai.com/v1/chat/completions",
                    headers={
                        "Authorization": f"Bearer {OPENAI_API_KEY}",
                        "Content-Type": "application/json"
                    },
                    json={
                        "model": "gpt-4o-mini",
                        "messages": [
                            {"role": "system", "content": "You are SPONGY, a friendly Telegram group assistant."},
                            {"role": "user", "content": question}
                        ],
                        "max_tokens": 250
                    },
                    timeout=25
                )
                response.raise_for_status()
                return response.json()["choices"][0]["message"]["content"]

            answer_text = await asyncio.to_thread(call_ai)
            return await update.effective_message.reply_text(answer_text[:4000])
        except Exception:
            logger.exception("AI request failed")

    with db() as con:
        rows = con.execute(
            "SELECT question,answer FROM faqs WHERE chat_id=?",
            (update.effective_chat.id,)
        ).fetchall()

    for q, a in rows:
        if q.lower() in question.lower() or question.lower() in q.lower():
            return await update.effective_message.reply_text(a)

    await update.effective_message.reply_text(
        "I couldn't find an answer. An admin can add one with /setfaq."
    )


# ==========================================================
# BIRTHDAYS AND SCHEDULED ANNOUNCEMENTS
# ==========================================================

async def birthday(update, context):
    if len(context.args) < 1:
        return await update.effective_message.reply_text(
            "Usage: /birthday DD/MM"
        )
    try:
        day, month = map(int, context.args[0].split("/"))
        datetime(2024, month, day)
        with db() as con:
            con.execute("""
            INSERT OR REPLACE INTO birthdays VALUES(?,?,?,?,?)
            """, (
                update.effective_user.id,
                update.effective_chat.id,
                day, month, update.effective_user.first_name
            ))
        await update.effective_message.reply_text("🎂 Birthday saved!")
    except Exception:
        await update.effective_message.reply_text("Use DD/MM, for example /birthday 12/08.")


async def birthdays(update, context):
    with db() as con:
        rows = con.execute("""
        SELECT name,day,month FROM birthdays WHERE chat_id=?
        ORDER BY month,day
        """, (update.effective_chat.id,)).fetchall()
    if not rows:
        return await update.effective_message.reply_text("No birthdays saved.")
    text = "🎂 GROUP BIRTHDAYS\n\n"
    for name, day, month in rows:
        text += f"{name}: {day:02d}/{month:02d}\n"
    await update.effective_message.reply_text(text)


async def schedule(update, context):
    if not await require_admin(update, context):
        return
    parts = " ".join(context.args).split("|", 1)
    if len(parts) != 2:
        return await update.effective_message.reply_text(
            "Usage: /schedule YYYY-MM-DD HH:MM | Announcement"
        )
    try:
        run_at = datetime.strptime(
            parts[0].strip(), "%Y-%m-%d %H:%M"
        ).replace(tzinfo=timezone.utc).timestamp()
        if run_at <= time.time():
            raise ValueError
        with db() as con:
            con.execute(
                "INSERT INTO scheduled(chat_id,run_at,message) VALUES(?,?,?)",
                (update.effective_chat.id, run_at, parts[1].strip())
            )
        await update.effective_message.reply_text(
            "📅 Announcement scheduled. Time is UTC."
        )
    except Exception:
        await update.effective_message.reply_text(
            "Invalid date/time. Use YYYY-MM-DD HH:MM in UTC."
        )


async def scheduled_job(context):
    with db() as con:
        rows = con.execute("""
        SELECT id,chat_id,message FROM scheduled
        WHERE sent=0 AND run_at<=?
        """, (time.time(),)).fetchall()

        for job_id, chat_id, message in rows:
            try:
                await context.bot.send_message(chat_id, "📢 " + message)
                con.execute(
                    "UPDATE scheduled SET sent=1 WHERE id=?",
                    (job_id,)
                )
            except Exception:
                logger.exception("Scheduled announcement failed")


async def birthday_job(context):
    today = datetime.now(timezone.utc)
    with db() as con:
        rows = con.execute("""
        SELECT chat_id,user_id,name FROM birthdays
        WHERE day=? AND month=?
        """, (today.day, today.month)).fetchall()

    for chat_id, uid, name in rows:
        try:
            await context.bot.send_message(
                chat_id,
                f"🎂🎉 Happy birthday, {name}! Wishing you an amazing day!"
            )
        except Exception:
            logger.exception("Birthday greeting failed")


# ==========================================================
# UTILITIES AND REPORTS
# ==========================================================

async def get_id(update, context):
    text = f"Your ID: {update.effective_user.id}\nChat ID: {update.effective_chat.id}"
    if update.effective_message.reply_to_message:
        u = update.effective_message.reply_to_message.from_user
        if u:
            text += f"\nReplied user ID: {u.id}"
    await update.effective_message.reply_text(text)


async def info(update, context):
    u = (
        update.effective_message.reply_to_message.from_user
        if update.effective_message.reply_to_message
        and update.effective_message.reply_to_message.from_user
        else update.effective_user
    )
    await update.effective_message.reply_text(
        f"👤 USER INFORMATION\n\n"
        f"Name: {u.first_name}\n"
        f"Username: @{u.username if u.username else 'None'}\n"
        f"ID: {u.id}\nBot: {u.is_bot}"
    )


async def ping(update, context):
    start_time = time.monotonic()
    msg = await update.effective_message.reply_text("🏓 Pinging...")
    ms = round((time.monotonic() - start_time) * 1000)
    await msg.edit_text(f"🏓 SPONGY online!\nResponse time: {ms} ms")


async def report(update, context):
    if not context.args:
        return await update.effective_message.reply_text(
            "Usage: /report Describe the issue"
        )
    if not OWNER_ID:
        return await update.effective_message.reply_text(
            "Owner inbox is not configured."
        )
    try:
        await context.bot.send_message(
            OWNER_ID,
            f"📩 SPONGY REPORT\nFrom: {update.effective_user.first_name}\n"
            f"ID: {update.effective_user.id}\n\n"
            + " ".join(context.args)
        )
        await update.effective_message.reply_text("Report sent.")
    except Exception:
        await update.effective_message.reply_text("Couldn't send report.")


# ==========================================================
# MAINTENANCE GATE AND ERROR HANDLER
# ==========================================================

async def maintenance_gate(update, context):
    if not update.effective_message or not update.effective_user:
        return
    if owner_only(update):
        return
    with db() as con:
        row = con.execute(
            "SELECT value FROM bot_settings WHERE key='maintenance'"
        ).fetchone()
    if row and row[0] == "on":
        await update.effective_message.reply_text(
            "🔧 SPONGY is currently under maintenance. Please try later."
        )
        raise RuntimeError("Maintenance mode")


async def error_handler(update, context):
    logger.error("Unhandled error: %s", context.error)


# ==========================================================
# COMMAND REGISTRATION
# ==========================================================

def main():
    if not TOKEN:
        raise RuntimeError("TELEGRAM_BOT_TOKEN is missing.")

    init_db()

    app = Application.builder().token(TOKEN).build()

    app.add_handler(
        MessageHandler(filters.ALL, track_message),
        group=-2
    )

    app.add_handler(
        MessageHandler(filters.StatusUpdate.NEW_CHAT_MEMBERS, new_members),
        group=-1
    )

    app.add_handler(
        CallbackQueryHandler(verify_callback, pattern=r"^verify:")
    )

    app.add_handler(
        MessageHandler(
            (filters.TEXT | filters.CAPTION) & ~filters.COMMAND,
            moderate
        ),
        group=1
    )

    commands = {
        "start": start,
        "help": help_command,
        "list": list_command,
        "about": about,
        "status": status,

        "dog": dog, "cat": cat, "fox": fox,
        "bird": bird, "anime": anime, "waifu": waifu,

        "meme": meme, "gif": gif, "joke": joke,
        "fact": fact, "quote": quote, "truth": truth,
        "dare": dare, "8ball": eightball,

        "slap": slap, "hug": hug, "kiss": kiss,
        "pat": pat, "kill": kill, "ship": ship,
        "roast": roast, "compliment": compliment,

        "guess": guess, "rps": rps, "quiz": quiz,
        "answer": answer,

        "kick": kick, "ban": ban, "unban": unban,
        "mute": mute, "unmute": unmute, "warn": warn,
        "resetwarns": resetwarns, "promote": promote,
        "demote": demote, "admins": admins,
        "tagall": tagall, "del": delete_reply, "purge": purge,

        "antilink": antilink, "antispam": antispam,
        "antiraid": antiraid, "verify": verify_toggle,
        "welcome": welcome_toggle, "setwelcome": setwelcome,
        "rules": rules, "setrules": setrules, "settings": settings,

        "stats": stats, "rank": rank, "leaderboard": leaderboard,

        "suggest": suggest, "poll": poll, "faq": faq,
        "setfaq": setfaq, "ask": ask,

        "birthday": birthday, "birthdays": birthdays,
        "schedule": schedule,

        "owner": owner, "ownerpanel": ownerpanel,
        "broadcast": broadcast, "maintenance": maintenance,
        "logs": logs_command, "backup": backup,
        "globalban": globalban, "globalunban": globalunban,

        "id": get_id, "info": info, "ping": ping, "report": report
    }

    for name, function in commands.items():
        app.add_handler(CommandHandler(name, function))

    app.add_error_handler(error_handler)

    if app.job_queue:
        app.job_queue.run_repeating(
            scheduled_job, interval=30, first=10
        )
        app.job_queue.run_repeating(
            birthday_job, interval=3600, first=20
        )

    logger.info("SPONGY V4 starting")
    app.run_polling(allowed_updates=Update.ALL_TYPES)


if __name__ == "__main__":
    main()
