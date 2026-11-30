// Delegated coding tasks: OpenChat -> coding agent (OpenCode today).
//
// Lifecycle: awaiting_confirmation -> running -> (waiting_input) -> completed | failed | cancelled
// Progress, permission requests and questions arrive over the agent's event
// stream; a poller covers the gaps when the stream is down.
import { newId } from "./store.js";
import { summarizeParts } from "./agents/opencode.js";
import { truncate } from "./prompt.js";

const DOC = "tasks.json";
const ACTIVE = new Set(["running", "waiting_input", "starting"]);

export class TaskService {
  constructor({ store, bus, registry, getSettings }) {
    this.store = store;
    this.bus = bus;
    this.registry = registry;
    this.getSettings = getSettings;
    this.tasks = new Map();
    this.finishedHandlers = [];
    this.finalizing = new Set();
    this.poller = null;
  }

  async init() {
    const doc = await this.store.getDoc(DOC, { items: [] });
    for (const t of doc.items) this.tasks.set(t.id, t);
    for (const adapter of this.registry.all()) adapter.on("agent-event", (e) => this.#onAgentEvent(adapter.id, e).catch(() => {}));
    this.poller = setInterval(() => this.#poll().catch(() => {}), 4000);
    this.poller.unref?.();
    return this;
  }

  stop() {
    clearInterval(this.poller);
  }

  onFinished(fn) {
    this.finishedHandlers.push(fn);
  }

  list({ status, conversationId, limit = 100 } = {}) {
    return [...this.tasks.values()]
      .filter((t) => (!status || t.status === status) && (!conversationId || t.conversationId === conversationId))
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit);
  }

  get(id) {
    const t = this.tasks.get(id);
    if (!t) throw Object.assign(new Error(`No task ${id}`), { status: 404 });
    return t;
  }

  async #save(task) {
    task.updatedAt = Date.now();
    this.tasks.set(task.id, task);
    // Keep the newest 300 tasks on disk.
    const items = [...this.tasks.values()].sort((a, b) => b.createdAt - a.createdAt).slice(0, 300);
    await this.store.setDoc(DOC, { items });
    this.bus.publish("task.updated", task);
    return task;
  }

  async create({ conversationId, agentId = "opencode", title, prompt, directory, agent, model, followUpOf, source = "chat", context, confirm, project }) {
    if (!prompt || typeof prompt !== "string") throw Object.assign(new Error("A task needs a prompt"), { status: 400 });
    const settings = this.getSettings();
    const oc = settings.agents.opencode;
    const parent = followUpOf ? this.tasks.get(followUpOf) : null;
    const task = {
      id: newId("task"),
      agentId,
      conversationId: conversationId || null,
      title: truncate(title || prompt.split("\n")[0], 120),
      prompt,
      context: context || "",
      project: project || parent?.project || null, // { id, name } when the chat is in an OpenChat project
      directory: directory || parent?.directory || oc.directory || "",
      agent: agent || oc.agent || "",
      model: model || oc.model || "",
      sessionId: parent?.sessionId || null,
      followUpOf: parent?.id || null,
      status: "awaiting_confirmation",
      source,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      progress: [],
      pendingPermissions: [],
      pendingQuestions: [],
      result: null,
      report: null,
      error: null,
    };
    const needConfirm = confirm ?? settings.delegation.confirmBeforeSend;
    await this.#save(task);
    if (!needConfirm) await this.start(task.id);
    return this.tasks.get(task.id);
  }

  async update(id, patch) {
    const t = this.get(id);
    if (t.status !== "awaiting_confirmation") throw Object.assign(new Error("Only tasks awaiting confirmation can be edited"), { status: 409 });
    for (const k of ["title", "prompt", "directory", "agent", "model"]) if (typeof patch[k] === "string") t[k] = patch[k];
    return this.#save(t);
  }

  fullPrompt(task) {
    const s = this.getSettings();
    const lines = [task.prompt.trim(), "", "---", "Sent from OpenChat (the user's chat app)."];
    lines.push(`OpenChat task id: ${task.id}`);
    if (s.profile.nickname) lines.push(`The user's name: ${s.profile.nickname}`);
    if (task.project) lines.push(`OpenChat project: "${task.project.name}" (${task.project.id}). Its instructions and reference files are available through \`openchat_get_project\`.`);
    if (task.context && s.delegation.includeContext) lines.push("", "Relevant excerpt of the chat that led to this task:", task.context);
    lines.push(
      "",
      `When you finish, if the \`openchat\` MCP tools are available to you, call \`openchat_report_task_result\` with task_id "${task.id}" and a concise summary: what you changed, how you verified it, and anything left undone. If you need a decision from the user, use \`openchat_ask_user\`.`,
    );
    return lines.join("\n");
  }

