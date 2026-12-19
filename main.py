
import os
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

# ==========================================
# SPONGY V2 CONFIGURATION
# ==========================================

TOKEN = os.getenv("TELEGRAM_BOT_TOKEN")
OWNER_ID = os.getenv("SPONGY_OWNER_ID")

DB_FILE = "spongy.db"

logging.basicConfig(
    format="%(asctime)s - %(name)s - %(levelname)s - %(message)s",
    level=logging.INFO
)

logger = logging.getLogger("SPONGY")


# ==========================================
# DATABASE
# ==========================================

def init_database():
    with sqlite3.connect(DB_FILE) as db:
        db.execute("""
            CREATE TABLE IF NOT EXISTS members (
                chat_id INTEGER,
                user_id INTEGER,
                username TEXT,
                first_name TEXT,
                warns INTEGER DEFAULT 0,
                PRIMARY KEY (chat_id, user_id)
            )
        """)
        db.commit()


def save_member(chat_id, user):
    if not user or user.is_bot:
        return

    with sqlite3.connect(DB_FILE) as db:
        db.execute("""
            INSERT INTO members
            (chat_id, user_id, username, first_name)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(chat_id, user_id)
            DO UPDATE SET
                username = excluded.username,
                first_name = excluded.first_name
        """, (
            chat_id,
            user.id,
            user.username or "",
            user.first_name or ""
        ))
        db.commit()


def get_members(chat_id):
    with sqlite3.connect(DB_FILE) as db:
        return db.execute("""
            SELECT user_id, username, first_name
            FROM members
            WHERE chat_id = ?
        """, (chat_id,)).fetchall()


def add_warning(chat_id, user_id):
    with sqlite3.connect(DB_FILE) as db:
        db.execute("""
            UPDATE members
            SET warns = warns + 1
            WHERE chat_id = ? AND user_id = ?
        """, (chat_id, user_id))

        result = db.execute("""
            SELECT warns FROM members
            WHERE chat_id = ? AND user_id = ?
        """, (chat_id, user_id)).fetchone()

        db.commit()
        return result[0] if result else 0


# ==========================================
# GENERAL HELPERS
# ==========================================

async def fetch_json(url):
    def request():
        response = requests.get(url, timeout=15)
        response.raise_for_status()
        return response.json()

    return await asyncio.to_thread(request)


async def track_activity(update: Update, context: ContextTypes.DEFAULT_TYPE):
    message = update.effective_message
    user = update.effective_user
    chat = update.effective_chat

    if message and user and chat and chat.type in (
        ChatType.GROUP,
        ChatType.SUPERGROUP
    ):
        try:
            save_member(chat.id, user)
        except Exception:
            logger.exception("Member tracking error")


async def reply_error(update, message="Something went wrong. Try again!"):
    if update.effective_message:
        await update.effective_message.reply_text(message)


async def is_group_admin(update, context):
    chat = update.effective_chat
    user = update.effective_user

    if not chat or chat.type not in (
        ChatType.GROUP,
        ChatType.SUPERGROUP
    ):
        await reply_error(update, "This command only works in groups.")
        return False

    try:
        member = await context.bot.get_chat_member(chat.id, user.id)

        if member.status not in ("administrator", "creator"):
            await reply_error(update, "⛔ Only group admins can use this command.")
            return False

        return True

    except Exception:
        await reply_error(update, "Couldn't verify your admin permissions.")
        return False


async def get_target(update, context):
    message = update.effective_message

    if message.reply_to_message:
        return message.reply_to_message.from_user

    if context.args:
        try:
            user_id = int(context.args[0])
            member = await context.bot.get_chat_member(
                update.effective_chat.id,
                user_id
            )
            return member.user
        except Exception:
            await reply_error(update, "I couldn't find that user. Reply to their message or provide a valid ID.")
            return None

    await reply_error(update, "Reply to a user's message or provide their Telegram ID.")
    return None


# ==========================================
# BASIC COMMANDS
# ==========================================

async def start(update: Update, context: ContextTypes.DEFAULT_TYPE):
    await update.message.reply_text(
        "🔥 WELCOME TO SPONGY V2!\n\n"
        "Your multipurpose entertainment and group bot is online.\n\n"
        "Use /help to explore all my features."
    )


