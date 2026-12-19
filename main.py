

import os
import re
import html
import random
import logging
import sqlite3
import asyncio
import time
import requests

from datetime import datetime, timedelta, timezone

from telegram import Update, ChatPermissions
from telegram.constants import ChatType, ParseMode
from telegram.ext import (
    Application,
    CommandHandler,
    MessageHandler,
    ContextTypes,
    filters
)

# ==========================================================
# SPONGY V3 CONFIGURATION
# ==========================================================

TOKEN = os.getenv("TELEGRAM_BOT_TOKEN")
OWNER_ID = os.getenv("SPONGY_OWNER_ID")
DB_FILE = "spongy.db"

WARN_LIMIT = 3
AUTO_MUTE_MINUTES = 60
FLOOD_WINDOW = 8
FLOOD_LIMIT = 5
REPEAT_LIMIT = 3

GROUP_TYPES = (ChatType.GROUP, ChatType.SUPERGROUP)

LINK_RE = re.compile(
    r"(?i)(https?://\S+|www\.\S+|t\.me/\S+|"
    r"telegram\.me/\S+|(?:[a-z0-9-]+\.)+[a-z]{2,}(?:/\S*)?)"
)

logging.basicConfig(
    format="%(asctime)s - %(name)s - %(levelname)s - %(message)s",
    level=logging.INFO
)

logger = logging.getLogger("SPONGY")


# ==========================================================
# DATABASE
# ==========================================================

def connect_db():
    db = sqlite3.connect(DB_FILE, timeout=20)
    db.execute("PRAGMA journal_mode=WAL")
    return db


def init_database():
    with connect_db() as db:
        db.execute("""
            CREATE TABLE IF NOT EXISTS members (
                chat_id INTEGER,
                user_id INTEGER,
                username TEXT,
                first_name TEXT,
                warns INTEGER DEFAULT 0,
                PRIMARY KEY(chat_id, user_id)
            )
        """)

        db.execute("""
            CREATE TABLE IF NOT EXISTS settings (
                chat_id INTEGER PRIMARY KEY,
                antilink INTEGER DEFAULT 0,
                antispam INTEGER DEFAULT 0,
                welcome INTEGER DEFAULT 1,
                welcome_text TEXT DEFAULT '',
                rules TEXT DEFAULT
                'Be respectful. No spam or unwanted links.'
            )
        """)

        db.execute("""
            CREATE TABLE IF NOT EXISTS message_log (
                chat_id INTEGER,
                user_id INTEGER,
                message_time REAL,
                body TEXT
            )
        """)

        db.commit()


def save_member(chat_id, user):
    if not user or user.is_bot:
        return

    with connect_db() as db:
        db.execute("""
            INSERT INTO members
            (chat_id, user_id, username, first_name)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(chat_id, user_id)
            DO UPDATE SET
                username=excluded.username,
                first_name=excluded.first_name
        """, (
            chat_id,
            user.id,
            user.username or "",
            user.first_name or ""
        ))


def get_members(chat_id):
    with connect_db() as db:
        return db.execute("""
            SELECT user_id, username, first_name
            FROM members
            WHERE chat_id=?
        """, (chat_id,)).fetchall()


def add_warning(chat_id, user):
    with connect_db() as db:
        db.execute("""
            INSERT OR IGNORE INTO members
            (chat_id, user_id, username, first_name, warns)
            VALUES (?, ?, ?, ?, 0)
        """, (
            chat_id,
            user.id,
            user.username or "",
            user.first_name or ""
        ))

        db.execute("""
            UPDATE members
            SET warns=warns+1
            WHERE chat_id=? AND user_id=?
        """, (chat_id, user.id))

        result = db.execute("""
            SELECT warns FROM members
            WHERE chat_id=? AND user_id=?
        """, (chat_id, user.id)).fetchone()

        return result[0] if result else 0


def reset_warnings(chat_id, user_id):
    with connect_db() as db:
        db.execute("""
            UPDATE members SET warns=0
            WHERE chat_id=? AND user_id=?
        """, (chat_id, user_id))


def get_setting(chat_id):
    with connect_db() as db:
        row = db.execute("""
            SELECT antilink, antispam, welcome,
                   welcome_text, rules
            FROM settings WHERE chat_id=?
        """, (chat_id,)).fetchone()

    if not row:
        return {
            "antilink": 0,
            "antispam": 0,
            "welcome": 1,
            "welcome_text": "",
            "rules": "Be respectful. No spam or unwanted links."
        }

    return dict(zip(
        ("antilink", "antispam", "welcome",
         "welcome_text", "rules"),
        row
    ))


