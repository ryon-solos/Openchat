// OpenChat HTTP server: serves the web UI and the JSON API used by the UI and
// by the OpenChat MCP server (which OpenCode launches).
import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { Store } from "./store.js";
import { PUBLIC_DIR, ROOT, appPort, DEFAULT_HOST, dataDir, readVersion } from "./paths.js";
import { loadOrCreateToken, hostAllowed, originAllowed, tokenMatches, requestToken } from "./auth.js";
import { HttpError, sendJson, readBody, startNdjson, compileRoutes, matchRoute } from "./http.js";
import { Bus, attachSseClient } from "./events.js";
import { normalizeSettings, publicSettings, applySettingsPatch, API_PRESETS, STYLE_PRESETS } from "./settings.js";
import { AgentRegistry, AGENT_CATALOG } from "./agents/registry.js";
import { ModelCatalog, listConnectionModels } from "./providers/index.js";
import { detectLocalServers, findLocalBaseUrl } from "./providers/local.js";
import { ModelAvailability } from "./providers/availability.js";
import { TaskService } from "./tasks.js";
import { MemoryService, parseMemoryImport } from "./memory.js";
import { QuestionService } from "./questions.js";
import { ChatService, summarize, condenseSession } from "./chat.js";
import { ProjectService, PROJECT_COLORS } from "./projects.js";
import { LiveService, listLiveModels, pickLiveModel, LIVE_VOICES, FALLBACK_LIVE_MODEL } from "./live.js";
import { acceptWebSocket, rejectUpgrade } from "./ws.js";
import { updateStatus, applyUpdate, restartProcess } from "./updater.js";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
  ".webmanifest": "application/manifest+json",
  ".icns": "image/icns",
};

// The opencode.json entry that gives OpenCode the OpenChat tools. OpenCode 2.x
// (current) lists MCP servers under mcp.servers; 1.x used mcp.<name>.
export function mcpConfigSnippet(major = 2) {
  const bin = path.join(ROOT, "bin", "openchat.js");
  const server = { type: "local", command: [process.execPath, bin, "mcp"] };
  return {
    $schema: "https://opencode.ai/config.json",
    mcp: major >= 2 ? { servers: { openchat: server } } : { openchat: { ...server, enabled: true } },
  };
}

