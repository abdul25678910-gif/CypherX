"use strict";

const { GoogleGenAI } = require("@google/genai");

const DEFAULT_MODEL = process.env.GEMINI_MODEL || "gemini-helium";
const DEFAULT_PERSONALITY =
  "You are a friendly, intelligent and helpful WhatsApp assistant. Communicate naturally, understand context and provide useful answers.";
const DEFAULT_MAX_HISTORY_TURNS = Number(process.env.GEMINI_MAX_HISTORY_TURNS) || 10;
const DEFAULT_TIMEOUT_MS = Number(process.env.GEMINI_TIMEOUT_MS) || 20000;
const DEFAULT_MAX_RETRIES = Number.isInteger(Number(process.env.GEMINI_MAX_RETRIES))
  ? Number(process.env.GEMINI_MAX_RETRIES)
  : 2;
const DEFAULT_DEDUPE_TTL_MS = 2 * 60 * 1000;
const DEFAULT_DEDUPE_MAX_SIZE = 2000;

/**
 * Redact potential secrets (like Google API keys) from any log or error string.
 */
function redactSecrets(text, apiKey) {
  let out = String(text ?? "");
  if (apiKey && apiKey.length >= 6) {
    out = out.split(apiKey).join("[REDACTED]");
  }
  // Redact standard Google AI Studio API key pattern (AIza...)
  out = out.replace(/AIza[0-9A-Za-z\-_]{20,}/g, "[REDACTED_API_KEY]");
  // Redact Bearer tokens / query key params
  out = out.replace(/([?&]key=)[^&\s]+/gi, "$1[REDACTED]");
  out = out.replace(/(Bearer\s+)[A-Za-z0-9\-_.~+/]+=*/gi, "$1[REDACTED]");
  return out;
}

/**
 * Extract plain HTTP status code from @google/genai / undici / fetch errors.
 */
function extractHttpStatus(err) {
  if (!err || typeof err !== "object") return null;
  if (typeof err.status === "number") return err.status;
  if (typeof err.statusCode === "number") return err.statusCode;
  if (err.response && typeof err.response.status === "number") return err.response.status;
  const msg = String(err.message || "");
  const m = msg.match(/\b(4\d{2}|5\d{2})\b/);
  return m ? Number(m[1]) : null;
}

/**
 * The Interactions API puts Google's explanation in `err.body`, not in `err.message`.
 */
function apiErrorMessage(err) {
  try {
    const parsed = JSON.parse(err.body);
    const { message } = (Array.isArray(parsed) ? parsed[0] : parsed).error;
    return message ? String(message).slice(0, 300) : "";
  } catch {
    return "";
  }
}

/**
 * Classify a Gemini failure into a safe, actionable error category.
 */
function classifyGeminiError(err, apiKey) {
  const status = extractHttpStatus(err);
  const rawMessage = redactSecrets(apiErrorMessage(err) || err?.message || String(err), apiKey);
  const lower = rawMessage.toLowerCase();

  if (err?.name === "MissingApiKeyError") {
    return {
      code: "MISSING_API_KEY",
      status: null,
      retryable: false,
      detail: "GEMINI_API_KEY is not configured.",
      userMessage:
        "Chatbot is not configured yet. Please set the GEMINI_API_KEY environment variable on the server.",
    };
  }

  if (err?.name === "AbortError" || err?.name === "TimeoutError" || lower.includes("timeout") || lower.includes("timed out")) {
    return {
      code: "TIMEOUT",
      status,
      retryable: true,
      detail: rawMessage || "Request timed out",
      userMessage: "Gemini took too long to respond. Please try again in a moment.",
    };
  }

  if (
    status === 401 ||
    status === 403 ||
    lower.includes("api_key_invalid") ||
    lower.includes("api key not valid") ||
    lower.includes("permission_denied")
  ) {
    return {
      code: "INVALID_API_KEY",
      status: status || 403,
      retryable: false,
      detail: rawMessage,
      userMessage:
        "Gemini rejected the configured API key. Please verify GEMINI_API_KEY in your environment settings.",
    };
  }

  if (status === 429 || lower.includes("resource_exhausted") || lower.includes("quota")) {
    return {
      code: "QUOTA_EXHAUSTED",
      status: status || 429,
      retryable: true,
      detail: rawMessage,
      userMessage:
        "Gemini rate limit or quota has been reached. Please wait a moment and try again.",
    };
  }

  if (status === 404 || lower.includes("not_found")) {
    return {
      code: "MODEL_NOT_FOUND",
      status: status || 404,
      retryable: false,
      detail: rawMessage,
      userMessage:
        "The configured Gemini model was not found. Please check the GEMINI_MODEL environment variable.",
    };
  }

  if (status >= 500 && status <= 599) {
    return {
      code: "UPSTREAM_ERROR",
      status,
      retryable: true,
      detail: rawMessage,
      userMessage: "Gemini is temporarily unavailable. Please try again shortly.",
    };
  }

  if (lower.includes("enotfound") || lower.includes("econnreset") || lower.includes("fetch failed")) {
    return {
      code: "NETWORK_ERROR",
      status,
      retryable: true,
      detail: rawMessage,
      userMessage: "Unable to reach Gemini right now due to a network error. Please try again.",
    };
  }

  return {
    code: "UNKNOWN_ERROR",
    status,
    retryable: false,
    detail: rawMessage,
    userMessage: "Sorry, I couldn't generate a response right now. Please try again.",
  };
}