def update_setting(chat_id, key, value):
    allowed = {
        "antilink", "antispam", "welcome",
        "welcome_text", "rules"
    }

    if key not in allowed:
        return

    with connect_db() as db:
        db.execute(
            "INSERT OR IGNORE INTO settings(chat_id) VALUES(?)",
            (chat_id,)
        )
        db.execute(
            f"UPDATE settings SET {key}=? WHERE chat_id=?",
            (value, chat_id)
        )


def log_message(chat_id, user_id, body, now):
    with connect_db() as db:
        db.execute("""
            DELETE FROM message_log
            WHERE chat_id=? AND message_time<?
        """, (chat_id, now - 15))

        db.execute("""
            INSERT INTO message_log
            VALUES (?, ?, ?, ?)
        """, (chat_id, user_id, now, body[:500]))

        result = db.execute("""
            SELECT COUNT(*), COUNT(DISTINCT body)
            FROM message_log
            WHERE chat_id=? AND user_id=?
            AND message_time>=?
        """, (chat_id, user_id, now - FLOOD_WINDOW)).fetchone()

        return result[0], result[1]


# ==========================================================
# GENERAL HELPERS
# ==========================================================

async def fetch_json(url):
    def request():
        response = requests.get(url, timeout=15)
        response.raise_for_status()
        return response.json()

    return await asyncio.to_thread(request)


async def reply_error(update, message="Something went wrong."):
    if update.effective_message:
        await update.effective_message.reply_text(message)


async def is_group_admin(update, context, silent=False):
    chat = update.effective_chat
    user = update.effective_user

    if not chat or chat.type not in GROUP_TYPES or not user:
        if not silent:
            await reply_error(update, "This command only works in groups.")
        return False

    try:
        member = await context.bot.get_chat_member(chat.id, user.id)
        return member.status in ("administrator", "creator")

    except Exception:
        logger.exception("Admin verification failed")
        if not silent:
            await reply_error(update, "Couldn't verify admin permissions.")
        return False


async def bot_can_delete(chat_id, context):
    try:
        member = await context.bot.get_chat_member(
            chat_id, context.bot.id
        )

        return (
            member.status == "creator"
            or (
                member.status == "administrator"
                and member.can_delete_messages
            )
        )

    except Exception:
        return False


async def get_target(update, context):
    message = update.effective_message

    if message.reply_to_message and message.reply_to_message.from_user:
        return message.reply_to_message.from_user

    if context.args and context.args[0].isdigit():
        try:
            member = await context.bot.get_chat_member(
                update.effective_chat.id,
                int(context.args[0])
            )
            return member.user
        except Exception:
            pass

    await reply_error(
        update,
        "Reply to a user's message or provide their numeric Telegram ID."
    )
    return None


# ==========================================================
# BASIC COMMANDS
# ==========================================================

async def start(update, context):
    await update.effective_message.reply_text(
        "🔥 WELCOME TO SPONGY V3!\n\n"
        "Your multipurpose entertainment and group "
        "management bot is online.\n\n"
        "Use /help to explore my features."
    )


async def help_command(update, context):
    await update.effective_message.reply_text(
        "🔥 SPONGY V3 COMMAND CENTRE 🔥\n\n"

        "📌 BASIC\n"
        "/start - Start SPONGY\n"
        "/help - Show commands\n"
        "/about - About SPONGY\n"
        "/status - Bot status\n\n"

        "🎭 ENTERTAINMENT\n"
        "/meme /gif /joke /fact /quote\n"
        "/truth /dare /8ball\n\n"

        "🐾 IMAGES\n"
        "/dog /cat /fox /bird /anime /waifu\n\n"

        "😂 FUN\n"
        "/slap /hug /kiss /pat /kill /ship\n\n"

        "🛡 MODERATION\n"
        "/kick /ban /unban ID\n"
        "/mute [minutes] /unmute\n"
        "/warn /resetwarns\n"
        "/promote /demote /admins\n"
        "/tagall /del /purge\n\n"

        "⚙ GROUP SETTINGS\n"
        "/antilink on|off\n"
        "/antispam on|off\n"
        "/welcome on|off\n"
        "/setwelcome message\n"
        "/rules /setrules text\n"
        "/settings\n\n"

        "🔧 UTILITIES\n"
        "/id /info /ping /owner /report\n\n"

        "SPONGY V3 — WHATSAPP IS THE DESTINATION 👑"
    )


