const api = globalThis.browser ?? globalThis.chrome;
const main = document.querySelector("main");
const ready = document.querySelector("#ready");
const form = document.querySelector("#key-form");
const input = document.querySelector("#api-key");
const save = form.querySelector(".save");
const saveLabel = save.querySelector(".save-label");
const replace = document.querySelector("#replace");
const cancel = document.querySelector("#cancel");
const status = document.querySelector("#status");
const keyError = document.querySelector("#key-error");
const toggleKey = document.querySelector("#toggle-key");
const providerSelect = document.querySelector("#provider");
const modelSelect = document.querySelector("#model");
const effortSelect = document.querySelector("#effort");
const refresh = document.querySelector("#refresh");
const grant = document.querySelector("#grant");
const keyLabel = document.querySelector("#key-label");
const keyLink = document.querySelector("#key-link");
const manifest = api.runtime.getManifest();
const EFFORT_LABELS = { none: "None", minimal: "Minimal", low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max" };
let settings;

const id = () => settings.provider;
const provider = () => PROVIDERS[id()];
const option = (value, label) => new Option(label, value);

function showStatus(message, state = "") {
  status.textContent = message;
  status.dataset.state = state;
}

// setup: no key yet. ready: key saved. replacing: key saved and the form is open to swap it.
function render(state) {
  main.dataset.state = state;
  ready.hidden = state === "setup";
  form.hidden = state === "ready";
  replace.hidden = state !== "ready";
  replace.setAttribute("aria-expanded", String(state === "replacing"));
  cancel.hidden = state !== "replacing";
  input.placeholder = state === "replacing" ? "Paste a new key" : "Paste your key";
  if (state !== "ready") input.focus();
}

function resetInput() {
  input.value = "";
  input.removeAttribute("aria-invalid");
  keyError.hidden = true;
  setVisible(false);
}

function setVisible(visible) {
  input.type = visible ? "text" : "password";
  toggleKey.setAttribute("aria-label", visible ? "Hide API key" : "Show API key");
  toggleKey.setAttribute("aria-pressed", String(visible));
}

function store(name, value) {
  settings[name] = { ...settings[name], [id()]: value };
  return api.storage.local.set({ [name]: settings[name] });
}

function fillModels() {
  const list = settings.modelLists[id()] ?? [];
  const chosen = settings.models[id()] ?? "";
  modelSelect.replaceChildren(
    option("", "Automatic (recommended)"),
    ...list.map((model) => option(model.id, model.name && model.name !== model.id ? `${model.name} (${model.id})` : model.id)),
  );
  // A saved model can be missing from a list that failed to load or has since changed.
  if (chosen && !list.some((model) => model.id === chosen)) modelSelect.append(option(chosen, chosen));
  modelSelect.value = chosen;
  fillEfforts();
}

function fillEfforts() {
  const { auto, autoEfforts, efforts } = provider();
  const chosen = settings.models[id()];
  const entry = settings.modelLists[id()]?.find((model) => model.id === (chosen || auto(false)[0]));
  const levels = (!chosen && autoEfforts) || entry?.efforts || efforts;
  effortSelect.replaceChildren(option("", "Automatic"), ...EFFORTS.filter((level) => levels.includes(level)).map((level) => option(level, EFFORT_LABELS[level])));
  effortSelect.disabled = !levels.length;
  const saved = settings.efforts[id()] ?? "";
  effortSelect.value = levels.includes(saved) ? saved : "";
  if (saved && !effortSelect.value) store("efforts", "");
}

async function loadModels() {
  refresh.disabled = true;
  refresh.textContent = "Updating…";
  const result = await api.runtime.sendMessage({ type: "list-models", provider: id() }).catch(() => null);
  refresh.disabled = false;
  refresh.textContent = "Update list";
  if (!result?.models) return showStatus(result?.error ?? "Could not load the model list. Try again.", "error");
  settings.modelLists[id()] = result.models;
  fillModels();
}

// Draws everything that depends on the chosen provider.
async function show(state) {
  const { name, keyUrl, free, origin } = provider();
  const saved = Boolean(settings.keys[id()]);
  providerSelect.value = id();
  keyLabel.textContent = `${name} API key`;
  keyLink.href = keyUrl;
  keyLink.firstChild.textContent = free ? "Get a free key" : "Get a key";
  render(state ?? (saved ? "ready" : "setup"));
  fillModels();
  if (!saved) return;
  const allowed = await api.permissions.contains({ origins: [origin] });
  grant.hidden = allowed;
  grant.textContent = `Allow access to ${new URL(origin).host}`;
  if (allowed && !settings.modelLists[id()]) loadModels();
}

providerSelect.append(...Object.entries(PROVIDERS).map(([value, { name }]) => option(value, name)));

loadSettings(api).then((value) => {
  settings = value;
  return show();
}).catch(() => {
  settings = { provider: "gemini", keys: {}, models: {}, efforts: {}, modelLists: {} };
  show();
  showStatus("Could not read your saved settings. Reopen Explain to try again.", "error");
});

providerSelect.addEventListener("change", () => {
  settings.provider = providerSelect.value;
  api.storage.local.set({ provider: id() });
  resetInput();
  showStatus("");
  show();
});

modelSelect.addEventListener("change", () => {
  store("models", modelSelect.value);
  fillEfforts();
});

effortSelect.addEventListener("change", () => store("efforts", effortSelect.value));

refresh.addEventListener("click", () => {
  showStatus("");
  loadModels();
});

grant.addEventListener("click", async () => {
  if (await api.permissions.request({ origins: [provider().origin] })) show();
});

toggleKey.addEventListener("click", () => setVisible(input.type === "password"));

replace.addEventListener("click", () => {
  showStatus("");
  render("replacing");
});

cancel.addEventListener("click", () => {
  resetInput();
  showStatus("");
  render("ready");
  replace.focus();
});

input.addEventListener("input", () => {
  input.removeAttribute("aria-invalid");
  keyError.hidden = true;
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const key = input.value.trim();
  if (!key) {
    keyError.textContent = `Paste your ${provider().name} API key to continue.`;
    keyError.hidden = false;
    input.setAttribute("aria-invalid", "true");
    input.focus();
    return;
  }
  // The browser only shows this prompt from inside the click, and the prompt can close the popup,
  // so the key is sent off before anything is awaited.
  const allowed = api.permissions.request({ origins: [provider().origin] }).catch(() => false);
  const saving = api.runtime.sendMessage({ type: "save-key", provider: id(), key });
  save.disabled = true;
  saveLabel.textContent = "Saving…";
  form.setAttribute("aria-busy", "true");
  showStatus("");
  try {
    const result = await saving;
    if (result?.ok) {
      settings.keys[id()] = key;
      delete settings.modelLists[id()];
      await allowed;
      resetInput();
      await show("ready");
      replace.focus();
      showStatus("Key saved.", "success");
    } else {
      showStatus("Could not save the key. Try again.", "error");
    }
  } catch {
    showStatus("Could not save the key. Reopen Explain and try again.", "error");
  } finally {
    save.disabled = false;
    saveLabel.textContent = "Save key";
    form.removeAttribute("aria-busy");
  }
});

document.querySelector("#version").textContent = `v${manifest.version}`;
