"use strict";

// Preloaded with `node -r ./gemini/hook.js index.js`. index.js downloads the bot
// at startup and replaces src/, so this file and the Gemini module are copied
// into node_modules (which survives) and the bot process loads them from there.

const fs = require("fs");
const path = require("path");
const Module = require("module");

const stageName = ".cx-gemini";

if (path.basename(__dirname) !== stageName) {
  const root = path.resolve(__dirname, "..");
  const stage = path.join(root, "node_modules", stageName);
  fs.mkdirSync(stage, { recursive: true });
  fs.copyFileSync(__filename, path.join(stage, "hook.js"));
  fs.copyFileSync(path.join(root, "src", "gemini-chatbot.js"), path.join(stage, "chatbot.js"));
  process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS || ""} --require "${path.join(stage, "hook.js")}"`.trim();
} else {
  install();
}

function install() {
  const { GeminiChatbot, extractMessageText } = require("./chatbot.js");
  const bot = new GeminiChatbot();
  const patched = new WeakMap();
  const load = Module._load;

  Module._load = function (request, ...rest) {
    const exported = load.call(this, request, ...rest);
    if (request !== "@whiskeysockets/baileys") return exported;
    if (!patched.has(exported)) patched.set(exported, patchBaileys(exported, bot, extractMessageText));
    return patched.get(exported);
  };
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
    await sock.sendMessage(chatJid, { text: reply }, { quoted: msg });
    return;
  }
  // Other people's commands go to the old bot only: they must not change Gemini settings.
  if (/^[.!/]/.test(text)) return;
  await bot.handleIncomingMessage(sock, msg);
}