async def about(update, context):
    await update.effective_message.reply_text(
        "SPONGY is a multipurpose entertainment, "
        "group protection and management project. 🔥"
    )


async def status(update, context):
    await update.effective_message.reply_text(
        "✅ SPONGY V3 is online and responding!"
    )


# ==========================================================
# RANDOM IMAGES
# ==========================================================

async def send_image(update, url, caption):
    await update.effective_message.reply_photo(
        photo=url,
        caption=caption
    )


async def image_command(update, url, path, caption):
    try:
        data = await fetch_json(url)

        value = data
        for part in path.split("."):
            value = int(value) if False else value
            value = value[int(part)] if part.isdigit() else value[part]

        await send_image(update, value, caption)

    except Exception:
        logger.exception("Image command failed")
        await reply_error(update, "Couldn't fetch that picture. Try again later.")


async def dog(update, context):
    await image_command(
        update,
        "https://dog.ceo/api/breeds/image/random",
        "message", "🐶 Random dog picture!"
    )


async def cat(update, context):
    await image_command(
        update,
        "https://api.thecatapi.com/v1/images/search",
        "0.url", "🐱 Random cat picture!"
    )


async def fox(update, context):
    await image_command(
        update,
        "https://randomfox.ca/floof/",
        "image", "🦊 Random fox picture!"
    )


async def bird(update, context):
    await image_command(
        update,
        "https://some-random-api.com/animal/bird",
        "image", "🐦 Random bird picture!"
    )


async def anime(update, context):
    await image_command(
        update,
        "https://nekos.best/api/v2/neko",
        "results.0.url", "🌸 Anime picture!"
    )


async def waifu(update, context):
    await image_command(
        update,
        "https://api.waifu.pics/sfw/waifu",
        "url", "✨ Anime character!"
    )


# ==========================================================
# ENTERTAINMENT
# ==========================================================

async def meme(update, context):
    try:
        data = await fetch_json("https://meme-api.com/gimme")

        if data.get("nsfw") or data.get("spoiler"):
            await reply_error(update, "That meme wasn't suitable. Try again!")
            return

        await send_image(update, data["url"], "😂 SPONGY MEME DELIVERY!")

    except Exception:
        logger.exception("Meme error")
        await reply_error(update, "Couldn't fetch a meme.")


async def gif(update, context):
    try:
        data = await fetch_json("https://api.waifu.pics/sfw/wave")

        await update.effective_message.reply_animation(
            animation=data["url"],
            caption="🎞 SPONGY GIF DELIVERY!"
        )

    except Exception:
        logger.exception("GIF error")
        await reply_error(update, "Couldn't fetch a GIF.")


async def joke(update, context):
    try:
        data = await fetch_json(
            "https://v2.jokeapi.dev/joke/Any?safe-mode"
        )

        result = (
            data["joke"]
            if data["type"] == "single"
            else data["setup"] + "\n\n" + data["delivery"]
        )

        await update.effective_message.reply_text("😂 " + result)

    except Exception:
        logger.exception("Joke error")
        await reply_error(update, "Couldn't fetch a joke.")


async def fact(update, context):
    try:
        data = await fetch_json(
            "https://uselessfacts.jsph.pl/api/v2/facts/random?language=en"
        )

        await update.effective_message.reply_text(
            "🧠 DID YOU KNOW?\n\n" + data["text"]
        )

    except Exception:
        logger.exception("Fact error")
        await reply_error(update, "Couldn't fetch a fact.")


async def quote(update, context):
    try:
        data = await fetch_json("https://zenquotes.io/api/random")

        await update.effective_message.reply_text(
            "💭 " + data[0]["q"] + "\n\n— " + data[0]["a"]
        )

    except Exception:
        logger.exception("Quote error")
        await reply_error(update, "Couldn't fetch a quote.")


TRUTHS = [
    "What is your biggest fear?",
    "Who was your first crush?",
    "What's the biggest lie you've ever told?",
    "What is one secret you've never shared?",
    "Who in this group makes you laugh the most?",
    "What's your most embarrassing moment?",
    "Have you ever pretended to like someone?"
]