  async start(id) {
    const task = this.get(id);
    if (ACTIVE.has(task.status)) return task;
    const adapter = this.registry.get(task.agentId);
    task.status = "starting";
    task.error = null;
    await this.#save(task);
    try {
      let st = await adapter.status();
      if (!st.connected && (await adapter.ensureRunning?.())) st = await adapter.status();
      if (!st.connected)
        throw new Error(
          `OpenCode is not reachable at ${st.baseUrl}.${adapter.lastStartError ? ` OpenChat tried to start it: ${adapter.lastStartError}` : ""} Start it from Settings → Coding helper, then press Retry.`,
        );
      if (!task.sessionId) {
        const session = await adapter.createSession({
          directory: task.directory || undefined,
          title: `OpenChat: ${task.title}`,
          metadata: { openchat: { taskId: task.id, conversationId: task.conversationId, kind: "task" } },
        });
        task.sessionId = session.id;
        task.directory = task.directory || session.directory || "";
      }
      const body = { parts: [{ type: "text", text: this.fullPrompt(task) }] };
      if (task.agent) body.agent = task.agent;
      const m = /^([^/]+)\/(.+)$/.exec(task.model || "");
      if (m) body.model = { providerID: m[1], modelID: m[2] };
      task.startedAt = Date.now();
      task.sawBusy = false;
      task.status = "running";
      await this.#save(task);
      await adapter.promptAsync(task.sessionId, body, { directory: task.directory || undefined });
    } catch (err) {
      task.status = "failed";
      task.error = err.message;
      await this.#save(task);
    }
    return task;
  }

  async followUp(id, text) {
    const parent = this.get(id);
    return this.create({
      conversationId: parent.conversationId,
      agentId: parent.agentId,
      title: `Follow-up: ${truncate(text, 60)}`,
      prompt: text,
      followUpOf: parent.id,
      confirm: false,
      source: "follow-up",
    });
  }

  async cancel(id) {
    const task = this.get(id);
    if (task.status === "awaiting_confirmation" || task.status === "failed") {
      task.status = "cancelled";
    } else if (ACTIVE.has(task.status)) {
      try {
        await this.registry.get(task.agentId).abort(task.sessionId, task.directory || undefined);
      } catch (err) {
        task.error = `Abort failed: ${err.message}`;
      }
      task.status = "cancelled";
      task.finishedAt = Date.now();
    }
    return this.#save(task);
  }

  async replyPermission(id, requestId, reply) {
    const task = this.get(id);
    if (!["once", "always", "reject"].includes(reply)) throw Object.assign(new Error("reply must be once | always | reject"), { status: 400 });
    await this.registry.get(task.agentId).replyPermission({ requestId, sessionId: task.sessionId, reply, directory: task.directory || undefined });
    task.pendingPermissions = task.pendingPermissions.filter((p) => p.id !== requestId);
    if (!task.pendingPermissions.length && !task.pendingQuestions.length && task.status === "waiting_input") task.status = "running";
    return this.#save(task);
  }

  async replyQuestion(id, requestId, answers) {
    const task = this.get(id);
    const adapter = this.registry.get(task.agentId);
    const question = task.pendingQuestions.find((q) => q.id === requestId);
    const where = { requestId, directory: task.directory || undefined, sessionId: task.sessionId };
    if (answers === null) await adapter.rejectQuestion(where);
    else await adapter.replyQuestion({ ...where, answers, question });
    task.pendingQuestions = task.pendingQuestions.filter((q) => q.id !== requestId);
    if (!task.pendingPermissions.length && !task.pendingQuestions.length && task.status === "waiting_input") task.status = "running";
    return this.#save(task);
  }

  // Called through the MCP server when OpenCode reports back explicitly.
  async report(id, { summary, status = "completed", details }) {
    const task = this.get(id);
    task.report = { summary: String(summary || ""), status, details: details ? String(details) : "", at: Date.now() };
    await this.#save(task);
    this.bus.publish("task.reported", task);
    return task;
  }