/**
 * Derive an isolated conversation key so private chats and groups never mix.
 */
function buildConversationKey({ chatJid, senderJid, isGroup }) {
  const safeChat = String(chatJid || "").trim();
  const safeSender = String(senderJid || "").trim();
  if (!safeChat) return "unknown";
  if (isGroup) return `group:${safeChat}`;
  return `private:${safeChat || safeSender}`;
}

/**
 * Extract plain text from a Baileys WhatsApp message payload.
 */
function extractMessageText(message) {
  if (!message || typeof message !== "object") return "";
  const inner =
    message.ephemeralMessage?.message ||
    message.viewOnceMessage?.message ||
    message.viewOnceMessageV2?.message ||
    message;
  const text =
    inner.conversation ||
    inner.extendedTextMessage?.text ||
    inner.imageMessage?.caption ||
    inner.videoMessage?.caption ||
    "";
  return typeof text === "string" ? text.trim() : "";
}

class GeminiChatbot {
  constructor(options = {}) {
    this.apiKey = options.apiKey !== undefined ? options.apiKey : process.env.GEMINI_API_KEY || "";
    this.model = options.model || DEFAULT_MODEL;
    this.maxHistoryTurns = options.maxHistoryTurns || DEFAULT_MAX_HISTORY_TURNS;
    this.timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;
    this.maxRetries = options.maxRetries !== undefined ? options.maxRetries : DEFAULT_MAX_RETRIES;
    this.retryBaseDelayMs = options.retryBaseDelayMs !== undefined ? options.retryBaseDelayMs : 500;
    this.dedupeTtlMs = options.dedupeTtlMs || DEFAULT_DEDUPE_TTL_MS;
    this.dedupeMaxSize = options.dedupeMaxSize || DEFAULT_DEDUPE_MAX_SIZE;
    this.commandPrefixes = options.commandPrefixes || [".", "!", "/"];
    this.logger = options.logger || console;
    this.sleep = options.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));

    // Injectable client for unit tests; otherwise lazily initialize official @google/genai SDK
    this._client = options.client || null;

    // Activation state preserving all CypherX chatbot scopes
    this.settings = {
      global: false,
      private: false,
      group: false,
      perChat: new Map(), // chatJid -> boolean override
      personality: options.personality || DEFAULT_PERSONALITY,
    };

    // Isolated conversation memory: key -> Array<InteractionStep>
    // Each turn appends a user_input step and the returned model steps.
    this.histories = new Map();

    // Anti-loop & deduplication state
    this.processedMessageIds = new Map(); // messageId -> timestampMs
    this.activeChats = new Set(); // prevent overlapping replies per chat
  }

  _getClient() {
    if (this._client) return this._client;
    if (!this.apiKey || !String(this.apiKey).trim()) {
      const err = new Error("GEMINI_API_KEY is not set");
      err.name = "MissingApiKeyError";
      throw err;
    }
    this._client = new GoogleGenAI({
      apiKey: this.apiKey,
      httpOptions: {
        headers: { "User-Agent": "aistudio-build" },
        timeout: this.timeoutMs,
      },
    });
    return this._client;
  }

  _pruneProcessedIds(now = Date.now()) {
    for (const [id, ts] of this.processedMessageIds.entries()) {
      if (now - ts > this.dedupeTtlMs) {
        this.processedMessageIds.delete(id);
      }
    }
    while (this.processedMessageIds.size > this.dedupeMaxSize) {
      const oldestKey = this.processedMessageIds.keys().next().value;
      if (oldestKey === undefined) break;
      this.processedMessageIds.delete(oldestKey);
    }
  }

  _isCommand(text) {
    return this.commandPrefixes.some((prefix) => text.startsWith(prefix));
  }

  _getSystemInstruction() {
    return this.settings.personality || DEFAULT_PERSONALITY;
  }

  /**
   * Append one completed turn (user input + model response steps) while capping history.
   */
  _appendTurn(key, userText, modelSteps, modelText) {
    const existing = this.histories.get(key) || [];
    const safeModelSteps =
      Array.isArray(modelSteps) && modelSteps.length > 0
        ? modelSteps
        : [{ type: "model_output", content: [{ type: "text", text: modelText }] }];

    const turn = {
      userStep: { type: "user_input", content: [{ type: "text", text: userText }] },
      modelSteps: safeModelSteps,
    };
    const next = [...existing, turn];
    while (next.length > this.maxHistoryTurns) {
      next.shift();
    }
    this.histories.set(key, next);
  }

  _buildInput(key, userText) {
    const turns = this.histories.get(key) || [];
    if (turns.length === 0) return userText;
    const steps = [];
    for (const turn of turns) {
      steps.push(turn.userStep, ...turn.modelSteps);
    }
    steps.push({ type: "user_input", content: [{ type: "text", text: userText }] });
    return steps;
  }

  clearHistory(key) {
    return this.histories.delete(key);
  }

  clearAllHistories() {
    const count = this.histories.size;
    this.histories.clear();
    return count;
  }

  getHistoryTurnCount(key) {
    return (this.histories.get(key) || []).length;
  }

  isEnabledForChat({ chatJid, isGroup }) {
    if (this.settings.perChat.has(chatJid)) {
      return this.settings.perChat.get(chatJid);
    }
    if (this.settings.global) return true;
    return isGroup ? this.settings.group : this.settings.private;
  }

  /**
   * Determine whether an incoming WhatsApp message should trigger an automatic AI reply.
   */
  shouldAutoRespond({ messageId, fromMe, chatJid, isGroup, text }) {
    if (fromMe) return { ok: false, reason: "self_message" };
    if (!chatJid) return { ok: false, reason: "missing_chat" };
    if (!text || !text.trim()) return { ok: false, reason: "empty_text" };
    if (this._isCommand(text.trim())) return { ok: false, reason: "command_message" };
    if (!this.isEnabledForChat({ chatJid, isGroup })) return { ok: false, reason: "disabled" };

    const now = Date.now();
    this._pruneProcessedIds(now);
    if (messageId && this.processedMessageIds.has(messageId)) {
      return { ok: false, reason: "duplicate_message" };
    }
    if (this.activeChats.has(chatJid)) {
      return { ok: false, reason: "chat_busy" };
    }
    return { ok: true, reason: "enabled" };
  }

  /**
   * Call Gemini via the official @google/genai Interactions API with timeout and retries.
   */
  async _callGeminiWithRetry(input) {
    let client;
    try {
      client = this._getClient();
    } catch (err) {
      const classified = classifyGeminiError(err, this.apiKey);
      this.logger.error(
        `[GeminiChatbot] code=${classified.code} status=${classified.status ?? "n/a"} detail=${classified.detail}`
      );
      const finalError = new Error(classified.userMessage);
      finalError.code = classified.code;
      finalError.status = classified.status;
      finalError.userMessage = classified.userMessage;
      throw finalError;
    }
    let lastClassified = null;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => {
        const timeoutErr = new Error(`Gemini request timed out after ${this.timeoutMs}ms`);
        timeoutErr.name = "TimeoutError";
        controller.abort(timeoutErr);
      }, this.timeoutMs);

      try {
        const interaction = await Promise.race([
          client.interactions.create(
            {
              model: this.model,
              input,
              system_instruction: this._getSystemInstruction(),
              store: false,
            },
            { signal: controller.signal }
          ),
          new Promise((_, reject) => {
            controller.signal.addEventListener(
              "abort",
              () => reject(controller.signal.reason || Object.assign(new Error("Request timed out"), { name: "TimeoutError" })),
              { once: true }
            );
          }),
        ]);

        const text = typeof interaction?.output_text === "string" ? interaction.output_text.trim() : "";
        if (!text) {
          throw new Error("Gemini returned an empty text response.");
        }
        return { text, steps: interaction?.steps };
      } catch (err) {
        const classified = classifyGeminiError(err, this.apiKey);
        lastClassified = classified;

        this.logger.error(
          `[GeminiChatbot] attempt=${attempt + 1}/${this.maxRetries + 1} code=${classified.code} status=${classified.status ?? "n/a"} detail=${classified.detail}`
        );

        if (!classified.retryable || attempt >= this.maxRetries) {
          break;
        }
        const delayMs = this.retryBaseDelayMs * Math.pow(2, attempt);
        await this.sleep(delayMs);
      } finally {
        clearTimeout(timer);
      }
    }

    const finalError = new Error(lastClassified?.userMessage || "Gemini request failed.");
    finalError.code = lastClassified?.code || "UNKNOWN_ERROR";
    finalError.status = lastClassified?.status ?? null;
    finalError.userMessage =
      lastClassified?.userMessage || "Sorry, I couldn't generate a response right now.";
    throw finalError;
  }

  /**
   * Generate a reply for a given conversation key while preserving isolated history.
   */
  async generateReply({ key, text }) {
    const cleanText = String(text || "").trim();
    if (!cleanText) {
      throw Object.assign(new Error("Message text is empty."), {
        code: "EMPTY_INPUT",
        userMessage: "Please send a text message for me to reply to.",
      });
    }
    const input = this._buildInput(key, cleanText);
    const { text: replyText, steps } = await this._callGeminiWithRetry(input);
    this._appendTurn(key, cleanText, steps, replyText);
    return replyText;
  }

  /**
   * Format current status for `.chatbot status`.
   */
  formatStatus({ chatJid, isGroup }) {
    const key = buildConversationKey({ chatJid, isGroup });
    const perChatOverride = this.settings.perChat.has(chatJid)
      ? this.settings.perChat.get(chatJid)
        ? "on"
        : "off"
      : "default";
    const effective = this.isEnabledForChat({ chatJid, isGroup }) ? "ON" : "OFF";
    const keyStatus = this.apiKey ? "configured" : "missing";
    return [
      "*Gemini Chatbot Status*",
      `• Effective here: ${effective}`,
      `• Global: ${this.settings.global ? "ON" : "OFF"}`,
      `• Private: ${this.settings.private ? "ON" : "OFF"}`,
      `• Group: ${this.settings.group ? "ON" : "OFF"}`,
      `• This chat override: ${perChatOverride}`,
      `• Model: ${this.model}`,
      `• API key: ${keyStatus}`,
      `• Memory here: ${this.getHistoryTurnCount(key)}/${this.maxHistoryTurns} turns`,
      `• Personality: ${this.settings.personality}`,
    ].join("\n");
  }

  /**
   * Handle all `.chatbot` commands while preserving exact CypherX command syntax.
   * Returns { handled: boolean, reply?: string }.
   */
  handleCommand({ rawText, chatJid, senderJid, isGroup }) {
    const trimmed = String(rawText || "").trim();
    const match = trimmed.match(/^[.!/]chatbot(?:\s+(.*))?$/i);
    if (!match) return { handled: false };

    const args = (match[1] || "").trim();
    const lower = args.toLowerCase();
    const key = buildConversationKey({ chatJid, senderJid, isGroup });

    if (!args || lower === "status") {
      return { handled: true, reply: this.formatStatus({ chatJid, isGroup }) };
    }

    if (lower === "on") {
      this.settings.perChat.set(chatJid, true);
      return { handled: true, reply: "Gemini chatbot enabled for this chat." };
    }
    if (lower === "off") {
      this.settings.perChat.set(chatJid, false);
      return { handled: true, reply: "Gemini chatbot disabled for this chat." };
    }

    if (lower === "global on") {
      this.settings.global = true;
      return { handled: true, reply: "Gemini chatbot enabled globally." };
    }
    if (lower === "global off") {
      this.settings.global = false;
      return { handled: true, reply: "Gemini chatbot disabled globally." };
    }

    if (lower === "private on") {
      this.settings.private = true;
      return { handled: true, reply: "Gemini chatbot enabled for private chats." };
    }
    if (lower === "private off") {
      this.settings.private = false;
      return { handled: true, reply: "Gemini chatbot disabled for private chats." };
    }

    if (lower === "group on") {
      this.settings.group = true;
      return { handled: true, reply: "Gemini chatbot enabled for group chats." };
    }
    if (lower === "group off") {
      this.settings.group = false;
      return { handled: true, reply: "Gemini chatbot disabled for group chats." };
    }

    if (lower === "clear") {
      this.clearHistory(key);
      return { handled: true, reply: "Conversation memory cleared for this chat." };
    }

    if (/^personality(\s|$)/i.test(args)) {
      const text = args.replace(/^personality\s*/i, "").trim();
      if (!text) {
        return {
          handled: true,
          reply: `Current personality:\n${this.settings.personality}\n\nUsage: .chatbot personality <text>`,
        };
      }
      this.settings.personality = text;
      return {
        handled: true,
        reply: `Gemini personality updated:\n${text}`,
      };
    }

    return {
      handled: true,
      reply: [
        "Unknown .chatbot subcommand. Available commands:",
        ".chatbot on | off",
        ".chatbot global on | off",
        ".chatbot private on | off",
        ".chatbot group on | off",
        ".chatbot status",
        ".chatbot clear",
        ".chatbot personality <text>",
      ].join("\n"),
    };
  }

  /**
   * Handle an incoming Baileys message (`messages.upsert` entry).
   * Guarantees typing presence is always cleared even when Gemini fails.
   */
  async handleIncomingMessage(sock, msg) {
    const keyObj = msg?.key || {};
    const chatJid = keyObj.remoteJid || "";
    const isGroup = chatJid.endsWith("@g.us");
    const senderJid = isGroup ? keyObj.participant || chatJid : chatJid;
    const messageId = keyObj.id || "";
    const fromMe = Boolean(keyObj.fromMe);
    const text = extractMessageText(msg?.message);

    // Commands are never executed on the bot's own messages unless explicitly invoked by caller via handleCommand
    if (!fromMe && this._isCommand(text)) {
      const cmdResult = this.handleCommand({ rawText: text, chatJid, senderJid, isGroup });
      if (cmdResult.handled) {
        await sock.sendMessage(chatJid, { text: cmdResult.reply }, { quoted: msg });
        return { action: "command", reply: cmdResult.reply };
      }
    }

    const check = this.shouldAutoRespond({ messageId, fromMe, chatJid, isGroup, text });
    if (!check.ok) {
      return { action: "ignored", reason: check.reason };
    }

    if (messageId) {
      this.processedMessageIds.set(messageId, Date.now());
    }
    this.activeChats.add(chatJid);

    const convKey = buildConversationKey({ chatJid, senderJid, isGroup });
    try {
      if (typeof sock.sendPresenceUpdate === "function") {
        await sock.sendPresenceUpdate("composing", chatJid).catch(() => {});
      }
      const reply = await this.generateReply({ key: convKey, text });
      await sock.sendMessage(chatJid, { text: reply }, { quoted: msg });
      return { action: "replied", reply };
    } catch (err) {
      if (!err?.userMessage) {
        this.logger.error(`[GeminiChatbot] reply failed: ${redactSecrets(err?.message, this.apiKey)}`);
      }
      const safeMessage =
        err?.userMessage || "Sorry, I couldn't generate a response right now. Please try again.";
      await sock.sendMessage(chatJid, { text: safeMessage }, { quoted: msg });
      return { action: "error", code: err?.code || "UNKNOWN_ERROR", reply: safeMessage };
    } finally {
      this.activeChats.delete(chatJid);
      if (typeof sock.sendPresenceUpdate === "function") {
        await sock.sendPresenceUpdate("paused", chatJid).catch(() => {});
      }
    }
  }
}

module.exports = {
  GeminiChatbot,
  DEFAULT_MODEL,
  DEFAULT_PERSONALITY,
  buildConversationKey,
  classifyGeminiError,
  extractMessageText,
  redactSecrets,
};
