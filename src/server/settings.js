// Settings schema, defaults, merging and secret masking.
// Secrets (API keys, OpenCode password) never leave the server in clear text:
// the browser sees "••••last4" and sends back the same mask when unchanged.
import path from "node:path";
import { dataDir } from "./paths.js";

export const MASK_PREFIX = "••••";

export const STYLE_PRESETS = {
  default: "",
  concise: "Be brief and efficient. Lead with the answer, skip preamble, use as few words as the question needs.",
  candid:
    "Be brutally honest and direct. Challenge weak assumptions, point out flaws and contradictions, and never offer empty praise or sugarcoating.",
  friendly: "Be warm, encouraging and conversational, while staying accurate.",
  professional: "Be precise, formal and polished, like a senior consultant writing to a client.",
  nerdy: "Be enthusiastic about details. Explain the underlying mechanisms and include relevant technical depth.",
  socratic: "Teach by asking guiding questions before giving answers, unless the user explicitly asks for the answer.",
};

// Providers you can add with your own key. Google AI Studio (Gemini) is not
// here: it is built in, uses the key from Settings → Models (shared with live
// voice), and is the default when nothing else is connected.
// models: a starting list you can edit; nothing is fetched unless you ask.
// search: how "Search the web" works with this provider ("native" uses the
// provider's own search, otherwise OpenChat searches and passes the results).
export const API_PRESETS = {
  freellmapi: {
    kind: "openai",
    name: "FreeLLMAPI",
    baseUrl: "http://127.0.0.1:3001/v1",
    ports: [3001, 31415], // Docker / from source use 3001; the desktop app uses 31415
    models: ["auto", "auto:fast", "auto:smart"],
    recommended: true,
    router: true, // pools many upstream models: see availability.js classifyRouter
    local: true,
    keyHint: "Your unified key from FreeLLMAPI's Keys page (starts with freellmapi-)",
    about: "Free. Pools the free tiers of dozens of providers behind one key and picks a working model for you. Runs on your computer (desktop app or Docker): install it from github.com/tashfeenahmed/freellmapi, add a few free provider keys in its dashboard, then paste its unified key here.",
    keyUrl: "https://github.com/tashfeenahmed/freellmapi",
  },
  openrouter: {
    kind: "openai",
    name: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    models: ["openrouter/auto", "deepseek/deepseek-chat", "moonshotai/kimi-k2", "z-ai/glm-4.6"],
    search: "openrouter",
    about: "One key for hundreds of models from every major lab, some free.",
    keyUrl: "https://openrouter.ai/keys",
  },
  nvidia: {
    kind: "openai",
    name: "NVIDIA NIM",
    baseUrl: "https://integrate.api.nvidia.com/v1",
    models: ["meta/llama-3.3-70b-instruct", "moonshotai/kimi-k2.6", "deepseek-ai/deepseek-r1", "google/gemma-4-31b-it"],
    about: "Free developer access to many open models hosted by NVIDIA.",
    keyUrl: "https://build.nvidia.com",
  },
  tokenrouter: {
    kind: "openai",
    name: "TokenRouter",
    baseUrl: "http://127.0.0.1:7050/v1",
    ports: [7050],
    models: [],
    local: true,
    router: true,
    keyHint: "An incoming token created in TokenRouter's admin page",
    about: "Self-hosted router: one endpoint in front of your own provider keys. Model names look like provider/model.",
    keyUrl: "https://github.com/lkarlslund/tokenrouter",
  },
  deepseek: { kind: "openai", name: "DeepSeek", baseUrl: "https://api.deepseek.com/v1", models: ["deepseek-chat", "deepseek-reasoner"], keyUrl: "https://platform.deepseek.com/api_keys" },
  anthropic: {
    kind: "anthropic",
    name: "Anthropic (Claude)",
    baseUrl: "https://api.anthropic.com",
    models: ["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5"],
    search: "native",
    keyUrl: "https://console.anthropic.com/settings/keys",
  },
  openai: { kind: "openai", name: "OpenAI", baseUrl: "https://api.openai.com/v1", models: ["gpt-5", "gpt-5-mini", "gpt-4.1"], keyUrl: "https://platform.openai.com/api-keys" },
  kimi: { kind: "openai", name: "Kimi (Moonshot)", baseUrl: "https://api.moonshot.ai/v1", models: ["kimi-k2.6", "kimi-k2-thinking"], keyUrl: "https://platform.moonshot.ai/console/api-keys" },
  zai: { kind: "openai", name: "Z.ai (GLM)", baseUrl: "https://api.z.ai/api/paas/v4", models: ["glm-4.6", "glm-4.5-air"], keyUrl: "https://z.ai/manage-apikey/apikey-list" },
  groq: { kind: "openai", name: "Groq", baseUrl: "https://api.groq.com/openai/v1", models: ["llama-3.3-70b-versatile"], keyUrl: "https://console.groq.com/keys" },
  mistral: { kind: "openai", name: "Mistral", baseUrl: "https://api.mistral.ai/v1", models: ["mistral-large-latest", "mistral-small-latest"], keyUrl: "https://console.mistral.ai/api-keys" },
  xai: { kind: "openai", name: "xAI (Grok)", baseUrl: "https://api.x.ai/v1", models: ["grok-4"], keyUrl: "https://console.x.ai" },
  ollama: { kind: "openai", name: "Ollama (local)", baseUrl: "http://127.0.0.1:11434/v1", ports: [11434], models: [], local: true },
  lmstudio: { kind: "openai", name: "LM Studio (local)", baseUrl: "http://127.0.0.1:1234/v1", ports: [1234], models: [], local: true },
  local: { kind: "openai", name: "Local model server", baseUrl: "http://127.0.0.1:8080/v1", models: [], local: true },
  custom: { kind: "openai", name: "Custom (OpenAI-compatible)", baseUrl: "", models: [] },
};

