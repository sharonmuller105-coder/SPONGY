
import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState,
  jidNormalizedUser
} from "@whiskeysockets/baileys";

import pino from "pino";
import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";

const PORT = Number(process.env.PORT || 8080);
const API_KEY = process.env.SPONGY_PAIR_API_KEY || "";
const SESSION_DIR = process.env.SPONGY_SESSIONS_DIR || "./sessions";
const PREFIX = ".";
const VERSION = "6.0.0";

const sessions = new Map();
const settings = new Map();
const warnings = new Map();
const spamHistory = new Map();
const recentMessages = new Map();
const metadataCache = new Map();
const mutedMembers = new Map();

const logger = pino({ level: "silent" });

const jokes = [
  "Why did the computer go to the doctor? It had a virus! 😂",
  "Why do programmers prefer dark mode? Because light attracts bugs! 🐛",
  "Why was the smartphone wearing glasses? It lost its contacts! 🤣",
  "Why did the programmer quit? Because they didn't get arrays!",
  "I told my computer I needed a break. It froze! 😂",
  "Why do Java developers wear glasses? Because they don't C#! 😂"
];

const quotes = [
  "Great things take time. Keep building. 👑",
  "Your future needs your focus, not your fear.",
  "Discipline will take you where motivation cannot.",
  "Be so good they cannot ignore you.",
  "Small progress is still progress.",
  "Move in silence. Let the results make the noise."
];

const facts = [
  "Octopuses have three hearts.",
  "Honey can remain edible for an extremely long time when properly stored.",
  "A group of flamingos is called a flamboyance.",
  "Bananas are botanically classified as berries.",
  "The human brain contains billions of neurons."
];

const truths = [
  "What is one thing you wish people understood about you?",
  "What is your biggest fear?",
  "Have you ever pretended to be okay?",
  "Who was your first crush?",
  "What is one secret ambition you have?"
];

const dares = [
  "Send your funniest selfie! 😂",
  "Sing your favourite song for 20 seconds.",
  "Tell someone something nice.",
  "Use only emojis for your next five messages.",
  "Share an embarrassing but harmless story."
];

const answers = [
  "Definitely yes. 🔮",
  "No doubt about it.",
  "Maybe. Ask again later.",
  "The signs point to yes.",
  "Absolutely not. 😂",
  "I wouldn't count on it."
];

const reactions = {
  hug: { api: "hug", caption: "🫂 A big virtual hug!" },
  slap: { api: "slap", caption: "👋 A playful slap! 😂" },
  kiss: { api: "kiss", caption: "💋 Sending a kiss!" },
  pat: { api: "pat", caption: "🤚 A gentle head pat!" },
  cuddle: { api: "cuddle", caption: "🥰 Cuddle time!" },
  dance: { api: "dance", caption: "💃 SPONGY is dancing!" },
  cry: { api: "cry", caption: "😭 Someone needs a hug." },
  happy: { api: "happy", caption: "✨ Happiness overload!" },
  bite: { api: "bite", caption: "😈 A playful bite!" },
  wink: { api: "wink", caption: "😉 SPONGY winked at you!" },
  bonk: { api: "bonk", caption: "🔨 BONK! 😂" }
};

function pick(items) {
  return items[Math.floor(Math.random() * items.length)];
}

function normalizeJid(jid) {
  if (!jid) return "";
  try {
    return jidNormalizedUser(jid);
  } catch {
    return String(jid);
  }
}

function jidVariants(jid) {
  if (!jid) return [];
  const normalized = normalizeJid(jid);
  const number = String(jid).split("@")[0].split(":")[0];
  return [...new Set([String(jid), normalized, number])];
}

function sameJid(a, b) {
  if (!a || !b) return false;
  return jidVariants(a).some(x => jidVariants(b).includes(x));
}

function getSettings(phone) {
  if (!settings.has(phone)) {
    settings.set(phone, {
      antilink: false,
      antispam: false,
      welcome: false,
      welcomeText: "Welcome {name} to {group}! 👑",
      rules: "Respect everyone. No spam or unwanted links."
    });
  }
  return settings.get(phone);
}

async function saveSettings(phone) {
  const file = path.join(SESSION_DIR, phone, "spongy-settings.json");
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(getSettings(phone), null, 2));
}

async function loadSettings(phone) {
  try {
    const file = path.join(SESSION_DIR, phone, "spongy-settings.json");
    const data = JSON.parse(await fs.readFile(file, "utf8"));
    settings.set(phone, { ...getSettings(phone), ...data });
  } catch {
    getSettings(phone);
  }
}

