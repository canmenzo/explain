// Shared by the background script and the popup.
const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const bearer = (key) => ({ Authorization: `Bearer ${key}` });

// models() turns a provider's model list into { id, name?, efforts? }. A missing efforts means
// the provider's own list applies; an empty one means the model has no effort setting.
const PROVIDERS = {
  gemini: {
    name: "Google Gemini",
    keyUrl: "https://aistudio.google.com/apikey",
    free: true,
    origin: "https://generativelanguage.googleapis.com/*",
    efforts: ["minimal", "low", "medium", "high", "xhigh"],
    // Passages and short terms start on different models; the other is tried when the first is overloaded.
    auto: (term) => (term ? ["gemini-3.6-flash", "gemini-3.8-flash"] : ["gemini-3.8-flash", "gemini-3.6-flash"]),
    autoEfforts: ["low", "medium", "high"],
    url: (model) => `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`,
    headers: (key) => ({ "x-goog-api-key": key }),
    refine(body) {
      delete body.model;
    },
    modelsUrl: "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000",
    models: (json) => json.models
      .filter((model) => model.supportedGenerationMethods?.includes("generateContent") && /^models\/gemini-/.test(model.name) && !/image|tts|audio|live|embedding/.test(model.name))
      .map((model) => ({ id: model.name.slice(7), name: model.displayName, ...(model.thinking === false && { efforts: [] }) })),
  },
  anthropic: {
    name: "Claude",
    keyUrl: "https://platform.claude.com/settings/keys",
    origin: "https://api.anthropic.com/*",
    efforts: ["low", "medium", "high", "xhigh", "max"],
    auto: () => ["claude-opus-5-5"],
    url: () => "https://api.anthropic.com/v1/messages",
    // Anthropic refuses requests that carry a browser Origin unless this header opts in.
    headers: (key) => ({ "x-api-key": key, "anthropic-version": "2026-10-21", "anthropic-dangerous-direct-browser-access": "true" }),
    // These models can decline a request outright; the fallback reruns it on another Claude model.
    refine(body, headers) {
      if (!/^claude-(fable|mythos|opus)-5|^claude-sonnet-5-5/.test(body.model)) return;
      body.fallbacks = "default";
      headers["anthropic-beta"] = "server-side-fallback-2026-07-01";
    },
    modelsUrl: "https://api.anthropic.com/v1/models?limit=1000",
    models: (json) => json.data.map((model) => ({
      id: model.id,
      name: model.display_name,
      efforts: EFFORTS.filter((level) => model.capabilities?.effort?.[level]?.supported),
    })),
  },
  openai: {
    name: "OpenAI",
    keyUrl: "https://platform.openai.com/api-keys",
    origin: "https://api.openai.com/*",
    efforts: EFFORTS,
    auto: () => ["gpt-6-luna"],
    url: () => "https://api.openai.com/v1/responses",
    headers: bearer,
    modelsUrl: "https://api.openai.com/v1/models",
    // The list carries no model type, so everything that is not a text model is dropped by name.
    models: (json) => json.data
      .filter((model) => /^(gpt-|o\d|chatgpt-)/.test(model.id) && !/audio|realtime|image|tts|transcribe|embedding|moderation|search|instruct/.test(model.id))
      .sort((a, b) => b.created - a.created)
      .map((model) => ({ id: model.id })),
  },
  xai: {
    name: "Grok",
    keyUrl: "https://console.x.ai",
    origin: "https://api.x.ai/*",
    efforts: ["none", "low", "medium", "high", "xhigh"],
    auto: () => ["grok-4.3"],
    url: () => "https://api.x.ai/v1/responses",
    headers: bearer,
    modelsUrl: "https://api.x.ai/v1/models",
    models: (json) => json.data
      .filter((model) => !/imag|video/.test(model.id))
      .map((model) => ({ id: model.id, ...(model.capabilities?.reasoning_effort && { efforts: model.capabilities.reasoning_effort }) })),
  },
  openrouter: {
    name: "OpenRouter",
    keyUrl: "https://openrouter.ai/settings/keys",
    origin: "https://openrouter.ai/*",
    efforts: EFFORTS,
    auto: () => ["openrouter/auto"],
    url: () => "https://openrouter.ai/api/v1/responses",
    headers: bearer,
    modelsUrl: "https://openrouter.ai/api/v1/models",
    models: (json) => json.data.map((model) => ({
      id: model.id,
      name: model.name,
      ...(!model.reasoning ? { efforts: [] } : model.reasoning.supported_efforts && { efforts: model.reasoning.supported_efforts }),
    })),
  },
};

async function loadSettings(api) {
  const stored = await api.storage.local.get(["geminiKey", "keys", "provider", "models", "efforts", "modelLists"]);
  return {
    provider: stored.provider in PROVIDERS ? stored.provider : "gemini",
    // Keys saved before 1.3.0 live in geminiKey.
    keys: { ...(stored.geminiKey && { gemini: stored.geminiKey }), ...stored.keys },
    models: stored.models ?? {},
    efforts: stored.efforts ?? {},
    modelLists: stored.modelLists ?? {},
  };
}
