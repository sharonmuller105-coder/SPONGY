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
const OWNER_ID = process.env.SPONGY_OWNER_ID || "";
const SESSION_DIR = process.env.SPONGY_SESSIONS_DIR || "./sessions";
const PREFIX = ".";
const VERSION = "6.2.0";
const BANNER_URL = "https://raw.githubusercontent.com/Sharonmuller105-coder/SPONGY/main/IMG_5978.jpeg";
let bannerBuffer = null;

const sessions = new Map();
const databases = new Map();
const recentMessages = new Map();
const spamHistory = new Map();
const floodHistory = new Map();
const raidHistory = new Map();
const gameSessions = new Map();
const metadataCache = new Map();
const endpointCache = { categories: null, time: 0 };

const logger = pino({ level: "silent" });

let maintenanceMode = false;

const jokes = [
  "Why did the computer go to the doctor? It had a virus! ð",
  "Why do programmers prefer dark mode? Because light attracts bugs! ð",
  "Why was the smartphone wearing glasses? It lost its contacts! ð¤£",
  "Why did the programmer quit? Because they didn't get arrays!",
  "I told my computer I needed a break. It froze! ð",
  "Why do Java developers wear glasses? Because they don't C#! ð"
];

const quotes = [
  "Great things take time. Keep building. ð",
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
  "Send your funniest selfie! ð",
  "Sing your favourite song for 20 seconds.",
  "Tell someone something nice.",
  "Use only emojis for your next five messages.",
  "Share an embarrassing but harmless story."
];

const answers = [
  "Definitely yes. ð®",
  "No doubt about it.",
  "Maybe. Ask again later.",
  "The signs point to yes.",
  "Absolutely not. ð",
  "I wouldn't count on it."
];

const riddles = [
  { q: "What has keys but cannot open locks?", a: "piano" },
  { q: "What gets wetter as it dries?", a: "towel" },
  { q: "What has a neck but no head?", a: "bottle" },
  { q: "What has hands but cannot clap?", a: "clock" },
  { q: "What has many teeth but cannot bite?", a: "comb" }
];

const quizzes = [
  { q: "What is the capital of France?", a: "paris" },
  { q: "How many sides does a hexagon have?", a: "6" },
  { q: "Which planet is known as the Red Planet?", a: "mars" },
  { q: "What is 12 Ã 8?", a: "96" },
  { q: "Which ocean is the largest?", a: "pacific" }
];

const reactions = {
  hug: { category: "hug", caption: "ð« A big virtual hug!" },
  slap: { category: "slap", caption: "ð A playful slap! ð" },
  kiss: { category: "kiss", caption: "ð Sending a kiss!" },
  pat: { category: "pat", caption: "ð¤ A gentle head pat!" },
  cuddle: { category: "cuddle", caption: "ð¥° Cuddle time!" },
  dance: { category: "dance", caption: "ð SPONGY is dancing!" },
  cry: { category: "cry", caption: "ð­ Someone needs a hug." },
  happy: { category: "happy", caption: "â¨ Happiness overload!" },
  bite: { category: "bite", caption: "ð A playful bite!" },
  wink: { category: "wink", caption: "ð SPONGY winked at you!" },
  bonk: { category: "bonk", caption: "ð¨ BONK! ð" }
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

function isOwner(sender) {
  if (!OWNER_ID) return false;
  const owner = OWNER_ID.includes("@")
    ? OWNER_ID
    : `${OWNER_ID.replace(/\D/g, "")}@s.whatsapp.net`;
  return sameJid(sender, owner);
}

function defaultGroup() {
  return {
    antilink: false,
    antispam: false,
    welcome: false,
    antibug: false,
    antinumberbug: false,
    antiflood: false,
    antiraid: false,
    antidemote: false,
    welcomeText: "Welcome {name} to {group}! ð",
    rules: "Respect everyone. No spam or unwanted links.",
    warnings: {},
    mutes: {},
    xp: {},
    daily: {},
    protectedAdmins: {},
    raidLock: false
  };
}

function getDB(phone) {
  if (!databases.has(phone)) {
    databases.set(phone, {
      groups: {},
      blocked: [],
      lastSaved: 0
    });
  }
  return databases.get(phone);
}

function getGroupData(phone, jid) {
  const db = getDB(phone);
  if (!db.groups[jid]) db.groups[jid] = defaultGroup();

  const defaults = defaultGroup();
  db.groups[jid] = { ...defaults, ...db.groups[jid] };

  for (const key of [
    "warnings", "mutes", "xp", "daily", "protectedAdmins"
  ]) {
    if (!db.groups[jid][key]) db.groups[jid][key] = {};
  }

  return db.groups[jid];
}

function dbFile(phone) {
  return path.join(SESSION_DIR, phone, "spongy-data.json");
}

async function saveDB(phone) {
  const file = dbFile(phone);
  const db = getDB(phone);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(db, null, 2));
  db.lastSaved = Date.now();
}

async function loadDB(phone) {
  try {
    const data = JSON.parse(await fs.readFile(dbFile(phone), "utf8"));
    databases.set(phone, {
      groups: data.groups || {},
      blocked: data.blocked || [],
      lastSaved: Date.now()
    });
  } catch {
    getDB(phone);
  }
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

async function sendReply(sock, jid, message, text, extra = {}) {
  return sock.sendMessage(jid, { text, ...extra }, { quoted: message });
}

async function fetchJson(url, timeout = 12000) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(timeout),
    headers: {
      "User-Agent": "SPONGY-WhatsApp-Bot/6.2",
      Accept: "application/json"
    }
  });

  if (!response.ok) {
    throw new Error(`Service returned ${response.status}`);
  }

  return response.json();
}