function muteFile(phone) {
  return path.join(SESSION_DIR, phone, "spongy-mutes.json");
}

async function loadMutes(phone) {
  try {
    const data = JSON.parse(await fs.readFile(muteFile(phone), "utf8"));
    for (const [key, value] of Object.entries(data)) {
      mutedMembers.set(`${phone}:${key}`, value);
    }
  } catch {
    // A new session has no mute records yet.
  }
}

async function saveMutes(phone) {
  const records = {};

  for (const [key, value] of mutedMembers.entries()) {
    if (key.startsWith(`${phone}:`)) {
      records[key.slice(phone.length + 1)] = value;
    }
  }

  await fs.mkdir(path.dirname(muteFile(phone)), { recursive: true });
  await fs.writeFile(muteFile(phone), JSON.stringify(records, null, 2));
}

function sendJson(response, status, data) {
  response.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store"
  });
  response.end(JSON.stringify(data));
}

function isSelfChat(sock, jid) {
  return Boolean(
    sock.user &&
    [sock.user.id, sock.user.lid].some(id => sameJid(id, jid))
  );
}

function getSender(message, sock) {
  if (message.key.fromMe) return sock.user?.id || sock.user?.lid;
  return message.key.participant || message.key.remoteJid;
}

function unwrapMessage(message) {
  let content = message?.message;

  for (let i = 0; i < 5; i++) {
    const next =
      content?.ephemeralMessage?.message ||
      content?.viewOnceMessage?.message ||
      content?.viewOnceMessageV2?.message ||
      content?.documentWithCaptionMessage?.message;

    if (!next) break;
    content = next;
  }

  return content || {};
}

function getText(message) {
  const content = unwrapMessage(message);

  return (
    content.conversation ||
    content.extendedTextMessage?.text ||
    content.imageMessage?.caption ||
    content.videoMessage?.caption ||
    content.documentMessage?.caption ||
    content.buttonsResponseMessage?.selectedButtonId ||
    content.listResponseMessage?.singleSelectReply?.selectedRowId ||
    content.templateButtonReplyMessage?.selectedId ||
    ""
  );
}

function getContextInfo(message) {
  const content = unwrapMessage(message);

  return (
    content.extendedTextMessage?.contextInfo ||
    content.imageMessage?.contextInfo ||
    content.videoMessage?.contextInfo ||
    content.documentMessage?.contextInfo ||
    {}
  );
}

function getMentioned(message, args = []) {
  const context = getContextInfo(message);
  const mentioned = context.mentionedJid || [];

  if (mentioned.length) return [...new Set(mentioned)];
  if (context.participant) return [context.participant];

  return args
    .filter(value => /^\d{8,15}$/.test(value))
    .map(value => `${value}@s.whatsapp.net`);
}

async function getGroupMetadata(sock, jid, fresh = false) {
  const cached = metadataCache.get(jid);

  if (!fresh && cached && Date.now() - cached.time < 20000) {
    return cached.metadata;
  }

  const metadata = await sock.groupMetadata(jid);
  metadataCache.set(jid, { metadata, time: Date.now() });
  return metadata;
}

function findParticipant(metadata, jid) {
  if (!metadata || !jid) return null;

  return metadata.participants.find(participant =>
    [participant.id, participant.phoneNumber, participant.lid]
      .some(candidate => sameJid(candidate, jid))
  ) || null;
}

async function isGroupAdmin(sock, jid, sender, fresh = false) {
  try {
    const metadata = await getGroupMetadata(sock, jid, fresh);
    const participant = findParticipant(metadata, sender);

    return {
      admin: Boolean(
        participant?.admin === "admin" ||
        participant?.admin === "superadmin"
      ),
      metadata,
      participant
    };
  } catch {
    return { admin: false, metadata: null, participant: null };
  }
}

async function sendReply(sock, jid, message, text, extra = {}) {
  return sock.sendMessage(jid, { text, ...extra }, { quoted: message });
}

async function fetchJson(url) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(12000),
    headers: { "User-Agent": "SPONGY-WhatsApp-Bot/6.0" }
  });

  if (!response.ok) {
    throw new Error(`Service returned ${response.status}`);
  }

  return response.json();
}

async function sendImage(sock, jid, message, url, caption) {
  return sock.sendMessage(
    jid,
    { image: { url }, caption },
    { quoted: message }
  );
}

async function downloadMedia(url) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(15000),
    headers: { "User-Agent": "SPONGY-WhatsApp-Bot/6.0" }
  });

  if (!response.ok) throw new Error("Could not download reaction media.");

  const buffer = Buffer.from(await response.arrayBuffer());

  if (!buffer.length || buffer.length > 25 * 1024 * 1024) {
    throw new Error("Reaction media is empty or too large.");
  }

  return buffer;
}