DARES = [
    "Send your funniest selfie.",
    "Talk like a robot for five minutes.",
    "Send three random emojis.",
    "Let the group choose your profile picture for ten minutes.",
    "Say something nice about the person above you.",
    "Send your best joke.",
    "Write your name backwards."
]


async def truth(update, context):
    await update.effective_message.reply_text(
        "🔥 TRUTH:\n\n" + random.choice(TRUTHS)
    )


async def dare(update, context):
    await update.effective_message.reply_text(
        "😈 DARE:\n\n" + random.choice(DARES)
    )


async def eightball(update, context):
    answers = [
        "Absolutely yes! ✅",
        "Definitely not. ❌",
        "Maybe. 🤔",
        "The future is uncertain.",
        "Ask again later.",
        "Without a doubt!",
        "My answer is no.",
        "It looks promising!"
    ]

    if not context.args:
        await reply_error(
            update, "🎱 Ask me a question! Example: /8ball Will I win?"
        )
        return

    await update.effective_message.reply_text(
        "🎱 " + random.choice(answers)
    )


# ==========================================================
# FUN COMMANDS
# ==========================================================

async def fun_action(update, context, action, verb):
    message = update.effective_message

    if message.reply_to_message and message.reply_to_message.from_user:
        target = message.reply_to_message.from_user.first_name
    else:
        target = " ".join(context.args)

    if not target:
        await reply_error(
            update, f"Reply to someone or use /{action} name."
        )
        return

    await message.reply_text(
        f"{verb} {html.escape(target)}! 😂",
        parse_mode=ParseMode.HTML
    )


async def slap(u, c):
    await fun_action(u, c, "slap", "👋 Slaps")


async def hug(u, c):
    await fun_action(u, c, "hug", "🤗 Hugs")


async def kiss(u, c):
    await fun_action(u, c, "kiss", "😘 Gives a fictional kiss to")


async def pat(u, c):
    await fun_action(u, c, "pat", "🫳 Pats")


async def kill(u, c):
    await fun_action(u, c, "kill", "🎮 Fictionally defeats")


async def ship(update, context):
    if update.effective_chat.type not in GROUP_TYPES:
        await reply_error(update, "Use /ship in a group.")
        return

    members = get_members(update.effective_chat.id)

    if len(members) < 2:
        await reply_error(update, "I need at least two recorded members!")
        return

    first, second = random.sample(members, 2)

    name1 = first[2] or first[1] or str(first[0])
    name2 = second[2] or second[1] or str(second[0])

    await update.effective_message.reply_text(
        "💘 SPONGY LOVE CALCULATOR 💘\n\n"
        f"{name1} ❤️ {name2}\n\n"
        f"Compatibility: {random.randint(1, 100)}%"
    )


# ==========================================================
# GROUP SETTINGS
# ==========================================================

async def setting_command(update, context, key, label):
    if not await is_group_admin(update, context):
        return

    if not context.args or context.args[0].lower() not in ("on", "off"):
        await reply_error(update, f"Usage: /{key} on or /{key} off")
        return

    enabled = int(context.args[0].lower() == "on")

    update_setting(update.effective_chat.id, key, enabled)

    await update.effective_message.reply_text(
        f"✅ {label} {'enabled' if enabled else 'disabled'}."
    )


async def antilink(update, context):
    await setting_command(update, context, "antilink", "Anti-link")


async def antispam(update, context):
    await setting_command(update, context, "antispam", "Anti-spam")


async def welcome_toggle(update, context):
    await setting_command(update, context, "welcome", "Welcome messages")


async def settings(update, context):
    if not await is_group_admin(update, context):
        return

    s = get_setting(update.effective_chat.id)

    await update.effective_message.reply_text(
        "⚙ SPONGY GROUP SETTINGS\n\n"
        f"Anti-link: {'ON' if s['antilink'] else 'OFF'}\n"
        f"Anti-spam: {'ON' if s['antispam'] else 'OFF'}\n"
        f"Welcome: {'ON' if s['welcome'] else 'OFF'}\n\n"
        "Admins' links are allowed. Ordinary members' links "
        "are removed when anti-link is ON."
    )


