// Model catalog and routing. Chat runs on Google AI Studio (Gemini, built in and
// the default) or on any provider the user added a key for. OpenCode is only
// the coding helper; chat does not use its models.
//
// Every model in the catalog carries a status from availability.js: "ok"
// (checked and working with this key), "unavailable" (with a reason) or
// "unknown" (not checked yet). The model menu shows only usable ones.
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

// Google lists many dated copies of the same model; keep the main names.
const geminiNoise = (id) => /-\d{3}$|-\d{2}-\d{2,4}$|-exp|preview-\d|-latest-\d|thinking-exp/.test(id) && !GEMINI_MODELS.includes(id);

// Every model a provider offers ("Show all models"), cached for an hour.
const remoteCache = new Map(); // connectionId -> { tag, at, models: [{ id, free }], freeTier }
async function remoteModels(c) {
  const tag = `${c.baseUrl}|${c.apiKey}`;
  const hit = remoteCache.get(c.id);
  if (hit && hit.tag === tag && Date.now() - hit.at < 3600_000) return hit;
  let out;
  if (c.preset === "openrouter") {
    const headers = c.apiKey ? { authorization: `Bearer ${c.apiKey}` } : {};
    const [list, key] = await Promise.all([
      fetch(`${c.baseUrl}/models`, { headers, signal: AbortSignal.timeout(15000) }).then((r) => (r.ok ? r.json() : Promise.reject(new Error(`OpenRouter /models returned ${r.status}`)))),
      fetch(`${c.baseUrl}/key`, { headers, signal: AbortSignal.timeout(15000) })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null),
    ]);
    const free = (m) => m.id.endsWith(":free") || (Number(m.pricing?.prompt) === 0 && Number(m.pricing?.completion) === 0);
    out = { models: (list.data || []).map((m) => ({ id: m.id, free: free(m) })), freeTier: !!key?.data?.is_free_tier };
  } else if (c.preset === "freellmapi") {
    // FreeLLMAPI marks each model available or not (no key / disabled / used up).
    const r = await fetch(`${c.baseUrl}/models?available=true`, { headers: c.apiKey ? { authorization: `Bearer ${c.apiKey}` } : {}, signal: AbortSignal.timeout(15000) });
    if (r.status === 401) throw new Error("FreeLLMAPI rejected the key");
    if (!r.ok) throw new Error(`FreeLLMAPI /models returned ${r.status}`);
    const data = await r.json();
    const rows = (data.data || []).filter((m) => m.available !== false && m.execution_status !== "needsKey");
    out = { models: rows.map((m) => ({ id: m.id, name: m.name })), freeTier: false };
  } else {
    const ids = c.kind === "anthropic" ? await listAnthropicModels(c) : await listOpenAIModels(c);
    out = { models: ids.map((id) => ({ id })), freeTier: false };
  }
  const entry = { tag, at: Date.now(), ...out };
  remoteCache.set(c.id, entry);
  return entry;
}

export class ModelCatalog {
  constructor({ getSettings, availability }) {
    this.getSettings = getSettings;
    this.availability = availability;
    this.cache = { at: 0, data: null };
  }

  invalidate() {
    this.cache = { at: 0, data: null };
  }

  async list({ refresh = false, check = true } = {}) {
    if (!refresh && this.cache.data && Date.now() - this.cache.at < 30000) return this.cache.data;
    const settings = this.getSettings();
    const models = [];
    const errors = [];
    const hasGemini = !!settings.live.apiKey;

    // Built-in Gemini: the curated aliases, anything added by hand, and the main
    // text models Google lists for this key.
    const gem = new Map();
    for (const id of [...GEMINI_MODELS, ...(settings.model.geminiModels || [])]) gem.set(id, prettyGemini(id));
    if (hasGemini) {
      try {
        for (const m of await listGeminiModels(settings.live.apiKey)) if (!gem.has(m.id) && !geminiNoise(m.id)) gem.set(m.id, m.name);
      } catch {}
    }
    for (const [id, name] of gem) {
      models.push({ id: `${GEMINI_ID}/${id}`, model: id, name, group: "Google AI Studio", source: "gemini", ready: hasGemini, probe: hasGemini });
    }

    for (const c of settings.connections) {
      if (!c.enabled) continue;
      const preset = API_PRESETS[c.preset] || {};
      const ready = !!c.apiKey || !!preset.local;
      const seen = new Set();
      for (const id of c.models) {
        seen.add(id);
        models.push({ id: `api:${c.id}/${id}`, model: id, connectionId: c.id, name: id, group: c.name, source: "api", ready, local: !!preset.local, probe: ready });
      }
      if (c.listAll && ready) {
        try {
          const remote = await remoteModels(c);
          for (const m of remote.models) {
            if (seen.has(m.id)) continue;
            const entry = { id: `api:${c.id}/${m.id}`, model: m.id, connectionId: c.id, name: m.name && m.name !== m.id && c.preset === "freellmapi" ? `${m.name}` : m.id, group: c.name, source: "api", ready, local: !!preset.local, probe: false, listed: true };
            if (remote.freeTier && !m.free) Object.assign(entry, { status: "unavailable", reason: "Paid model: this OpenRouter account has no credit" });
            if (m.free) entry.free = true;
            models.push(entry);
          }
        } catch (err) {
          errors.push({ source: c.id, error: `${c.name}: couldn't load its full model list (${err.message})` });
        }
      }
    }

    // Availability verdicts.
    const verdicts = this.availability ? await this.availability.all() : {};
    for (const m of models) {
      if (!m.ready) Object.assign(m, { status: "unavailable", reason: "Add a key first" });
      else if (!m.status) Object.assign(m, this.availability ? this.availability.statusOf(verdicts, m.id) : { status: "unknown" });
    }
    if (check && this.availability) {
      const pending = models.filter((m) => m.probe);
      this.checking = this.availability.check(pending).then((r) => {
        if (r.checked) this.invalidate();
        return r;
      });
      this.checking.catch(() => {});
    }

    if (!hasGemini) errors.push({ source: "gemini", error: "Google AI Studio isn't connected yet: add your free key in Settings → Models." });
    let defaultModel = `${GEMINI_ID}/${GEMINI_DEFAULT_MODEL}`;
    if (models.find((m) => m.id === defaultModel)?.status === "unavailable") {
      defaultModel = models.find((m) => m.source === "gemini" && m.status === "ok")?.id || models.find((m) => m.status === "ok")?.id || defaultModel;
    }
    const data = { models, errors, defaultModel, checking: !!this.availability?.running };
    this.cache = { at: Date.now(), data };
    return data;
  }

  async resolve(selected) {
    const settings = this.getSettings();
    const { defaultModel, models } = await this.list({ check: false });
    // A saved default that turned out not to work with the key falls back to
    // one that does; a model picked for this chat is used as asked.
    let fallbackDefault = settings.model.selected;
    if (fallbackDefault && models.find((m) => m.id === fallbackDefault)?.status === "unavailable") fallbackDefault = "";
    let sel = selected || fallbackDefault || defaultModel;
    let parsed = parseSelection(sel);
    // A chat that used a provider that was removed falls back to the default.
    if (parsed?.kind === "api" && !settings.connections.some((c) => c.id === parsed.connectionId && c.enabled)) parsed = null;
    if (!parsed) {
      sel = fallbackDefault && parseSelection(fallbackDefault) ? fallbackDefault : defaultModel;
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
