import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const source = (await Promise.all(["providers.js", "background.js"].map((name) => readFile(new URL(`../extension/${name}`, import.meta.url), "utf8")))).join("\n");
const wasm = await readFile(new URL("../dist/chrome/core.wasm", import.meta.url));

function sse(...chunks) {
  return chunks.map((chunk) => `data: ${typeof chunk === "string" ? chunk : JSON.stringify(chunk)}\r\n\r\n`).join("");
}

const textChunk = (text, extra = {}) => ({ candidates: [{ content: { parts: [{ text }] }, ...extra }] });

function runtime({ key = "test-key", settings = {}, body = sse(textChunk("A clear "), textChunk("explanation.", { finishReason: "STOP" })), status = 200, failFrames = [] } = {}) {
  const listeners = {};
  const sent = [];
  const injected = [];
  const messages = [];
  const menus = [];
  const stored = { ...(key && { geminiKey: key }), ...settings };
  let popupOpened = false;
  const event = (name) => ({ addListener(fn) { listeners[name] = fn; } });
  const api = {
    runtime: { onInstalled: event("installed"), onMessage: event("message"), onConnect: event("connect"), getURL(path) { return path; } },
    contextMenus: { onClicked: event("clicked"), async removeAll() { menus.length = 0; }, create(item) { menus.push(item); } },
    action: { async openPopup() { popupOpened = true; } },
    storage: { local: { async set(value) { Object.assign(stored, value); }, async get(names) { return Object.fromEntries(names.filter((name) => name in stored).map((name) => [name, stored[name]])); } } },
    tabs: { async sendMessage(tabId, message, options) { messages.push({ tabId, message, options }); } },
    scripting: {
      async executeScript(value) {
        if (failFrames.includes(value.target.frameIds[0])) throw new Error("No access");
        injected.push(value);
      },
    },
  };
  const context = {
    globalThis: { chrome: api },
    WebAssembly,
    TextEncoder,
    TextDecoder,
    AbortController,
    fetch: async (...args) => {
      if (args[0] === "core.wasm") return { async arrayBuffer() { return wasm; } };
      sent.push(args);
      return new Response(body, { status: Array.isArray(status) ? status.shift() ?? 200 : status });
    },
  };
  vm.runInNewContext(source, context);

  function explain(message) {
    return new Promise((resolve) => {
      const received = [];
      let onMessage;
      const port = {
        name: "explain",
        onDisconnect: { addListener() {} },
        onMessage: { addListener(fn) { onMessage = fn; } },
        postMessage(value) {
          received.push(value);
          if (value.done || value.error) resolve(JSON.parse(JSON.stringify(received)));
        },
      };
      listeners.connect(port);
      onMessage(message);
    });
  }

  return {
    listeners, sent, injected, messages, menus, stored, explain,
    get popupOpened() { return popupOpened; },
    handle: (message) => listeners.message(message, {}),
  };
}

test("install registers a selection-only Explain menu item", async () => {
  const app = runtime();
  await app.listeners.installed();
  assert.deepEqual(JSON.parse(JSON.stringify(app.menus)), [{ id: "explain-selection", title: "Explain", contexts: ["selection"] }]);
});

test("menu click injects the card into the clicked frame and sends the selection", async () => {
  const app = runtime();
  await app.listeners.clicked({ menuItemId: "explain-selection", selectionText: "obdurate", frameId: 3 }, { id: 7 });
  assert.equal(JSON.stringify(app.injected), JSON.stringify([{ target: { tabId: 7, frameIds: [3] }, files: ["content.js"] }]));
  assert.equal(JSON.stringify(app.messages), JSON.stringify([{ tabId: 7, message: { type: "explain", selection: "obdurate" }, options: { frameId: 3 } }]));
  assert.equal(app.popupOpened, false);
});

test("menu click falls back to the top frame and opens setup without a key", async () => {
  const app = runtime({ key: "", failFrames: [3] });
  await app.listeners.clicked({ menuItemId: "explain-selection", selectionText: "word", frameId: 3 }, { id: 7 });
  assert.equal(app.injected[0].target.frameIds[0], 0);
  assert.equal(app.messages[0].options.frameId, 0);
  assert.equal(app.popupOpened, true);
});

test("compiled Rust builds a streaming Gemini request and parses each chunk", async () => {
  const app = runtime();
  const received = await app.explain({ selection: "a longer selected phrase", context: "nearby words", title: "Page" });
  assert.deepEqual(received, [{ text: "A clear " }, { text: "explanation." }, { done: true }]);
  assert.equal(app.sent[0][0], "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse");
  assert.equal(app.sent[0][1].headers["x-goog-api-key"], "test-key");
  const body = JSON.parse(app.sent[0][1].body);
  assert.equal(body.generationConfig.thinkingConfig.thinkingLevel, "low");
  assert.match(body.contents[0].parts[0].text, /a longer selected phrase/);
  assert.match(body.contents[0].parts[0].text, /nearby words/);
});