function convertGifToMp4(gifBuffer) {
  return new Promise((resolve, reject) => {
    const ffmpeg = spawn("ffmpeg", [
      "-hide_banner",
      "-loglevel", "error",
      "-i", "pipe:0",
      "-an",
      "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2",
      "-c:v", "libx264",
      "-pix_fmt", "yuv420p",
      "-movflags", "frag_keyframe+empty_moov",
      "-f", "mp4",
      "pipe:1"
    ]);

    const output = [];
    let errorOutput = "";
    let finished = false;

    const timeout = setTimeout(() => {
      if (!finished) {
        ffmpeg.kill("SIGKILL");
        reject(new Error("GIF conversion timed out."));
      }
    }, 25000);

    ffmpeg.stdout.on("data", chunk => output.push(chunk));
    ffmpeg.stderr.on("data", chunk => {
      errorOutput += chunk.toString();
    });

    ffmpeg.on("error", error => {
      clearTimeout(timeout);
      finished = true;
      reject(error);
    });

    ffmpeg.on("close", code => {
      clearTimeout(timeout);
      finished = true;

      if (code !== 0 || !output.length) {
        reject(new Error(errorOutput || "GIF conversion failed."));
        return;
      }

      resolve(Buffer.concat(output));
    });

    ffmpeg.stdin.on("error", () => {});
    ffmpeg.stdin.end(gifBuffer);
  });
}

async function sendReaction(sock, jid, message, command, target) {
  const reaction = reactions[command];
  if (!reaction) throw new Error("Unknown reaction.");

  const data = await fetchJson(
    `https://api.waifu.pics/sfw/${reaction.api}`
  );

  if (!data.url) throw new Error("No reaction GIF was returned.");

  const gif = await downloadMedia(data.url);
  const mp4 = await convertGifToMp4(gif);

  let caption = `👑 *SPONGY V6*\n${reaction.caption}`;

  if (target?.length) {
    caption += `\n\nFor: @${target[0].split("@")[0]}`;
  }

  return sock.sendMessage(
    jid,
    {
      video: mp4,
      mimetype: "video/mp4",
      gifPlayback: true,
      caption,
      ...(target?.length ? { mentions: target } : {})
    },
    { quoted: message }
  );
}

function commandHelp() {
  return [
    "╭━━━━━━━━━━━━━━━━━━━━━━╮",
    "       👑 *SPONGY V6* 👑",
    "   Your WhatsApp companion",
    "╰━━━━━━━━━━━━━━━━━━━━━━╯",
    "",
    "🎮 *ENTERTAINMENT*",
    "`.joke` · `.meme` · `.quote`",
    "`.fact` · `.truth` · `.dare`",
    "`.8ball question` · `.ship`",
    "",
    "💞 *GIF REACTIONS*",
    "`.hug` · `.slap` · `.kiss`",
    "`.pat` · `.cuddle` · `.dance`",
    "`.cry` · `.happy` · `.bite`",
    "`.wink` · `.bonk`",
    "",
    "🌸 *ANIME & IMAGES*",
    "`.anime` · `.waifu`",
    "",
    "🛡️ *GROUP ADMIN*",
    "`.kick @user` · `.ban @user`",
    "`.promote @user` · `.demote @user`",
    "`.admins` · `.tagall` · `.del`",
    "`.warn @user` · `.resetwarns @user`",
    "",
    "🔇 *MUTE SYSTEM*",
    "`.mute @user`",
    "`.tempmute @user 10m`",
    "`.tempmute @user 1h`",
    "`.unmute @user` · `.muted`",
    "",
    "⚙️ *GROUP SETTINGS*",
    "`.antilink on/off` · `.antispam on/off`",
    "`.welcome on/off` · `.setwelcome message`",
    "`.rules` · `.setrules your rules`",
    "`.settings`",
    "",
    "👑 *SPONGY*",
    "`.start` · `.help` · `.menu`",
    "`.ping` · `.status` · `.about`",
    "`.owner` · `.id`",
    "",
    "💡 Reply to a member's message or mention them when using group actions.",
    "",
    "Created by 𝕷𝖔𝖗𝖉 𝕾𝖕𝖔𝖓𝖌𝖊𝕭𝖔𝖇"
  ].join("\n");
}

