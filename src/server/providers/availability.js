// Which models actually work with the user's keys. Each model gets one tiny
// request (a one-word prompt, a token or two of output); the answer tells us
// whether the key can use it. Typical "no": a free Gemini key asking for a
// model that has no free tier (429 with "limit: 0"), a provider account with
// no credit (402 / "insufficient_quota" / "credit balance is too low"), or a
// model name that doesn't exist (404). Results are cached per key.
import crypto from "node:crypto";
import { API_PRESETS } from "../settings.js";

const DOC = "model-status.json";
const OK_TTL = 24 * 3600_000;
const FAIL_TTL = 6 * 3600_000;
const GEMINI_REST = () => process.env.OPENCHAT_GEMINI_REST || "https://generativelanguage.googleapis.com/v1beta";

const keyTag = (key) => (key ? crypto.createHash("sha256").update(key).digest("hex").slice(0, 12) : "none");

// Turns an HTTP answer into { ok, reason }. `transient` errors (rate limits,
// overloaded servers) don't tell us anything, so they count as available.
// Routers (FreeLLMAPI, TokenRouter) pool many upstream models and fail over
// between them, so most of their errors describe a passing state of the pool
// ("all models rate-limited", "upstream timed out"), not whether the model can
// work. Only these mean it can't, until the user fixes something.
export function classifyRouter(status, message = "") {
  const m = String(message);
  if (status >= 200 && status < 300) return { ok: true };
  if (status === 401) return { ok: false, reason: "The key was rejected" };
  if (status === 503 && /no_providers_configured|no providers with an enabled key|no provider keys/i.test(m)) return { ok: false, reason: "No provider keys added yet (add some in its dashboard)" };
  if (status === 404 && /model_not_found|not found|removed/i.test(m)) return { ok: false, reason: "No such model in this router" };
  return { ok: true, transient: true };
}

export function classify(status, message = "") {
  const m = String(message);
  if (status >= 200 && status < 300) return { ok: true };
  if (status === 429) {
    if (/limit:\s*0\b/.test(m)) return { ok: false, reason: "Not included in your free plan" };
    // Only OpenAI-style "no quota at all" counts; a router's "all models busy"
    // message often mentions credits or quotas of its upstreams.
    if (/insufficient_quota|exceeded your current quota/i.test(m)) return { ok: false, reason: "No credit left on this account" };
    return { ok: true, transient: true };
  }
  if (status === 402) return { ok: false, reason: "Needs credit (paid model)" };
  if (status === 401) return { ok: false, reason: "The key was rejected" };
  if (status === 403) return { ok: false, reason: /region|country|location/i.test(m) ? "Not available in your region" : "Your key isn't allowed to use this model" };
  if (status === 404) return { ok: false, reason: "No such model (any more)" };
  if (status === 400) {
    if (/credit balance|insufficient|billing|payment|upgrade/i.test(m)) return { ok: false, reason: "Needs credit (paid model)" };
    if (/model|not found|does not exist|not supported|unsupported|not available|no access|invalid.*model/i.test(m)) return { ok: false, reason: "This model isn't available to your key" };
    if (/api key/i.test(m)) return { ok: false, reason: "The key was rejected" };
    return { ok: true, transient: true }; // a parameter quirk, not an availability problem
  }
  if (status === 503 && /no_providers_configured|no providers with an enabled key|no provider keys/i.test(m)) return { ok: false, reason: "No provider keys added yet (add some in its dashboard)" };
  if (status >= 500) return { ok: true, transient: true };
  return { ok: false, reason: `HTTP ${status}` };
}

async function readError(res) {
  const text = await res.text().catch(() => "");
  try {
    const j = JSON.parse(text);
    return j.error?.message || j.message || (typeof j.error === "string" ? j.error : text);
  } catch {
    return text;
  }
}

async function probeGemini(apiKey, model) {
  const res = await fetch(`${GEMINI_REST()}/models/${encodeURIComponent(model)}:generateContent`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
    body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }], generationConfig: { maxOutputTokens: 1 } }),
    signal: AbortSignal.timeout(20000),
  });
  return classify(res.status, res.ok ? "" : await readError(res));
}