test("a short term goes to 3.6 Flash with minimal thinking and only nearby text", async () => {
  const app = runtime();
  await app.explain({ selection: "THICC", context: `${"a ".repeat(1000)}THICC${" b".repeat(1000)}`, title: "Page" });
  assert.match(app.sent[0][0], /models\/gemini-3\.6-flash:/);
  const body = JSON.parse(app.sent[0][1].body);
  assert.equal(body.generationConfig.thinkingConfig.thinkingLevel, "minimal");
  assert.ok(body.contents[0].parts[0].text.length < 1000);
});

test("stream events split across network reads and thought parts are handled", async () => {
  const thought = { candidates: [{ content: { parts: [{ text: "planning", thought: true }, { text: "Visible" }] } }] };
  const app = runtime({ body: new ReadableStream({
    start(controller) {
      const text = sse(thought, textChunk(" answer."));
      controller.enqueue(new TextEncoder().encode(text.slice(0, 25)));
      controller.enqueue(new TextEncoder().encode(text.slice(25)));
      controller.close();
    },
  }) });
  assert.deepEqual(await app.explain({ selection: "word" }), [{ text: "Visible" }, { text: " answer." }, { done: true }]);
});

test("compiled Rust clips by Unicode characters and encodes hostile text as data", async () => {
  const hostile = "<img src=x onerror=alert(1)> \" 猫";
  const app = runtime();
  await app.explain({ selection: hostile, context: "猫".repeat(6000) });
  const prompt = JSON.parse(app.sent[0][1].body).contents[0].parts[0].text;
  assert.ok(prompt.includes(hostile));
  assert.equal((prompt.split("\n\nSelected text:")[0].match(/猫/g) || []).length, 5000);
});

test("missing key and invalid selection return errors without a request", async () => {
  const app = runtime({ key: "" });
  assert.match((await app.explain({ selection: "word" }))[0].error, /Google Gemini API key/);
  assert.match((await runtime().explain({ selection: "  " }))[0].error, /Select some text/);
  assert.equal(app.sent.length, 0);
});

test("Rust parses provider, empty, blocked and malformed responses", async () => {
  assert.match((await runtime({ status: 403, body: "{}" }).explain({ selection: "word" }))[0].error, /rejected/);
  assert.match((await runtime({ status: 429, body: "{}" }).explain({ selection: "word" }))[0].error, /limit/);
  assert.match((await runtime({ body: sse("not JSON") }).explain({ selection: "word" }))[0].error, /unreadable/);
  assert.match((await runtime({ body: sse({ candidates: [{ finishReason: "MAX_TOKENS" }] }) }).explain({ selection: "word" }))[0].error, /no explanation/);
  assert.match((await runtime({ body: sse({ promptFeedback: { blockReason: "SAFETY" } }) }).explain({ selection: "word" }))[0].error, /declined/);
});

test("an overloaded model falls back to the second model once", async () => {
  const app = runtime({ status: [503] });
  assert.deepEqual((await app.explain({ selection: "a longer passage of text" })).at(-1), { done: true });
  assert.deepEqual(app.sent.map(([url]) => url.match(/models\/([^:]+)/)[1]), ["gemini-3.8-flash", "gemini-3.6-flash"]);
  const term = runtime({ status: [503] });
  await term.explain({ selection: "word" });
  assert.deepEqual(term.sent.map(([url]) => url.match(/models\/([^:]+)/)[1]), ["gemini-3.6-flash", "gemini-3.8-flash"]);
  const busy = runtime({ status: [503, 503], body: '{"error":{"message":"This model is currently experiencing high demand."}}' });
  assert.match((await busy.explain({ selection: "word" }))[0].error, /high demand/);
  assert.equal(busy.sent.length, 2);
  const limited = runtime({ status: 429, body: "{}" });
  await limited.explain({ selection: "word" });
  assert.equal(limited.sent.length, 1);
});

test("save-key stores each provider's key in local storage and leaves the others alone", async () => {
  const app = runtime();
  assert.equal((await app.handle({ type: "save-key", provider: "anthropic", key: "claude-key" })).ok, true);
  assert.deepEqual(JSON.parse(JSON.stringify(app.stored)), { geminiKey: "test-key", keys: { gemini: "test-key", anthropic: "claude-key" } });
  assert.equal(await app.handle({ type: "save-key", provider: "unknown", key: "x" }), undefined);
});

