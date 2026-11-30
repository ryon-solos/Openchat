// OpenCode adapter. Works with both generations of OpenCode:
//
// - 1.x: `opencode serve` on http://127.0.0.1:4096 (configurable), routes like
//   /session, /global/event, /global/health, optional basic auth.
// - 2.x: a background service that writes its address and password to
//   ~/.local/state/opencode/service.json; everything lives under /api, and it
//   always wants basic auth (user "opencode"). See opencode-v2.js.
//
// The adapter finds whichever is running, and every method returns 1.x-shaped
// data, so tasks.js, chat.js and the UI don't care which version answered.
// Implements the coding-agent adapter contract documented in registry.js.
import { EventEmitter } from "node:events";
import { spawn, execFile } from "node:child_process";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { parseSSE } from "../sse.js";
import { resolveOpencodeBinary } from "./find-opencode.js";
import { dataDir } from "../paths.js";
import * as V2 from "./opencode-v2.js";

const START_TIMEOUT = Number(process.env.OPENCHAT_OPENCODE_START_TIMEOUT_MS || 60000);
export const DEFAULT_BASE_URL = "http://127.0.0.1:4096";

export class OpenCodeError extends Error {
  constructor(message, status, body) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

const basic = (user, pass) => "Basic " + Buffer.from(`${user || "opencode"}:${pass}`).toString("base64");

async function probe(url, auth, pathname, timeout = 3000) {
  try {
    const res = await fetch(new URL(pathname, url.replace(/\/+$/, "") + "/"), { headers: { accept: "application/json", ...(auth ? { authorization: auth } : {}) }, signal: AbortSignal.timeout(timeout) });
    let body = null;
    const text = await res.text().catch(() => "");
    try {
      body = JSON.parse(text);
    } catch {}
    return { status: res.status, body, json: body !== null };
  } catch (err) {
    return { status: 0, error: err.cause?.code || err.message };
  }
}

// Run a short command (e.g. `opencode --version`) and return stdout.
function run(bin, args, timeout = 15000) {
  const winScript = process.platform === "win32" && /\.(cmd|bat)$/i.test(bin);
  return new Promise((resolve, reject) => {
    execFile(winScript ? `"${bin}"` : bin, args, { timeout, shell: winScript, windowsHide: true, maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
      if (err) reject(Object.assign(err, { stderr: String(stderr || "") }));
      else resolve(String(stdout || "").trim());
    });
  });
}

export class OpenCodeAdapter extends EventEmitter {
  static id = "opencode";
  static displayName = "OpenCode";

  constructor(getConfig) {
    super();
    this.setMaxListeners(100);
    this.getConfig = getConfig; // () => settings.agents.opencode
    this.stream = { connected: false, abort: null, retry: 0, timer: null, lastError: null };
    this.lastHealth = { connected: false, version: null, checkedAt: 0, error: null };
    this.conn = null; // { proto: "v1" | "v2", baseUrl, auth, version, via }
    this.child = null;
  }

  get id() {
    return "opencode";
  }

  cfg() {
    return this.getConfig();
  }

  // ---------- finding the server ----------
  // Tries, in order: the configured URL (if the user changed it), the 2.x
  // service from its registration file, then the configured/default URL.
  async #connect() {
    const c = this.cfg();
    const configured = (c.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
    const custom = configured !== DEFAULT_BASE_URL;
    const userAuth = c.password ? basic(c.username, c.password) : null;
    const reg = V2.readRegistration();
    const tries = [];
    if (custom) tries.push({ url: configured, auth: userAuth, via: "settings" });
    if (reg) tries.push({ url: reg.url, auth: reg.password ? basic("opencode", reg.password) : userAuth, via: "service", version: reg.version });
    if (!custom) tries.push({ url: configured, auth: userAuth, via: "settings" });

    let lastError = null;
    for (const t of tries) {
      // 2.x: /api/info answers { version, pid }.
      const info = await probe(t.url, t.auth, "/api/info");
      if (info.status === 200 && info.json && typeof info.body?.version === "string") return { proto: "v2", baseUrl: t.url, auth: t.auth, version: info.body.version, via: t.via };
      if (info.status === 401) {
        lastError = t.via === "service"
          ? `OpenCode is running at ${t.url} but refused OpenChat's login. Restart OpenCode (or run "opencode service restart") and try again.`
          : `OpenCode at ${t.url} needs a password. Leave the server address empty in Settings → Coding helper so OpenChat finds it by itself, or enter its password.`;
        continue;
      }
      // 1.x: /global/health, or /path on very old servers.
      const health = await probe(t.url, t.auth, "/global/health");
      if (health.status === 200 && health.json) return { proto: "v1", baseUrl: t.url, auth: t.auth, version: health.body?.version ?? null, via: t.via };
      if (health.status === 401) {
        lastError = `OpenCode at ${t.url} rejected the password (401). Check it in Settings → Coding helper.`;
        continue;
      }
      if (health.status === 404 && (await probe(t.url, t.auth, "/path")).status === 200) return { proto: "v1", baseUrl: t.url, auth: t.auth, version: null, via: t.via };
      if (info.status === 0 && health.status === 0) {
        lastError ||= t.via === "service"
          ? `OpenCode's background service isn't running (it was last at ${t.url}).`
          : `Nothing is answering at ${t.url}. OpenCode's server isn't running.`;
      } else if (!lastError) lastError = `Something at ${t.url} answered, but not like OpenCode (HTTP ${info.status || health.status}).`;
    }
    throw new OpenCodeError(lastError || "OpenCode isn't running.", 0);
  }