  #byFind(sessionId) {
    for (const t of this.tasks.values()) if (t.sessionId === sessionId && (ACTIVE.has(t.status) || t.status === "awaiting_confirmation")) return t;
    return null;
  }

  async #onAgentEvent(agentId, e) {
    if (!e.sessionId) return;
    const task = this.#byFind(e.sessionId);
    if (!task || task.agentId !== agentId) return;
    const settings = this.getSettings();
    switch (e.type) {
      case "status":
        if (e.status === "busy" || e.status === "retry") {
          task.sawBusy = true;
          if (e.status === "retry") task.lastRetry = e.detail?.message || "retrying";
          await this.#save(task);
        } else if (e.status === "idle" && task.sawBusy) await this.#finalize(task);
        break;
      case "idle":
        if (task.sawBusy || Date.now() - (task.startedAt || 0) > 3000) await this.#finalize(task);
        break;
      case "part":
        task.sawBusy = true;
        if (e.part?.type === "tool") {
          const entry = { id: e.part.id, tool: e.part.tool, status: e.part.state?.status, title: e.part.state?.title || "" };
          const i = task.progress.findIndex((p) => p.id === entry.id);
          if (i >= 0) task.progress[i] = entry;
          else task.progress.push(entry);
          task.progress = task.progress.slice(-40);
          await this.#save(task);
        } else if (e.part?.type === "text" && !e.part.synthetic && e.part.text) {
          task.liveText = truncate(e.part.text, 2000);
          this.bus.publish("task.updated", task);
        }
        break;
      case "permission": {
        const r = e.request;
        if (settings.delegation.autoApprovePermissions) {
          await this.registry.get(agentId).replyPermission({ requestId: r.id, sessionId: task.sessionId, reply: "once", directory: task.directory || undefined }).catch(() => {});
          task.progress.push({ id: `perm_${r.id}`, tool: "permission", status: "auto-approved", title: `${r.permission} ${(r.patterns || []).join(", ")}` });
        } else {
          task.pendingPermissions = task.pendingPermissions.filter((p) => p.id !== r.id);
          task.pendingPermissions.push({ id: r.id, permission: r.permission || r.type, patterns: r.patterns || (r.pattern ? [].concat(r.pattern) : []), metadata: r.metadata || {}, title: r.title });
          task.status = "waiting_input";
        }
        await this.#save(task);
        break;
      }
      case "permission.replied":
        task.pendingPermissions = task.pendingPermissions.filter((p) => p.id !== e.requestId);
        if (!task.pendingPermissions.length && !task.pendingQuestions.length && task.status === "waiting_input") task.status = "running";
        await this.#save(task);
        break;
      case "question":
        task.pendingQuestions = task.pendingQuestions.filter((q) => q.id !== e.request.id);
        task.pendingQuestions.push({ id: e.request.id, questions: e.request.questions || [], form: !!e.request.form });
        task.status = "waiting_input";
        await this.#save(task);
        break;
      case "error":
        if (e.error?.name === "MessageAbortedError") break;
        task.error = e.error?.data?.message || e.error?.message || e.error?.name || "OpenCode reported an error";
        await this.#save(task);
        break;
    }
  }

  async #finalize(task) {
    // OpenCode sends both session.status(idle) and session.idle, and the poller
    // may fire too: only one finalisation may run per task.
    if (!ACTIVE.has(task.status) || this.finalizing.has(task.id)) return;
    this.finalizing.add(task.id);
    try {
      await this.#doFinalize(task);
    } finally {
      this.finalizing.delete(task.id);
    }
  }

  async #doFinalize(task) {
    const adapter = this.registry.get(task.agentId);
    try {
      const msgs = await adapter.messages(task.sessionId, { directory: task.directory || undefined });
      const lastUserIdx = msgs.map((m) => m.info?.role).lastIndexOf("user");
      const after = msgs.slice(lastUserIdx + 1).filter((m) => m.info?.role === "assistant");
      if (!after.length) return; // nothing yet; the poller will try again
      const last = after[after.length - 1];
      if (!last.info?.time?.completed && !last.info?.error) return;
      const parts = after.flatMap((m) => m.parts || []);
      const summary = summarizeParts(parts);
      const lastText = summarizeParts(last.parts || []).text;
      let diff = [];
      try {
        diff = (await adapter.diff(task.sessionId, task.directory || undefined)) || [];
      } catch {}
      task.result = {
        text: lastText || summary.text,
        tools: summary.tools.slice(-40),
        files: diff.map((d) => ({ file: d.file, additions: d.additions, deletions: d.deletions, status: d.status })),
        cost: after.reduce((n, m) => n + (m.info?.cost || 0), 0),
      };
      const err = last.info?.error;
      if (err && err.name !== "MessageAbortedError") {
        task.status = "failed";
        task.error = err.data?.message || err.message || err.name;
      } else {
        task.status = err ? "cancelled" : "completed";
      }
      task.finishedAt = Date.now();
      task.pendingPermissions = [];
      task.pendingQuestions = [];
      delete task.liveText;
      await this.#save(task);
      for (const fn of this.finishedHandlers) Promise.resolve(fn(task)).catch(() => {});
    } catch (err) {
      task.error = `Could not read the result: ${err.message}`;
      await this.#save(task);
    }
  }

  async #poll() {
    const active = [...this.tasks.values()].filter((t) => ACTIVE.has(t.status) && t.sessionId);
    if (!active.length) return;
    const byAgent = new Map();
    for (const t of active) {
      if (!byAgent.has(t.agentId)) byAgent.set(t.agentId, []);
      byAgent.get(t.agentId).push(t);
    }
    for (const [agentId, tasks] of byAgent) {
      const adapter = this.registry.get(agentId);
      if (adapter.stream?.connected && tasks.every((t) => Date.now() - (t.updatedAt || 0) < 20000)) continue;
      for (const t of tasks) {
        let statusMap = {};
        try {
          statusMap = (await adapter.sessionStatus(t.directory || undefined)) || {};
        } catch {
          continue;
        }
        const st = statusMap[t.sessionId]?.type;
        if (st === "busy" || st === "retry") {
          t.sawBusy = true;
          continue;
        }
        if (Date.now() - (t.startedAt || 0) > 3000) await this.#finalize(t);
      }
    }
  }
}