// Built-in default provider: Google AI Studio.
export const GEMINI_ID = "gemini";
export const GEMINI_DEFAULT_MODEL = "gemini-flash-latest";
export const GEMINI_MODELS = ["gemini-flash-latest", "gemini-pro-latest", "gemini-flash-lite-latest"];

export function defaultSettings() {
  return {
    version: 4,
    general: {
      simpleMode: true, // beginner-friendly UI and plain-language replies
      openAsApp: true, // the app-menu launcher opens OpenChat in its own window (with its icon)
      showAdvanced: false,
      sendOnEnter: true,
      autoScroll: true,
      notifications: false,
      sound: false,
      voice: { name: "", rate: 1 },
      dictationLanguage: "",
    },
    appearance: {
      theme: "oc-2",
      mode: "dark", // dark | light | system
      fontSize: 14,
      density: "comfortable", // comfortable | compact
      chatWidth: "normal", // narrow | normal | wide
      codeWrap: false,
      showTimestamps: false,
      showReasoning: true,
      showTokenUsage: false,
    },
    profile: {
      nickname: "",
      occupation: "",
      about: "",
    },
    personalization: {
      enabled: true,
      customInstructions: "",
      style: "default",
      warmth: "default", // more | default | less
      enthusiasm: "default",
      headersAndLists: "default",
      emoji: "default",
      responseLength: "auto", // auto | short | medium | long
      language: "", // empty = match the user
    },
    memory: {
      enabled: true, // reference saved memories
      autoSave: true, // let the model save memories
      referenceChatHistory: true,
      historyDepth: 8,
    },
    model: {
      selected: "", // "gemini/<model>" | "api:<connectionId>/<model>"; empty = Gemini's default
      webSearch: false, // search the web for every message (the composer globe toggles it per message)
      geminiModels: [], // extra Gemini model ids added by hand
      titleModel: "", // empty = same as selected
      temperature: null,
      maxTokens: null, // null = the provider's own limit (Claude needs one: 16000 is used there)
      autoTitle: true,
      systemPromptExtra: "",
    },
    connections: [], // [{ id, preset, kind, name, baseUrl, apiKey, models: [], enabled }]
    agents: {
      opencode: {
        enabled: true,
        baseUrl: "http://127.0.0.1:4096",
        username: "opencode",
        password: "",
        directory: "", // project folder for delegated tasks; empty = OpenCode server's own cwd
        agent: "build",
        model: "", // "<providerID>/<modelID>" for delegated tasks; empty = OpenCode default
        autoStart: true, // start OpenCode (2.x service or 1.x serve) whenever OpenChat needs it and nothing answers
        binary: "opencode",
      },
    },
    delegation: {
      confirmBeforeSend: true,
      includeContext: true,
      autoSummarize: true,
      autoApprovePermissions: false,
      notifyOnComplete: true,
      maxContextMessages: 12,
    },
    mcp: {
      allowReadConversations: true,
      allowWriteMessages: true,
      allowReadMemory: true,
      allowWriteMemory: true,
      allowAskUser: true,
    },
    data: {
      saveHistory: true,
    },
    live: {
      apiKey: "", // Gemini API key (aistudio.google.com)
      model: "", // empty = pick the best live-capable model automatically
      voice: "Puck",
      language: "", // e.g. en-US; empty = automatic
      showCaptions: true,
    },
    updates: {
      auto: true,
      checkHours: 6,
    },
  };
}

function isObj(v) {
  return v && typeof v === "object" && !Array.isArray(v);
}