async def setwelcome(update, context):
    if not await is_group_admin(update, context):
        return

    value = " ".join(context.args).strip()

    if not value:
        await reply_error(
            update,
            "Usage: /setwelcome Welcome {name} to {group}!"
        )
        return

    update_setting(
        update.effective_chat.id, "welcome_text", value[:500]
    )

    await update.effective_message.reply_text(
        "✅ Welcome message saved.\n"
        "Use {name} and {group} as placeholders."
    )


async def rules(update, context):
    s = get_setting(update.effective_chat.id)

    await update.effective_message.reply_text(
        "📜 GROUP RULES\n\n" + s["rules"]
    )


async def setrules(update, context):
    if not await is_group_admin(update, context):
        return

    value = " ".join(context.args).strip()

    if not value:
        await reply_error(update, "Usage: /setrules Your group rules")
        return

    update_setting(update.effective_chat.id, "rules", value[:3000])

    await update.effective_message.reply_text(
        "✅ Group rules updated."
    )


# ==========================================================
# WELCOME NEW MEMBERS
# ==========================================================

async def welcome_new_members(update, context):
    chat = update.effective_chat
    message = update.effective_message

    if not chat or not message:
        return

    s = get_setting(chat.id)

    if not s["welcome"]:
        return

    for user in message.new_chat_members or []:
        if user.is_bot and user.id == context.bot.id:
            continue

        save_member(chat.id, user)

        template = (
            s["welcome_text"]
            or "👋 Welcome {name} to {group}!\n\n"
               "Please read /rules and enjoy your stay."
        )

        text = (
            template.replace("{name}", user.first_name or "there")
            .replace("{group}", chat.title or "the group")
        )

        await message.reply_text(text)


# ==========================================================
# AUTOMATIC LINK AND SPAM PROTECTION
# ==========================================================

async def moderate_group_message(update, context):
    message = update.effective_message
    chat = update.effective_chat
    user = update.effective_user

    if (
        not message or not chat or chat.type not in GROUP_TYPES
        or not user or user.is_bot
    ):
        return

    save_member(chat.id, user)

    # Always allow group admins to share links.
    if await is_group_admin(update, context, silent=True):
        return

    s = get_setting(chat.id)

    body = message.text or message.caption or ""

    has_link = (
        bool(LINK_RE.search(body))
        or any(
            entity.type in ("url", "text_link")
            for entity in (message.entities or [])
        )
        or any(
            entity.type in ("url", "text_link")
            for entity in (message.caption_entities or [])
        )
    )

    # ANTI-LINK
    if s["antilink"] and has_link:
        if not await bot_can_delete(chat.id, context):
            logger.warning("Bot lacks delete permission in %s", chat.id)
            return

        try:
            await message.delete()

            notice = await context.bot.send_message(
                chat.id,
                f"🚫 {html.escape(user.first_name)}: "
                "Links are not allowed for ordinary members. "
                "Group admins may share links.",
                parse_mode=ParseMode.HTML
            )

            await asyncio.sleep(5)
            await notice.delete()

        except Exception:
            logger.exception("Anti-link deletion failed")

        return

    # ANTI-SPAM
    if s["antispam"] and body:
        count, distinct = log_message(
            chat.id, user.id, body, time.time()
        )

        spam_detected = (
            count >= FLOOD_LIMIT
            or (count >= REPEAT_LIMIT and distinct == 1)
        )

        if spam_detected and await bot_can_delete(chat.id, context):
            try:
                await message.delete()

                await context.bot.restrict_chat_member(
                    chat.id,
                    user.id,
                    permissions=ChatPermissions(
                        can_send_messages=False
                    ),
                    until_date=(
                        datetime.now(timezone.utc)
                        + timedelta(minutes=2)
                    )
                )

                notice = await context.bot.send_message(
                    chat.id,
                    f"🚨 {html.escape(user.first_name)} "
                    "was temporarily muted for flooding or spam.",
                    parse_mode=ParseMode.HTML
                )

                await asyncio.sleep(6)
                await notice.delete()

            except Exception:
                logger.exception("Anti-spam action failed")


# ==========================================================
# GROUP MODERATION COMMANDS
# ==========================================================

async def kick(update, context):
    if not await is_group_admin(update, context):
        return

    target = await get_target(update, context)
    if not target:
        return

    try:
        await context.bot.ban_chat_member(
            update.effective_chat.id, target.id
        )
        await context.bot.unban_chat_member(
            update.effective_chat.id, target.id
        )

        await update.effective_message.reply_text(
            f"👢 {html.escape(target.first_name)} was kicked.",
            parse_mode=ParseMode.HTML
        )

    except Exception:
        logger.exception("Kick error")
        await reply_error(update, "Couldn't kick that member.")