async function downloadMedia(url) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(20000),
    headers: { "User-Agent": "SPONGY-WhatsApp-Bot/6.2" }
  });

  if (!response.ok) throw new Error("Could not download media.");

  const buffer = Buffer.from(await response.arrayBuffer());

  if (!buffer.length || buffer.length > 25 * 1024 * 1024) {
    throw new Error("Media is empty or too large.");
  }

  return buffer;
}

async function sendImage(sock, jid, message, url, caption) {
  const buffer = await downloadMedia(url);

  return sock.sendMessage(
    jid,
    { image: buffer, caption },
    { quoted: message }
  );
}

async function getBannerBuffer() {
  if (bannerBuffer) return bannerBuffer;
  try {
    bannerBuffer = await downloadMedia(BANNER_URL);
    return bannerBuffer;
  } catch (error) {
    console.error("SPONGY banner error:", error.message);
    return null;
  }
}

async function sendBanner(sock, jid, message, caption, mentions = []) {
  const image = await getBannerBuffer();
  if (!image) {
    return sendReply(sock, jid, message, caption,
      mentions.length ? { mentions } : {});
  }
  return sock.sendMessage(jid, {
    image,
    caption,
    ...(mentions.length ? { mentions } : {})
  }, message ? { quoted: message } : {});
}