const claude = (extra = {}) => ({ provider: "anthropic", keys: { anthropic: "claude-key" }, ...extra });
const claudeStream = sse(
  { type: "message_start", message: { content: [] } },
  { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "" } },
  { type: "ping" },
  { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "A clear " } },
  { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "explanation." } },
  { type: "message_delta", delta: { stop_reason: "end_turn" } },
  { type: "message_stop" },
);
const responsesStream = sse(
  { type: "response.created" },
  { type: "response.reasoning_text.delta", delta: "thinking" },
  { type: "response.output_text.delta", delta: "A clear " },
  { type: "response.output_text.delta", delta: "explanation." },
  { type: "response.completed", response: { error: null } },
  "[DONE]",
);
const answer = [{ text: "A clear " }, { text: "explanation." }, { done: true }];
const plain = (value) => JSON.parse(JSON.stringify(value));

test("Claude gets a Messages request with browser access, low effort and a refusal fallback", async () => {
  const app = runtime({ settings: claude(), body: claudeStream });
  assert.deepEqual(await app.explain({ selection: "a longer selected phrase", context: "nearby words", title: "Page" }), answer);
  const [url, request] = app.sent[0];
  assert.equal(url, "https://api.anthropic.com/v1/messages");
  assert.equal(request.headers["x-api-key"], "claude-key");
  assert.equal(request.headers["anthropic-version"], "2026-10-21");
  assert.equal(request.headers["anthropic-dangerous-direct-browser-access"], "true");
  assert.equal(request.headers["anthropic-beta"], "server-side-fallback-2026-07-01");
  const body = JSON.parse(request.body);
  assert.equal(body.model, "claude-opus-5-5");
  assert.equal(body.fallbacks, "default");
  assert.deepEqual(body.output_config, { effort: "low" });
  assert.equal(body.stream, true);
  assert.equal("temperature" in body, false);
  assert.match(body.messages[0].content, /a longer selected phrase/);
});

test("a chosen model and effort are sent as picked, and a model without effort gets none", async () => {
  const picked = runtime({ settings: claude({ models: { anthropic: "claude-sonnet-5-5" }, efforts: { anthropic: "max" } }), body: claudeStream });
  await picked.explain({ selection: "word" });
  const body = JSON.parse(picked.sent[0][1].body);
  assert.equal(body.model, "claude-sonnet-5-5");
  assert.equal(body.output_config.effort, "max");
  const older = runtime({
    settings: claude({ models: { anthropic: "claude-haiku-4-5" }, modelLists: { anthropic: [{ id: "claude-haiku-4-5", efforts: [] }] } }),
    body: claudeStream,
  });
  await older.explain({ selection: "word" });
  const sent = JSON.parse(older.sent[0][1].body);
  assert.equal("output_config" in sent, false);
  assert.equal("fallbacks" in sent, false);
  assert.equal("anthropic-beta" in older.sent[0][1].headers, false);
});

test("Claude refusals and stream errors reach the reader", async () => {
  const refused = runtime({ settings: claude(), body: sse({ type: "message_delta", delta: { stop_reason: "refusal" } }) });
  assert.match((await refused.explain({ selection: "word" }))[0].error, /Claude declined/);
  const overloaded = runtime({ settings: claude(), body: sse({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }) });
  assert.equal((await overloaded.explain({ selection: "word" }))[0].error, "Overloaded");
  const rejected = runtime({ settings: claude(), status: 401, body: '{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}' });
  assert.match((await rejected.explain({ selection: "word" }))[0].error, /Claude rejected this key/);
  assert.match((await runtime({ settings: { provider: "anthropic" } }).explain({ selection: "word" }))[0].error, /Add your Claude API key/);
});

test("OpenAI, Grok and OpenRouter share the Responses request", async () => {
  const hosts = { openai: "https://api.openai.com/v1/responses", xai: "https://api.x.ai/v1/responses", openrouter: "https://openrouter.ai/api/v1/responses" };
  const models = { openai: "gpt-6-luna", xai: "grok-4.3", openrouter: "openrouter/auto" };
  for (const [provider, url] of Object.entries(hosts)) {
    const app = runtime({ settings: { provider, keys: { [provider]: "secret" } }, body: responsesStream });
    assert.deepEqual(await app.explain({ selection: "a longer selected phrase", context: "nearby words" }), answer);
    assert.equal(app.sent[0][0], url);
    assert.equal(app.sent[0][1].headers.Authorization, "Bearer secret");
    const body = JSON.parse(app.sent[0][1].body);
    assert.equal(body.model, models[provider]);
    assert.deepEqual(body.reasoning, { effort: "low" });
    assert.equal(body.store, provider === "openrouter" ? undefined : false);
    assert.match(body.input, /nearby words/);
  }
});