function parseDuration(value) {
  const match = String(value || "").match(/^(\d+)(s|m|h|d)$/i);
  if (!match) return null;

  const amount = Number(match[1]);
  const unit = match[2].toLowerCase();

  if (amount < 1) return null;

  const multiplier = {
    s: 1000,
    m: 60000,
    h: 3600000,
    d: 86400000
  }[unit];

  const duration = amount * multiplier;

  if (duration > 30 * 86400000) return null;

  return duration;
}

function muteKey(phone, group, member) {
  return `${phone}:${group}:${normalizeJid(member)}`;
}

async function connectWhatsApp(phone, requestCode = false) {
  const folder = path.join(SESSION_DIR, phone);

  await fs.mkdir(folder, { recursive: true });
  await loadSettings(phone);
  await loadMutes(phone);

  const { state, saveCreds } = await useMultiFileAuthState(folder);

  const sock = makeWASocket({
    auth: state,
    logger,
    markOnlineOnConnect: false,
    syncFullHistory: false,
    browser: ["SPONGY", "Chrome", VERSION]
  });

  sessions.set(phone, { sock, state });
  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", async update => {
    const { connection, lastDisconnect } = update;

    if (connection === "open") {
      console.log(`SPONGY V6 connected: ${phone}`);
    }

    if (connection === "close") {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      sessions.delete(phone);

      if (statusCode !== DisconnectReason.loggedOut) {
        console.log(`Reconnecting SPONGY: ${phone}`);

        setTimeout(() => {
          connectWhatsApp(phone).catch(error =>
            console.error("Reconnect error:", error.message)
          );
        }, 5000);
      } else {
        console.log(`WhatsApp logged out: ${phone}`);
      }
    }
  });

  sock.ev.on("group-participants.update", async update => {
    try {
      const config = getSettings(phone);
      if (!config.welcome || update.action !== "add") return;

      const metadata = await getGroupMetadata(sock, update.id, true);

      for (const participant of update.participants) {
        const number = participant.split("@")[0];

        const welcome = config.welcomeText
          .replaceAll("{name}", `@${number}`)
          .replaceAll("{group}", metadata.subject || "the group");

        await sock.sendMessage(update.id, {
          text: `╭━━━ 👑 *SPONGY V6* 👑 ━━━╮\n\n👋 ${welcome}\n\nWelcome to the family! 🌊\n╰━━━━━━━━━━━━━━━━━━━━━━╯`,
          mentions: [participant]
        });
      }
    } catch (error) {
      console.error("Welcome error:", error.message);
    }
  });

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify" && type !== "append") return;

    for (const message of messages) {
      try {
        if (!message.message) continue;

        const jid = message.key.remoteJid;
        if (!jid || jid === "status@broadcast") continue;

        const text = getText(message).trim();
        const selfChat = isSelfChat(sock, jid);
        const isGroup = jid.endsWith("@g.us");

        if (message.key.fromMe && !selfChat) {
          if (!isGroup || !text.startsWith(PREFIX)) continue;
        }

        if (message.key.fromMe && selfChat && !text.startsWith(PREFIX)) {
          continue;
        }

        const messageId = message.key.id;

        if (messageId && recentMessages.has(messageId)) continue;

        if (messageId) {
          recentMessages.set(messageId, Date.now());

          if (recentMessages.size > 1500) {
            const oldest = recentMessages.keys().next().value;
            recentMessages.delete(oldest);
          }
        }

        const sender = getSender(message, sock);
        const config = getSettings(phone);

        if (isGroup && !message.key.fromMe) {
          // Soft-mute: delete messages from muted members.
          const key = muteKey(phone, jid, sender);
          const mute = mutedMembers.get(key);

          if (mute) {
            if (mute.expiresAt && Date.now() >= mute.expiresAt) {
              mutedMembers.delete(key);
              await saveMutes(phone);
            } else {
              const { admin: senderAdmin } =
                await isGroupAdmin(sock, jid, sender);

              if (!senderAdmin) {
                const { admin: botAdmin } =
                  await isGroupAdmin(sock, jid, sock.user?.id);

                if (botAdmin) {
                  await sock.sendMessage(jid, { delete: message.key });
                }
                continue;
              }
            }
          }

          const hasLink =
            /(https?:\/\/|www\.|chat\.whatsapp\.com\/)/i.test(text);

          if (config.antilink && hasLink) {
            const { admin: senderAdmin } =
              await isGroupAdmin(sock, jid, sender);

            if (!senderAdmin) {
              const { admin: botAdmin } =
                await isGroupAdmin(sock, jid, sock.user?.id);

              if (botAdmin) {
                await sock.sendMessage(jid, { delete: message.key });
              }
              continue;
            }
          }

          if (config.antispam && text) {
            const key = `${jid}:${sender}`;
            const now = Date.now();
            const previous = spamHistory.get(key);

            if (
              previous &&
              now - previous.time < 5000 &&
              previous.text === text
            ) {
              const { admin: botAdmin } =
                await isGroupAdmin(sock, jid, sock.user?.id);

              if (botAdmin) {
                await sock.sendMessage(jid, { delete: message.key });
              }
              continue;
            }

            spamHistory.set(key, { text, time: now });
          }
        }

        if (!text.startsWith(PREFIX)) continue;

        const parts = text.slice(PREFIX.length).trim().split(/\s+/);
        const command = (parts.shift() || "").toLowerCase();
        const args = parts;

        if (!command) continue;

        let reply = null;
        let replyMentions = [];

        if (reactions[command]) {
          try {
            const targets = getMentioned(message, args);
            await sendReaction(sock, jid, message, command, targets);
          } catch (error) {
            console.error("Reaction error:", error.message);
            reply = "⚠️ I couldn't load that reaction right now. Please try again.";
          }
        }

        switch (command) {
          case "start":
          case "help":
          case "menu":
            reply = commandHelp();
            break;

          case "ping":
            reply = "🏓 *SPONGY PONG!*\nI'm online and ready. ⚡";
            break;

          case "joke":
            reply = `😂 ${pick(jokes)}`;
            break;

          case "meme": {
            try {
              const data = await fetchJson("https://meme-api.com/gimme");

              if (data.url) {
                await sendImage(
                  sock,
                  jid,
                  message,
                  data.url,
                  `😂 *${data.title || "SPONGY MEME"}*\n\nSource: ${data.subreddit || "Meme"}`
                );
              } else {
                reply = "Couldn't find a meme right now. Try again!";
              }
            } catch {
              reply = "Meme service is unavailable right now. Try again shortly.";
            }
            break;
          }

          case "quote":
            reply = `💭 *SPONGY QUOTE*\n\n${pick(quotes)}`;
            break;

          case "fact":
            reply = `🧠 *DID YOU KNOW?*\n\n${pick(facts)}`;
            break;

          case "truth":
            reply = `🎯 *TRUTH*\n\n${pick(truths)}`;
            break;

          case "dare":
            reply = `🔥 *DARE*\n\n${pick(dares)}`;
            break;

          case "8ball":
            reply = args.length
              ? `🔮 ${pick(answers)}`
              : "Ask me a question. Example: `.8ball Will I become successful?`";
            break;

          case "ship": {
            const targets = getMentioned(message, args);
            const percentage = Math.floor(Math.random() * 101);

            reply = targets.length
              ? `💞 *SPONGY LOVE METER*\n\n@${sender.split("@")[0]} + @${targets[0].split("@")[0]}\n\nCompatibility: *${percentage}%* ${percentage >= 75 ? "💕 Perfect match!" : percentage >= 40 ? "💗 There's potential!" : "😂 SPONGY needs to investigate!"}`
              : `💞 *SPONGY LOVE METER*\n\nCompatibility: *${percentage}%*`;
            replyMentions = targets.length ? [sender, ...targets] : [];
            break;
          }

          case "anime": {
            try {
              const data = await fetchJson("https://api.waifu.pics/sfw/neko");
              if (data.url) {
                await sendImage(sock, jid, message, data.url, "🍥 *SPONGY ANIME CORNER*");
              } else {
                reply = "No anime image found right now.";
              }
            } catch {
              reply = "Anime image service is unavailable. Try again shortly.";
            }
            break;
          }

          case "waifu": {
            try {
              const data = await fetchJson("https://api.waifu.pics/sfw/waifu");
              if (data.url) {
                await sendImage(sock, jid, message, data.url, "🌸 *WAIFU MODE ACTIVATED*");
              } else {
                reply = "No waifu image found right now.";
              }
            } catch {
              reply = "Waifu image service is unavailable. Try again shortly.";
            }
            break;
          }

          case "about":
            reply =
              "╭━━━━━━━━━━━━━━━━━━━━━━╮\n" +
              "       👑 *SPONGY V6* 👑\n" +
              "╰━━━━━━━━━━━━━━━━━━━━━━╯\n\n" +
              "Multipurpose WhatsApp bot\n" +
              "Entertainment • GIF reactions\n" +
              "Group moderation • Anime\n" +
              "Smart group tools\n\n" +
              "Created by 𝕷𝖔𝖗𝖉 𝕾𝖕𝖔𝖓𝖌𝖊𝕭𝖔𝖇";
            break;

          case "owner":
            reply = "👑 *SPONGY CREATOR*\n\n𝕷𝖔𝖗𝖉 𝕾𝖕𝖔𝖓𝖌𝖊𝕭𝖔𝖇";
            break;

          case "status":
            reply =
              `👑 *SPONGY STATUS*\n\n` +
              `Service: Online\n` +
              `Version: ${VERSION}\n` +
              `Uptime: ${Math.floor(process.uptime())} seconds\n` +
              `Active sessions: ${sessions.size}`;
            break;

          case "id":
            reply = `💳 *CHAT ID*\n${jid}\n\n*YOUR ID*\n${sender}`;
            break;
        }

        if (isGroup) {
          if (command === "settings") {
            reply = [
              "⚙️ *SPONGY GROUP SETTINGS*",
              `Anti-link: ${config.antilink ? "ON ✅" : "OFF ❌"}`,
              `Anti-spam: ${config.antispam ? "ON ✅" : "OFF ❌"}`,
              `Welcome: ${config.welcome ? "ON ✅" : "OFF ❌"}`,
              "",
              `Rules: ${config.rules}`
            ].join("\n");
          }

          if (["antilink", "antispam", "welcome"].includes(command)) {
            const { admin } = await isGroupAdmin(sock, jid, sender, true);

            if (!admin && !message.key.fromMe) {
              reply = "⛔ Only group admins can change these settings.";
            } else if (!["on", "off"].includes(args[0]?.toLowerCase())) {
              reply = `Usage: .${command} on/off`;
            } else {
              config[command] = args[0].toLowerCase() === "on";
              await saveSettings(phone);
              reply = `✅ *${command}* is now ${config[command] ? "ON" : "OFF"}.`;
            }
          }

          if (command === "setwelcome") {
            const { admin } = await isGroupAdmin(sock, jid, sender, true);

            if (!admin && !message.key.fromMe) {
              reply = "⛔ Only group admins can change the welcome message.";
            } else if (!args.length) {
              reply = "Usage: .setwelcome Welcome {name} to {group}";
            } else {
              config.welcomeText = args.join(" ");
              await saveSettings(phone);
              reply = "✅ Welcome message updated.";
            }
          }

          if (command === "rules") {
            reply = `📜 *GROUP RULES*\n\n${config.rules}`;
          }

          if (command === "setrules") {
            const { admin } = await isGroupAdmin(sock, jid, sender, true);

            if (!admin && !message.key.fromMe) {
              reply = "⛔ Only group admins can change the rules.";
            } else if (!args.length) {
              reply = "Usage: .setrules Write your group rules";
            } else {
              config.rules = args.join(" ");
              await saveSettings(phone);
              reply = "✅ Group rules updated.";
            }
          }

          if (command === "admins") {
            try {
              const metadata = await getGroupMetadata(sock, jid, true);
              const admins = metadata.participants.filter(p => p.admin);
              const mentions = admins.map(p => p.id);

              reply = `👑 *GROUP ADMINS*\n\n${
                admins.map(p => `• @${p.id.split("@")[0]}`).join("\n") ||
                "No admins found."
              }`;

              replyMentions = mentions;
            } catch {
              reply = "Couldn't retrieve the group admins.";
            }
          }

          if (command === "tagall") {
            const { admin } = await isGroupAdmin(sock, jid, sender, true);

            if (!admin && !message.key.fromMe) {
              reply = "⛔ Only group admins can use tagall.";
            } else {
              try {
                const metadata = await getGroupMetadata(sock, jid, true);
                const participants = metadata.participants.map(p => p.id);

                await sendReply(
                  sock,
                  jid,
                  message,
                  `📢 *ATTENTION EVERYONE!*\n\n${participants.map(p => `@${p.split("@")[0]}`).join(" ")}`,
                  { mentions: participants }
                );
              } catch {
                reply = "Couldn't tag the group members.";
              }
            }
          }

          if (["kick", "ban", "promote", "demote"].includes(command)) {
            const { admin } = await isGroupAdmin(sock, jid, sender, true);
            const { admin: botAdmin } =
              await isGroupAdmin(sock, jid, sock.user?.id, true);

            if (!admin && !message.key.fromMe) {
              reply = "⛔ Only group admins can use this command.";
            } else if (!botAdmin) {
              reply = "⚠️ SPONGY must be a group admin first.";
            } else {
              const targets = getMentioned(message, args);

              if (!targets.length) {
                reply = `Reply to a member or mention them.\nExample: .${command} @user`;
              } else {
                try {
                  const action = command === "kick" || command === "ban"
                    ? "remove"
                    : command;

                  await sock.groupParticipantsUpdate(jid, targets, action);

                  reply = command === "ban"
                    ? "✅ Member removed. WhatsApp group removal is not a permanent platform ban."
                    : `✅ *${command.toUpperCase()}* completed.`;
                } catch (error) {
                  reply = `⚠️ Couldn't complete ${command}: ${error.message}`;
                }
              }
            }
          }

          if (command === "del") {
            const { admin } = await isGroupAdmin(sock, jid, sender, true);
            const context = getContextInfo(message);

            if (!admin && !message.key.fromMe) {
              reply = "⛔ Only group admins can delete messages.";
            } else if (!context.stanzaId) {
              reply = "Reply to a message with .del to delete it.";
            } else {
              const quotedParticipant = context.participant || "";
              const ownMessage =
                sameJid(quotedParticipant, sock.user?.id) ||
                sameJid(quotedParticipant, sock.user?.lid);

              try {
                await sock.sendMessage(jid, {
                  delete: {
                    remoteJid: jid,
                    fromMe: ownMessage,
                    id: context.stanzaId,
                    participant: quotedParticipant || undefined
                  }
                });
              } catch {
                reply = "⚠️ I couldn't delete that message. Check my admin permissions.";
              }
            }
          }

          if (command === "warn") {
            const { admin } = await isGroupAdmin(sock, jid, sender, true);

            if (!admin && !message.key.fromMe) {
              reply = "⛔ Only group admins can issue warnings.";
            } else {
              const targets = getMentioned(message, args);

              if (!targets.length) {
                reply = "Mention a member or reply to their message.";
              } else {
                const key = `${jid}:${normalizeJid(targets[0])}`;
                const count = (warnings.get(key) || 0) + 1;
                warnings.set(key, count);

                replyMentions = targets;
                reply =
                  `⚠️ @${targets[0].split("@")[0]} has received a warning.\n` +
                  `Warnings: *${count}/3*` +
                  (count >= 3 ? "\n🚨 Warning limit reached. An admin should review this member." : "");
              }
            }
          }

          if (command === "resetwarns") {
            const { admin } = await isGroupAdmin(sock, jid, sender, true);

            if (!admin && !message.key.fromMe) {
              reply = "⛔ Only group admins can reset warnings.";
            } else {
              const targets = getMentioned(message, args);

              if (!targets.length) {
                reply = "Mention the member whose warnings should be reset.";
              } else {
                warnings.delete(`${jid}:${normalizeJid(targets[0])}`);
                reply = "✅ Warnings reset.";
              }
            }
          }

          if (["mute", "tempmute", "unmute", "muted"].includes(command)) {
            const { admin } = await isGroupAdmin(sock, jid, sender, true);
            const { admin: botAdmin } =
              await isGroupAdmin(sock, jid, sock.user?.id, true);

            if (!admin && !message.key.fromMe) {
              reply = "⛔ Only group admins can use mute commands.";
            } else if (!botAdmin) {
              reply = "⚠️ SPONGY must be a group admin to manage muted members.";
            } else if (command === "muted") {
              const now = Date.now();
              const entries = [];

              for (const [key, value] of mutedMembers.entries()) {
                if (!key.startsWith(`${phone}:${jid}:`)) continue;

                if (value.expiresAt && now >= value.expiresAt) {
                  mutedMembers.delete(key);
                  continue;
                }

                const member = key.split(":").slice(2).join(":");
                const expiry = value.expiresAt
                  ? `until ${new Date(value.expiresAt).toLocaleString()}`
                  : "indefinitely";

                entries.push(`• @${member.split("@")[0]} — ${expiry}`);
              }

              await saveMutes(phone);

              reply = entries.length
                ? `🔇 *MUTED MEMBERS*\n\n${entries.join("\n")}`
                : "There are no currently muted members.";
              replyMentions = entries.length
                ? entries.map(line => {
                    const number = line.match(/@([^ ]+)/)?.[1];
                    return number ? `${number}@s.whatsapp.net` : null;
                  }).filter(Boolean)
                : [];
            } else {
              const targets = getMentioned(message, args);

              if (!targets.length) {
                reply = `Mention a member or reply to their message.\nExample: .${command} @user`;
              } else {
                const target = targets[0];
                const targetInfo = await isGroupAdmin(sock, jid, target, true);

                if (targetInfo.admin) {
                  reply = "⚠️ I won't mute a group admin.";
                } else if (command === "unmute") {
                  mutedMembers.delete(muteKey(phone, jid, target));
                  await saveMutes(phone);
                  reply = `🔊 @${target.split("@")[0]} has been unmuted.`;
                  replyMentions = [target];
                } else {
                  let expiresAt = null;

                  if (command === "tempmute") {
                    const durationText = args.find(value => /^\d+[smhd]$/i.test(value));
                    const duration = parseDuration(durationText);

                    if (!duration) {
                      reply = "Use a valid duration, for example: .tempmute @user 10m, 1h or 1d. Maximum: 30 days.";
                    } else {
                      expiresAt = Date.now() + duration;
                    }
                  }

                  if (command === "mute" || expiresAt) {
                    mutedMembers.set(muteKey(phone, jid, target), {
                      expiresAt,
                      createdAt: Date.now()
                    });

                    await saveMutes(phone);

                    reply = command === "mute"
                      ? `🔇 @${target.split("@")[0]} has been muted until an admin uses .unmute.`
                      : `🔇 @${target.split("@")[0]} has been temporarily muted.`;

                    replyMentions = [target];
                  }
                }
              }
            }
          }
        }

        if (reply) {
          await sendReply(
            sock,
            jid,
            message,
            `👑 *SPONGY V6*\n\n${reply}`,
            replyMentions.length ? { mentions: replyMentions } : {}
          );
        }

      } catch (error) {
        console.error("Message handling error:", error.message);
      }
    }
  });

  if (requestCode && !state.creds.registered) {
    return await sock.requestPairingCode(phone);
  }

  return null;
}