async function probeConnection(c, model) {
  const ctrl = AbortSignal.timeout(25000);
  let res;
  try {
    if (c.kind === "anthropic") {
      res = await fetch(`${c.baseUrl}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": c.apiKey, "anthropic-version": "2023-06-01" },
        body: JSON.stringify({ model, max_tokens: 1, messages: [{ role: "user", content: "hi" }] }),
        signal: ctrl,
      });
    } else {
      const body = { model, messages: [{ role: "user", content: "hi" }] };
      body[c.preset === "openai" ? "max_completion_tokens" : "max_tokens"] = 16;
      const headers = { "content-type": "application/json" };
      if (c.apiKey) headers.authorization = `Bearer ${c.apiKey}`;
      res = await fetch(`${c.baseUrl}/chat/completions`, { method: "POST", headers, body: JSON.stringify(body), signal: ctrl });
    }
  } catch (err) {
    return { ok: false, reason: API_PRESETS[c.preset]?.local ? "Not running on this computer" : `Can't reach ${c.name}`, offline: true };
  }
  const r = (API_PRESETS[c.preset]?.router ? classifyRouter : classify)(res.status, res.ok ? "" : await readError(res));
  if (r.reason === "The key was rejected" && c.preset === "freellmapi") r.reason = "Wrong key: copy the unified key (starts with freellmapi-) from FreeLLMAPI";
  return r;
}

export class ModelAvailability {
  constructor({ store, getSettings, bus, onOffline }) {
    Object.assign(this, { store, getSettings, bus, onOffline });
    this.running = null;
    this.timer = null;
  }

  async all() {
    return (await this.store.getDoc(DOC, { items: {} })).items;
  }

  tagFor(modelId) {
    const s = this.getSettings();
    if (modelId.startsWith("gemini/")) return keyTag(s.live.apiKey);
    const id = /^api:([^/]+)\//.exec(modelId)?.[1];
    const c = s.connections.find((x) => x.id === id);
    return c ? keyTag(`${c.apiKey}|${c.baseUrl}|${API_PRESETS[c.preset]?.router ? "router2" : "v1"}`) : "gone";
  }

  // status for one model: "ok" | "unavailable" | "unknown"
  statusOf(items, modelId) {
    const r = items[modelId];
    if (!r || r.tag !== this.tagFor(modelId)) return { status: "unknown" };
    return { status: r.ok ? "ok" : "unavailable", reason: r.reason, checkedAt: r.at };
  }

  // Check the given models (catalog entries with .probe info). Stale or
  // unknown ones only, unless force.
  check(models, { force = false } = {}) {
    if (this.running) return this.running;
    this.running = this.#run(models, force).finally(() => (this.running = null));
    return this.running;
  }

  async #run(models, force) {
    const items = await this.all();
    const now = Date.now();
    const todo = models.filter((m) => {
      if (!m.probe) return false;
      const r = items[m.id];
      if (force || !r || r.tag !== this.tagFor(m.id)) return true;
      return now - r.at > (r.ok ? OK_TTL : FAIL_TTL);
    });
    if (!todo.length) return { checked: 0 };
    const s = this.getSettings();
    const results = {};
    let offline = false;
    let i = 0;
    const worker = async () => {
      while (i < todo.length) {
        const m = todo[i++];
        let r;
        try {
          if (m.source === "gemini") r = await probeGemini(s.live.apiKey, m.model);
          else r = await probeConnection(s.connections.find((c) => c.id === m.connectionId), m.model);
        } catch (err) {
          r = { ok: true, transient: true, reason: err.message };
        }
        if (r.offline) offline = true;
        // A transient answer on a model we already knew about keeps the old verdict.
        if (r.transient && items[m.id]?.tag === this.tagFor(m.id)) continue;
        results[m.id] = { ok: r.ok, reason: r.reason || undefined, at: Date.now(), tag: this.tagFor(m.id) };
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    // A local app that didn't answer may just be on another port: look, and re-check.
    if (offline && this.onOffline) {
      const fixed = await this.onOffline().catch(() => []);
      if (fixed?.length) {
        for (const id of Object.keys(results)) if (fixed.some((f) => id.startsWith(`api:${f.id}/`))) delete results[id];
      }
    }
    await this.store.updateDoc(DOC, { items: {} }, (doc) => {
      Object.assign(doc.items, results);
      return doc;
    });
    this.bus?.publish("models.checked", { checked: Object.keys(results).length });
    return { checked: Object.keys(results).length };
  }
}