test("the automatic effort is dropped for a model without one, and retried without it on a 400", async () => {
  const router = runtime({
    settings: { provider: "openrouter", keys: { openrouter: "k" }, modelLists: { openrouter: [{ id: "openrouter/auto", efforts: [] }] } },
    body: responsesStream,
  });
  await router.explain({ selection: "word" });
  assert.equal("reasoning" in JSON.parse(router.sent[0][1].body), false);
  const retried = runtime({ settings: { provider: "openai", keys: { openai: "k" } }, status: [400], body: responsesStream });
  assert.deepEqual((await retried.explain({ selection: "word" })).at(-1), { done: true });
  assert.deepEqual(retried.sent.map(([, request]) => JSON.parse(request.body).reasoning), [{ effort: "low" }, undefined]);
  const picked = runtime({
    settings: { provider: "openai", keys: { openai: "k" }, efforts: { openai: "none" } },
    status: 400,
    body: '{"error":{"message":"Unsupported value: none"}}',
  });
  assert.equal((await picked.explain({ selection: "word" }))[0].error, "Unsupported value: none");
  assert.equal(picked.sent.length, 1);
});

test("list-models stores the provider's text models with their effort levels", async () => {
  const level = (supported) => ({ supported });
  const app = runtime({
    settings: claude(),
    body: JSON.stringify({ data: [
      { id: "claude-opus-5-5", display_name: "Claude Opus 5.5", capabilities: { effort: { supported: true, low: level(true), medium: level(true), high: level(true), xhigh: level(true), max: level(true) } } },
      { id: "claude-haiku-4-5", display_name: "Claude Haiku 4.5", capabilities: { effort: { supported: false, low: level(false), medium: level(false), high: level(false), xhigh: null, max: level(false) } } },
    ] }),
  });
  const expected = [
    { id: "claude-opus-5-5", name: "Claude Opus 5.5", efforts: ["low", "medium", "high", "xhigh", "max"] },
    { id: "claude-haiku-4-5", name: "Claude Haiku 4.5", efforts: [] },
  ];
  assert.deepEqual(plain(await app.handle({ type: "list-models", provider: "anthropic" })), { models: expected });
  assert.equal(app.sent[0][0], "https://api.anthropic.com/v1/models?limit=1000");
  assert.equal(app.sent[0][1].headers["x-api-key"], "claude-key");
  assert.deepEqual(plain(app.stored.modelLists), { anthropic: expected });

  const openai = runtime({ settings: { provider: "openai", keys: { openai: "k" } }, body: JSON.stringify({ data: [
    { id: "gpt-6-luna", created: 1 }, { id: "gpt-6.2-astra", created: 3 }, { id: "text-embedding-4", created: 2 }, { id: "gpt-realtime-2", created: 4 },
  ] }) });
  assert.deepEqual(plain((await openai.handle({ type: "list-models", provider: "openai" })).models), [{ id: "gpt-6.2-astra" }, { id: "gpt-6-luna" }]);

  const gemini = runtime({ body: JSON.stringify({ models: [
    { name: "models/gemini-3.8-flash", displayName: "Gemini 3.8 Flash", supportedGenerationMethods: ["generateContent"], thinking: true },
    { name: "models/gemini-embedding-2", displayName: "Embedding", supportedGenerationMethods: ["embedContent"] },
    { name: "models/gemini-3.1-flash-lite-image", displayName: "Image", supportedGenerationMethods: ["generateContent"] },
  ] }) });
  assert.deepEqual(plain((await gemini.handle({ type: "list-models", provider: "gemini" })).models), [{ id: "gemini-3.8-flash", name: "Gemini 3.8 Flash" }]);

  const router = runtime({ settings: { provider: "openrouter", keys: { openrouter: "k" } }, body: JSON.stringify({ data: [
    { id: "openrouter/auto", name: "Auto Router" },
    { id: "x-ai/grok-4.7", name: "Grok 4.7", reasoning: { supported_efforts: ["xhigh", "high", "medium", "low"], mandatory: true } },
    { id: "openai/gpt-6-luna", name: "GPT-6 Luna", reasoning: { supported_efforts: null } },
  ] }) });
  assert.deepEqual(plain((await router.handle({ type: "list-models", provider: "openrouter" })).models), [
    { id: "openrouter/auto", name: "Auto Router", efforts: [] },
    { id: "x-ai/grok-4.7", name: "Grok 4.7", efforts: ["xhigh", "high", "medium", "low"] },
    { id: "openai/gpt-6-luna", name: "GPT-6 Luna" },
  ]);

  const rejected = runtime({ settings: claude(), status: 401, body: "{}" });
  assert.match((await rejected.handle({ type: "list-models", provider: "anthropic" })).error, /Claude rejected this key/);
});
