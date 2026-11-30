// Model catalog and routing. Chat runs on Google AI Studio (Gemini, built in and
// the default) or on any provider the user added a key for. OpenCode is only
// the coding helper; chat does not use its models.
import { streamOpenAI, listOpenAIModels } from "./openai.js";
import { streamAnthropic, listAnthropicModels } from "./anthropic.js";
import { streamGemini, listGeminiModels } from "./gemini.js";
import { API_PRESETS, GEMINI_ID, GEMINI_DEFAULT_MODEL, GEMINI_MODELS } from "../settings.js";

// "gemini/<model>"  or  "api:<connectionId>/<model>"
export function parseSelection(sel) {
  if (typeof sel !== "string") return null;
  let m = /^gemini\/(.+)$/.exec(sel);
  if (m) return { kind: "gemini", model: m[1] };
  m = /^api:([^/]+)\/(.+)$/.exec(sel);
  return m ? { kind: "api", connectionId: m[1], model: m[2] } : null;
}

const prettyGemini = (id) =>
  ({ "gemini-flash-latest": "Gemini Flash (latest)", "gemini-pro-latest": "Gemini Pro (latest)", "gemini-flash-lite-latest": "Gemini Flash-Lite (latest)" })[id] || id;

export class ModelCatalog {
  constructor({ getSettings }) {
    this.getSettings = getSettings;
    this.cache = { at: 0, data: null };
  }

  invalidate() {
    this.cache = { at: 0, data: null };
  }

  async list({ refresh = false } = {}) {
    if (!refresh && this.cache.data && Date.now() - this.cache.at < 30000) return this.cache.data;
    const settings = this.getSettings();
    const models = [];
    const errors = [];
    const hasGemini = !!settings.live.apiKey;
    // Built-in Gemini: the curated aliases, anything added by hand, and (when
    // Google answers) the other text models this key can use.
    const gem = new Map();
    for (const id of [...GEMINI_MODELS, ...(settings.model.geminiModels || [])]) gem.set(id, prettyGemini(id));
    if (hasGemini) {
      try {
        for (const m of await listGeminiModels(settings.live.apiKey)) if (!gem.has(m.id)) gem.set(m.id, m.name);
      } catch {}
    }
    for (const [id, name] of gem) {
      models.push({ id: `${GEMINI_ID}/${id}`, name, group: "Google AI Studio", source: "gemini", vision: true, search: true, ready: hasGemini });
    }
    for (const c of settings.connections) {
      if (!c.enabled) continue;
      const preset = API_PRESETS[c.preset] || {};
      for (const id of c.models) {
        models.push({ id: `api:${c.id}/${id}`, name: id, group: c.name, source: "api", vision: true, search: true, ready: !!c.apiKey || !!preset.local, local: !!preset.local });
      }
    }
    if (!hasGemini) errors.push({ source: "gemini", error: "Google AI Studio isn't connected yet: add your free key in Settings → Models." });
    const data = { models, errors, defaultModel: `${GEMINI_ID}/${GEMINI_DEFAULT_MODEL}` };
    this.cache = { at: Date.now(), data };
    return data;
  }

  async resolve(selected) {
    const settings = this.getSettings();
    const { defaultModel } = await this.list();
    let sel = selected || settings.model.selected || defaultModel;
    let parsed = parseSelection(sel);
    // A chat that used a provider that was removed falls back to the default.
    if (parsed?.kind === "api" && !settings.connections.some((c) => c.id === parsed.connectionId && c.enabled)) parsed = null;
    if (!parsed) {
      sel = settings.model.selected && parseSelection(settings.model.selected) ? settings.model.selected : defaultModel;
      parsed = parseSelection(sel);
    }
    if (parsed.kind === "api") {
      const connection = settings.connections.find((c) => c.id === parsed.connectionId);
      if (!connection) throw Object.assign(new Error(`The provider for this model was removed. Pick another model.`), { status: 400 });
      parsed.connection = connection;
    } else if (!settings.live.apiKey) {
      throw Object.assign(new Error("No AI is connected yet. Add your free Google AI Studio key in Settings → Models (or add another provider)."), { status: 400 });
    }
    parsed.id = sel;
    return parsed;
  }
}

// One streaming entry point for every provider.
export function streamModel({ resolved, settings, webSearch, ...args }) {
  if (resolved.kind === "gemini") return streamGemini({ apiKey: settings.live.apiKey, model: resolved.model, webSearch, ...args });
  const connection = resolved.connection;
  const nativeSearch = webSearch && API_PRESETS[connection.preset]?.search;
  if (connection.kind === "anthropic") return streamAnthropic({ connection, model: resolved.model, webSearch: nativeSearch === "native", ...args });
  return streamOpenAI({ connection, model: resolved.model, webSearch: nativeSearch === "openrouter", ...args });
}

// Whether OpenChat must run the search itself for this model.
export function needsOwnSearch(resolved) {
  if (resolved.kind === "gemini") return false;
  return !API_PRESETS[resolved.connection.preset]?.search;
}

export function listConnectionModels(connection) {
  return connection.kind === "anthropic" ? listAnthropicModels(connection) : listOpenAIModels(connection);
}