async function startSavedSessions() {
  await fs.mkdir(SESSION_DIR, { recursive: true });

  const folders = await fs.readdir(SESSION_DIR, { withFileTypes: true });

  for (const folder of folders) {
    if (!folder.isDirectory() || !/^\d{8,15}$/.test(folder.name)) {
      continue;
    }

    try {
      const authPath = path.join(SESSION_DIR, folder.name, "creds.json");
      await fs.access(authPath);

      const auth = JSON.parse(await fs.readFile(authPath, "utf8"));

      if (auth.registered) {
        await connectWhatsApp(folder.name);
      }
    } catch (error) {
      console.error("Session restore error:", error.message);
    }
  }
}

const server = http.createServer(async (request, response) => {
  response.setHeader("Access-Control-Allow-Origin", "*");
  response.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  response.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");

  if (request.method === "OPTIONS") {
    response.writeHead(204);
    return response.end();
  }

  const pathname = new URL(request.url, "http://localhost").pathname;

  if (request.method === "GET" && pathname === "/") {
    return sendJson(response, 200, {
      name: "SPONGY",
      service: "WhatsApp Bot",
      status: "online",
      version: VERSION,
      message: "Welcome to SPONGY V6! 👑",
      endpoints: {
        homepage: "/",
        health: "/health",
        pairing: "POST /pair"
      }
    });
  }

  if (request.method === "GET" && pathname === "/health") {
    return sendJson(response, 200, {
      status: "online",
      service: "SPONGY WhatsApp",
      version: VERSION,
      uptime: Math.floor(process.uptime()),
      activeSessions: sessions.size
    });
  }

  if (request.method === "POST" && pathname === "/pair") {
    if (!API_KEY) {
      return sendJson(response, 503, {
        error: "Pairing API key has not been configured."
      });
    }

    if (request.headers.authorization !== `Bearer ${API_KEY}`) {
      return sendJson(response, 401, { error: "Unauthorized" });
    }

    try {
      let body = "";

      for await (const chunk of request) {
        body += chunk;

        if (body.length > 4096) {
          return sendJson(response, 413, { error: "Request too large" });
        }
      }

      const data = JSON.parse(body || "{}");
      const phone = String(data.phone || "").replace(/\D/g, "");

      if (!/^\d{8,15}$/.test(phone)) {
        return sendJson(response, 400, {
          error: "Enter a valid phone number with country code."
        });
      }

      if (sessions.has(phone)) {
        return sendJson(response, 409, {
          error: "This number already has an active session."
        });
      }

      const code = await connectWhatsApp(phone, true);

      return sendJson(response, 200, {
        success: true,
        phone,
        pairingCode: code,
        instructions:
          "Open WhatsApp > Linked Devices > Link a Device > Link with phone number instead."
      });

    } catch (error) {
      console.error("Pairing error:", error.message);

      return sendJson(response, 500, {
        error: "Could not generate pairing code."
      });
    }
  }

  return sendJson(response, 404, { error: "Not found" });
});

server.listen(PORT, "0.0.0.0", async () => {
  console.log(`SPONGY WhatsApp V${VERSION} listening on port ${PORT}`);

  try {
    await startSavedSessions();
  } catch (error) {
    console.error("Session restoration error:", error.message);
  }
});
