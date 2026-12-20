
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
const logger = pino({ level: "silent" });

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

async function connectWhatsApp(phone, requestCode = false) {
  const folder = path.join(SESSION_DIR, phone);

  await fs.mkdir(folder, { recursive: true });

  const { state, saveCreds } =
    await useMultiFileAuthState(folder);

  const sock = makeWASocket({
    auth: state,
    logger,
    markOnlineOnConnect: false,
    syncFullHistory: false,
    browser: ["SPONGY", "Chrome", "3.1.0"]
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

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;

    for (const message of messages) {
      try {
        if (!message.message) continue;

        const jid = message.key.remoteJid;

        if (!jid || jid === "status@broadcast") continue;

        // Allow commands from the account's own
        // Message yourself chat only.
        const selfChat = isSelfChat(sock, jid);

        if (message.key.fromMe && !selfChat) {
          continue;
        }

        let content = message.message;

        while (
          content.ephemeralMessage ||
          content.viewOnceMessage ||
          content.viewOnceMessageV2
        ) {
          content =
            content.ephemeralMessage?.message ||
            content.viewOnceMessage?.message ||
            content.viewOnceMessageV2?.message;
        }

        const text =
          content.conversation ||
          content.extendedTextMessage?.text ||
          content.imageMessage?.caption ||
          content.videoMessage?.caption ||
          "";

        if (!text.trim()) continue;

        const parts = text.trim().split(/\s+/);
        const command = parts[0].toLowerCase();
        const args = parts.slice(1);

        let reply = null;

        switch (command) {
          case "/start":
          case "/help":
            reply = [
              "👑 SPONGY WHATSAPP",
              "",
              "Available commands:",
              "",
              "/help - Show commands",
              "/ping - Check SPONGY",
              "/joke - Get a joke",
              "/8ball - Ask a question",
              "/about - About SPONGY",
              "",
              "Created by 𝕷𝖔𝖗𝖉 𝕾𝖕𝖔𝖓𝖌𝖊𝕭𝖔𝖇.",
              "",
              "More features coming soon! 🔥"
            ].join("\n");
            break;

          case "/ping":
            reply = "🏓 SPONGY is online and responding!";
            break;

          case "/joke": {
            const jokes = [
              "Why did the computer go to the doctor? It had a virus! 😂",
              "Why was the smartphone wearing glasses? It lost its contacts! 🤣",
              "Why did the programmer quit? Because they didn't get arrays! 😂",
              "Why do programmers prefer dark mode? Because light attracts bugs! 🐛"
            ];

            reply = jokes[
              Math.floor(Math.random() * jokes.length)
            ];
            break;
          }

          case "/8ball": {
            const answers = [
              "Definitely yes. 🔮",
              "No doubt about it.",
              "Maybe. Ask again later.",
              "The signs point to yes.",
              "Absolutely not. 😂",
              "I wouldn't count on it."
            ];

            reply = args.length
              ? answers[Math.floor(Math.random() * answers.length)]
              : "Ask me a question after /8ball.";
            break;
          }

          case "/about":
            reply =
              "👑 SPONGY is a multipurpose WhatsApp bot.\n" +
              "Created by 𝕷𝖔𝖗𝖉 𝕾𝖕𝖔𝖓𝖌𝖊𝕭𝖔𝖇.\n\n" +
              "Your multipurpose assistant is here! 🔥";
            break;
        }

        if (reply) {
          await sock.sendMessage(jid, {
            text: reply
          });
        }

      } catch (error) {
        console.error(
          "Message handling error:",
          error.message
        );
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
    ) {
      continue;
    }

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
      console.error(
        "Could not restore session:",
        folder.name,
        error.message
      );
    }
  }
}

const server = http.createServer(async (request, response) => {

  // CORS support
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

  // Homepage
  if (request.method === "GET" && pathname === "/") {
    return sendJson(response, 200, {
      name: "SPONGY",
      service: "WhatsApp Bot",
      status: "online",
      version: "3.1.0",
      message: "Welcome to SPONGY! 👑",
      endpoints: {
        homepage: "/",
        health: "/health",
        pairing: "POST /pair"
      }
    });
  }

  // Health check
  if (request.method === "GET" && pathname === "/health") {
    return sendJson(response, 200, {
      status: "online",
      service: "SPONGY WhatsApp",
      uptime: Math.floor(process.uptime()),
      activeSessions: sessions.size
    });
  }

  // Pairing endpoint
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
          error: "This number already has an active SPONGY session."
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
        error: "Could not generate a pairing code. Please try again."
      });
    }
  }

  return sendJson(response, 404, {
    error: "Not found"
  });
});

server.listen(PORT, "0.0.0.0", async () => {
  console.log(
    `SPONGY WhatsApp listening on port ${PORT}`
  );

  try {
    await startSavedSessions();
  } catch (error) {
    console.error(
      "Session restoration error:",
      error.message
    );
  }
});