async def ban(update, context):
    if not await is_group_admin(update, context):
        return

    target = await get_target(update, context)
    if not target:
        return

    try:
        await context.bot.ban_chat_member(
            update.effective_chat.id, target.id
        )

        await update.effective_message.reply_text(
            f"🔨 {html.escape(target.first_name)} has been banned.",
            parse_mode=ParseMode.HTML
        )

    except Exception:
        logger.exception("Ban error")
        await reply_error(update, "Couldn't ban that member.")


async def unban(update, context):
    if not await is_group_admin(update, context):
        return

    if not context.args or not context.args[0].isdigit():
        await reply_error(update, "Usage: /unban USER_ID")
        return

    try:
        await context.bot.unban_chat_member(
            update.effective_chat.id, int(context.args[0])
        )
        await update.effective_message.reply_text("✅ Member unbanned.")

    except Exception:
        logger.exception("Unban error")
        await reply_error(update, "Couldn't unban that user.")


async def mute(update, context):
    if not await is_group_admin(update, context):
        return

    target = await get_target(update, context)
    if not target:
        return

    raw = None

    if update.effective_message.reply_to_message:
        if context.args and context.args[0].isdigit():
            raw = context.args[0]
    elif len(context.args) > 1 and context.args[1].isdigit():
        raw = context.args[1]

    minutes = max(1, min(int(raw), 10080)) if raw else 60

    try:
        await context.bot.restrict_chat_member(
            update.effective_chat.id,
            target.id,
            permissions=ChatPermissions(
                can_send_messages=False
            ),
            until_date=(
                datetime.now(timezone.utc)
                + timedelta(minutes=minutes)
            )
        )

        await update.effective_message.reply_text(
            f"🔇 {html.escape(target.first_name)} "
            f"muted for {minutes} minutes.",
            parse_mode=ParseMode.HTML
        )

    except Exception:
        logger.exception("Mute error")
        await reply_error(update, "Couldn't mute that member.")


async def unmute(update, context):
    if not await is_group_admin(update, context):
        return

    target = await get_target(update, context)
    if not target:
        return

    try:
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
            update.effective_chat.id,
            target.id,
            permissions=permissions
        )

        await update.effective_message.reply_text(
            f"🔊 {html.escape(target.first_name)} has been unmuted.",
            parse_mode=ParseMode.HTML
        )

    except Exception:
        logger.exception("Unmute error")
        await reply_error(update, "Couldn't unmute that member.")


async def warn(update, context):
    if not await is_group_admin(update, context):
        return

    target = await get_target(update, context)
    if not target:
        return

    count = add_warning(update.effective_chat.id, target)

    text = (
        f"⚠️ {html.escape(target.first_name)} received a warning.\n"
        f"Warnings: {count}/{WARN_LIMIT}"
    )

    if count >= WARN_LIMIT:
        try:
            await context.bot.restrict_chat_member(
                update.effective_chat.id,
                target.id,
                permissions=ChatPermissions(
                    can_send_messages=False
                ),
                until_date=(
                    datetime.now(timezone.utc)
                    + timedelta(minutes=AUTO_MUTE_MINUTES)
                )
            )

            reset_warnings(update.effective_chat.id, target.id)

            text += (
                f"\n\n🔇 Automatic {AUTO_MUTE_MINUTES}-minute mute applied."
            )

        except Exception:
            logger.exception("Automatic mute failed")
            text += "\n\n⚠️ Automatic mute failed. Check bot permissions."

    await update.effective_message.reply_text(
        text, parse_mode=ParseMode.HTML
    )


async def resetwarns(update, context):
    if not await is_group_admin(update, context):
        return

    target = await get_target(update, context)
    if not target:
        return

    reset_warnings(update.effective_chat.id, target.id)

    await update.effective_message.reply_text(
        f"✅ Warnings reset for {html.escape(target.first_name)}.",
        parse_mode=ParseMode.HTML
    )