async function searchMusic(query) {
  const buildUrl = country =>
    `https://itunes.apple.com/search?term=${encodeURIComponent(query)}&media=music&entity=song&limit=10&country=${country}`;

  let data = await fetchJson(buildUrl("ng"), 12000);
  if (!Array.isArray(data.results) || data.results.length === 0) {
    data = await fetchJson(buildUrl("us"), 12000);
  }

  const tracks = (data.results || []).filter(track =>
    track.wrapperType === "track" &&
    track.kind === "song" &&
    track.trackName &&
    track.artistName &&
    track.trackViewUrl
  );

  if (!tracks.length) {
    throw new Error("No matching song was found in the music catalogue.");
  }
  return tracks[0];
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
        finished = true;
        ffmpeg.kill("SIGKILL");
        reject(new Error("GIF conversion timed out."));
      }
    }, 25000);

    ffmpeg.stdout.on("data", chunk => output.push(chunk));
    ffmpeg.stderr.on("data", chunk => {
      errorOutput += chunk.toString();
    });

    ffmpeg.on("error", error => {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      reject(error);
    });

    ffmpeg.on("close", code => {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);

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

async function getNekosCategories() {
  if (
    endpointCache.categories &&
    Date.now() - endpointCache.time < 3600000
  ) {
    return endpointCache.categories;
  }

  const data = await fetchJson("https://nekos.best/api/v2/endpoints");
  endpointCache.categories = data;
  endpointCache.time = Date.now();

  return data;
}

async function getNekosMedia(category) {
  const categories = await getNekosCategories();

  if (!Object.hasOwn(categories, category)) {
    throw new Error(`The GIF category ${category} is unavailable.`);
  }

  const data = await fetchJson(
    `https://nekos.best/api/v2/${encodeURIComponent(category)}`
  );

  const item = data.results?.[0];

  if (!item?.url) throw new Error("No media was returned.");

  return item;
}

async function sendReaction(sock, jid, message, command, targets) {
  const reaction = reactions[command];
  if (!reaction) throw new Error("Unknown reaction.");

  const item = await getNekosMedia(reaction.category);
  const gif = await downloadMedia(item.url);
  const mp4 = await convertGifToMp4(gif);

  let caption = `ð *SPONGY V6.2*\n${reaction.caption}`;

  if (targets.length) {
    caption += `\n\nFor: @${targets[0].split("@")[0]}`;
  }

  return sock.sendMessage(
    jid,
    {
      video: mp4,
      mimetype: "video/mp4",
      gifPlayback: true,
      caption,
      ...(targets.length ? { mentions: targets } : {})
    },
    { quoted: message }
  );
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

async function requireAdmin(sock, jid, sender, message) {
  if (message.key.fromMe || isOwner(sender)) return true;
  return (await isGroupAdmin(sock, jid, sender, true)).admin;
}

async function requireBotAdmin(sock, jid) {
  return (await isGroupAdmin(sock, jid, sock.user?.id, true)).admin;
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

  return duration <= 30 * 86400000 ? duration : null;
}

function muteKey(member) {
  return normalizeJid(member);
}

function isSuspiciousMessage(message, text, config) {
  if (!config.antibug && !config.antinumberbug) return false;

  if (config.antibug) {
    if (text.length > 8000) return true;

    const controlChars = (text.match(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g) || []).length;
    if (controlChars > 10) return true;

    if (/(.)\1{500,}/u.test(text)) return true;
  }

  if (config.antinumberbug) {
    const digits = (text.match(/\d/g) || []).length;
    if (digits > 1000) return true;

    if (/\d{300,}/.test(text)) return true;
  }

  return false;
}

function getLevel(xp) {
  return Math.floor(Math.sqrt(Math.max(0, xp) / 100)) + 1;
}

function addXP(group, member, amount = 5) {
  const key = normalizeJid(member);
  group.xp[key] = (group.xp[key] || 0) + amount;
  return group.xp[key];
}

function commandHelp() {
  return [
    "â­âââââââââââââââââââââââ®",
    "       ð *SPONGY V6.2* ð",
    "   Your WhatsApp companion",
    "â°âââââââââââââââââââââââ¯",
    "",
    "ðµ *MUSIC*",
    "`.play song title artiste name`",
    "Search a song and get official listening links.",
    "",
    "ð® *ENTERTAINMENT*",
    "`.joke` Â· `.meme` Â· `.quote`",
    "`.fact` Â· `.truth` Â· `.dare`",
    "`.8ball question` Â· `.ship`",
    "`.quiz` Â· `.riddle` Â· `.guessnumber`",
    "",
    "ð *GIF REACTIONS*",
    "`.hug` Â· `.slap` Â· `.kiss`",
    "`.pat` Â· `.cuddle` Â· `.dance`",
    "`.cry` Â· `.happy` Â· `.bite`",
    "`.wink` Â· `.bonk`",
    "",
    "ð¸ *ANIME & IMAGES*",
    "`.anime` Â· `.waifu`",
    "",
    "ð¡ï¸ *GROUP ADMIN*",
    "`.kick` Â· `.ban` Â· `.promote` Â· `.demote`",
    "`.admins` Â· `.tagall` Â· `.tagadmins`",
    "`.del` Â· `.warn` Â· `.warnlist`",
    "`.resetwarns` Â· `.clearwarns`",
    "`.groupmute` Â· `.groupunmute`",
    "`.groupid` Â· `.groupinfo`",
    "`.setname` Â· `.setdesc` Â· `.poll`",
    "",
    "ð *MUTE SYSTEM*",
    "`.mute` Â· `.tempmute` Â· `.unmute` Â· `.muted`",
    "",
    "ð *GROUP SECURITY*",
    "`.antilink on/off` Â· `.antispam on/off`",
    "`.antibug on/off` Â· `.antinumberbug on/off`",
    "`.antiflood on/off` Â· `.antiraid on/off`",
    "`.antidemote on/off/status`",
    "`.welcome on/off` Â· `.setwelcome`",
    "`.rules` Â· `.setrules` Â· `.settings`",
    "",
    "ð *LEVELS & REWARDS*",
    "`.rank` Â· `.top` Â· `.daily`",
    "",
    "ð *SPONGY*",
    "`.start` Â· `.help` Â· `.menu`",
    "`.ping` Â· `.status` Â· `.about`",
    "`.owner` Â· `.id` Â· `.system`",
    "`.maintenance on/off`",
    "",
    "Created by ð·ððð ð¾ðððððð­ðð"
  ].join("\n");
}

async function connectWhatsApp(phone, requestCode = false) {
  const folder = path.join(SESSION_DIR, phone);

  await fs.mkdir(folder, { recursive: true });
  await loadDB(phone);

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
      console.log(`SPONGY V${VERSION} connected: ${phone}`);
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
      metadataCache.delete(update.id);

      const group = getGroupData(phone, update.id);

      if (update.action === "promote") {
        for (const participant of update.participants) {
          group.protectedAdmins[normalizeJid(participant)] = Date.now();
        }
        await saveDB(phone);
      }

      if (update.action === "demote" && group.antidemote) {
        for (const participant of update.participants) {
          const key = normalizeJid(participant);
          const promotedAt = group.protectedAdmins[key];

          if (!promotedAt) continue;

          const protectedFor = 14 * 86400000;

          if (Date.now() - promotedAt <= protectedFor) {
            if (await requireBotAdmin(sock, update.id)) {
              try {
                await sock.groupParticipantsUpdate(
                  update.id,
                  [participant],
                  "promote"
                );

                await sock.sendMessage(update.id, {
                  text: `ð¡ï¸ @${participant.split("@")[0]} is protected by SPONGY's 14-day admin protection.`,
                  mentions: [participant]
                });
              } catch (error) {
                console.error("Anti-demote restore error:", error.message);
              }
            }
          } else {
            delete group.protectedAdmins[key];
          }
        }

        await saveDB(phone);
      }

      if (update.action === "add") {
        const recent = raidHistory.get(update.id) || [];
        const now = Date.now();
        const joins = [
          ...recent.filter(time => now - time < 10000),
          ...update.participants.map(() => now)
        ];

        raidHistory.set(update.id, joins);

        if (group.antiraid && joins.length >= 5) {
          if (await requireBotAdmin(sock, update.id)) {
            try {
              await sock.groupSettingUpdate(update.id, "announcement");
              group.raidLock = true;
              await saveDB(phone);

              await sock.sendMessage(update.id, {
                text: "ð¨ *SPONGY ANTI-RAID*\n\nA sudden wave of joins was detected. The group has temporarily been restricted to admins. An admin can use `.groupunmute` to reopen it."
              });
            } catch (error) {
              console.error("Anti-raid error:", error.message);
            }
          }
        }

        if (group.welcome) {
          const metadata = await getGroupMetadata(sock, update.id, true);

          for (const participant of update.participants) {
            const number = participant.split("@")[0];

            const welcome = group.welcomeText
              .replaceAll("{name}", `@${number}`)
              .replaceAll("{group}", metadata.subject || "the group");

            await sendBanner(
              sock,
              update.id,
              null,
              `â­âââ ð *SPONGY V6.2* ð ââââ®\n\nð ${welcome}\n\nWelcome to the family! ð\nâ°âââââââââââââââââââââââ¯`,
              [participant]
            );
          }
        }
      }
    } catch (error) {
      console.error("Participant update error:", error.message);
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

          if (recentMessages.size > 2000) {
            const oldest = recentMessages.keys().next().value;
            recentMessages.delete(oldest);
          }
        }

        const sender = getSender(message, sock);
        const group = isGroup ? getGroupData(phone, jid) : null;
        const db = getDB(phone);

        if (db.blocked.includes(normalizeJid(sender))) continue;

        if (maintenanceMode && !isOwner(sender)) {
          if (text.startsWith(PREFIX)) {
            await sendReply(
              sock, jid, message,
              "ð§ SPONGY is currently in maintenance mode. Please try again later."
            );
          }
          continue;
        }

        if (isGroup && !message.key.fromMe) {
          if (isSuspiciousMessage(message, text, group)) {
            if (await requireBotAdmin(sock, jid)) {
              await sock.sendMessage(jid, { delete: message.key });
            }

            await sendReply(
              sock, jid, message,
              "ð¡ï¸ SPONGY detected a suspicious message format. Please avoid sending unusually large or malformed text."
            );
            continue;
          }

          if (group.antiflood) {
            const key = `${jid}:${normalizeJid(sender)}`;
            const now = Date.now();
            const history = (floodHistory.get(key) || [])
              .filter(time => now - time < 5000);

            history.push(now);
            floodHistory.set(key, history);

            if (history.length >= 6) {
              if (await requireBotAdmin(sock, jid)) {
                await sock.sendMessage(jid, { delete: message.key });
              }
              continue;
            }
          }

          if (group.antispam && text) {
            const key = `${jid}:${normalizeJid(sender)}`;
            const now = Date.now();
            const previous = spamHistory.get(key);

            if (
              previous &&
              now - previous.time < 5000 &&
              previous.text === text
            ) {
              if (await requireBotAdmin(sock, jid)) {
                await sock.sendMessage(jid, { delete: message.key });
              }
              continue;
            }

            spamHistory.set(key, { text, time: now });
          }

          const hasLink =
            /(https?:\/\/|www\.|chat\.whatsapp\.com\/)/i.test(text);

          if (group.antilink && hasLink) {
            const { admin } = await isGroupAdmin(sock, jid, sender);

            if (!admin) {
              if (await requireBotAdmin(sock, jid)) {
                await sock.sendMessage(jid, { delete: message.key });
              }
              continue;
            }
          }

          // Individual soft mute.
          const memberKey = muteKey(sender);
          const mute = group.mutes[memberKey];

          if (mute) {
            if (mute.expiresAt && Date.now() >= mute.expiresAt) {
              delete group.mutes[memberKey];
              await saveDB(phone);
            } else {
              const { admin } = await isGroupAdmin(sock, jid, sender);

              if (!admin) {
                if (await requireBotAdmin(sock, jid)) {
                  await sock.sendMessage(jid, { delete: message.key });
                }
                continue;
              }
            }
          }

          // Award XP for normal group participation.
          if (text && !text.startsWith(PREFIX)) {
            const key = normalizeJid(sender);
            const now = Date.now();
            const last = group.lastXP?.[key] || 0;

            if (now - last > 60000) {
              addXP(group, sender, 5);
              group.lastXP ||= {};
              group.lastXP[key] = now;
              await saveDB(phone);
            }
          }
        }

        if (!text.startsWith(PREFIX)) {
          // Answer simple active games.
          if (isGroup && group) {
            const game = gameSessions.get(jid);

            if (game && game.expiresAt > Date.now()) {
              const answer = text.toLowerCase().trim();

              if (game.type === "guessnumber") {
                const guess = Number(answer);

                if (guess === game.answer) {
                  gameSessions.delete(jid);
                  await sendReply(
                    sock, jid, message,
                    `ð Correct! @${sender.split("@")[0]} guessed the number and won 20 points!`,
                    { mentions: [sender] }
                  );
                  addXP(group, sender, 20);
                  await saveDB(phone);
                }
              } else if (answer === game.answer) {
                gameSessions.delete(jid);
                await sendReply(
                  sock, jid, message,
                  `ð Correct answer, @${sender.split("@")[0]}!`,
                  { mentions: [sender] }
                );
                addXP(group, sender, 15);
                await saveDB(phone);
              }
            }
          }

          continue;
        }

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
            reply = "â ï¸ I couldn't load that reaction right now. The GIF provider may be temporarily unavailable.";
          }
        }

        switch (command) {
          case "start":
          case "help":
          case "menu":
            reply = commandHelp();
            break;

          case "ping":
            reply = "ð *SPONGY PONG!*\nI'm online and ready. â¡";
            break;

          case "play": {
            const query = args.join(" ").trim();

            if (!query) {
              reply = "ðµ Usage: .play song title artiste name\nExample: .play Essence Wizkid";
              break;
            }

            try {
              const track = await searchMusic(query);
              const youtubeMusicUrl =
                `https://music.youtube.com/search?q=${encodeURIComponent(
                  `${track.trackName} ${track.artistName}`
                )}`;

              reply =
                `ðµ *SPONGY MUSIC SEARCH*\n\n` +
                `ð¶ *Song:* ${track.trackName}\n` +
                `ð¤ *Artist:* ${track.artistName}\n` +
                `ð¿ *Album:* ${track.collectionName || "Unknown"}\n\n` +
                `â¶ï¸ *Listen on Apple Music/iTunes:*\n${track.trackViewUrl}\n\n` +
                `â¶ï¸ *Find it on YouTube Music:*\n${youtubeMusicUrl}\n\n` +
                `_Choose a link to open the song in your music app._`;
            } catch (error) {
              console.error("Music search error:", error.message);
              reply = "â ï¸ I couldn't find that song right now. Check the spelling and try again.";
            }
            break;
          }

          case "joke":
            reply = `ð ${pick(jokes)}`;
            break;

          case "meme": {
            try {
              const data = await fetchJson("https://meme-api.com/gimme");
              if (data.url) {
                await sendImage(
                  sock, jid, message, data.url,
                  `ð *${data.title || "SPONGY MEME"}*\n\nSource: ${data.subreddit || "Meme"}`
                );
              } else {
                reply = "Couldn't find a meme right now.";
              }
            } catch {
              reply = "Meme service is unavailable right now.";
            }
            break;
          }

          case "quote":
            reply = `ð­ *SPONGY QUOTE*\n\n${pick(quotes)}`;
            break;

          case "fact":
            reply = `ð§  *DID YOU KNOW?*\n\n${pick(facts)}`;
            break;

          case "truth":
            reply = `ð¯ *TRUTH*\n\n${pick(truths)}`;
            break;

          case "dare":
            reply = `ð¥ *DARE*\n\n${pick(dares)}`;
            break;

          case "8ball":
            reply = args.length
              ? `ð® ${pick(answers)}`
              : "Ask me a question. Example: `.8ball Will I become successful?`";
            break;

          case "ship": {
            const targets = getMentioned(message, args);
            const percentage = Math.floor(Math.random() * 101);

            reply = targets.length
              ? `ð *SPONGY LOVE METER*\n\n@${sender.split("@")[0]} + @${targets[0].split("@")[0]}\n\nCompatibility: *${percentage}%* ${percentage >= 75 ? "ð Perfect match!" : percentage >= 40 ? "ð There's potential!" : "ð SPONGY needs to investigate!"}`
              : `ð *SPONGY LOVE METER*\n\nCompatibility: *${percentage}%*`;

            replyMentions = targets.length ? [sender, ...targets] : [];
            break;
          }

          case "anime":
          case "waifu": {
            try {
              const category = command === "anime" ? "neko" : "waifu";
              const item = await getNekosMedia(category);

              await sendImage(
                sock, jid, message, item.url,
                command === "anime"
                  ? "ð¥ *SPONGY ANIME CORNER*"
                  : "ð¸ *WAIFU MODE ACTIVATED*"
              );
            } catch (error) {
              console.error("Image provider error:", error.message);
              reply = "Anime image service is unavailable right now.";
            }
            break;
          }

          case "quiz": {
            if (!isGroup) {
              reply = "Use `.quiz` in a group to start a group quiz.";
              break;
            }

            const quiz = pick(quizzes);
            gameSessions.set(jid, {
              type: "quiz",
              answer: quiz.a,
              expiresAt: Date.now() + 120000
            });

            reply = `ð§  *SPONGY QUIZ*\n\n${quiz.q}\n\nYou have 2 minutes to answer!`;
            break;
          }

          case "riddle": {
            if (!isGroup) {
              reply = "Use `.riddle` in a group.";
              break;
            }

            const riddle = pick(riddles);
            gameSessions.set(jid, {
              type: "riddle",
              answer: riddle.a,
              expiresAt: Date.now() + 120000
            });

            reply = `ð§© *SPONGY RIDDLE*\n\n${riddle.q}\n\nYou have 2 minutes!`;
            break;
          }

          case "guessnumber": {
            if (!isGroup) {
              reply = "Use `.guessnumber` in a group.";
              break;
            }

            const answer = Math.floor(Math.random() * 20) + 1;

            gameSessions.set(jid, {
              type: "guessnumber",
              answer,
              expiresAt: Date.now() + 120000
            });

            reply = "ð² *GUESS THE NUMBER*\n\nI'm thinking of a number between 1 and 20. First correct answer wins!";
            break;
          }

          case "rank": {
            if (!isGroup) {
              reply = "Use `.rank` in a group.";
              break;
            }

            const target = getMentioned(message, args)[0] || sender;
            const xp = group.xp[normalizeJid(target)] || 0;
            const level = getLevel(xp);

            reply = `ð *SPONGY MEMBER RANK*\n\nMember: @${target.split("@")[0]}\nXP: *${xp}*\nLevel: *${level}*`;
            replyMentions = [target];
            break;
          }

          case "top": {
            if (!isGroup) {
              reply = "Use `.top` in a group.";
              break;
            }

            const ranking = Object.entries(group.xp)
              .sort((a, b) => b[1] - a[1])
              .slice(0, 10);

            reply = ranking.length
              ? "ð *SPONGY TOP MEMBERS*\n\n" +
                ranking.map(([member, xp], index) =>
                  `${index + 1}. @${member.split("@")[0]} â ${xp} XP (Level ${getLevel(xp)})`
                ).join("\n")
              : "Nobody has earned XP yet. Start chatting!";

            replyMentions = ranking.map(([member]) => member);
            break;
          }

          case "daily": {
            if (!isGroup) {
              reply = "Use `.daily` in a group.";
              break;
            }

            const key = normalizeJid(sender);
            const today = new Date().toISOString().slice(0, 10);

            if (group.daily[key] === today) {
              reply = "â³ You've already claimed today's reward. Come back tomorrow!";
            } else {
              group.daily[key] = today;
              const reward = 25 + Math.floor(Math.random() * 26);
              addXP(group, sender, reward);
              await saveDB(phone);

              reply = `ð Daily reward claimed!\n\nYou received *${reward} XP*.`;
            }
            break;
          }

          case "about":
            reply =
              "â­âââââââââââââââââââââââ®\n" +
              "       ð *SPONGY V6.2* ð\n" +
              "â°âââââââââââââââââââââââ¯\n\n" +
              "Multipurpose WhatsApp bot\n" +
              "Entertainment â¢ GIF reactions\n" +
              "Group security â¢ Moderation\n" +
              "XP â¢ Games â¢ Group tools\n\n" +
              "Created by ð·ððð ð¾ðððððð­ðð";
            break;

          case "owner":
            reply = "ð *SPONGY CREATOR*\n\nð·ððð ð¾ðððððð­ðð";
            break;

          case "status":
            reply =
              `ð *SPONGY STATUS*\n\n` +
              `Service: Online\n` +
              `Version: ${VERSION}\n` +
              `Uptime: ${Math.floor(process.uptime())} seconds\n` +
              `Active sessions: ${sessions.size}`;
            break;

          case "system":
            if (!isOwner(sender)) {
              reply = "â Owner only.";
            } else {
              reply =
                `âï¸ *SPONGY SYSTEM*\n\n` +
                `Version: ${VERSION}\n` +
                `Node: ${process.version}\n` +
                `Uptime: ${Math.floor(process.uptime())} seconds\n` +
                `Sessions: ${sessions.size}\n` +
                `Memory: ${Math.round(process.memoryUsage().rss / 1024 / 1024)} MB\n` +
                `Maintenance: ${maintenanceMode ? "ON" : "OFF"}`;
            }
            break;

          case "maintenance":
            if (!isOwner(sender)) {
              reply = "â Owner only.";
            } else if (!["on", "off"].includes(args[0]?.toLowerCase())) {
              reply = "Usage: .maintenance on/off";
            } else {
              maintenanceMode = args[0].toLowerCase() === "on";
              reply = `ð§ Maintenance mode is now ${maintenanceMode ? "ON" : "OFF"}.`;
            }
            break;

          case "id":
            reply = `ð³ *CHAT ID*\n${jid}\n\n*YOUR ID*\n${sender}`;
            break;
        }

        if (isGroup) {
          if (command === "settings") {
            reply = [
              "âï¸ *SPONGY GROUP SETTINGS*",
              `Anti-link: ${group.antilink ? "ON â" : "OFF â"}`,
              `Anti-spam: ${group.antispam ? "ON â" : "OFF â"}`,
              `Anti-bug: ${group.antibug ? "ON â" : "OFF â"}`,
              `Anti-number-bug: ${group.antinumberbug ? "ON â" : "OFF â"}`,
              `Anti-flood: ${group.antiflood ? "ON â" : "OFF â"}`,
              `Anti-raid: ${group.antiraid ? "ON â" : "OFF â"}`,
              `Anti-demote: ${group.antidemote ? "ON â" : "OFF â"}`,
              `Welcome: ${group.welcome ? "ON â" : "OFF â"}`,
              "",
              `Rules: ${group.rules}`
            ].join("\n");
          }

          const toggles = [
            "antilink", "antispam", "welcome", "antibug",
            "antinumberbug", "antiflood", "antiraid"
          ];

          if (toggles.includes(command)) {
            if (!(await requireAdmin(sock, jid, sender, message))) {
              reply = "â Only group admins can change these settings.";
            } else if (!["on", "off"].includes(args[0]?.toLowerCase())) {
              reply = `Usage: .${command} on/off`;
            } else {
              group[command] = args[0].toLowerCase() === "on";
              await saveDB(phone);
              reply = `â *${command}* is now ${group[command] ? "ON" : "OFF"}.`;
            }
          }

          if (command === "antidemote") {
            if (!(await requireAdmin(sock, jid, sender, message))) {
              reply = "â Only group admins can change anti-demote.";
            } else if (args[0]?.toLowerCase() === "status") {
              reply = `ð¡ï¸ Anti-demote: *${group.antidemote ? "ON" : "OFF"}*\nProtection period: 14 days after promotion.`;
            } else if (!["on", "off"].includes(args[0]?.toLowerCase())) {
              reply = "Usage: .antidemote on/off/status";
            } else {
              group.antidemote = args[0].toLowerCase() === "on";
              await saveDB(phone);
              reply = `ð¡ï¸ Anti-demote is now ${group.antidemote ? "ON" : "OFF"}.`;
            }
          }

          if (command === "setwelcome") {
            if (!(await requireAdmin(sock, jid, sender, message))) {
              reply = "â Only group admins can change the welcome message.";
            } else if (!args.length) {
              reply = "Usage: .setwelcome Welcome {name} to {group}";
            } else {
              group.welcomeText = args.join(" ");
              await saveDB(phone);
              reply = "â Welcome message updated.";
            }
          }

          if (command === "rules") {
            reply = `ð *GROUP RULES*\n\n${group.rules}`;
          }

          if (command === "setrules") {
            if (!(await requireAdmin(sock, jid, sender, message))) {
              reply = "â Only group admins can change the rules.";
            } else if (!args.length) {
              reply = "Usage: .setrules Write your group rules";
            } else {
              group.rules = args.join(" ");
              await saveDB(phone);
              reply = "â Group rules updated.";
            }
          }

          if (command === "groupid") {
            reply = `ð *GROUP ID*\n\n${jid}`;
          }

          if (command === "groupinfo") {
            try {
              const metadata = await getGroupMetadata(sock, jid, true);
              const admins = metadata.participants.filter(p => p.admin).length;

              reply =
                `ð *GROUP INFORMATION*\n\n` +
                `Name: ${metadata.subject || "Unknown"}\n` +
                `Members: ${metadata.participants.length}\n` +
                `Admins: ${admins}\n` +
                `Group ID: ${jid}\n` +
                `Description: ${metadata.desc || "No description"}`;
            } catch {
              reply = "Couldn't retrieve group information.";
            }
          }

          if (command === "setname") {
            if (!(await requireAdmin(sock, jid, sender, message))) {
              reply = "â Only group admins can change the group name.";
            } else if (!args.length) {
              reply = "Usage: .setname New group name";
            } else if (!(await requireBotAdmin(sock, jid))) {
              reply = "SPONGY must be a group admin.";
            } else {
              try {
                await sock.groupUpdateSubject(jid, args.join(" "));
                metadataCache.delete(jid);
                reply = "â Group name updated.";
              } catch {
                reply = "Couldn't update the group name.";
              }
            }
          }

          if (command === "setdesc") {
            if (!(await requireAdmin(sock, jid, sender, message))) {
              reply = "â Only group admins can change the description.";
            } else if (!args.length) {
              reply = "Usage: .setdesc New group description";
            } else if (!(await requireBotAdmin(sock, jid))) {
              reply = "SPONGY must be a group admin.";
            } else {
              try {
                await sock.groupUpdateDescription(jid, args.join(" "));
                metadataCache.delete(jid);
                reply = "â Group description updated.";
              } catch {
                reply = "Couldn't update the group description.";
              }
            }
          }

          if (command === "poll") {
            const sections = text.slice(PREFIX.length + command.length).split("|").map(s => s.trim()).filter(Boolean);

            if (sections.length < 3) {
              reply = "Usage: .poll Question | Option 1 | Option 2";
            } else if (!(await requireAdmin(sock, jid, sender, message))) {
              reply = "â Only group admins can create polls.";
            } else {
              try {
                await sock.sendMessage(jid, {
                  poll: {
                    name: sections[0],
                    values: sections.slice(1, 13),
                    selectableCount: 1
                  }
                }, { quoted: message });
              } catch (error) {
                reply = `Couldn't create the poll: ${error.message}`;
              }
            }
          }

          if (command === "groupmute" || command === "groupunmute") {
            if (!(await requireAdmin(sock, jid, sender, message))) {
              reply = "â Only group admins can change group messaging permissions.";
            } else if (!(await requireBotAdmin(sock, jid))) {
              reply = "SPONGY must be a group admin.";
            } else {
              try {
                const mode = command === "groupmute" ? "announcement" : "not_announcement";
                await sock.groupSettingUpdate(jid, mode);

                group.raidLock = command === "groupmute";
                await saveDB(phone);

                reply = command === "groupmute"
                  ? "ð Group muted. Only admins can send messages."
                  : "ð Group unmuted. Everyone can send messages.";
              } catch (error) {
                reply = `Couldn't change group permissions: ${error.message}`;
              }
            }
          }

          if (command === "admins" || command === "tagadmins") {
            try {
              const metadata = await getGroupMetadata(sock, jid, true);
              const admins = metadata.participants.filter(p => p.admin);
              const mentions = admins.map(p => p.id);

              reply = admins.length
                ? `ð *GROUP ADMINS*\n\n${admins.map(p => `â¢ @${p.id.split("@")[0]}`).join("\n")}`
                : "No admins found.";

              replyMentions = mentions;
            } catch {
              reply = "Couldn't retrieve the group admins.";
            }
          }

          if (command === "tagall") {
            if (!(await requireAdmin(sock, jid, sender, message))) {
              reply = "â Only group admins can use tagall.";
            } else {
              try {
                const metadata = await getGroupMetadata(sock, jid, true);
                const participants = metadata.participants.map(p => p.id);

                await sendReply(
                  sock, jid, message,
                  `ð¢ *ATTENTION EVERYONE!*\n\n${participants.map(p => `@${p.split("@")[0]}`).join(" ")}`,
                  { mentions: participants }
                );
              } catch {
                reply = "Couldn't tag the group members.";
              }
            }
          }

          if (["kick", "ban", "promote", "demote"].includes(command)) {
            if (!(await requireAdmin(sock, jid, sender, message))) {
              reply = "â Only group admins can use this command.";
            } else if (!(await requireBotAdmin(sock, jid))) {
              reply = "â ï¸ SPONGY must be a group admin first.";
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

                  if (command === "promote") {
                    for (const target of targets) {
                      group.protectedAdmins[normalizeJid(target)] = Date.now();
                    }
                    await saveDB(phone);
                  }

                  reply = command === "ban"
                    ? "â Member removed. WhatsApp group removal is not a permanent platform ban."
                    : `â *${command.toUpperCase()}* completed.`;
                } catch (error) {
                  reply = `â ï¸ Couldn't complete ${command}: ${error.message}`;
                }
              }
            }
          }

          if (command === "del") {
            if (!(await requireAdmin(sock, jid, sender, message))) {
              reply = "â Only group admins can delete messages.";
            } else {
              const context = getContextInfo(message);

              if (!context.stanzaId) {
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
                  reply = "â ï¸ I couldn't delete that message. Check my admin permissions.";
                }
              }
            }
          }

          if (command === "warn" || command === "resetwarns" || command === "clearwarns") {
            if (!(await requireAdmin(sock, jid, sender, message))) {
              reply = "â Only group admins can manage warnings.";
            } else {
              const targets = getMentioned(message, args);

              if (!targets.length) {
                reply = "Mention a member or reply to their message.";
              } else {
                const key = normalizeJid(targets[0]);

                if (command === "warn") {
                  group.warnings[key] = (group.warnings[key] || 0) + 1;
                  const count = group.warnings[key];

                  if (count >= 3) {
                    group.mutes[key] = {
                      expiresAt: Date.now() + 60 * 60 * 1000,
                      createdAt: Date.now(),
                      reason: "3 group warnings"
                    };
                    reply = `ð @${targets[0].split("@")[0]} has received warning *${count}/3* and is now soft-muted for *60 minutes*.`;
                  } else {
                    reply = `â ï¸ @${targets[0].split("@")[0]} has received a warning.\nWarnings: *${count}/3*`;
                  }
                  replyMentions = targets;
                } else {
                  delete group.warnings[key];
                  reply = "â Warnings cleared.";
                }

                await saveDB(phone);
              }
            }
          }

          if (command === "warnlist") {
            const entries = Object.entries(group.warnings);

            reply = entries.length
              ? "â ï¸ *GROUP WARNING LIST*\n\n" +
                entries.map(([member, count]) => `@${member.split("@")[0]} â ${count} warning(s)`).join("\n")
              : "There are no recorded warnings.";

            replyMentions = entries.map(([member]) => member);
          }

          if (["mute", "tempmute", "unmute", "muted"].includes(command)) {
            if (!(await requireAdmin(sock, jid, sender, message))) {
              reply = "â Only group admins can use mute commands.";
            } else if (!(await requireBotAdmin(sock, jid))) {
              reply = "â ï¸ SPONGY must be a group admin to manage muted members.";
            } else if (command === "muted") {
              const now = Date.now();
              const entries = [];

              for (const [member, value] of Object.entries(group.mutes)) {
                if (value.expiresAt && now >= value.expiresAt) {
                  delete group.mutes[member];
                  continue;
                }

                const expiry = value.expiresAt
                  ? `until ${new Date(value.expiresAt).toLocaleString()}`
                  : "indefinitely";

                entries.push(`â¢ @${member.split("@")[0]} â ${expiry}`);
              }

              await saveDB(phone);

              reply = entries.length
                ? `ð *MUTED MEMBERS*\n\n${entries.join("\n")}`
                : "There are no currently muted members.";

              replyMentions = Object.keys(group.mutes);
            } else {
              const targets = getMentioned(message, args);

              if (!targets.length) {
                reply = `Mention a member or reply to their message.\nExample: .${command} @user`;
              } else {
                const target = targets[0];
                const targetInfo = await isGroupAdmin(sock, jid, target, true);

                if (targetInfo.admin) {
                  reply = "â ï¸ I won't mute a group admin.";
                } else if (command === "unmute") {
                  delete group.mutes[muteKey(target)];
                  await saveDB(phone);
                  reply = `ð @${target.split("@")[0]} has been unmuted.`;
                  replyMentions = [target];
                } else {
                  let expiresAt = null;

                  if (command === "tempmute") {
                    const durationText = args.find(value => /^\d+[smhd]$/i.test(value));
                    const duration = parseDuration(durationText);

                    if (!duration) {
                      reply = "Use .tempmute @user 10m, 1h or 1d. Maximum: 30 days.";
                    } else {
                      expiresAt = Date.now() + duration;
                    }
                  }

                  if (command === "mute" || expiresAt) {
                    group.mutes[muteKey(target)] = {
                      expiresAt,
                      createdAt: Date.now()
                    };

                    await saveDB(phone);

                    reply = command === "mute"
                      ? `ð @${target.split("@")[0]} has been muted until an admin uses .unmute.`
                      : `ð @${target.split("@")[0]} has been temporarily muted.`;

                    replyMentions = [target];
                  }
                }
              }
            }
          }
        }

        if (reply) {
          const finalReply = `ð *SPONGY V6.2*\n\n${reply}`;
          if (["start", "help", "menu", "about"].includes(command)) {
            await sendBanner(sock, jid, message, finalReply, replyMentions);
          } else {
            await sendReply(
              sock,
              jid,
              message,
              finalReply,
              replyMentions.length ? { mentions: replyMentions } : {}
            );
          }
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
      message: "Welcome to SPONGY V6.2! ð",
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
      activeSessions: sessions.size,
      maintenance: maintenanceMode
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