async def help_command(update: Update, context: ContextTypes.DEFAULT_TYPE):
    await update.message.reply_text(
        "🔥 SPONGY V2 COMMAND CENTRE 🔥\n\n"

        "📌 BASIC\n"
        "/start - Start SPONGY\n"
        "/help - Show commands\n"
        "/about - About SPONGY\n"
        "/status - Bot status\n\n"

        "🎭 ENTERTAINMENT\n"
        "/meme - Random meme\n"
        "/gif - Random GIF\n"
        "/joke - Random joke\n"
        "/fact - Interesting fact\n"
        "/quote - Inspirational quote\n"
        "/truth - Truth question\n"
        "/dare - Dare challenge\n"
        "/8ball - Ask a question\n\n"

        "🐾 IMAGES\n"
        "/dog - Random dog\n"
        "/cat - Random cat\n"
        "/fox - Random fox\n"
        "/bird - Random bird\n"
        "/anime - Anime picture\n"
        "/waifu - Anime character\n\n"

        "😂 FUN COMMANDS\n"
        "/slap - Slap someone\n"
        "/hug - Hug someone\n"
        "/kiss - Kiss someone\n"
        "/pat - Pat someone\n"
        "/kill - Fictional roleplay\n"
        "/ship - Match two members\n\n"

        "🛡 GROUP ADMINISTRATION\n"
        "/kick - Remove member\n"
        "/ban - Ban member\n"
        "/unban - Unban by ID\n"
        "/mute - Mute member\n"
        "/unmute - Unmute member\n"
        "/warn - Warn member\n"
        "/promote - Promote member\n"
        "/demote - Demote member\n"
        "/admins - Show group admins\n"
        "/tagall - Mention recorded members\n\n"

        "⚙ UTILITIES\n"
        "/id - Show IDs\n"
        "/info - User information\n"
        "/ping - Response speed\n"
        "/owner - Bot owner\n"
        "/report - Report a problem\n\n"

        "SPONGY V2 — BUILT FOR ENTERTAINMENT 🔥"
    )


async def about(update: Update, context: ContextTypes.DEFAULT_TYPE):
    await update.message.reply_text(
        "SPONGY is a multipurpose entertainment, "
        "fun and group management bot. 🔥"
    )


async def status(update: Update, context: ContextTypes.DEFAULT_TYPE):
    await update.message.reply_text(
        "✅ SPONGY V2 is online and responding!"
    )


# ==========================================
# RANDOM IMAGES
# ==========================================

async def send_image(update, url, caption):
    await update.effective_message.reply_photo(
        photo=url,
        caption=caption
    )


async def dog(update: Update, context: ContextTypes.DEFAULT_TYPE):
    try:
        data = await fetch_json(
            "https://dog.ceo/api/breeds/image/random"
        )
        await send_image(update, data["message"], "🐶 Random dog picture!")

    except Exception:
        logger.exception("Dog command error")
        await reply_error(update, "Couldn't fetch a dog picture.")


async def cat(update: Update, context: ContextTypes.DEFAULT_TYPE):
    try:
        data = await fetch_json(
            "https://api.thecatapi.com/v1/images/search"
        )
        await send_image(update, data[0]["url"], "🐱 Random cat picture!")

    except Exception:
        logger.exception("Cat command error")
        await reply_error(update, "Couldn't fetch a cat picture.")


async def fox(update: Update, context: ContextTypes.DEFAULT_TYPE):
    try:
        data = await fetch_json(
            "https://randomfox.ca/floof/"
        )
        await send_image(update, data["image"], "🦊 Random fox picture!")

    except Exception:
        logger.exception("Fox command error")
        await reply_error(update, "Couldn't fetch a fox picture.")


async def bird(update: Update, context: ContextTypes.DEFAULT_TYPE):
    try:
        data = await fetch_json(
            "https://some-random-api.com/animal/bird"
        )
        await send_image(update, data["image"], "🐦 Random bird picture!")

    except Exception:
        logger.exception("Bird command error")
        await reply_error(update, "Couldn't fetch a bird picture.")


async def anime(update: Update, context: ContextTypes.DEFAULT_TYPE):
    try:
        data = await fetch_json(
            "https://nekos.best/api/v2/neko"
        )
        await send_image(update, data["results"][0]["url"], "🌸 Anime picture!")

    except Exception:
        logger.exception("Anime command error")
        await reply_error(update, "Couldn't fetch an anime picture.")


