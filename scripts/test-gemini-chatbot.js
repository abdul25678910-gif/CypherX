"use strict";

const assert = require("node:assert/strict");
const {
  GeminiChatbot,
  DEFAULT_PERSONALITY,
  buildConversationKey,
  redactSecrets,
} = require("../src/gemini-chatbot");

function createMockSock() {
  const sent = [];
  const presence = [];
  return {
    sent,
    presence,
    async sendMessage(jid, content, opts) {
      sent.push({ jid, content, opts });
    },
    async sendPresenceUpdate(state, jid) {
      presence.push({ state, jid });
    },
  };
}

function makeMsg({ id, chatJid, senderJid, text, fromMe = false }) {
  return {
    key: { id, remoteJid: chatJid, participant: senderJid, fromMe },
    message: { conversation: text },
  };
}

function createSilentLogger() {
  const errors = [];
  return {
    errors,
    error: (msg) => errors.push(msg),
    warn: () => {},
    info: () => {},
  };
}

async function runTests() {
  const results = [];
  async function test(name, fn) {
    await fn();
    results.push({ name, status: "PASS" });
    console.log(`PASS: ${name}`);
  }

  await test("1. All .chatbot commands & status work", async () => {
    const bot = new GeminiChatbot({ apiKey: "test-key", logger: createSilentLogger() });
    const ctx = { chatJid: "111@s.whatsapp.net", senderJid: "111@s.whatsapp.net", isGroup: false };

    assert.equal(bot.isEnabledForChat(ctx), false);
    assert.equal(bot.handleCommand({ rawText: ".chatbot global on", ...ctx }).handled, true);
    assert.equal(bot.isEnabledForChat(ctx), true);
    assert.equal(bot.handleCommand({ rawText: ".chatbot global off", ...ctx }).handled, true);
    assert.equal(bot.isEnabledForChat(ctx), false);

    bot.handleCommand({ rawText: ".chatbot private on", ...ctx });
    assert.equal(bot.isEnabledForChat(ctx), true);
    assert.equal(bot.isEnabledForChat({ chatJid: "999@g.us", isGroup: true }), false);

    bot.handleCommand({ rawText: ".chatbot group on", ...ctx });
    assert.equal(bot.isEnabledForChat({ chatJid: "999@g.us", isGroup: true }), true);

    bot.handleCommand({ rawText: ".chatbot off", ...ctx });
    assert.equal(bot.isEnabledForChat(ctx), false);
    bot.handleCommand({ rawText: ".chatbot on", ...ctx });
    assert.equal(bot.isEnabledForChat(ctx), true);

    bot.handleCommand({ rawText: ".chatbot private off", ...ctx });
    bot.handleCommand({ rawText: ".chatbot group off", ...ctx });
    const status = bot.handleCommand({ rawText: ".chatbot status", ...ctx });
    assert.match(status.reply, /Gemini Chatbot Status/);
    assert.match(status.reply, new RegExp(DEFAULT_PERSONALITY.slice(0, 20)));
  });

  await test("2. Personality configuration propagates to system_instruction", async () => {
    const calls = [];
    const client = {
      interactions: {
        create: async (params) => {
          calls.push(params);
          return {
            output_text: "Ahoy matey!",
            steps: [{ type: "model_output", content: [{ type: "text", text: "Ahoy matey!" }] }],
          };
        },
      },
    };
    const bot = new GeminiChatbot({ apiKey: "test-key", client, logger: createSilentLogger() });
    const ctx = { chatJid: "222@s.whatsapp.net", senderJid: "222@s.whatsapp.net", isGroup: false };
    bot.handleCommand({ rawText: ".chatbot personality Speak like a pirate.", ...ctx });
    bot.handleCommand({ rawText: ".chatbot private on", ...ctx });

    const sock = createMockSock();
    const res = await bot.handleIncomingMessage(
      sock,
      makeMsg({ id: "m1", chatJid: ctx.chatJid, text: "Hello!" })
    );
    assert.equal(res.action, "replied");
    assert.equal(calls[0].system_instruction, "Speak like a pirate.");
    assert.equal(calls[0].store, false);
    assert.equal(sock.sent[0].content.text, "Ahoy matey!");
    assert.deepEqual(sock.presence, [
      { state: "composing", jid: ctx.chatJid },
      { state: "paused", jid: ctx.chatJid },
    ]);
  });

  await test("3. Isolated conversation memory, history cap, and clear", async () => {
    const calls = [];
    const client = {
      interactions: {
        create: async (params) => {
          calls.push(params);
          const reply = `reply-${calls.length}`;
          return {
            output_text: reply,
            steps: [{ type: "model_output", content: [{ type: "text", text: reply }] }],
          };
        },
      },
    };
    const bot = new GeminiChatbot({
      apiKey: "test-key",
      client,
      maxHistoryTurns: 2,
      logger: createSilentLogger(),
    });
    const kUserA = buildConversationKey({ chatJid: "a@s.whatsapp.net", isGroup: false });
    const kUserB = buildConversationKey({ chatJid: "b@s.whatsapp.net", isGroup: false });
    const kGroup = buildConversationKey({ chatJid: "g1@g.us", isGroup: true });

    await bot.generateReply({ key: kUserA, text: "My name is Ada" });
    await bot.generateReply({ key: kUserB, text: "My name is Bob" });
    await bot.generateReply({ key: kGroup, text: "Group topic: launch" });
    await bot.generateReply({ key: kUserA, text: "What is my name?" });

    // User A turn 2 should replay only User A's prior turn
    const userATurn2 = calls[3].input;
    assert.equal(Array.isArray(userATurn2), true);
    assert.equal(userATurn2[0].content[0].text, "My name is Ada");
    assert.equal(JSON.stringify(userATurn2).includes("Bob"), false);
    assert.equal(JSON.stringify(userATurn2).includes("launch"), false);

    // Cap at maxHistoryTurns=2
    await bot.generateReply({ key: kUserA, text: "Turn 3" });
    assert.equal(bot.getHistoryTurnCount(kUserA), 2);

    // Clear resets only User A
    bot.handleCommand({ rawText: ".chatbot clear", chatJid: "a@s.whatsapp.net", isGroup: false });
    assert.equal(bot.getHistoryTurnCount(kUserA), 0);
    assert.equal(bot.getHistoryTurnCount(kUserB), 1);
    assert.equal(bot.getHistoryTurnCount(kGroup), 1);
  });

  await test("4. Self-message, duplicate ID, and command guardrails", async () => {
    const client = {
      interactions: {
        create: async () => ({
          output_text: "ok",
          steps: [{ type: "model_output", content: [{ type: "text", text: "ok" }] }],
        }),
      },
    };
    const bot = new GeminiChatbot({ apiKey: "test-key", client, logger: createSilentLogger() });
    bot.settings.global = true;
    const sock = createMockSock();

    const selfRes = await bot.handleIncomingMessage(
      sock,
      makeMsg({ id: "s1", chatJid: "u@s.whatsapp.net", text: "hi", fromMe: true })
    );
    assert.equal(selfRes.action, "ignored");
    assert.equal(selfRes.reason, "self_message");

    const first = await bot.handleIncomingMessage(
      sock,
      makeMsg({ id: "d1", chatJid: "u@s.whatsapp.net", text: "hello" })
    );
    const dup = await bot.handleIncomingMessage(
      sock,
      makeMsg({ id: "d1", chatJid: "u@s.whatsapp.net", text: "hello" })
    );
    assert.equal(first.action, "replied");
    assert.equal(dup.action, "ignored");
    assert.equal(dup.reason, "duplicate_message");

    const otherCmd = await bot.handleIncomingMessage(
      sock,
      makeMsg({ id: "c1", chatJid: "u@s.whatsapp.net", text: ".menu" })
    );
    assert.equal(otherCmd.action, "ignored");
    assert.equal(otherCmd.reason, "command_message");
  });

  await test("5. Error handling: invalid key, quota, timeout, transient retry, secret redaction", async () => {
    const fakeKey = "AIzaSyFakeSecretKey1234567890abcdef";
    const logger = createSilentLogger();

    // Missing key
    const missingBot = new GeminiChatbot({ apiKey: "", logger });
    missingBot.settings.global = true;
    const sock = createMockSock();
    const missingRes = await missingBot.handleIncomingMessage(
      sock,
      makeMsg({ id: "e0", chatJid: "u@s.whatsapp.net", text: "hi" })
    );
    assert.equal(missingRes.action, "error");
    assert.equal(missingRes.code, "MISSING_API_KEY");
    assert.equal(sock.presence.at(-1).state, "paused");

    // Invalid key (403) must NOT leak API key in logs or retry
    let invalidCalls = 0;
    const invalidBot = new GeminiChatbot({
      apiKey: fakeKey,
      maxRetries: 2,
      retryBaseDelayMs: 1,
      logger,
      client: {
        interactions: {
          create: async () => {
            invalidCalls++;
            const err = new Error(`API_KEY_INVALID for key=${fakeKey}`);
            err.status = 403;
            throw err;
          },
        },
      },
    });
    invalidBot.settings.global = true;
    const invRes = await invalidBot.handleIncomingMessage(
      sock,
      makeMsg({ id: "e1", chatJid: "u@s.whatsapp.net", text: "hi" })
    );
    assert.equal(invRes.code, "INVALID_API_KEY");
    assert.equal(invalidCalls, 1);
    assert.equal(logger.errors.some((l) => l.includes(fakeKey)), false);
    assert.equal(redactSecrets(`err ${fakeKey}`, fakeKey).includes(fakeKey), false);

    // Transient 503 retries and succeeds
    let attempts = 0;
    const retryBot = new GeminiChatbot({
      apiKey: fakeKey,
      maxRetries: 2,
      retryBaseDelayMs: 1,
      logger,
      client: {
        interactions: {
          create: async () => {
            attempts++;
            if (attempts === 1) {
              const err = new Error("Service unavailable");
              err.status = 503;
              throw err;
            }
            return {
              output_text: "Recovered!",
              steps: [{ type: "model_output", content: [{ type: "text", text: "Recovered!" }] }],
            };
          },
        },
      },
    });
    const rec = await retryBot.generateReply({ key: "private:u", text: "ping" });
    assert.equal(rec, "Recovered!");
    assert.equal(attempts, 2);

    // Quota 429 fails safely after retries
    const quotaBot = new GeminiChatbot({
      apiKey: fakeKey,
      maxRetries: 1,
      retryBaseDelayMs: 1,
      logger,
      client: {
        interactions: {
          create: async () => {
            const err = new Error("RESOURCE_EXHAUSTED");
            err.status = 429;
            throw err;
          },
        },
      },
    });
    await assert.rejects(
      () => quotaBot.generateReply({ key: "private:u", text: "hi" }),
      (e) => e.code === "QUOTA_EXHAUSTED"
    );

    // Timeout
    const timeoutBot = new GeminiChatbot({
      apiKey: fakeKey,
      timeoutMs: 30,
      maxRetries: 0,
      logger,
      client: {
        interactions: {
          create: () => new Promise((resolve) => setTimeout(() => resolve({ output_text: "late" }), 200)),
        },
      },
    });
    await assert.rejects(
      () => timeoutBot.generateReply({ key: "private:u", text: "hi" }),
      (e) => e.code === "TIMEOUT"
    );
  });

  // Optional live Gemini API check (never faked!)
  if (process.env.GEMINI_API_KEY) {
    await test("6. Live Gemini API connectivity", async () => {
      const liveBot = new GeminiChatbot({ apiKey: process.env.GEMINI_API_KEY });
      const reply = await liveBot.generateReply({
        key: "private:live-smoke-test",
        text: "Reply with the single word: OK",
      });
      assert.ok(reply.length > 0);
    });
  } else {
    results.push({ name: "6. Live Gemini API connectivity", status: "SKIPPED (GEMINI_API_KEY not set)" });
    console.log("SKIPPED: 6. Live Gemini API connectivity (GEMINI_API_KEY not set)");
  }

  console.log(`\nSummary: ${results.filter((r) => r.status === "PASS").length} passed, ${results.filter((r) => r.status.startsWith("SKIPPED")).length} skipped`);
}

runTests().catch((err) => {
  console.error("TEST FAILED:", err);
  process.exit(1);
});
