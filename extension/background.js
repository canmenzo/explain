// Chrome loads the shared provider table here; Firefox lists it in the manifest.
globalThis.importScripts?.("providers.js");

const api = globalThis.browser ?? globalThis.chrome;
const MENU_ID = "explain-selection";
let corePromise;

api.runtime.onInstalled.addListener(() => api.contextMenus.removeAll().then(() => {
  api.contextMenus.create({ id: MENU_ID, title: "Explain", contexts: ["selection"] });
}));

api.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== MENU_ID || tab?.id === undefined) return;
  const { provider, keys } = await loadSettings(api);
  if (!keys[provider]) api.action.openPopup?.()?.catch(() => {});
  const message = { type: "explain", selection: info.selectionText ?? "" };
  // Selections inside cross-origin frames are outside activeTab, so fall back to the top frame.
  for (const frameId of new Set([info.frameId ?? 0, 0])) {
    try {
      await api.scripting.executeScript({ target: { tabId: tab.id, frameIds: [frameId] }, files: ["content.js"] });
      await api.tabs.sendMessage(tab.id, message, { frameId });
      return;
    } catch {}
  }
});

api.runtime.onMessage.addListener((message) => {
  if (!(message?.provider in PROVIDERS)) return;
  if (message.type === "save-key" && typeof message.key === "string") {
    return loadSettings(api)
      .then(({ keys }) => api.storage.local.set({ keys: { ...keys, [message.provider]: message.key } }))
      .then(() => ({ ok: true }));
  }
  if (message.type === "list-models") return listModels(message.provider);
});

async function listModels(id) {
  const provider = PROVIDERS[id];
  const { keys, modelLists } = await loadSettings(api);
  try {
    const response = await fetch(provider.modelsUrl, { headers: provider.headers(keys[id]) });
    if (!response.ok) return { error: (await loadCore()).parseResponse(id, response.status, await response.text()).error };
    const models = provider.models(await response.json());
    await api.storage.local.set({ modelLists: { ...modelLists, [id]: models } });
    return { models };
  } catch {
    return { error: `Could not load the ${provider.name} model list. Check your connection and try again.` };
  }
}

api.runtime.onConnect.addListener((port) => {
  if (port.name !== "explain") return;
  const controller = new AbortController();
  port.onDisconnect.addListener(() => controller.abort());
  port.onMessage.addListener((message) => {
    const send = (value) => {
      if (!controller.signal.aborted) port.postMessage(value);
    };
    stream(message, send, controller.signal).catch(() => {
      send({ error: "Could not reach your AI provider. Check your connection and try again." });
    });
  });
});

async function stream(message, send, signal) {
  const core = await loadCore();
  const selection = typeof message?.selection === "string" ? message.selection : "";
  const state = core.transition(0, 1);
  if (!state || !core.isValidSelection(selection)) return send({ error: "Select some text first." });
  const requesting = core.transition(state, 2);
  const fail = (error) => {
    core.transition(requesting, 4);
    send({ error });
  };
  const { provider: id, keys, models, efforts, modelLists } = await loadSettings(api);
  const provider = PROVIDERS[id];
  if (!keys[id]) return fail(`Add your ${provider.name} API key first. Click the Explain icon in your toolbar.`);
  const term = core.isTerm(selection);
  const candidates = models[id] ? [models[id]] : provider.auto(term);
  let response;
  for (const [index, model] of candidates.entries()) {
    // A level the user picked is sent as is. The automatic one is dropped when the model rejects it.
    for (const effort of new Set(efforts[id] ? [efforts[id]] : [autoEffort(id, model, term, modelLists[id]), ""])) {
      const body = core.buildRequest(
        id,
        model,
        effort,
        typeof message.title === "string" ? message.title : "",
        typeof message.context === "string" ? message.context : "",
        selection,
      );
      if (body.error) return fail(body.error);
      const headers = { "Content-Type": "application/json", ...provider.headers(keys[id]) };
      provider.refine?.(body, headers);
      response = await fetch(provider.url(model), { method: "POST", headers, body: JSON.stringify(body), signal });
      if (response.status !== 400) break;
    }
    if (response.ok || ![500, 503, 529].includes(response.status) || index === candidates.length - 1) break;
  }
  if (!response.ok) return fail(core.parseResponse(id, response.status, await response.text()).error);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let answered = false;
  for (;;) {
    const { done, value } = await reader.read();
    buffer += decoder.decode(value, { stream: !done });
    const events = buffer.split(/\r?\n\r?\n/);
    buffer = done ? "" : events.pop();
    for (const event of events) {
      const data = event.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).join("\n");
      if (!data || data === "[DONE]") continue;
      const chunk = core.parseChunk(id, data);
      if (chunk.error) return fail(chunk.error);
      if (chunk.text) {
        answered = true;
        send({ text: chunk.text });
      }
    }
    if (done) break;
  }
  if (!answered) return fail(`${provider.name} returned no explanation. Try again.`);
  core.transition(requesting, 3);
  send({ done: true });
}

// Explanations are short, so the lowest effort a model offers keeps them quick.
function autoEffort(id, model, term, list) {
  // gemini-3.6-flash is the only automatic model that accepts "minimal".
  if (id === "gemini" && term && model === "gemini-3.6-flash") return "minimal";
  const known = list?.find((entry) => entry.id === model)?.efforts;
  return !known || known.includes("low") ? "low" : "";
}

function loadCore() {
  corePromise ??= fetch(api.runtime.getURL("core.wasm"))
    .then((response) => response.arrayBuffer())
    .then((bytes) => WebAssembly.instantiate(bytes, {}))
    .then(({ instance }) => makeCore(instance.exports));
  return corePromise;
}

function makeCore(wasm) {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  function invokeJson(name, prefix, values) {
    const encoded = values.map((value) => encoder.encode(value));
    const pointers = encoded.map((bytes) => wasm.allocate(bytes.length) >>> 0);
    const capacity = 100000;
    const output = wasm.allocate(capacity) >>> 0;
    try {
      encoded.forEach((bytes, index) => new Uint8Array(wasm.memory.buffer).set(bytes, pointers[index]));
      const args = prefix.concat(pointers.flatMap((pointer, index) => [pointer, encoded[index].length]), [output, capacity]);
      const length = wasm[name](...args);
      return JSON.parse(decoder.decode(new Uint8Array(wasm.memory.buffer, output, length)));
    } finally {
      pointers.forEach((pointer, index) => wasm.release(pointer, encoded[index].length));
      wasm.release(output, capacity);
    }
  }

  function check(name, text) {
    const bytes = encoder.encode(text);
    const pointer = wasm.allocate(bytes.length) >>> 0;
    try {
      new Uint8Array(wasm.memory.buffer).set(bytes, pointer);
      return wasm[name](pointer, bytes.length) === 1;
    } finally {
      wasm.release(pointer, bytes.length);
    }
  }

  return {
    transition: wasm.transition,
    isValidSelection: (text) => check("selection_is_valid", text),
    isTerm: (text) => check("selection_is_term", text),
    buildRequest(provider, model, effort, title, context, selection) {
      return invokeJson("build_request", [], [provider, model, effort, title, context, selection]);
    },
    parseResponse(provider, status, body) {
      return invokeJson("parse_response", [status], [provider, body]);
    },
    parseChunk(provider, data) {
      return invokeJson("parse_chunk", [], [provider, data]);
    },
  };
}