async def waifu(update: Update, context: ContextTypes.DEFAULT_TYPE):
    try:
        data = await fetch_json(
            "https://api.waifu.pics/sfw/waifu"
        )
        await send_image(update, data["url"], "✨ Here's your anime character!")

    except Exception:
        logger.exception("Waifu command error")
        await reply_error(update, "Couldn't fetch an anime character.")


# ==========================================
# ENTERTAINMENT
# ==========================================

async def meme(update: Update, context: ContextTypes.DEFAULT_TYPE):
    try:
        data = await fetch_json(
            "https://meme-api.com/gimme"
        )

        if data.get("nsfw") or data.get("spoiler"):
            await reply_error(update, "That meme wasn't suitable. Try again!")
            return

        await send_image(
            update,
            data["url"],
            "😂 SPONGY MEME DELIVERY!"
        )

    except Exception:
        logger.exception("Meme command error")
        await reply_error(update, "Couldn't fetch a meme.")


async def gif(update: Update, context: ContextTypes.DEFAULT_TYPE):
    try:
        data = await fetch_json(
            "https://api.waifu.pics/sfw/wave"
        )

        await update.effective_message.reply_animation(
            animation=data["url"],
            caption="🎞 SPONGY GIF DELIVERY!"
        )

    except Exception:
        logger.exception("GIF command error")
        await reply_error(update, "Couldn't fetch a GIF.")


async def joke(update: Update, context: ContextTypes.DEFAULT_TYPE):
    try:
        data = await fetch_json(
            "https://v2.jokeapi.dev/joke/Any?safe-mode"
        )

        if data["type"] == "single":
            result = data["joke"]
        else:
            result = data["setup"] + "\n\n" + data["delivery"]

        await update.message.reply_text("😂 " + result)

    except Exception:
        logger.exception("Joke command error")
        await reply_error(update, "Couldn't fetch a joke.")


async def fact(update: Update, context: ContextTypes.DEFAULT_TYPE):
    try:
        data = await fetch_json(
            "https://uselessfacts.jsph.pl/api/v2/facts/random?language=en"
        )
        await update.message.reply_text("🧠 DID YOU KNOW?\n\n" + data["text"])

    except Exception:
        logger.exception("Fact command error")
        await reply_error(update, "Couldn't fetch a fact.")


async def quote(update: Update, context: ContextTypes.DEFAULT_TYPE):
    try:
        data = await fetch_json(
            "https://zenquotes.io/api/random"
        )
        await update.message.reply_text(
            "💭 " + data[0]["q"] + "\n\n— " + data[0]["a"]
        )

    except Exception:
        logger.exception("Quote command error")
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


async def truth(update: Update, context: ContextTypes.DEFAULT_TYPE):
    await update.message.reply_text(
        "🔥 TRUTH:\n\n" + random.choice(TRUTHS)
    )


async def dare(update: Update, context: ContextTypes.DEFAULT_TYPE):
    await update.message.reply_text(
        "😈 DARE:\n\n" + random.choice(DARES)
    )


async def eightball(update: Update, context: ContextTypes.DEFAULT_TYPE):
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
        await update.message.reply_text(
            "🎱 Ask me a question!\nExample: /8ball Will I win?"
        )
        return

    await update.message.reply_text(
        "🎱 " + random.choice(answers)
    )


# ==========================================
# FUN GROUP COMMANDS
# ==========================================

async def fun_action(update, context, action, verb):
    target = None

    if update.message.reply_to_message:
        target = update.message.reply_to_message.from_user.first_name
    elif context.args:
        target = " ".join(context.args)
    else:
        await reply_error(update, f"Reply to someone or use /{action} name.")
        return

    await update.message.reply_text(
        f"{verb} {html.escape(target)}! 😂",
        parse_mode=ParseMode.HTML
    )


async def slap(update, context):
    await fun_action(update, context, "slap", "👋 Slaps")


async def hug(update, context):
    await fun_action(update, context, "hug", "🤗 Hugs")


async def kiss(update, context):
    await fun_action(update, context, "kiss", "😘 Gives a fictional kiss to")


async def pat(update, context):
    await fun_action(update, context, "pat", "🫳 Pats")


async def kill(update, context):
    await fun_action(update, context, "kill", "🎮 Fictionally defeats")