export async function createApp({ port = appPort(), home = dataDir() } = {}) {
  const store = await new Store(home).init();
  const token = loadOrCreateToken(home);
  const version = await readVersion();
  const bus = new Bus();

  let settings = normalizeSettings(await store.getDoc("settings.json", {}));
  const getSettings = () => settings;

  const registry = new AgentRegistry(getSettings);
  const availability = new ModelAvailability({ store, getSettings, bus, onOffline: () => repairLocalConnections() });
  const catalog = new ModelCatalog({ getSettings, availability });
  const memory = new MemoryService({ store, bus });
  const questions = new QuestionService({ bus });
  const tasks = await new TaskService({ store, bus, registry, getSettings }).init();
  const projects = new ProjectService({ store, bus });
  const chat = new ChatService({ store, bus, registry, catalog, tasks, memory, projects, getSettings });
  const live = new LiveService({ bus, chat, tasks, memory, getSettings });
  let lastUpdate = null;

  // Surface coarse OpenCode activity to the UI (not token deltas: too chatty).
  const oc = registry.opencode;
  oc.on("agent-event", (e) => {
    if (["status", "idle", "permission", "question", "session.created", "session.updated", "session.deleted", "error"].includes(e.type))
      bus.publish("opencode.event", { type: e.type, sessionId: e.sessionId, directory: e.directory, status: e.status });
  });
  oc.on("stream", (s) => bus.publish("opencode.stream", s));

  // Local providers that moved port (e.g. FreeLLMAPI's desktop app on 31415
  // instead of 3001) are pointed at the address that answers.
  let repairing = null;
  let lastRepair = 0;
  async function repairLocalConnections({ force = false } = {}) {
    if (repairing) return repairing;
    if (!force && Date.now() - lastRepair < 60000) return [];
    lastRepair = Date.now();
    repairing = (async () => {
      const changes = [];
      for (const c of settings.connections) {
        const preset = API_PRESETS[c.preset];
        if (!c.enabled || !preset?.local || !preset.ports?.length) continue;
        const url = await findLocalBaseUrl(c, preset.ports);
        if (url) changes.push({ id: c.id, name: c.name, from: c.baseUrl, to: url });
      }
      if (changes.length) {
        const next = structuredClone(settings);
        for (const ch of changes) next.connections.find((x) => x.id === ch.id).baseUrl = ch.to;
        await saveSettings(normalizeSettings(next));
        for (const ch of changes) console.log(`[openchat] ${ch.name} answers at ${ch.to}, not ${ch.from}: switched.`);
        bus.publish("connections.repaired", changes);
      }
      return changes;
    })().finally(() => (repairing = null));
    return repairing;
  }

  async function refreshInstallIfUpdated() {
    const doc = await store.getDoc("install.json", {});
    if (doc.version === version) return;
    const { refreshInstall } = await import("../setup.js");
    const changes = await refreshInstall({ log: (m) => console.error(`[openchat] ${m}`) });
    if (changes.length) console.log(`[openchat] after update to ${version}: ${changes.join("; ")}`);
    await store.setDoc("install.json", { version, refreshedAt: Date.now(), changes });
  }

  async function saveSettings(next) {
    const prevOc = settings.agents.opencode;
    settings = next;
    await store.setDoc("settings.json", settings);
    catalog.invalidate();
    const o = settings.agents.opencode;
    if (o.baseUrl !== prevOc.baseUrl || o.password !== prevOc.password || o.username !== prevOc.username || o.enabled !== prevOc.enabled) {
      if (o.enabled) oc.restartEvents();
      else oc.stopEvents();
    }
    bus.publish("settings.updated", publicSettings(settings));
  }

  const isMcp = (req) => req.headers["x-openchat-client"] === "mcp";
  function mcpGuard(req, key) {
    if (isMcp(req) && !settings.mcp[key]) throw new HttpError(403, `The user has turned off "${key}" for OpenCode in OpenChat → Settings → MCP & integrations.`);
  }

  // ---------- routes ----------
  const routes = compileRoutes([
    ["GET", "/api/bootstrap", async () => ({
      version,
      settings: publicSettings(settings),
      apiPresets: API_PRESETS,
      stylePresets: Object.keys(STYLE_PRESETS),
      agents: AGENT_CATALOG,
      dataDir: home,
      mcpConfig: mcpConfigSnippet(),
      liveVoices: LIVE_VOICES,
      update: lastUpdate,
    })],
    ["GET", "/api/settings", async () => publicSettings(settings)],
    ["PATCH", "/api/settings", async ({ body }) => {
      await saveSettings(applySettingsPatch(settings, body));
      return publicSettings(settings);
    }],
    ["POST", "/api/settings/reset", async ({ body }) => {
      const section = body?.section;
      const fresh = normalizeSettings({});
      const next = structuredClone(settings);
      if (section && section in fresh && section !== "connections") next[section] = fresh[section];
      else if (!section) Object.assign(next, { ...fresh, connections: settings.connections });
      await saveSettings(normalizeSettings(next));
      return publicSettings(settings);
    }],

    // models & API connections
    ["GET", "/api/models", async ({ url }) => {
      const data = await catalog.list({ refresh: url.searchParams.has("refresh") });
      return { ...data, selected: settings.model.selected };
    }],
    // Re-check which models work with the current keys (all of them, now).
    ["POST", "/api/models/check", async () => {
      const repaired = await repairLocalConnections({ force: true });
      const data = await catalog.list({ refresh: true, check: false });
      const r = await availability.check(data.models.filter((m) => m.probe), { force: true });
      catalog.invalidate();
      return { ...r, repaired, ...(await catalog.list({ check: false })) };
    }],
    ["POST", "/api/local/detect", async ({ body }) => {
      const ports = Array.isArray(body?.ports) ? body.ports.filter((p) => Number.isInteger(p?.port) && p.port > 0 && p.port < 65536).slice(0, 20) : undefined;
      return { items: await detectLocalServers({ ports }) };
    }],
    ["POST", "/api/connections/:id/models", async ({ params }) => {
      const conn = settings.connections.find((c) => c.id === params.id);
      if (!conn) throw new HttpError(404, "no such connection");
      const models = await listConnectionModels(conn);
      const next = structuredClone(settings);
      next.connections.find((c) => c.id === conn.id).models = models;
      await saveSettings(normalizeSettings(next));
      return { models };
    }],

    // conversations
    // ?project=<id> lists one project's chats, ?project=none only chats outside projects.
    ["GET", "/api/conversations", async ({ url, req }) => {
      mcpGuard(req, "allowReadConversations");
      const q = (url.searchParams.get("q") || "").toLowerCase();
      const archived = url.searchParams.get("archived") === "1";
      const project = url.searchParams.get("project") || "";
      const limit = Math.min(Number(url.searchParams.get("limit")) || 500, 2000);
      let items = (await store.listConversations()).filter((c) => !!c.archived === archived);
      items = [...[...chat.temp.values()].map(summarize), ...items];
      if (project === "none") items = items.filter((c) => !c.projectId);
      else if (project) items = items.filter((c) => c.projectId === project);
      if (q) {
        const allowed = new Set(items.map((c) => c.id));
        items = (await chat.searchChats(q, { includeArchived: archived, limit: 2000 })).filter((c) => allowed.has(c.id));
      }
      return { items: items.slice(0, limit) };
    }],
    ["POST", "/api/conversations", async ({ body }) => {
      const projectId = body.projectId && (await projects.get(body.projectId)) ? body.projectId : null;
      const conv = chat.newConversation({ title: body.title || "New chat", temporary: !projectId && body.temporary, personalize: body.personalize, projectId });
      if (body.temporary) chat.temp.set(conv.id, conv);
      else await chat.saveConv(conv);
      return conv;
    }],
    ["GET", "/api/conversations/:id", async ({ params, req }) => {
      mcpGuard(req, "allowReadConversations");
      const conv = await chat.getConv(params.id);
      if (!conv) throw new HttpError(404, "conversation not found");
      return conv;
    }],
    ["PATCH", "/api/conversations/:id", async ({ params, body }) => {
      const conv = await chat.getConv(params.id);
      if (!conv) throw new HttpError(404, "conversation not found");
      if (typeof body.title === "string") {
        conv.title = body.title.slice(0, 200) || "Untitled";
        conv.titleSource = "user";
      }
      if (typeof body.pinned === "boolean") conv.pinned = body.pinned;
      if (typeof body.archived === "boolean") conv.archived = body.archived;
      if (typeof body.model === "string" || body.model === null) conv.model = body.model;
      if (body.projectId === null || body.projectId === "") conv.projectId = null;
      else if (typeof body.projectId === "string") {
        if (!(await projects.get(body.projectId))) throw new HttpError(404, "project not found");
        if (conv.temporary) throw new HttpError(400, "Temporary chats can't be moved into a project.");
        conv.projectId = body.projectId;
      }
      await chat.saveConv(conv);
      return summarize(conv);
    }],
    ["DELETE", "/api/conversations/:id", async ({ params }) => {
      chat.temp.delete(params.id);
      await store.deleteConversation(params.id);
      bus.publish("conversation.deleted", { id: params.id });
      return { ok: true };
    }],
    ["DELETE", "/api/conversations", async ({ url }) => {
      let n = 0;
      if (url.searchParams.get("archivedOnly") === "1") {
        for (const c of await store.listConversations()) if (c.archived) (await store.deleteConversation(c.id), n++);
      } else {
        n = await store.deleteAllConversations();
        chat.temp.clear();
      }
      bus.publish("conversation.deleted", { all: true });
      return { deleted: n };
    }],
    ["POST", "/api/conversations/archive-all", async () => {
      for (const c of await store.listConversations()) {
        const conv = await chat.getConv(c.id);
        if (conv && !conv.archived) {
          conv.archived = true;
          await chat.saveConv(conv);
        }
      }
      return { ok: true };
    }],
    // projects
    ["GET", "/api/projects", async ({ req }) => {
      mcpGuard(req, "allowReadConversations");
      const convs = await store.listConversations();
      return {
        colors: PROJECT_COLORS,
        items: (await projects.list()).map((p) => ({ ...p, chatCount: convs.filter((c) => c.projectId === p.id && !c.archived).length })),
      };
    }],
    ["POST", "/api/projects", async ({ body }) => projects.create(body || {})],
    ["GET", "/api/projects/:id", async ({ params, req }) => {
      mcpGuard(req, "allowReadConversations");
      const p = await projects.require(params.id);
      const chats = (await store.listConversations()).filter((c) => c.projectId === p.id && !c.archived);
      return { ...p, chats };
    }],
    ["PATCH", "/api/projects/:id", async ({ params, body }) => projects.update(params.id, body || {})],
    ["DELETE", "/api/projects/:id", async ({ params, url }) => {
      await projects.require(params.id);
      const deleteChats = url.searchParams.get("deleteChats") === "1";
      let n = 0;
      for (const c of await store.listConversations()) {
        if (c.projectId !== params.id) continue;
        if (deleteChats) await store.deleteConversation(c.id);
        else {
          const conv = await chat.getConv(c.id);
          if (conv) {
            conv.projectId = null;
            await chat.saveConv(conv);
          }
        }
        n++;
      }
      await projects.remove(params.id);
      if (deleteChats) bus.publish("conversation.deleted", { all: true });
      return { ok: true, chats: n, deletedChats: deleteChats };
    }],
    ["POST", "/api/projects/:id/files", async ({ params, body }) => projects.addFile(params.id, body || {})],
    ["GET", "/api/projects/:id/files/:fileId", async ({ params, req }) => {
      mcpGuard(req, "allowReadConversations");
      const p = await projects.require(params.id);
      const meta = (p.files || []).find((f) => f.id === params.fileId);
      if (!meta) throw new HttpError(404, "file not found");
      return { ...meta, text: await projects.readFile(params.id, params.fileId) };
    }],
    ["DELETE", "/api/projects/:id/files/:fileId", async ({ params }) => projects.removeFile(params.id, params.fileId)],

    ["POST", "/api/inbox", async ({ body, req }) => {
      mcpGuard(req, "allowWriteMessages");
      if (!body.text) throw new HttpError(400, "text is required");
      return chat.postExternal({ conversationId: body.conversationId, text: body.text, title: body.title, from: body.from || "opencode", reply: !!body.reply });
    }],

    // chat
    ["POST", "/api/chat", async ({ body, req, res }) => {
      const out = startNdjson(res);
      const ctrl = new AbortController();
      res.on("close", () => {
        if (!res.writableFinished) ctrl.abort(new Error("client disconnected"));
      });
      try {
        await chat.send(body, out, ctrl.signal);
      } catch (err) {
        out.send({ type: "error", error: err.message });
      }
      out.end();
      return undefined;
    }],
    ["POST", "/api/chat/stop", async ({ body }) => ({ stopped: chat.stop(body.conversationId) })],

    // memory
    ["GET", "/api/memory", async ({ req, url }) => {
      mcpGuard(req, "allowReadMemory");
      return { items: await memory.search(url.searchParams.get("q")) };
    }],
    ["POST", "/api/memory", async ({ body, req }) => {
      mcpGuard(req, "allowWriteMemory");
      return memory.add(body.text, isMcp(req) ? "opencode" : "user");
    }],
    // Import: { text } (pasted text or file contents) or { items: [...] }. dryRun returns the parsed list only.
    ["POST", "/api/memory/import", async ({ body, req }) => {
      mcpGuard(req, "allowWriteMemory");
      const items = Array.isArray(body?.items) ? body.items.map((t) => String(t || "").trim()).filter(Boolean).slice(0, 500) : parseMemoryImport(body?.text);
      if (body?.dryRun) return { items };
      if (!items.length) throw new HttpError(400, "Nothing to import: no memories found in that text.");
      return { ...(await memory.importMany(items, isMcp(req) ? "opencode" : "import")), total: items.length };
    }],
    ["PATCH", "/api/memory/:id", async ({ params, body }) => memory.update(params.id, body.text)],
    ["DELETE", "/api/memory/:id", async ({ params }) => ({ ok: await memory.remove(params.id) })],
    ["DELETE", "/api/memory", async () => (await memory.clear(), { ok: true })],

    // profile / context for OpenCode
    ["GET", "/api/profile", async ({ req }) => {
      const p = settings.personalization;
      const out = {
        nickname: settings.profile.nickname,
        occupation: settings.profile.occupation,
        about: settings.profile.about,
        customInstructions: p.enabled ? p.customInstructions : "",
        style: p.style,
        language: p.language,
      };
      if (!isMcp(req) || settings.mcp.allowReadMemory) out.memories = settings.memory.enabled ? (await memory.list()).map((m) => m.text) : [];
      return out;
    }],

    // tasks (delegation)
    ["GET", "/api/tasks", async ({ url }) => ({
      items: tasks.list({ status: url.searchParams.get("status") || undefined, conversationId: url.searchParams.get("conversationId") || undefined }),
    })],
    ["POST", "/api/tasks", async ({ body, req }) =>
      tasks.create({
        conversationId: body.conversationId,
        title: body.title,
        prompt: body.prompt,
        directory: body.directory,
        agent: body.agent,
        model: body.model,
        source: isMcp(req) ? "mcp" : body.source || "ui",
        confirm: body.confirm,
      })],
    ["POST", "/api/tasks/direct", async ({ body }) => {
      if (!body.prompt?.trim()) throw new HttpError(400, "prompt is required");
      return chat.directTask({ conversationId: body.conversationId, prompt: body.prompt.trim(), temporary: !!body.temporary, projectId: body.projectId });
    }],
    ["GET", "/api/tasks/:id", async ({ params }) => tasks.get(params.id)],
    ["PATCH", "/api/tasks/:id", async ({ params, body }) => tasks.update(params.id, body)],
    ["POST", "/api/tasks/:id/start", async ({ params }) => tasks.start(params.id)],
    ["POST", "/api/tasks/:id/cancel", async ({ params }) => tasks.cancel(params.id)],
    ["POST", "/api/tasks/:id/follow-up", async ({ params, body }) => tasks.followUp(params.id, String(body.text || ""))],
    ["POST", "/api/tasks/:id/permission", async ({ params, body }) => tasks.replyPermission(params.id, body.requestId, body.reply)],
    ["POST", "/api/tasks/:id/question", async ({ params, body }) => tasks.replyQuestion(params.id, body.requestId, body.answers ?? null)],
    ["POST", "/api/tasks/:id/report", async ({ params, body }) => tasks.report(params.id, body)],

    // questions (OpenCode -> user)
    ["GET", "/api/questions", async () => ({ items: questions.pending() })],
    ["POST", "/api/questions", async ({ body, req }) => {
      mcpGuard(req, "allowAskUser");
      return questions.ask(body);
    }],
    ["GET", "/api/questions/:id", async ({ params, url }) => questions.wait(params.id, Number(url.searchParams.get("wait")) || 0)],
    ["POST", "/api/questions/:id/answer", async ({ params, body }) => questions.answer(params.id, body.answer ?? null)],

    // coding agents
    ["GET", "/api/agents", async () => ({ items: await registry.catalog() })],
    ["GET", "/api/opencode/status", async () => oc.status()],
    ["POST", "/api/opencode/start", async () => oc.startServer()],
    ["GET", "/api/opencode/mcp-config", async () => mcpConfigSnippet()],
    ["GET", "/api/opencode/projects", async () => oc.projects()],
    ["GET", "/api/opencode/agents", async ({ url }) => oc.agents(url.searchParams.get("directory") || undefined)],
    ["GET", "/api/opencode/sessions", async ({ url }) => {
      const directory = url.searchParams.get("directory") || settings.agents.opencode.directory || undefined;
      const list = (await oc.listSessions({ directory, limit: Number(url.searchParams.get("limit")) || 50 })) || [];
      let statuses = {};
      try {
        statuses = (await oc.sessionStatus(directory)) || {};
      } catch {}
      return { items: list.map((s) => ({ ...s, status: statuses[s.id]?.type || "idle" })) };
    }],
    ["GET", "/api/opencode/sessions/:id/messages", async ({ params, url }) => {
      const msgs = await oc.messages(params.id, { directory: url.searchParams.get("directory") || undefined });
      return { items: msgs, text: condenseSession(msgs || []) };
    }],
    ["POST", "/api/opencode/sessions/:id/prompt", async ({ params, body }) => {
      const payload = { parts: [{ type: "text", text: String(body.text || "") }] };
      if (body.agent) payload.agent = body.agent;
      const m = /^([^/]+)\/(.+)$/.exec(body.model || "");
      if (m) payload.model = { providerID: m[1], modelID: m[2] };
      await oc.promptAsync(params.id, payload, { directory: body.directory || undefined });
      return { ok: true };
    }],
    ["POST", "/api/opencode/sessions/:id/abort", async ({ params, body }) => (await oc.abort(params.id, body.directory || undefined), { ok: true })],
    ["GET", "/api/opencode/sessions/:id/diff", async ({ params, url }) => ({ items: await oc.diff(params.id, url.searchParams.get("directory") || undefined) })],

    // live voice
    ["GET", "/api/live/models", async () => {
      if (!settings.live.apiKey) throw new HttpError(400, "Add a Gemini API key first.");
      const models = await listLiveModels(settings.live.apiKey);
      return { models, recommended: pickLiveModel(models), fallback: FALLBACK_LIVE_MODEL };
    }],

    // updates
    ["GET", "/api/update/status", async ({ url }) => {
      lastUpdate = await updateStatus({ fetch: url.searchParams.get("fetch") !== "0" });
      bus.publish("update.status", lastUpdate);
      return lastUpdate;
    }],
    ["POST", "/api/update/apply", async ({ body }) => {
      const r = await applyUpdate();
      lastUpdate = await updateStatus({ fetch: false });
      const restarting = r.updated && body.restart !== false && !process.env.OPENCHAT_NO_RESTART;
      bus.publish("update.applied", { ...r, restarting });
      if (restarting) restartProcess(close);
      return { ...r, restarting };
    }],
    ["POST", "/api/restart", async () => {
      if (process.env.OPENCHAT_NO_RESTART) return { restarting: false };
      restartProcess(close);
      return { restarting: true };
    }],

    // data controls
    ["GET", "/api/export", async () => {
      const convs = [];
      for (const c of await store.listConversations()) convs.push(await store.getConversation(c.id));
      return {
        app: "openchat",
        version,
        exportedAt: new Date().toISOString(),
        settings: publicSettings(settings),
        memory: await memory.list(),
        projects: await Promise.all((await projects.list()).map(async (p) => ({ ...p, files: await Promise.all((p.files || []).map(async (f) => ({ ...f, text: await projects.readFile(p.id, f.id) }))) }))),
        tasks: tasks.list({ limit: 1000 }),
        conversations: convs.filter(Boolean),
      };
    }],
    ["POST", "/api/import", async ({ body }) => {
      let nConv = 0;
      let nMem = 0;
      let nProj = 0;
      const known = new Set((await projects.list()).map((p) => p.id));
      for (const p of Array.isArray(body.projects) ? body.projects : []) {
        if (!p?.id || known.has(p.id) || !/^proj_[a-z0-9]+$/i.test(p.id)) continue;
        const created = await projects.create({ ...p });
        // keep the original id so imported chats still point at it
        await store.updateDoc("projects.json", { items: [] }, (doc) => {
          const it = doc.items.find((x) => x.id === created.id);
          if (it) it.id = p.id;
          return doc;
        });
        for (const f of Array.isArray(p.files) ? p.files : []) if (f?.text) await projects.addFile(p.id, f).catch(() => {});
        nProj++;
      }
      for (const c of Array.isArray(body.conversations) ? body.conversations : []) {
        if (!c?.id || !Array.isArray(c.messages) || !/^[a-z]+_[a-z0-9]+$/i.test(c.id)) continue;
        await store.saveConversation({ ...c, temporary: false });
        nConv++;
      }
      for (const m of Array.isArray(body.memory) ? body.memory : []) {
        if (m?.text) (await memory.add(m.text, m.source || "import"), nMem++);
      }
      bus.publish("conversation.deleted", { all: true });
      return { conversations: nConv, memories: nMem, projects: nProj };
    }],
  ]);

  // ---------- server ----------
  const indexTemplate = await fsp.readFile(path.join(PUBLIC_DIR, "index.html"), "utf8");

  async function serveStatic(req, res, pathname) {
    if (pathname === "/" || pathname === "/index.html") {
      const html = indexTemplate.replace("%%OPENCHAT_TOKEN%%", token).replace("%%OPENCHAT_VERSION%%", version);
      res.writeHead(200, {
        "content-type": MIME[".html"],
        "cache-control": "no-store",
        "content-security-policy":
          "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self' ws://127.0.0.1:* ws://localhost:*; media-src 'self' blob: data:; frame-ancestors 'none'",
        "x-frame-options": "DENY",
        "referrer-policy": "no-referrer",
      });
      return res.end(html);
    }
    const file = path.normalize(path.join(PUBLIC_DIR, pathname));
    if (!file.startsWith(PUBLIC_DIR + path.sep)) throw new HttpError(404, "not found");
    let stat;
    try {
      stat = await fsp.stat(file);
    } catch {
      throw new HttpError(404, "not found");
    }
    if (!stat.isFile()) throw new HttpError(404, "not found");
    res.writeHead(200, { "content-type": MIME[path.extname(file)] || "application/octet-stream", "cache-control": "no-cache", "x-content-type-options": "nosniff" });
    fs.createReadStream(file).pipe(res);
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${DEFAULT_HOST}:${port}`);
    try {
      if (!hostAllowed(req.headers.host, port)) throw new HttpError(421, "Host not allowed");
      if (req.headers.origin && !originAllowed(req.headers.origin, port)) throw new HttpError(403, "Cross-origin requests are not allowed");
      if (url.pathname === "/api/health") return sendJson(res, 200, { ok: true, app: "openchat", version });
      if (!url.pathname.startsWith("/api/")) {
        if (req.method !== "GET" && req.method !== "HEAD") throw new HttpError(405, "method not allowed");
        return await serveStatic(req, res, url.pathname);
      }
      if (!tokenMatches(requestToken(req, url), token)) throw new HttpError(401, "missing or invalid OpenChat token");
      if (url.pathname === "/api/events") return attachSseClient(bus, req, res);
      const match = matchRoute(routes, req.method, url.pathname);
      if (!match) throw new HttpError(404, `no route ${req.method} ${url.pathname}`);
      const body = ["POST", "PATCH", "PUT"].includes(req.method) ? await readBody(req) : {};
      const result = await match.handler({ req, res, url, params: match.params, body });
      if (result !== undefined && !res.headersSent) sendJson(res, 200, result);
    } catch (err) {
      const status = err.status && err.status >= 400 && err.status < 600 ? err.status : err.status === 0 ? 502 : 500;
      if (!res.headersSent) sendJson(res, status, { error: err.message });
      else res.end();
      if (status >= 500 && process.env.OPENCHAT_DEBUG) console.error(err);
    }
  });
  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url, `http://${DEFAULT_HOST}:${port}`);
    if (!hostAllowed(req.headers.host, port)) return rejectUpgrade(socket, 421, "Host not allowed");
    if (req.headers.origin && !originAllowed(req.headers.origin, port)) return rejectUpgrade(socket, 403, "Cross-origin requests are not allowed");
    if (url.pathname !== "/api/live") return rejectUpgrade(socket, 404, "Not found");
    if (!tokenMatches(requestToken(req, url), token)) return rejectUpgrade(socket, 401, "Unauthorized");
    const ws = acceptWebSocket(req, socket, head);
    if (ws) live.handle(ws);
  });
  server.requestTimeout = 0; // chat streams can run for minutes
  server.headersTimeout = 60000;

  async function listen() {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, DEFAULT_HOST, resolve);
    });
    if (settings.agents.opencode.enabled) {
      oc.startEvents();
      setTimeout(() => repairLocalConnections({ force: true }).catch(() => {}), 1500).unref?.();
      // First start after an update: fix the parts of the install the update can't touch.
      if (!process.env.OPENCHAT_NO_REFRESH_INSTALL) setTimeout(() => refreshInstallIfUpdated().catch(() => {}), 3000).unref?.();
      if (settings.agents.opencode.autoStart) oc.startServer().catch((e) => console.error(`[openchat] auto-start OpenCode failed: ${e.message}`));
      else oc.status().catch(() => {});
    }
    scheduleUpdates();
    return server;
  }

  // Automatic updates: check now and then; apply when nothing is in progress.
  let updateTimer = null;
  function scheduleUpdates() {
    if (process.env.OPENCHAT_NO_AUTO_UPDATE) return;
    const tick = async () => {
      try {
        lastUpdate = await updateStatus();
        bus.publish("update.status", lastUpdate);
        const idle = chat.active.size === 0 && live.sessions.size === 0;
        if (settings.updates.auto && lastUpdate.supported && lastUpdate.behind > 0 && !lastUpdate.dirty && !lastUpdate.ahead && idle) {
          const r = await applyUpdate();
          if (r.updated) {
            bus.publish("update.applied", { ...r, restarting: true });
            restartProcess(close);
            return;
          }
        }
      } catch {}
      updateTimer = setTimeout(tick, Math.max(1, settings.updates.checkHours || 6) * 3600_000);
      updateTimer.unref?.();
    };
    updateTimer = setTimeout(tick, 20_000);
    updateTimer.unref?.();
  }

  async function close() {
    clearTimeout(updateTimer);
    oc.stopEvents();
    tasks.stop();
    await new Promise((r) => server.close(r));
    server.closeAllConnections?.();
  }

  return { server, listen, close, token, port, store, chat, tasks, memory, projects, registry, questions, live, getSettings, saveSettings, bus };
}


