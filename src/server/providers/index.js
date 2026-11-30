// Model catalog + routing between OpenCode-provided models and API-key connections.
import { streamOpenAI, listOpenAIModels } from "./openai.js";
import { streamAnthropic, listAnthropicModels } from "./anthropic.js";

// "opencode:<providerID>/<modelID>"  or  "api:<connectionId>/<model>"
export function parseSelection(sel) {
  if (typeof sel !== "string") return null;
  const m = /^(opencode|api):([^/]+)\/(.+)$/.exec(sel);
  if (!m) return null;
  return m[1] === "opencode" ? { kind: "opencode", providerID: m[2], modelID: m[3] } : { kind: "api", connectionId: m[2], model: m[3] };
}

export class ModelCatalog {
  constructor({ registry, getSettings }) {
    this.registry = registry;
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
    let opencodeDefault = null;
    if (settings.agents.opencode.enabled) {
      try {
        const oc = this.registry.opencode;
        let res;
        try {
          res = await oc.providers(settings.agents.opencode.chatDirectory);
        } catch (err) {
          // Nothing listening: start `opencode serve` (if allowed) and try once more.
          if (err.status !== 0 || !(await oc.ensureRunning())) throw err;
          res = await oc.providers(settings.agents.opencode.chatDirectory);
        }
        const { providers, default: defaults } = res;
        for (const p of providers) {
          for (const m of Object.values(p.models || {})) {
            if (m.status === "deprecated") continue;
            models.push({
              id: `opencode:${p.id}/${m.id}`,
              name: m.name || m.id,
              group: `OpenCode · ${p.name || p.id}`,
              source: "opencode",
              vision: !!(m.capabilities?.input?.image ?? m.modalities?.input?.includes?.("image")),
              reasoning: !!(m.capabilities?.reasoning ?? m.reasoning),
              context: m.limit?.context,
            });
          }
        }
        for (const [pid, mid] of Object.entries(defaults || {})) {
          if (models.some((x) => x.id === `opencode:${pid}/${mid}`)) {
            opencodeDefault = `opencode:${pid}/${mid}`;
            break;
          }
        }
      } catch (err) {
        const extra = this.registry.opencode.lastStartError && err.status === 0 ? ` Tried to start it: ${this.registry.opencode.lastStartError}` : "";
        errors.push({ source: "opencode", error: err.message + extra, unreachable: err.status === 0, status: err.status });
      }
    }
    for (const c of settings.connections) {
      if (!c.enabled) continue;
      for (const id of c.models) {
        models.push({ id: `api:${c.id}/${id}`, name: id, group: `API · ${c.name}`, source: "api", vision: true });
      }
    }
    const data = { models, errors, opencodeDefault };
    this.cache = { at: Date.now(), data };
    return data;
  }

  async resolve(selected) {
    const settings = this.getSettings();
    const { models, opencodeDefault, errors } = await this.list();
    let sel = selected || settings.model.selected;
    if (!sel || !models.some((m) => m.id === sel)) {
      // An explicit pick that is merely missing from the catalog (e.g. OpenCode
      // temporarily down) still routes; an empty pick falls back to a default.
      if (!sel || !parseSelection(sel)) sel = opencodeDefault || models[0]?.id;
    }
    const parsed = parseSelection(sel);
    if (!parsed) {
      throw Object.assign(
        new Error(
          `No chat model available.${errors.length ? ` ${errors.map((e) => e.error).join(" ")}` : ""} Start OpenCode from Settings → Coding helper, or add an API key in Settings → Models & API keys.`,
        ),
        { status: 400 },
      );
    }
    if (parsed.kind === "api") {
      const connection = settings.connections.find((c) => c.id === parsed.connectionId);
      if (!connection) throw Object.assign(new Error(`API connection "${parsed.connectionId}" no longer exists.`), { status: 400 });
      parsed.connection = connection;
    }
    parsed.id = sel;
    return parsed;
  }
}

export function streamApi(args) {
  return args.connection.kind === "anthropic" ? streamAnthropic(args) : streamOpenAI(args);
}

export function listConnectionModels(connection) {
  return connection.kind === "anthropic" ? listAnthropicModels(connection) : listOpenAIModels(connection);
}