async def ship(update: Update, context: ContextTypes.DEFAULT_TYPE):
    members = get_members(update.effective_chat.id)

    if len(members) < 2:
        await reply_error(
            update,
            "I need at least two recorded group members for shipping!"
        )
        return

    first, second = random.sample(members, 2)

    name1 = first[2] or first[1] or str(first[0])
    name2 = second[2] or second[1] or str(second[0])

    percentage = random.randint(1, 100)

    await update.message.reply_text(
        f"💘 SPONGY LOVE CALCULATOR 💘\n\n"
        f"{name1} ❤️ {name2}\n\n"
        f"Compatibility: {percentage}%"
    )


# ==========================================
# GROUP MODERATION
# ==========================================

async def kick(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not await is_group_admin(update, context):
        return

    target = await get_target(update, context)
    if not target:
        return

    try:
        await context.bot.ban_chat_member(
            update.effective_chat.id,
            target.id
        )
        await context.bot.unban_chat_member(
            update.effective_chat.id,
            target.id
        )
        await update.message.reply_text(
            f"👢 {html.escape(target.first_name)} was kicked."
        )

    except Exception:
        logger.exception("Kick error")
        await reply_error(update, "Couldn't kick that member. Check my admin permissions.")


async def ban(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not await is_group_admin(update, context):
        return

    target = await get_target(update, context)
    if not target:
        return

    try:
        await context.bot.ban_chat_member(
            update.effective_chat.id,
            target.id
        )
        await update.message.reply_text(
            f"🔨 {html.escape(target.first_name)} has been banned."
        )

    except Exception:
        logger.exception("Ban error")
        await reply_error(update, "Couldn't ban that member. Check my admin permissions.")


async def unban(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not await is_group_admin(update, context):
        return

    if not context.args:
        await reply_error(update, "Usage: /unban USER_ID")
        return

    try:
        user_id = int(context.args[0])
        await context.bot.unban_chat_member(
            update.effective_chat.id,
            user_id
        )
        await update.message.reply_text("✅ Member unbanned.")

    except Exception:
        logger.exception("Unban error")
        await reply_error(update, "Couldn't unban that user. Check the ID and my permissions.")


async def mute(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not await is_group_admin(update, context):
        return

    target = await get_target(update, context)
    if not target:
        return

    minutes = 60

    if context.args and context.args[0].isdigit():
        minutes = max(1, min(int(context.args[0]), 10080))

    try:
        until = datetime.now(timezone.utc) + timedelta(minutes=minutes)

        await context.bot.restrict_chat_member(
            update.effective_chat.id,
            target.id,
            permissions=ChatPermissions(can_send_messages=False),
            until_date=until
        )

        await update.message.reply_text(
            f"🔇 {html.escape(target.first_name)} muted for {minutes} minutes."
        )

    except Exception:
        logger.exception("Mute error")
        await reply_error(update, "Couldn't mute that member. Check my permissions.")


async def unmute(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not await is_group_admin(update, context):
        return

    target = await get_target(update, context)
    if not target:
        return

    try:
        await context.bot.restrict_chat_member(
            update.effective_chat.id,
            target.id,
            permissions=ChatPermissions.all_permissions()
        )

        await update.message.reply_text(
            f"🔊 {html.escape(target.first_name)} has been unmuted."
        )

    except Exception:
        logger.exception("Unmute error")
        await reply_error(update, "Couldn't unmute that member. Check my permissions.")


async def warn(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not await is_group_admin(update, context):
        return

    target = await get_target(update, context)
    if not target:
        return

    try:
        count = add_warning(update.effective_chat.id, target.id)

        await update.message.reply_text(
            f"⚠️ {html.escape(target.first_name)} has received a warning.\n"
            f"Total warnings: {count}"
        )

    except Exception:
        logger.exception("Warning error")
        await reply_error(update, "Couldn't save the warning.")


async def promote(update: Update, context: ContextTypes.DEFAULT_TYPE):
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
        await update.message.reply_text(
            f"⬆️ {html.escape(target.first_name)} has been promoted."
        )

    except Exception:
        logger.exception("Promote error")
        await reply_error(update, "Couldn't promote that member. Check my admin permissions.")


async def demote(update: Update, context: ContextTypes.DEFAULT_TYPE):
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
        await update.message.reply_text(
            f"⬇️ {html.escape(target.first_name)} has been demoted."
        )

    except Exception:
        logger.exception("Demote error")
        await reply_error(update, "Couldn't demote that member. Check my admin permissions.")


async def admins(update: Update, context: ContextTypes.DEFAULT_TYPE):
    try:
        group_admins = await context.bot.get_chat_administrators(
            update.effective_chat.id
        )

        names = [
            "👑 " + html.escape(member.user.first_name)
            for member in group_admins
        ]

        await update.message.reply_text(
            "🛡 GROUP ADMINS 🛡\n\n" + "\n".join(names),
            parse_mode=ParseMode.HTML
        )

    except Exception:
        logger.exception("Admins command error")
        await reply_error(update, "Couldn't retrieve the admin list.")


async def tagall(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not await is_group_admin(update, context):
        return

    members = get_members(update.effective_chat.id)

    if not members:
        await reply_error(
            update,
            "I haven't recorded any members yet. Members need to send messages first."
        )
        return

    mentions = []

    for user_id, username, first_name in members:
        name = html.escape(first_name or username or "Member")
        mentions.append(
            f'<a href="tg://user?id={user_id}">{name}</a>'
        )

    await update.message.reply_text(
        "📢 GROUP ANNOUNCEMENT!\n\n" + " ".join(mentions),
        parse_mode=ParseMode.HTML
    )


# ==========================================
# UTILITIES
# ==========================================

async def get_id(update: Update, context: ContextTypes.DEFAULT_TYPE):
    user = update.effective_user
    chat = update.effective_chat

    text = f"👤 Your user ID: {user.id}\n💬 Chat ID: {chat.id}"

    if update.message.reply_to_message:
        target = update.message.reply_to_message.from_user
        text += f"\n🎯 Replied user's ID: {target.id}"

    await update.message.reply_text(text)


async def info(update: Update, context: ContextTypes.DEFAULT_TYPE):
    target = (
        update.message.reply_to_message.from_user
        if update.message.reply_to_message
        else update.effective_user
    )

    username = f"@{target.username}" if target.username else "No username"

    await update.message.reply_text(
        "👤 USER INFORMATION\n\n"
        f"Name: {target.first_name}\n"
        f"Username: {username}\n"
        f"User ID: {target.id}\n"
        f"Bot account: {'Yes' if target.is_bot else 'No'}"
    )


async def ping(update: Update, context: ContextTypes.DEFAULT_TYPE):
    start_time = time.monotonic()

    message = await update.message.reply_text("🏓 Pinging SPONGY...")

    latency = round((time.monotonic() - start_time) * 1000)

    await message.edit_text(
        f"🏓 SPONGY is online!\nResponse time: {latency} ms"
    )


async def owner(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if OWNER_ID and OWNER_ID.isdigit():
        await update.message.reply_text(
            f"👑 SPONGY OWNER\nTelegram ID: {OWNER_ID}"
        )
    else:
        await update.message.reply_text(
            "👑 SPONGY is managed by its creator."
        )


async def report(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not context.args:
        await reply_error(update, "Describe the issue after /report.")
        return

    if not OWNER_ID or not OWNER_ID.isdigit():
        await reply_error(
            update,
            "The owner hasn't configured the report inbox yet."
        )
        return

    user = update.effective_user
    report_text = " ".join(context.args)

    try:
        await context.bot.send_message(
            chat_id=int(OWNER_ID),
            text=(
                "📩 SPONGY REPORT\n\n"
                f"From: {user.first_name}\n"
                f"User ID: {user.id}\n\n"
                f"Report: {report_text}"
            )
        )

        await update.message.reply_text(
            "✅ Your report has been sent to the owner."
        )

    except Exception:
        logger.exception("Report error")
        await reply_error(update, "Couldn't send your report.")


# ==========================================
# ERROR HANDLING
# ==========================================

async def error_handler(update, context):
    logger.error(
        "An error occurred while processing an update:",
        exc_info=context.error
    )


# ==========================================
# START SPONGY
# ==========================================

def main():
    if not TOKEN:
        raise RuntimeError("TELEGRAM_BOT_TOKEN is missing!")

    init_database()

    app = Application.builder().token(TOKEN).build()

    # Record group members who interact with SPONGY.
    app.add_handler(
        MessageHandler(filters.ALL, track_activity),
        group=-1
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
        "promote": promote,
        "demote": demote,
        "admins": admins,
        "tagall": tagall,

        "id": get_id,
        "info": info,
        "ping": ping,
        "owner": owner,
        "report": report
    }

    for command, function in commands.items():
        app.add_handler(
            CommandHandler(command, function)
        )

    app.add_error_handler(error_handler)

    logger.info("SPONGY V2 is starting!")

    app.run_polling(
        allowed_updates=Update.ALL_TYPES
    )


if __name__ == "__main__":
    main()