// Deep merge `patch` into `base`, but only for keys present in `shape`
// (so unknown junk from a request body can't grow the settings file).
export function mergeKnown(shape, base, patch) {
  const out = structuredClone(base);
  if (!isObj(patch)) return out;
  for (const [k, v] of Object.entries(patch)) {
    if (!(k in shape)) continue;
    if (isObj(shape[k]) && isObj(v)) out[k] = mergeKnown(shape[k], base[k] ?? {}, v);
    else if (Array.isArray(shape[k])) out[k] = Array.isArray(v) ? v : out[k];
    else if (shape[k] === null || typeof v === typeof shape[k] || v === null) out[k] = v;
  }
  return out;
}

export function normalizeSettings(raw) {
  const defaults = defaultSettings();
  const merged = mergeKnown(defaults, defaults, raw || {});
  // v2: auto-start became the default. Older setups saved it off when they
  // couldn't find OpenCode, which left people with "can't load models".
  if (raw && Object.keys(raw).length && !(Number(raw.version) >= 2)) merged.agents.opencode.autoStart = true;
  // v3: chat no longer goes through OpenCode's models; Gemini is the default.
  if (/^opencode:/.test(merged.model.selected)) merged.model.selected = "";
  // v4: stop asking every provider for 16000-token replies by default; free
  // models often allow less and reject (or fail over on) the request.
  if (raw && Object.keys(raw).length && !(Number(raw.version) >= 4) && merged.model.maxTokens === 16000) merged.model.maxTokens = null;
  merged.version = defaults.version;
  merged.connections = (Array.isArray(raw?.connections) ? raw.connections : []).map(normalizeConnection).filter(Boolean);
  return merged;
}

export function normalizeConnection(c) {
  if (!isObj(c)) return null;
  const preset = API_PRESETS[c.preset] ? c.preset : "custom";
  const kind = c.kind === "anthropic" ? "anthropic" : "openai";
  return {
    id: typeof c.id === "string" && /^[a-z0-9_-]{1,40}$/i.test(c.id) ? c.id : `conn_${Math.random().toString(36).slice(2, 10)}`,
    preset,
    kind,
    name: String(c.name || API_PRESETS[preset].name).slice(0, 80),
    baseUrl: fixLocalHost(String(c.baseUrl || API_PRESETS[preset].baseUrl).trim().replace(/\/+$/, "")),
    apiKey: typeof c.apiKey === "string" ? c.apiKey : "",
    models: Array.isArray(c.models) ? [...new Set(c.models.filter((m) => typeof m === "string" && m.trim()).map((m) => m.trim()))].slice(0, 500) : [...(API_PRESETS[preset].models || [])],
    enabled: c.enabled !== false,
    listAll: c.listAll === true, // also offer every model the provider lists ("Show all models")
  };
}

// "localhost" can resolve to the IPv6 address first while a local server (or a
// Docker port mapping) listens on IPv4 only; 127.0.0.1 always reaches it.
function fixLocalHost(url) {
  return url.replace(/^(https?:\/\/)localhost(?=[:/]|$)/i, "$1127.0.0.1");
}

export function maskSecret(s) {
  if (!s) return "";
  return MASK_PREFIX + s.slice(-4);
}

export function publicSettings(settings) {
  const s = structuredClone(settings);
  s.connections = s.connections.map((c) => ({ ...c, apiKey: maskSecret(c.apiKey), hasKey: !!c.apiKey }));
  s.agents.opencode.password = maskSecret(s.agents.opencode.password);
  s.live.hasKey = !!s.live.apiKey;
  s.live.apiKey = maskSecret(s.live.apiKey);
  return s;
}

// Apply a patch from the browser, keeping existing secrets when the mask comes back.
export function applySettingsPatch(current, patch) {
  const next = mergeKnown(defaultSettings(), current, patch);
  const pw = patch?.agents?.opencode?.password;
  if (typeof pw === "string" && pw.startsWith(MASK_PREFIX)) next.agents.opencode.password = current.agents.opencode.password;
  const gk = patch?.live?.apiKey;
  if (typeof gk === "string" && gk.startsWith(MASK_PREFIX)) next.live.apiKey = current.live.apiKey;
  if (typeof gk === "string" && !gk.startsWith(MASK_PREFIX)) next.live.apiKey = gk.trim();
  if (Array.isArray(patch?.connections)) {
    next.connections = patch.connections
      .map((c) => {
        const old = current.connections.find((o) => o.id === c?.id);
        const key = typeof c?.apiKey === "string" && c.apiKey.startsWith(MASK_PREFIX) ? old?.apiKey || "" : c?.apiKey;
        return normalizeConnection({ ...c, apiKey: key });
      })
      .filter(Boolean);
  } else {
    next.connections = current.connections;
  }
  return normalizeSettings(next);
}