async def promote(update, context):
    if not await is_group_admin(update, context):
        return

    target = await get_target(update, context)
    if not target:
        return

    try:
        await context.bot.promote_chat_member(
            update.effective_chat.id,
            target.id,
            can_delete_messages=True,
            can_restrict_members=True,
            can_invite_users=True,
            can_pin_messages=True
        )

        await update.effective_message.reply_text(
            f"⬆️ {html.escape(target.first_name)} has been promoted.",
            parse_mode=ParseMode.HTML
        )

    except Exception:
        logger.exception("Promote error")
        await reply_error(update, "Couldn't promote that member.")


async def demote(update, context):
    if not await is_group_admin(update, context):
        return

    target = await get_target(update, context)
    if not target:
        return

    try:
        await context.bot.promote_chat_member(
            update.effective_chat.id,
            target.id,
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

        await update.effective_message.reply_text(
            f"⬇️ {html.escape(target.first_name)} has been demoted.",
            parse_mode=ParseMode.HTML
        )

    except Exception:
        logger.exception("Demote error")
        await reply_error(update, "Couldn't demote that member.")


async def admins(update, context):
    try:
        group_admins = await context.bot.get_chat_administrators(
            update.effective_chat.id
        )

        names = [
            "👑 " + html.escape(member.user.first_name)
            for member in group_admins
        ]

        await update.effective_message.reply_text(
            "🛡 GROUP ADMINS 🛡\n\n" + "\n".join(names),
            parse_mode=ParseMode.HTML
        )

    except Exception:
        logger.exception("Admins error")
        await reply_error(update, "Couldn't retrieve the admin list.")


async def tagall(update, context):
    if not await is_group_admin(update, context):
        return

    members = get_members(update.effective_chat.id)

    if not members:
        await reply_error(update, "No recorded members yet.")
        return

    mentions = [
        f'<a href="tg://user?id={uid}">'
        f'{html.escape(first or username or "Member")}</a>'
        for uid, username, first in members
    ]

    for index in range(0, len(mentions), 40):
        await update.effective_message.reply_text(
            "📢 GROUP ANNOUNCEMENT\n\n"
            + " ".join(mentions[index:index + 40]),
            parse_mode=ParseMode.HTML
        )


async def delete_reply(update, context):
    if not await is_group_admin(update, context):
        return

    message = update.effective_message

    if not message.reply_to_message:
        await reply_error(update, "Reply to a message and use /del.")
        return

    try:
        await message.reply_to_message.delete()
        await message.delete()

    except Exception:
        logger.exception("Delete error")
        await reply_error(update, "Couldn't delete that message.")


async def purge(update, context):
    if not await is_group_admin(update, context):
        return

    message = update.effective_message

    if not message.reply_to_message:
        await reply_error(
            update, "Reply to the oldest message and use /purge [count]."
        )
        return

    count = 20

    if context.args and context.args[0].isdigit():
        count = max(1, min(int(context.args[0]), 100))

    start_id = message.reply_to_message.message_id

    deleted = 0

    for message_id in range(start_id, start_id + count + 1):
        try:
            await context.bot.delete_message(
                update.effective_chat.id, message_id
            )
            deleted += 1
        except Exception:
            pass

    try:
        await message.delete()
    except Exception:
        pass

    notice = await context.bot.send_message(
        update.effective_chat.id,
        f"🧹 Purge completed. Deleted {deleted} messages."
    )

    await asyncio.sleep(5)

    try:
        await notice.delete()
    except Exception:
        pass


# ==========================================================
# UTILITIES
# ==========================================================

async def get_id(update, context):
    user = update.effective_user
    chat = update.effective_chat

    text = f"👤 Your user ID: {user.id}\n💬 Chat ID: {chat.id}"

    if update.effective_message.reply_to_message:
        target = update.effective_message.reply_to_message.from_user
        if target:
            text += f"\n🎯 Replied user's ID: {target.id}"

    await update.effective_message.reply_text(text)


async def info(update, context):
    target = (
        update.effective_message.reply_to_message.from_user
        if (
            update.effective_message.reply_to_message
            and update.effective_message.reply_to_message.from_user
        )
        else update.effective_user
    )

    username = f"@{target.username}" if target.username else "No username"

    await update.effective_message.reply_text(
        "👤 USER INFORMATION\n\n"
        f"Name: {target.first_name}\n"
        f"Username: {username}\n"
        f"User ID: {target.id}\n"
        f"Bot account: {'Yes' if target.is_bot else 'No'}"
    )


async def ping(update, context):
    started = time.monotonic()

    message = await update.effective_message.reply_text(
        "🏓 Pinging SPONGY..."
    )

    latency = round((time.monotonic() - started) * 1000)

    await message.edit_text(
        f"🏓 SPONGY is online!\nResponse time: {latency} ms"
    )


# ==========================================================
# UPDATED OWNER COMMAND
# ==========================================================

async def owner(update, context):
    owner_text = (
        "👑 SPONGY CREATOR 👑\n\n"
        "Created by:\n\n"
        "𝕷𝖔𝖗𝖉 𝕾𝖕𝖔𝖓𝖌𝖊𝕭𝖔𝖇\n\n"
        "『 THE LORD BEHIND SPONGY 』\n"
        "🔥 Creator • Founder • Master"
    )

    if OWNER_ID and OWNER_ID.isdigit():
        owner_text += f"\n\nTelegram ID: {OWNER_ID}"

    await update.effective_message.reply_text(owner_text)


async def report(update, context):
    if not context.args:
        await reply_error(update, "Describe the issue after /report.")
        return

    if not OWNER_ID or not OWNER_ID.isdigit():
        await reply_error(update, "Owner report inbox is not configured.")
        return

    user = update.effective_user

    try:
        await context.bot.send_message(
            int(OWNER_ID),
            "📩 SPONGY REPORT\n\n"
            f"From: {user.first_name}\n"
            f"User ID: {user.id}\n\n"
            f"Report: {' '.join(context.args)}"
        )

        await update.effective_message.reply_text(
            "✅ Your report has been sent to the owner."
        )

    except Exception:
        logger.exception("Report error")
        await reply_error(update, "Couldn't send your report.")


# ==========================================================
# MEMBER TRACKING AND ERROR HANDLING
# ==========================================================

async def track_activity(update, context):
    message = update.effective_message
    user = update.effective_user
    chat = update.effective_chat

    if message and user and chat and chat.type in GROUP_TYPES:
        try:
            save_member(chat.id, user)
        except Exception:
            logger.exception("Member tracking error")


async def error_handler(update, context):
    logger.error(
        "An error occurred while processing an update:",
        exc_info=context.error
    )


# ==========================================================
# START SPONGY
# ==========================================================

def main():
    if not TOKEN:
        raise RuntimeError("TELEGRAM_BOT_TOKEN is missing!")

    init_database()

    app = Application.builder().token(TOKEN).build()

    # Record group members.
    app.add_handler(
        MessageHandler(filters.ALL, track_activity),
        group=-1
    )

    # Welcome new members.
    app.add_handler(
        MessageHandler(
            filters.StatusUpdate.NEW_CHAT_MEMBERS,
            welcome_new_members
        ),
        group=0
    )

    # Automatic anti-link and anti-spam moderation.
    app.add_handler(
        MessageHandler(
            (filters.TEXT | filters.CAPTION) & ~filters.COMMAND,
            moderate_group_message
        ),
        group=1
    )

    commands = {
        "start": start,
        "help": help_command,
        "about": about,
        "status": status,

        "dog": dog,
        "cat": cat,
        "fox": fox,
        "bird": bird,
        "anime": anime,
        "waifu": waifu,

        "meme": meme,
        "gif": gif,
        "joke": joke,
        "fact": fact,
        "quote": quote,
        "truth": truth,
        "dare": dare,
        "8ball": eightball,

        "slap": slap,
        "hug": hug,
        "kiss": kiss,
        "pat": pat,
        "kill": kill,
        "ship": ship,

        "kick": kick,
        "ban": ban,
        "unban": unban,
        "mute": mute,
        "unmute": unmute,
        "warn": warn,
        "resetwarns": resetwarns,
        "promote": promote,
        "demote": demote,
        "admins": admins,
        "tagall": tagall,
        "del": delete_reply,
        "purge": purge,

        "antilink": antilink,
        "antispam": antispam,
        "welcome": welcome_toggle,
        "setwelcome": setwelcome,
        "rules": rules,
        "setrules": setrules,
        "settings": settings,

        "id": get_id,
        "info": info,
        "ping": ping,
        "owner": owner,
        "report": report
    }

    for command, function in commands.items():
        app.add_handler(CommandHandler(command, function))

    app.add_error_handler(error_handler)

    logger.info("SPONGY V3 is starting!")

    app.run_polling(
        allowed_updates=Update.ALL_TYPES
    )


if __name__ == "__main__":
    main()
