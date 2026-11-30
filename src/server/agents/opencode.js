// OpenCode adapter: talks to an OpenCode server (`opencode serve`, default
// http://127.0.0.1:4096) over its HTTP API. Endpoint shapes come from the
// generated types in @opencode-ai/sdk (v2), not from guesswork.
//
// Implements the coding-agent adapter contract documented in registry.js.
import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { parseSSE } from "../sse.js";
import { resolveOpencodeBinary } from "./find-opencode.js";
import { dataDir } from "../paths.js";

const START_TIMEOUT = Number(process.env.OPENCHAT_OPENCODE_START_TIMEOUT_MS || 60000);

export class OpenCodeError extends Error {
  constructor(message, status, body) {
    super(message);
    this.status = status;
    this.body = body;
  }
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
    this.child = null;
  }

  get id() {
    return "opencode";
  }

  cfg() {
    return this.getConfig();
  }

  headers(extra = {}) {
    const c = this.cfg();
    const h = { accept: "application/json", ...extra };
    if (c.password) h.authorization = "Basic " + Buffer.from(`${c.username || "opencode"}:${c.password}`).toString("base64");
    return h;
  }

  url(pathname, query = {}) {
    const u = new URL(pathname, this.cfg().baseUrl.replace(/\/+$/, "") + "/");
    for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null && v !== "") u.searchParams.set(k, String(v));
    return u;
  }

  async req(method, pathname, { query, body, signal, timeout = 15000 } = {}) {
    const ctrl = new AbortController();
    const timer = timeout ? setTimeout(() => ctrl.abort(new Error(`OpenCode request timed out after ${timeout}ms`)), timeout) : null;
    const onAbort = () => ctrl.abort(signal.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
    let res;
    try {
      res = await fetch(this.url(pathname, query), {
        method,
        headers: this.headers(body !== undefined ? { "content-type": "application/json" } : {}),
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: ctrl.signal,
      });
    } catch (err) {
      const code = err.cause?.code;
      const reason = ctrl.signal.reason instanceof Error ? ctrl.signal.reason.message : code || err.message;
      if (code === "ECONNREFUSED")
        throw new OpenCodeError(
          `Nothing is answering at ${this.cfg().baseUrl}. OpenCode's server isn't running there (the OpenCode terminal app alone doesn't open this port; it needs "opencode serve").`,
          0,
        );
      throw new OpenCodeError(`Cannot reach OpenCode at ${this.cfg().baseUrl}: ${reason}`, 0);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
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
      const msg = (data && (data.data?.message || data.message || data.error)) || res.statusText;
      if (res.status === 401) throw new OpenCodeError("OpenCode rejected the credentials (401). Check the username/password in Settings → Coding helper.", 401, data);
      throw new OpenCodeError(`OpenCode ${method} ${pathname} failed (${res.status}): ${typeof msg === "string" ? msg : JSON.stringify(msg)}`, res.status, data);
    }
    return data;
  }

  // ---------- status ----------
  async status() {
    try {
      let version = null;
      try {
        const h = await this.req("GET", "/global/health", { timeout: 4000 });
        version = h?.version ?? null;
      } catch (err) {
        if (err.status !== 404) throw err;
        await this.req("GET", "/path", { timeout: 4000 }); // older servers have no health route
      }
      this.lastHealth = { connected: true, version, checkedAt: Date.now(), error: null };
    } catch (err) {
      this.lastHealth = { connected: false, version: null, checkedAt: Date.now(), error: err.message };
    }
    return {
      ...this.lastHealth,
      events: this.stream.connected,
      baseUrl: this.cfg().baseUrl,
      autoStart: this.cfg().autoStart !== false,
      starting: !!this.starting,
      startError: this.lastStartError || null,
    };
  }

  // ---------- catalog ----------
  async providers(directory) {
    const data = await this.req("GET", "/config/providers", { query: { directory } });
    return { providers: data?.providers ?? [], default: data?.default ?? {} };
  }
  agents(directory) {
    return this.req("GET", "/agent", { query: { directory } });
  }
  projects() {
    return this.req("GET", "/project");
  }
  commands(directory) {
    return this.req("GET", "/command", { query: { directory } });
  }
  toolIds(directory) {
    return this.req("GET", "/experimental/tool/ids", { query: { directory } });
  }
  getGlobalConfig() {
    return this.req("GET", "/global/config");
  }
  patchGlobalConfig(patch) {
    return this.req("PATCH", "/global/config", { body: patch });
  }

  // ---------- sessions ----------
  listSessions({ directory, limit = 50, search } = {}) {
    return this.req("GET", "/session", { query: { directory, limit, search, roots: true } });
  }
  getSession(id, directory) {
    return this.req("GET", `/session/${encodeURIComponent(id)}`, { query: { directory } });
  }
  messages(id, { directory, limit } = {}) {
    return this.req("GET", `/session/${encodeURIComponent(id)}/message`, { query: { directory, limit } });
  }
  createSession({ directory, title, permission, metadata, parentID } = {}) {
    const body = {};
    if (title) body.title = title;
    if (permission) body.permission = permission;
    if (metadata) body.metadata = metadata;
    if (parentID) body.parentID = parentID;
    return this.req("POST", "/session", { query: { directory }, body });
  }
  updateSession(id, patch, directory) {
    return this.req("PATCH", `/session/${encodeURIComponent(id)}`, { query: { directory }, body: patch });
  }
  deleteSession(id, directory) {
    return this.req("DELETE", `/session/${encodeURIComponent(id)}`, { query: { directory } });
  }
  // Blocking prompt: resolves with { info, parts } when the assistant finishes.
  prompt(id, body, { directory, signal, timeout = 0 } = {}) {
    return this.req("POST", `/session/${encodeURIComponent(id)}/message`, { query: { directory }, body, signal, timeout });
  }
  // Fire-and-forget prompt: progress arrives on the event stream.
  promptAsync(id, body, { directory } = {}) {
    return this.req("POST", `/session/${encodeURIComponent(id)}/prompt_async`, { query: { directory }, body });
  }
  abort(id, directory) {
    return this.req("POST", `/session/${encodeURIComponent(id)}/abort`, { query: { directory } });
  }
  diff(id, directory) {
    return this.req("GET", `/session/${encodeURIComponent(id)}/diff`, { query: { directory } });
  }
  todo(id, directory) {
    return this.req("GET", `/session/${encodeURIComponent(id)}/todo`, { query: { directory } });
  }
  sessionStatus(directory) {
    return this.req("GET", "/session/status", { query: { directory } });
  }
  async replyPermission({ requestId, sessionId, reply, message, directory }) {
    try {
      return await this.req("POST", `/permission/${encodeURIComponent(requestId)}/reply`, { query: { directory }, body: { reply, message } });
    } catch (err) {
      if (err.status !== 404 || !sessionId) throw err;
      // Older servers: per-session permission route.
      return this.req("POST", `/session/${encodeURIComponent(sessionId)}/permissions/${encodeURIComponent(requestId)}`, {
        query: { directory },
        body: { response: reply },
      });
    }
  }
  replyQuestion({ requestId, answers, directory }) {
    return this.req("POST", `/question/${encodeURIComponent(requestId)}/reply`, { query: { directory }, body: { answers } });
  }
  rejectQuestion({ requestId, directory }) {
    return this.req("POST", `/question/${encodeURIComponent(requestId)}/reject`, { query: { directory } });
  }
  findFiles({ query, directory }) {
    return this.req("GET", "/find/file", { query: { query, directory } });
  }
  findText({ pattern, directory }) {
    return this.req("GET", "/find", { query: { pattern, directory } });
  }
  readFile({ path, directory }) {
    return this.req("GET", "/file/content", { query: { path, directory } });
  }

  // ---------- event stream (/global/event) ----------
  startEvents() {
    if (this.stream.abort || !this.cfg().enabled) return;
    const ctrl = new AbortController();
    this.stream.abort = ctrl;
    (async () => {
      try {
        const res = await fetch(this.url("/global/event"), { headers: this.headers({ accept: "text/event-stream" }), signal: ctrl.signal });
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
        this.stream.abort = null;
        if (wasConnected) this.emit("stream", { connected: false });
        if (!ctrl.signal.aborted && this.cfg().enabled) {
          const delay = Math.min(30000, 1000 * 2 ** this.stream.retry++);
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

  // Normalise OpenCode bus events into the adapter's event vocabulary.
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

  // ---------- starting a local server ----------
  // Starts `opencode serve` when nothing answers at the configured URL. Note
  // that the OpenCode terminal app (`opencode` without `serve`) does NOT listen
  // on port 4096, so "OpenCode is open" does not mean its server is reachable.
  async startServer() {
    if (this.starting) return this.starting;
    this.starting = this.#startServer().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  // Called when a request finds nothing listening: starts the server if the
  // user allows it, at most once every 30 s.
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
    const c = this.cfg();
    if ((await this.status()).connected) return { started: false, reason: "already running" };
    this.lastStartAttempt = Date.now();
    let u;
    try {
      u = new URL(c.baseUrl);
    } catch {
      throw new OpenCodeError(`The OpenCode server URL "${c.baseUrl}" is not valid.`, 0);
    }
    if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(u.hostname))
      throw new OpenCodeError(`OpenChat can only start OpenCode on this computer, but the server URL points to ${u.hostname}. Start it there yourself.`, 0);
    const bin = resolveOpencodeBinary(c.binary);
    const args = ["serve", "--port", String(u.port || 4096), "--hostname", u.hostname.replace(/^\[|\]$/g, "")];
    const env = { ...process.env };
    if (c.password) {
      env.OPENCODE_SERVER_PASSWORD = c.password;
      if (c.username) env.OPENCODE_SERVER_USERNAME = c.username;
    }
    // Log to a file (not a pipe) so the server keeps running after OpenChat exits.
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
          err.code === "ENOENT"
            ? `OpenCode isn't installed, or OpenChat can't find it ("${bin}"). Install it from opencode.ai, or set its full path in Settings → Coding helper.`
            : `Could not start OpenCode ("${bin}"): ${err.message}`,
          0,
        );
      if ((await this.status()).connected) {
        this.restartEvents();
        this.lastStartError = null;
        return { started: true, pid: child.pid, binary: bin };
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
