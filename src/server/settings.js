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

export const API_PRESETS = {
  openai: { kind: "openai", name: "OpenAI", baseUrl: "https://api.openai.com/v1" },
  anthropic: { kind: "anthropic", name: "Anthropic", baseUrl: "https://api.anthropic.com" },
  openrouter: { kind: "openai", name: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1" },
  gemini: { kind: "openai", name: "Google Gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai" },
  groq: { kind: "openai", name: "Groq", baseUrl: "https://api.groq.com/openai/v1" },
  deepseek: { kind: "openai", name: "DeepSeek", baseUrl: "https://api.deepseek.com/v1" },
  mistral: { kind: "openai", name: "Mistral", baseUrl: "https://api.mistral.ai/v1" },
  xai: { kind: "openai", name: "xAI", baseUrl: "https://api.x.ai/v1" },
  ollama: { kind: "openai", name: "Ollama (local)", baseUrl: "http://127.0.0.1:11434/v1" },
  lmstudio: { kind: "openai", name: "LM Studio (local)", baseUrl: "http://127.0.0.1:1234/v1" },
  custom: { kind: "openai", name: "Custom (OpenAI-compatible)", baseUrl: "" },
};

export function defaultSettings() {
  return {
    version: 2,
    general: {
      simpleMode: true, // beginner-friendly UI and plain-language replies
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
      selected: "", // "opencode:<providerID>/<modelID>" | "api:<connectionId>/<model>"
      titleModel: "", // empty = same as selected
      temperature: null,
      maxTokens: 16000,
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
        autoStart: true, // start `opencode serve` whenever OpenChat needs it and nothing answers
        binary: "opencode",
        chatDirectory: path.join(dataDir(), "chat-workspace"),
        useChatAgent: true,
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
    baseUrl: String(c.baseUrl || API_PRESETS[preset].baseUrl).replace(/\/+$/, ""),
    apiKey: typeof c.apiKey === "string" ? c.apiKey : "",
    models: Array.isArray(c.models) ? c.models.filter((m) => typeof m === "string").slice(0, 500) : [],
    enabled: c.enabled !== false,
  };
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
