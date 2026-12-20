
import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState,
  jidNormalizedUser
} from "@whiskeysockets/baileys";

import pino from "pino";
import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";

const PORT = Number(process.env.PORT || 8080);
const API_KEY = process.env.SPONGY_PAIR_API_KEY || "";
const SESSION_DIR = process.env.SPONGY_SESSIONS_DIR || "./sessions";

const sessions = new Map();
const settings = new Map();
const warnings = new Map();
const recentMessages = new Map();

const logger = pino({ level: "silent" });

const jokes = [
  "Why did the computer go to the doctor? It had a virus! 😂",
  "Why do programmers prefer dark mode? Because light attracts bugs! 🐛",
  "Why was the smartphone wearing glasses? It lost its contacts! 🤣",
  "Why did the programmer quit? Because they didn't get arrays!",
  "I told my computer I needed a break. It froze! 😂"
];

const quotes = [
  "Great things take time. Keep building. 👑",
  "Your future needs your focus, not your fear.",
  "Discipline will take you where motivation cannot.",
  "Be so good they cannot ignore you.",
  "Small progress is still progress."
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

function pick(items) {
  return items[Math.floor(Math.random() * items.length)];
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
  await fs.mkdir(SESSION_DIR, { recursive: true });

  const file = path.join(
    SESSION_DIR,
    phone,
    "spongy-settings.json"
  );

  await fs.mkdir(path.dirname(file), { recursive: true });

  await fs.writeFile(
    file,
    JSON.stringify(getSettings(phone), null, 2)
  );
}

async function loadSettings(phone) {
  try {
    const file = path.join(
      SESSION_DIR,
      phone,
      "spongy-settings.json"
    );

    const data = JSON.parse(
      await fs.readFile(file, "utf8")
    );

    settings.set(phone, {
      ...getSettings(phone),
      ...data
    });
  } catch {
    getSettings(phone);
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
  if (!sock.user?.id || !jid) return false;

  const ownIds = [
    sock.user.id,
    sock.user.lid
  ].filter(Boolean);

  return ownIds.some(
    id => jidNormalizedUser(id) === jidNormalizedUser(jid)
  );
}

function getSender(message, sock) {
  if (message.key.fromMe) return sock.user?.id;

  return message.key.participant || message.key.remoteJid;
}

function getText(message) {
  let content = message.message;

  while (
    content?.ephemeralMessage ||
    content?.viewOnceMessage ||
    content?.viewOnceMessageV2
  ) {
    content =
      content.ephemeralMessage?.message ||
      content.viewOnceMessage?.message ||
      content.viewOnceMessageV2?.message;
  }

  return (
    content?.conversation ||
    content?.extendedTextMessage?.text ||
    content?.imageMessage?.caption ||
    content?.videoMessage?.caption ||
    ""
  );
}

async function isGroupAdmin(sock, jid, sender) {
  try {
    const metadata = await sock.groupMetadata(jid);

    const participant = metadata.participants.find(
      p => jidNormalizedUser(p.id) === jidNormalizedUser(sender)
    );

    return {
      admin: Boolean(
        participant?.admin === "admin" ||
        participant?.admin === "superadmin"
      ),
      metadata
    };
  } catch {
    return { admin: false, metadata: null };
  }
}

function getMentioned(message, args) {
  const mentions =
    message.message?.extendedTextMessage?.contextInfo?.mentionedJid || [];

  if (mentions.length) return mentions;

  return args
    .filter(x => /^\d{8,15}$/.test(x))
    .map(x => `${x}@s.whatsapp.net`);
}

async function connectWhatsApp(phone, requestCode = false) {
  const folder = path.join(SESSION_DIR, phone);

  await fs.mkdir(folder, { recursive: true });
  await loadSettings(phone);

  const { state, saveCreds } =
    await useMultiFileAuthState(folder);

  const sock = makeWASocket({
    auth: state,
    logger,
    markOnlineOnConnect: false,
    syncFullHistory: false,
    browser: ["SPONGY", "Chrome", "4.0.0"]
  });

  sessions.set(phone, { sock, state });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", async update => {
    const { connection, lastDisconnect } = update;

    if (connection === "open") {
      console.log(`SPONGY connected: ${phone}`);
    }

    if (connection === "close") {
      const statusCode =
        lastDisconnect?.error?.output?.statusCode;

      sessions.delete(phone);

      if (statusCode !== DisconnectReason.loggedOut) {
        console.log(`Reconnecting SPONGY: ${phone}`);

        setTimeout(() => {
          connectWhatsApp(phone).catch(console.error);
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

      const metadata = await sock.groupMetadata(update.id);

      for (const participant of update.participants) {
        const name = participant.split("@")[0];

        const welcome = config.welcomeText
          .replaceAll("{name}", `@${name}`)
          .replaceAll("{group}", metadata.subject || "the group");

        await sock.sendMessage(update.id, {
          text: welcome,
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

        const selfChat = isSelfChat(sock, jid);

        // Only process own messages in Message yourself.
        if (message.key.fromMe && !selfChat) continue;

        const messageId = message.key.id;

        if (messageId && recentMessages.has(messageId)) continue;

        if (messageId) {
          recentMessages.set(messageId, Date.now());

          if (recentMessages.size > 1000) {
            const oldest = recentMessages.keys().next().value;
            recentMessages.delete(oldest);
          }
        }

        const text = getText(message);
        const config = getSettings(phone);
        const isGroup = jid.endsWith("@g.us");
        const sender = getSender(message, sock);

        // Automatic group moderation.
        if (isGroup && !message.key.fromMe) {
          const { admin: senderAdmin } =
            await isGroupAdmin(sock, jid, sender);

          const { admin: botAdmin } =
            await isGroupAdmin(sock, jid, sock.user.id);

          const hasLink =
            /(https?:\/\/|www\.|chat\.whatsapp\.com\/)/i.test(text);

          if (
            config.antilink &&
            hasLink &&
            !senderAdmin
          ) {
            if (botAdmin) {
              await sock.sendMessage(jid, {
                delete: message.key
              });
            }

            continue;
          }

          if (config.antispam && text.trim()) {
            const key = `${jid}:${sender}`;
            const now = Date.now();
            const previous = warnings.get(key);

            if (
              previous &&
              now - previous.time < 5000 &&
              previous.text === text
            ) {
              if (botAdmin) {
                await sock.sendMessage(jid, {
                  delete: message.key
                });
              }

              continue;
            }

            warnings.set(key, {
              text,
              time: now
            });
          }
        }

        if (!text.trim()) continue;

        const parts = text.trim().split(/\s+/);
        const command = parts[0].toLowerCase();
        const args = parts.slice(1);

        let reply = null;

        // Entertainment commands.
        switch (command) {
          case "/start":
          case "/help":
            reply = [
              "👑 *SPONGY V4*",
              "",
              "🎮 ENTERTAINMENT",
              "/joke",
              "/meme",
              "/quote",
              "/fact",
              "/truth",
              "/dare",
              "/8ball question",
              "/ship @user @user",
              "/hug @user",
              "/slap @user",
              "/anime",
              "/waifu",
              "",
              "🛡️ GROUP ADMIN",
              "/kick @user",
              "/ban @user",
              "/promote @user",
              "/demote @user",
              "/admins",
              "/tagall",
              "/del",
              "/warn @user",
              "/resetwarns @user",
              "/rules",
              "/setrules text",
              "",
              "⚙️ AUTOMODERATION",
              "/antilink on/off",
              "/antispam on/off",
              "/welcome on/off",
              "/setwelcome text",
              "/settings",
              "",
              "👑 SPONGY",
              "/ping",
              "/status",
              "/about",
              "/id",
              "/owner",
              "",
              "Created by 𝕷𝖔𝖗𝖉 𝕾𝖕𝖔𝖓𝖌𝖊𝕭𝖔𝖇."
            ].join("\n");
            break;

          case "/ping":
            reply = "🏓 SPONGY is online and responding!";
            break;

          case "/joke":
            reply = pick(jokes);
            break;

          case "/meme":
            reply = pick([
              "When the Wi-Fi disconnects: My whole life flashes before my eyes. 😂",
              "Me: I'll sleep early. Also me at 3 AM: One more video. 🤣",
              "Programmer: It works on my phone. Don't touch anything! 😂"
            ]);
            break;

          case "/quote":
            reply = `💭 ${pick(quotes)}`;
            break;

          case "/fact":
            reply = `🧠 Did you know? ${pick(facts)}`;
            break;

          case "/truth":
            reply = `🎯 TRUTH:\n${pick(truths)}`;
            break;

          case "/dare":
            reply = `🔥 DARE:\n${pick(dares)}`;
            break;

          case "/8ball":
            reply = args.length
              ? pick([
                  "Definitely yes. 🔮",
                  "No doubt about it.",
                  "Maybe. Ask again later.",
                  "The signs point to yes.",
                  "Absolutely not. 😂",
                  "I wouldn't count on it."
                ])
              : "Ask me a question after /8ball.";
            break;

          case "/hug":
            reply = "🫂 Sending a big virtual hug!";
            break;

          case "/slap":
            reply = "👋 SPONGY delivered a playful slap! 😂";
            break;

          case "/ship":
            reply = `💞 SPONGY says this ship has ${Math.floor(Math.random() * 101)}% compatibility!`;
            break;

          case "/anime":
            reply = pick([
              "Believe in yourself. That's your ninja way! 🍥",
              "A true warrior never gives up!",
              "Your next chapter can be your greatest one."
            ]);
            break;

          case "/waifu":
            reply = "🌸 SPONGY says: Waifu mode activated! 💖";
            break;

          case "/about":
            reply =
              "👑 SPONGY is a multipurpose WhatsApp bot.\n" +
              "Created by 𝕷𝖔𝖗𝖉 𝕾𝖕𝖔𝖓𝖌𝖊𝕭𝖔𝖇.\n" +
              "Version 4.0.0 🔥";
            break;

          case "/owner":
            reply = "👑 𝕷𝖔𝖗𝖉 𝕾𝖕𝖔𝖓𝖌𝖊𝕭𝖔𝖇";
            break;

          case "/status":
            reply =
              `👑 SPONGY STATUS\n\n` +
              `Service: Online\n` +
              `Version: 4.0.0\n` +
              `Uptime: ${Math.floor(process.uptime())} seconds\n` +
              `Active sessions: ${sessions.size}`;
            break;

          case "/id":
            reply = `Chat ID:\n${jid}\n\nYour ID:\n${sender}`;
            break;
        }

        // Group settings.
        if (isGroup) {
          if (command === "/settings") {
            reply = [
              "⚙️ SPONGY GROUP SETTINGS",
              `Anti-link: ${config.antilink ? "ON" : "OFF"}`,
              `Anti-spam: ${config.antispam ? "ON" : "OFF"}`,
              `Welcome: ${config.welcome ? "ON" : "OFF"}`,
              `Rules: ${config.rules}`
            ].join("\n");
          }

          if (
            ["/antilink", "/antispam", "/welcome"].includes(command)
          ) {
            const { admin } =
              await isGroupAdmin(sock, jid, sender);

            if (!admin && !message.key.fromMe) {
              reply = "⛔ Only group admins can change these settings.";
            } else {
              const enabled = args[0]?.toLowerCase() === "on";

              if (!["on", "off"].includes(args[0]?.toLowerCase())) {
                reply = `Usage: ${command} on/off`;
              } else {
                const setting = command.slice(1);
                config[setting] = enabled;
                await saveSettings(phone);

                reply = `${command} is now ${enabled ? "ON" : "OFF"} ✅`;
              }
            }
          }

          if (command === "/setwelcome") {
            const { admin } =
              await isGroupAdmin(sock, jid, sender);

            if (!admin && !message.key.fromMe) {
              reply = "⛔ Only group admins can set the welcome message.";
            } else if (!args.length) {
              reply = "Usage: /setwelcome Welcome {name} to {group}";
            } else {
              config.welcomeText = args.join(" ");
              await saveSettings(phone);
              reply = "✅ Welcome message updated.";
            }
          }

          if (command === "/rules") {
            reply = `📜 GROUP RULES\n\n${config.rules}`;
          }

          if (command === "/setrules") {
            const { admin } =
              await isGroupAdmin(sock, jid, sender);

            if (!admin && !message.key.fromMe) {
              reply = "⛔ Only group admins can change the rules.";
            } else if (!args.length) {
              reply = "Usage: /setrules Write your group rules";
            } else {
              config.rules = args.join(" ");
              await saveSettings(phone);
              reply = "✅ Group rules updated.";
            }
          }

          if (command === "/admins") {
            const metadata = await sock.groupMetadata(jid);

            const admins = metadata.participants
              .filter(p => p.admin)
              .map(p => `@${p.id.split("@")[0]}`);

            reply = `👑 GROUP ADMINS\n\n${admins.join("\n") || "No admins found."}`;

            await sock.sendMessage(jid, {
              text: reply,
              mentions: metadata.participants
                .filter(p => p.admin)
                .map(p => p.id)
            });

            reply = null;
          }

          if (command === "/tagall") {
            const { admin } =
              await isGroupAdmin(sock, jid, sender);

            if (!admin && !message.key.fromMe) {
              reply = "⛔ Only group admins can use tagall.";
            } else {
              const metadata = await sock.groupMetadata(jid);
              const participants = metadata.participants.map(p => p.id);

              await sock.sendMessage(jid, {
                text: `📢 ATTENTION EVERYONE!\n\n${participants.map(p => `@${p.split("@")[0]}`).join(" ")}`,
                mentions: participants
              });
            }
          }

          const targetCommands = [
            "/kick", "/ban", "/promote", "/demote"
          ];

          if (targetCommands.includes(command)) {
            const { admin } =
              await isGroupAdmin(sock, jid, sender);

            const { admin: botAdmin } =
              await isGroupAdmin(sock, jid, sock.user.id);

            if (!admin && !message.key.fromMe) {
              reply = "⛔ Only group admins can use this command.";
            } else if (!botAdmin) {
              reply = "⚠️ SPONGY must be a group admin first.";
            } else {
              const targets = getMentioned(message, args);

              if (!targets.length) {
                reply = `Mention a member or reply to their message.\nExample: ${command} @user`;
              } else {
                const action = {
                  "/kick": "remove",
                  "/ban": "remove",
                  "/promote": "promote",
                  "/demote": "demote"
                }[command];

                await sock.groupParticipantsUpdate(
                  jid,
                  targets,
                  action
                );

                reply = `✅ ${command} completed.`;
              }
            }
          }

          if (command === "/del") {
            const { admin } =
              await isGroupAdmin(sock, jid, sender);

            const quoted =
              message.message?.extendedTextMessage?.contextInfo?.stanzaId;

            const participant =
              message.message?.extendedTextMessage?.contextInfo?.participant;

            if (!admin && !message.key.fromMe) {
              reply = "⛔ Only group admins can delete messages.";
            } else if (!quoted) {
              reply = "Reply to a message with /del to delete it.";
            } else {
              await sock.sendMessage(jid, {
                delete: {
                  remoteJid: jid,
                  fromMe: participant === sock.user.id,
                  id: quoted,
                  participant
                }
              });
            }
          }

          if (command === "/warn") {
            const { admin } =
              await isGroupAdmin(sock, jid, sender);

            if (!admin && !message.key.fromMe) {
              reply = "⛔ Only group admins can issue warnings.";
            } else {
              const targets = getMentioned(message, args);

              if (!targets.length) {
                reply = "Mention the member to warn.";
              } else {
                const key = `${jid}:${targets[0]}`;
                const count = (warnings.get(key)?.count || 0) + 1;

                warnings.set(key, { count });

                reply =
                  `⚠️ Warning issued to @${targets[0].split("@")[0]}.\n` +
                  `Warnings: ${count}/3`;

                if (count >= 3) {
                  reply += "\nThey have reached the warning limit.";
                }

                await sock.sendMessage(jid, {
                  text: reply,
                  mentions: targets
                });

                reply = null;
              }
            }
          }

          if (command === "/resetwarns") {
            const { admin } =
              await isGroupAdmin(sock, jid, sender);

            if (!admin && !message.key.fromMe) {
              reply = "⛔ Only group admins can reset warnings.";
            } else {
              const targets = getMentioned(message, args);

              if (!targets.length) {
                reply = "Mention the member whose warnings should be reset.";
              } else {
                warnings.delete(`${jid}:${targets[0]}`);
                reply = "✅ Warnings reset.";
              }
            }
          }
        }

        if (reply) {
          await sock.sendMessage(jid, {
            text: reply
          });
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

  const folders = await fs.readdir(SESSION_DIR, {
    withFileTypes: true
  });

  for (const folder of folders) {
    if (
      !folder.isDirectory() ||
      !/^\d{8,15}$/.test(folder.name)
    ) continue;

    try {
      const authPath = path.join(
        SESSION_DIR,
        folder.name,
        "creds.json"
      );

      await fs.access(authPath);

      const auth = JSON.parse(
        await fs.readFile(authPath, "utf8")
      );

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
  response.setHeader(
    "Access-Control-Allow-Methods",
    "GET, POST, OPTIONS"
  );
  response.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization"
  );

  if (request.method === "OPTIONS") {
    response.writeHead(204);
    return response.end();
  }

  const pathname = new URL(
    request.url,
    "http://localhost"
  ).pathname;

  if (request.method === "GET" && pathname === "/") {
    return sendJson(response, 200, {
      name: "SPONGY",
      service: "WhatsApp Bot",
      status: "online",
      version: "4.0.0",
      message: "Welcome to SPONGY! 👑",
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
      version: "4.0.0",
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

    if (
      request.headers.authorization !== `Bearer ${API_KEY}`
    ) {
      return sendJson(response, 401, {
        error: "Unauthorized"
      });
    }

    try {
      let body = "";

      for await (const chunk of request) {
        body += chunk;

        if (body.length > 4096) {
          return sendJson(response, 413, {
            error: "Request too large"
          });
        }
      }

      const data = JSON.parse(body || "{}");

      const phone = String(data.phone || "")
        .replace(/\D/g, "");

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

  return sendJson(response, 404, {
    error: "Not found"
  });
});

server.listen(PORT, "0.0.0.0", async () => {
  console.log(`SPONGY WhatsApp V4 listening on port ${PORT}`);

  try {
    await startSavedSessions();
  } catch (error) {
    console.error("Session restoration error:", error.message);
  }
});