  async #conn({ fresh = false } = {}) {
    if (!fresh && this.conn && Date.now() - this.conn.at < 15000) return this.conn;
    const prev = this.conn;
    this.conn = { ...(await this.#connect()), at: Date.now() };
    if (prev && (prev.baseUrl !== this.conn.baseUrl || prev.proto !== this.conn.proto)) this.restartEvents();
    return this.conn;
  }

  get proto() {
    return this.conn?.proto || "v1";
  }

  async req(method, pathname, { query, body, signal, timeout = 15000, raw = false } = {}) {
    let conn;
    try {
      conn = await this.#conn();
    } catch (err) {
      this.conn = null;
      throw err;
    }
    const u = new URL(pathname.replace(/^\//, ""), conn.baseUrl + "/");
    const add = (k, v) => {
      if (v === undefined || v === null || v === "") return;
      if (Array.isArray(v)) v.forEach((x) => add(k, x));
      else if (typeof v === "object") for (const [ck, cv] of Object.entries(v)) add(`${k}[${ck}]`, cv);
      else u.searchParams.append(k, String(v));
    };
    for (const [k, v] of Object.entries(query || {})) add(k, v);
    const ctrl = new AbortController();
    const timer = timeout ? setTimeout(() => ctrl.abort(new Error(`OpenCode request timed out after ${timeout}ms`)), timeout) : null;
    const onAbort = () => ctrl.abort(signal.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
    let res;
    try {
      res = await fetch(u, {
        method,
        headers: { accept: "application/json", ...(conn.auth ? { authorization: conn.auth } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: ctrl.signal,
      });
    } catch (err) {
      this.conn = null; // look again next time
      const reason = ctrl.signal.reason instanceof Error ? ctrl.signal.reason.message : err.cause?.code || err.message;
      throw new OpenCodeError(err.cause?.code === "ECONNREFUSED" ? `OpenCode stopped answering at ${conn.baseUrl}.` : `Cannot reach OpenCode at ${conn.baseUrl}: ${reason}`, 0);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
    if (raw && res.ok) return res;
    const text = await res.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }
    if (!res.ok) {
      const msg = (data && (data.data?.message || data.message || data.error?.message || data.error)) || res.statusText;
      if (res.status === 401) {
        this.conn = null;
        throw new OpenCodeError("OpenCode refused OpenChat's login (401). Restart OpenCode and try again.", 401, data);
      }
      throw new OpenCodeError(`OpenCode ${method} ${pathname} failed (${res.status}): ${typeof msg === "string" ? msg : JSON.stringify(msg)}`, res.status, data);
    }
    // 2.x wraps most answers in { data }.
    return data;
  }

  // ---------- status ----------
  async status() {
    try {
      const conn = await this.#conn({ fresh: true });
      this.lastHealth = { connected: true, version: conn.version, protocol: conn.proto, url: conn.baseUrl, via: conn.via, checkedAt: Date.now(), error: null };
      if (!this.stream.connected && !this.stream.abort && this.cfg().enabled) this.startEvents();
    } catch (err) {
      this.conn = null;
      this.lastHealth = { connected: false, version: null, checkedAt: Date.now(), error: err.message };
    }
    return {
      ...this.lastHealth,
      events: this.stream.connected,
      baseUrl: this.lastHealth.url || this.cfg().baseUrl,
      autoStart: this.cfg().autoStart !== false,
      starting: !!this.starting,
      startError: this.lastStartError || null,
    };
  }

  // ---------- catalog ----------
  async agents(directory) {
    if ((await this.#conn()).proto === "v2") {
      const r = await this.req("GET", "/api/agent", { query: { location: directory ? { directory } : undefined } });
      return (r?.data || []).map(V2.agent);
    }
    return this.req("GET", "/agent", { query: { directory } });
  }
  async projects() {
    if ((await this.#conn()).proto === "v2") return ((await this.req("GET", "/api/project")) || []).map(V2.project);
    return this.req("GET", "/project");
  }

  // ---------- sessions ----------
  async listSessions({ directory, limit = 50, search } = {}) {
    if ((await this.#conn()).proto === "v2") {
      const r = await this.req("GET", "/api/session", { query: { directory, limit, search, order: "desc" } });
      return (r?.data || []).filter((s) => !s.parentID).map(V2.session);
    }
    return this.req("GET", "/session", { query: { directory, limit, search, roots: true } });
  }
  async getSession(id, directory) {
    if ((await this.#conn()).proto === "v2") return V2.session((await this.req("GET", `/api/session/${encodeURIComponent(id)}`))?.data);
    return this.req("GET", `/session/${encodeURIComponent(id)}`, { query: { directory } });
  }
  async messages(id, { directory, limit } = {}) {
    if ((await this.#conn()).proto === "v2") {
      const r = await this.req("GET", `/api/session/${encodeURIComponent(id)}/message`, { query: { order: "asc", limit: limit || 200 } });
      return V2.messages(r?.data || []);
    }
    return this.req("GET", `/session/${encodeURIComponent(id)}/message`, { query: { directory, limit } });
  }
  async createSession({ directory, title, permission, metadata, parentID } = {}) {
    if ((await this.#conn()).proto === "v2") {
      const body = { title, metadata, parentID, location: directory ? { directory } : undefined, permissions: V2.v1Rules(permission) };
      return V2.session((await this.req("POST", "/api/session", { body }))?.data);
    }
    const body = {};
    if (title) body.title = title;
    if (permission) body.permission = permission;
    if (metadata) body.metadata = metadata;
    if (parentID) body.parentID = parentID;
    return this.req("POST", "/session", { query: { directory }, body });
  }
  async deleteSession(id, directory) {
    if ((await this.#conn()).proto === "v2") return this.req("DELETE", `/api/session/${encodeURIComponent(id)}`);
    return this.req("DELETE", `/session/${encodeURIComponent(id)}`, { query: { directory } });
  }
  // Fire-and-forget prompt: progress arrives on the event stream.
  // body: 1.x shape { parts: [{ type: "text", text }], agent?, model?: { providerID, modelID } }
  async promptAsync(id, body, { directory } = {}) {
    if ((await this.#conn()).proto === "v2") {
      const sid = encodeURIComponent(id);
      if (body.agent) await this.req("POST", `/api/session/${sid}/agent`, { body: { agent: body.agent } });
      if (body.model?.providerID && body.model?.modelID) await this.req("POST", `/api/session/${sid}/model`, { body: { model: { providerID: body.model.providerID, id: body.model.modelID } } });
      const text = (body.parts || []).filter((p) => p.type === "text").map((p) => p.text).join("\n\n");
      return this.req("POST", `/api/session/${sid}/prompt`, { body: { text, delivery: "queue" } });
    }
    return this.req("POST", `/session/${encodeURIComponent(id)}/prompt_async`, { query: { directory }, body });
  }
  async abort(id, directory) {
    if ((await this.#conn()).proto === "v2") return this.req("POST", `/api/session/${encodeURIComponent(id)}/interrupt`);
    return this.req("POST", `/session/${encodeURIComponent(id)}/abort`, { query: { directory } });
  }
  async diff(id, directory) {
    if ((await this.#conn()).proto === "v2") return (await this.req("GET", `/api/session/${encodeURIComponent(id)}/diff`))?.data || [];
    return this.req("GET", `/session/${encodeURIComponent(id)}/diff`, { query: { directory } });
  }
  // { [sessionId]: { type: "busy" | "idle" | "retry" } }
  async sessionStatus(directory) {
    if ((await this.#conn()).proto === "v2") {
      const active = (await this.req("GET", "/api/session/active"))?.data || {};
      return Object.fromEntries(Object.keys(active).map((id) => [id, { type: "busy" }]));
    }
    return this.req("GET", "/session/status", { query: { directory } });
  }
  async replyPermission({ requestId, sessionId, reply, message, directory }) {
    if ((await this.#conn()).proto === "v2")
      return this.req("POST", `/api/session/${encodeURIComponent(sessionId)}/permission/${encodeURIComponent(requestId)}/reply`, { body: { decision: reply, message } });
    try {
      return await this.req("POST", `/permission/${encodeURIComponent(requestId)}/reply`, { query: { directory }, body: { reply, message } });
    } catch (err) {
      if (err.status !== 404 || !sessionId) throw err;
      // Older servers: per-session permission route.
      return this.req("POST", `/session/${encodeURIComponent(sessionId)}/permissions/${encodeURIComponent(requestId)}`, { query: { directory }, body: { response: reply } });
    }
  }
  // question: the pending question as stored on the task (2.x forms need its field keys).
  async replyQuestion({ requestId, answers, directory, sessionId, question }) {
    if ((await this.#conn()).proto === "v2")
      return this.req("POST", `/api/session/${encodeURIComponent(sessionId)}/form/${encodeURIComponent(requestId)}/reply`, { body: { answer: V2.formAnswer(question || { questions: [] }, answers) } });
    return this.req("POST", `/question/${encodeURIComponent(requestId)}/reply`, { query: { directory }, body: { answers } });
  }
  async rejectQuestion({ requestId, directory, sessionId }) {
    if ((await this.#conn()).proto === "v2") return this.req("DELETE", `/api/session/${encodeURIComponent(sessionId)}/form/${encodeURIComponent(requestId)}`);
    return this.req("POST", `/question/${encodeURIComponent(requestId)}/reject`, { query: { directory } });
  }
  async findFiles({ query, directory }) {
    if ((await this.#conn()).proto === "v2") {
      const r = await this.req("GET", "/api/fs/find", { query: { query, limit: 100, location: directory ? { directory } : undefined } });
      return (r?.data || []).map((e) => e.path);
    }
    return this.req("GET", "/find/file", { query: { query, directory } });
  }
  async findText({ pattern, directory }) {
    if ((await this.#conn()).proto === "v2") throw new OpenCodeError("Text search isn't available in this OpenCode version; search for files by name instead.", 400);
    return this.req("GET", "/find", { query: { pattern, directory } });
  }
  async readFile({ path: p, directory }) {
    if ((await this.#conn()).proto === "v2") {
      const res = await this.req("GET", `/api/fs/read/${String(p).split("/").map(encodeURIComponent).join("/")}`, { query: { location: directory ? { directory } : undefined }, raw: true });
      return { content: await res.text() };
    }
    return this.req("GET", "/file/content", { query: { path: p, directory } });
  }

  // ---------- event stream ----------
  startEvents() {
    if (this.stream.abort || !this.cfg().enabled) return;
    const ctrl = new AbortController();
    this.stream.abort = ctrl;
    (async () => {
      try {
        const conn = await this.#conn();
        const v2 = conn.proto === "v2";
        const translate = v2 ? V2.createEventTranslator() : null;
        const res = await fetch(new URL(v2 ? "api/event" : "global/event", conn.baseUrl + "/"), {
          headers: { accept: "text/event-stream", ...(conn.auth ? { authorization: conn.auth } : {}) },
          signal: ctrl.signal,
        });
        if (!res.ok || !res.body) throw new Error(`event stream HTTP ${res.status}`);
        this.stream.connected = true;
        this.stream.retry = 0;
        this.stream.lastError = null;
        this.emit("stream", { connected: true });
        for await (const msg of parseSSE(res.body, ctrl.signal)) {
          let data;
          try {
            data = JSON.parse(msg.data);
          } catch {
            continue;
          }
          if (v2) {
            for (const e of translate(data)) this.emit("agent-event", e);
            continue;
          }
          const payload = data?.payload && data.payload.type ? data.payload : data;
          if (payload?.type) this.#dispatch(payload, data?.directory);
        }
        throw new Error("event stream closed");
      } catch (err) {
        if (ctrl.signal.aborted) return;
        this.stream.lastError = err.message;
      } finally {
        const wasConnected = this.stream.connected;
        this.stream.connected = false;
        if (this.stream.abort === ctrl) this.stream.abort = null;
        if (wasConnected) this.emit("stream", { connected: false });
        if (!ctrl.signal.aborted && this.cfg().enabled) {
          const delay = Math.min(30000, 1000 * 2 ** this.stream.retry++);
          clearTimeout(this.stream.timer);
          this.stream.timer = setTimeout(() => this.startEvents(), delay);
          this.stream.timer.unref?.();
        }
      }
    })();
  }

  stopEvents() {
    clearTimeout(this.stream.timer);
    this.stream.abort?.abort();
    this.stream.abort = null;
  }

  restartEvents() {
    this.stopEvents();
    this.stream.retry = 0;
    this.startEvents();
  }

  // 1.x bus events -> the adapter's event vocabulary.
  #dispatch(e, directory) {
    const p = e.properties || {};
    const base = { directory, raw: e };
    switch (e.type) {
      case "message.part.updated":
        this.emit("agent-event", { ...base, type: "part", sessionId: p.part?.sessionID ?? p.sessionID, part: p.part });
        break;
      case "message.part.delta":
        this.emit("agent-event", { ...base, type: "delta", sessionId: p.sessionID, messageId: p.messageID, partId: p.partID, field: p.field, delta: p.delta });
        break;
      case "message.updated":
        this.emit("agent-event", { ...base, type: "message", sessionId: p.info?.sessionID ?? p.sessionID, info: p.info });
        break;
      case "session.status":
        this.emit("agent-event", { ...base, type: "status", sessionId: p.sessionID, status: p.status?.type, detail: p.status });
        break;
      case "session.idle":
        this.emit("agent-event", { ...base, type: "idle", sessionId: p.sessionID });
        break;
      case "session.error":
        this.emit("agent-event", { ...base, type: "error", sessionId: p.sessionID, error: p.error });
        break;
      case "permission.asked":
      case "permission.updated": // pre-v2 name
        this.emit("agent-event", { ...base, type: "permission", sessionId: p.sessionID, request: p });
        break;
      case "permission.replied":
        this.emit("agent-event", { ...base, type: "permission.replied", sessionId: p.sessionID, requestId: p.requestID ?? p.permissionID, reply: p.reply ?? p.response });
        break;
      case "question.asked":
        this.emit("agent-event", { ...base, type: "question", sessionId: p.sessionID, request: p });
        break;
      case "session.created":
      case "session.updated":
      case "session.deleted":
        this.emit("agent-event", { ...base, type: e.type, sessionId: p.sessionID ?? p.info?.id, info: p.info });
        break;
      default:
        this.emit("agent-event", { ...base, type: "other", name: e.type });
    }
  }

  // ---------- starting OpenCode ----------
  async startServer() {
    if (this.starting) return this.starting;
    this.starting = this.#startServer().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  // Called when a request finds nothing listening: starts OpenCode if the user
  // allows it, at most once every 30 s.
  async ensureRunning() {
    const c = this.cfg();
    if (!c.enabled || c.autoStart === false) return false;
    if (this.starting) return this.starting.then(() => true, () => false);
    if (Date.now() - (this.lastStartAttempt || 0) < 30000) return false;
    try {
      await this.startServer();
      return true;
    } catch (err) {
      this.lastStartError = err.message;
      return false;
    }
  }

  async #startServer() {
    if ((await this.status()).connected) return { started: false, reason: "already running" };
    this.lastStartAttempt = Date.now();
    const c = this.cfg();
    const bin = resolveOpencodeBinary(c.binary);
    let version = null;
    try {
      version = (await run(bin, ["--version"], 15000)).match(/\d+\.\d+\.\d+/)?.[0] || null;
    } catch (err) {
      if (err.code === "ENOENT")
        throw new OpenCodeError(`OpenCode isn't installed, or OpenChat can't find it ("${bin}"). Install it from opencode.ai, or set where it is installed in Settings → Coding helper.`, 0);
    }
    const major = version ? Number(version.split(".")[0]) : null;
    try {
      // 2.x (or unknown): ask OpenCode to start its background service; it
      // registers its address and password, which #connect reads.
      if (major === null || major >= 2) {
        try {
          await run(bin, ["service", "start"], START_TIMEOUT);
          const st = await this.status();
          if (st.connected) {
            this.lastStartError = null;
            this.restartEvents();
            return { started: true, binary: bin, version: st.version, protocol: "v2" };
          }
          if (major !== null) throw new OpenCodeError(`OpenCode's background service started but OpenChat can't reach it: ${st.error}`, 0);
        } catch (err) {
          if (major !== null) throw err instanceof OpenCodeError ? err : new OpenCodeError(`"opencode service start" failed: ${(err.stderr || err.message).trim().split("\n").slice(-3).join(" ")}`, 0);
          // unknown version and no `service` command: fall through to 1.x
        }
      }
      return await this.#startV1(bin);
    } finally {
      this.conn = null;
    }
  }

  // 1.x: run `opencode serve` on the configured port, detached, logging to a file.
  async #startV1(bin) {
    const c = this.cfg();
    let u;
    try {
      u = new URL(c.baseUrl || DEFAULT_BASE_URL);
    } catch {
      throw new OpenCodeError(`The OpenCode server URL "${c.baseUrl}" is not valid.`, 0);
    }
    if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(u.hostname))
      throw new OpenCodeError(`OpenChat can only start OpenCode on this computer, but the server URL points to ${u.hostname}. Start it there yourself.`, 0);
    const args = ["serve", "--port", String(u.port || 4096), "--hostname", u.hostname.replace(/^\[|\]$/g, "")];
    const env = { ...process.env };
    if (c.password) {
      env.OPENCODE_SERVER_PASSWORD = c.password;
      if (c.username) env.OPENCODE_SERVER_USERNAME = c.username;
    }
    const logFile = path.join(dataDir(), "opencode-serve.log");
    let logFd = "ignore";
    try {
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      logFd = fs.openSync(logFile, "w");
    } catch {}
    const winScript = process.platform === "win32" && /\.(cmd|bat)$/i.test(bin);
    let child;
    try {
      child = spawn(winScript ? `"${bin}"` : bin, args, {
        cwd: c.directory && fs.existsSync(c.directory) ? c.directory : os.homedir(),
        env,
        detached: true,
        stdio: ["ignore", logFd, logFd],
        shell: winScript,
        windowsHide: true,
      });
    } finally {
      if (typeof logFd === "number") fs.closeSync(logFd);
    }
    let exited = null;
    const spawnError = new Promise((resolve) => child.once("error", resolve));
    child.once("exit", (code) => (exited = code ?? "signal"));
    child.unref();
    this.child = child;
    const tail = () => {
      try {
        return fs.readFileSync(logFile, "utf8").trim().split(/\r?\n/).slice(-4).join(" | ").slice(0, 400);
      } catch {
        return "";
      }
    };
    const deadline = Date.now() + START_TIMEOUT;
    while (Date.now() < deadline) {
      const err = await Promise.race([spawnError, new Promise((r) => setTimeout(() => r(null), 500))]);
      if (err)
        throw new OpenCodeError(
          err.code === "ENOENT" ? `OpenCode isn't installed, or OpenChat can't find it ("${bin}"). Install it from opencode.ai, or set where it is installed in Settings → Coding helper.` : `Could not start OpenCode ("${bin}"): ${err.message}`,
          0,
        );
      this.conn = null;
      if ((await this.status()).connected) {
        this.restartEvents();
        this.lastStartError = null;
        return { started: true, pid: child.pid, binary: bin, protocol: "v1" };
      }
      if (exited !== null) {
        const log = tail();
        throw new OpenCodeError(
          /EADDRINUSE|address already in use|port.*in use/i.test(log)
            ? `Something else is already using port ${u.port || 4096}, but it isn't answering like OpenCode. Close it, or change the server URL in Settings → Coding helper.`
            : `OpenCode started and then stopped (exit ${exited}).${log ? ` It said: ${log}` : ""}`,
          0,
        );
      }
    }
    throw new OpenCodeError(`Started OpenCode ("${bin}") but ${c.baseUrl} did not answer within ${Math.round(START_TIMEOUT / 1000)} s.${tail() ? ` Its log: ${tail()}` : ""}`, 0);
  }
}

// Text and tool summaries pulled out of OpenCode message parts.
export function summarizeParts(parts = []) {
  const text = parts
    .filter((p) => p.type === "text" && !p.synthetic && !p.ignored)
    .map((p) => p.text)
    .join("\n\n")
    .trim();
  const reasoning = parts
    .filter((p) => p.type === "reasoning")
    .map((p) => p.text)
    .join("\n\n")
    .trim();
  const tools = parts
    .filter((p) => p.type === "tool")
    .map((p) => ({ tool: p.tool, status: p.state?.status, title: p.state?.title || "", error: p.state?.error }));
  const files = parts.filter((p) => p.type === "patch").flatMap((p) => p.files || []);
  return { text, reasoning, tools, files };
}
