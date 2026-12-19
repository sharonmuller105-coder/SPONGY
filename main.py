
import os
import logging
import requests

from telegram import Update
from telegram.ext import (
    Application,
    CommandHandler,
    ContextTypes
)

logging.basicConfig(level=logging.INFO)

TOKEN = os.getenv("TELEGRAM_BOT_TOKEN")


async def start(update: Update, context: ContextTypes.DEFAULT_TYPE):
    await update.message.reply_text(
        "🔥 Welcome to SPONGY!\n\n"
        "Your multipurpose group bot is online.\n"
        "Type /help to see my commands."
    )


async def help_command(update: Update, context: ContextTypes.DEFAULT_TYPE):
    await update.message.reply_text(
        "🤖 SPONGY COMMAND CENTRE\n\n"
        "/start - Start SPONGY\n"
        "/help - Show commands\n"
        "/about - About SPONGY\n"
        "/status - Check bot status\n"
        "/dog - Random dog picture 🐶\n"
        "/cat - Random cat picture 🐱\n"
        "/meme - Random meme 😂"
    )


async def about(update: Update, context: ContextTypes.DEFAULT_TYPE):
    await update.message.reply_text(
        "SPONGY is a multipurpose entertainment "
        "and group management bot! 🔥"
    )


async def status(update: Update, context: ContextTypes.DEFAULT_TYPE):
    await update.message.reply_text(
        "✅ SPONGY is running normally!"
    )


async def dog(update: Update, context: ContextTypes.DEFAULT_TYPE):
    try:
        response = requests.get(
            "https://dog.ceo/api/breeds/image/random",
            timeout=15
        )
        response.raise_for_status()
        image_url = response.json()["message"]

        await update.message.reply_photo(
            photo=image_url,
            caption="🐶 Here's your random dog picture!"
        )
    except Exception:
        logging.exception("Dog image error")
        await update.message.reply_text(
            "Couldn't fetch a dog picture. Try again!"
        )


async def cat(update: Update, context: ContextTypes.DEFAULT_TYPE):
    try:
        response = requests.get(
            "https://api.thecatapi.com/v1/images/search",
            timeout=15
        )
        response.raise_for_status()
        image_url = response.json()[0]["url"]

        await update.message.reply_photo(
            photo=image_url,
            caption="🐱 Here's your random cat picture!"
        )
    except Exception:
        logging.exception("Cat image error")
        await update.message.reply_text(
            "Couldn't fetch a cat picture. Try again!"
        )


async def meme(update: Update, context: ContextTypes.DEFAULT_TYPE):
    try:
        response = requests.get(
            "https://meme-api.com/gimme",
            timeout=15
        )
        response.raise_for_status()

        data = response.json()

        if data.get("nsfw") or data.get("spoiler"):
            await update.message.reply_text(
                "Couldn't find a suitable meme. Try again!"
            )
            return

        image_url = data["url"]

        await update.message.reply_photo(
            photo=image_url,
            caption="😂 SPONGY MEME DELIVERY!"
        )

    except Exception:
        logging.exception("Meme error")
        await update.message.reply_text(
            "Couldn't fetch a meme. Try again!"
        )


def main():
    if not TOKEN:
        raise RuntimeError("TELEGRAM_BOT_TOKEN is missing!")

    app = Application.builder().token(TOKEN).build()

    app.add_handler(CommandHandler("start", start))
    app.add_handler(CommandHandler("help", help_command))
    app.add_handler(CommandHandler("about", about))
    app.add_handler(CommandHandler("status", status))
    app.add_handler(CommandHandler("dog", dog))
    app.add_handler(CommandHandler("cat", cat))
    app.add_handler(CommandHandler("meme", meme))

    print("🔥 SPONGY IS ONLINE!")

    app.run_polling()


if __name__ == "__main__":
    main()
