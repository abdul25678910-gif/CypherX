"use strict";

// index.js downloads the bot at startup and overwrites files under /app, including
// itself and src/. The Dockerfile therefore copies this file and the Gemini module
// to /opt/cx-gemini and preloads it in every Node process through NODE_OPTIONS.

const fs = require("fs");
const path = require("path");
const Module = require("module");

const settingsFile = path.join(__dirname, "settings.json");

install();

function install() {
  const { GeminiChatbot, extractMessageText } = require("./chatbot.js");
  const bot = new GeminiChatbot();
  loadSettings(bot);
  const patched = new WeakMap();
  const load = Module._load;

  Module._load = function (request, ...rest) {
    const exported = load.call(this, request, ...rest);
    if (request !== "@whiskeysockets/baileys") return exported;
    if (!patched.has(exported)) patched.set(exported, patchBaileys(exported, bot, extractMessageText));
    return patched.get(exported);
  };
}

// `.chatbot` settings survive process restarts, but not a redeploy.
function loadSettings(bot) {
  try {
    const { perChat, ...saved } = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
    Object.assign(bot.settings, saved, { perChat: new Map(perChat) });
  } catch (err) {
    if (err.code !== "ENOENT") console.error(`[GeminiChatbot] could not load settings: ${err.message}`);
  }
}

function saveSettings(bot) {
  try {
    const data = { ...bot.settings, perChat: [...bot.settings.perChat] };
    fs.writeFileSync(settingsFile, JSON.stringify(data), { mode: 0o600 });
  } catch (err) {
    console.error(`[GeminiChatbot] could not save settings: ${err.message}`);
  }
}

// One tiny request per process, so a bad key or model shows in the logs right away.
let checked = false;
function checkGemini(bot) {
  if (checked) return;
  checked = true;
  bot
    .generateReply({ key: "startup-check", text: "Reply with OK" })
    .then(() => console.log(`[GeminiChatbot] startup check passed (model ${bot.model})`))
    .catch((err) => console.error(`[GeminiChatbot] startup check failed: ${err.code} status=${err.status ?? "n/a"}`))
    .finally(() => bot.clearHistory("startup-check"));
}

function patchBaileys(baileys, bot, extractMessageText) {
  const make = baileys.makeWASocket || baileys.default || baileys;
  const wrapped = (...args) => attach(make(...args), bot, extractMessageText);
  if (typeof baileys === "function") return Object.assign(wrapped, baileys, { default: wrapped, makeWASocket: wrapped });
  return new Proxy(baileys, {
    get: (target, prop) => (prop === "default" || prop === "makeWASocket" ? wrapped : target[prop]),
  });
}

function attach(sock, bot, extractMessageText) {
  const { ev } = sock;
  const on = ev.on.bind(ev);
  const off = ev.off.bind(ev);
  const processEvents = ev.process?.bind(ev);
  const listeners = new WeakMap();

  // `.chatbot` typed by the account owner belongs to Gemini; hide it from the old bot.
  const isOwnerCommand = (msg) =>
    Boolean(msg?.key?.fromMe) && /^[.!/]chatbot(\s|$)/i.test(extractMessageText(msg.message).trim());
  const strip = (upsert) => ({ ...upsert, messages: upsert.messages.filter((m) => !isOwnerCommand(m)) });

  on("messages.upsert", ({ messages, type }) => {
    if (type !== "notify") return;
    for (const msg of messages) {
      respond(sock, msg, bot, extractMessageText, isOwnerCommand).catch((err) =>
        console.error(`[GeminiChatbot] could not send reply: ${err.message}`)
      );
    }
  });

  ev.on = (event, listener) => {
    if (event !== "messages.upsert") return on(event, listener);
    const filtered = (upsert) => {
      const rest = strip(upsert);
      if (rest.messages.length) return listener(rest);
    };
    listeners.set(listener, filtered);
    return on(event, filtered);
  };
  ev.off = (event, listener) => off(event, listeners.get(listener) || listener);
  if (processEvents) {
    ev.process = (handler) =>
      processEvents((events) => {
        if (!events["messages.upsert"]) return handler(events);
        const next = { ...events, "messages.upsert": strip(events["messages.upsert"]) };
        if (!next["messages.upsert"].messages.length) delete next["messages.upsert"];
        return handler(next);
      });
  }
  console.log("[GeminiChatbot] connected to WhatsApp socket");
  checkGemini(bot);
  return sock;
}

async function respond(sock, msg, bot, extractMessageText, isOwnerCommand) {
  const chatJid = msg?.key?.remoteJid || "";
  if (!/@(s\.whatsapp\.net|lid|g\.us)$/.test(chatJid)) return;
  const text = extractMessageText(msg.message).trim();

  if (isOwnerCommand(msg)) {
    const isGroup = chatJid.endsWith("@g.us");
    const senderJid = msg.key.participant || chatJid;
    const { reply } = bot.handleCommand({ rawText: text, chatJid, senderJid, isGroup });
    saveSettings(bot);
    await sock.sendMessage(chatJid, { text: reply }, { quoted: msg });
    return;
  }
  // Other people's commands go to the old bot only: they must not change Gemini settings.
  if (/^[.!/]/.test(text)) return;
  const result = await bot.handleIncomingMessage(sock, msg);
  // No message text or numbers in the logs.
  if (result.action !== "ignored") console.log(`[GeminiChatbot] incoming message: ${result.action} ${result.code || ""}`);
}
