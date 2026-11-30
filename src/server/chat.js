// Chat orchestration: builds context, calls the chosen model (OpenCode or an API
// key), streams tokens, executes action blocks, and stitches OpenCode task
// results back into the conversation.
import { newId } from "./store.js";
import { buildSystemPrompt, buildLivePrompt, extractActions, truncate, transcript } from "./prompt.js";
import { streamApi } from "./providers/index.js";
import { chatViaOpenCode } from "./providers/opencode.js";

const DENY_ALL = [{ permission: "*", pattern: "*", action: "deny" }];
const SUMMARY_DELAY = Number(process.env.OPENCHAT_SUMMARY_DELAY_MS ?? 15000);

const MAX_FETCH_ROUNDS = 3;
const MAX_CONTEXT_MESSAGES = 120;

export class ChatService {
  constructor({ store, bus, registry, catalog, tasks, memory, projects, getSettings }) {
    Object.assign(this, { store, bus, registry, catalog, tasks, memory, projects, getSettings });
    this.temp = new Map(); // temporary chats live only in memory
    this.active = new Map(); // conversationId -> AbortController
    this.locks = new Map(); // conversationId -> promise chain
    this.summaryTimers = new Map();
    tasks.onFinished((task) => this.onTaskFinished(task));
  }

  // ---------- conversations ----------
  newConversation({ title = "New chat", temporary = false, source = "user", personalize = true, projectId = null } = {}) {
    return {
      id: newId("conv"),
      projectId: projectId || null,
      title,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      temporary: !!temporary,
      personalize: personalize !== false,
      source,
      pinned: false,
      archived: false,
      messages: [],
    };
  }

  async getConv(id) {
    if (!id) return null;
    if (this.temp.has(id)) return this.temp.get(id);
    return this.store.getConversation(id);
  }

  async saveConv(conv) {
    conv.updatedAt = Date.now();
    if (conv.temporary || !this.getSettings().data.saveHistory) {
      conv.temporary = true;
      this.temp.set(conv.id, conv);
    } else {
      await this.store.saveConversation(conv);
    }
    this.bus.publish("conversation.updated", summarize(conv));
    if (conv.projectId && !conv.temporary) this.projects?.touch(conv.projectId).catch(() => {});
    return conv;
  }

  #withLock(id, fn) {
    const prev = this.locks.get(id) || Promise.resolve();
    const run = prev.then(fn, fn);
    this.locks.set(
      id,
      run.catch(() => {}),
    );
    return run;
  }

  stop(conversationId) {
    const ctrl = this.active.get(conversationId);
    if (ctrl) ctrl.abort(new Error("stopped by user"));
    return !!ctrl;
  }

  newMessageId() {
    return newId("msg");
  }

  // Locked read-modify-write of a conversation (used by live voice sessions).
  update(id, fn) {
    return this.#withLock(id, async () => {
      const conv = await this.getConv(id);
      if (!conv) throw Object.assign(new Error("conversation not found"), { status: 404 });
      await fn(conv);
      await this.saveConv(conv);
      return conv;
    });
  }

  // ---------- context ----------
  // Expands the stored conversation into the message list a model sees.
  // Assistant replies that fetched data from OpenCode carry a `trace`; it is
  // replayed round by round so the model remembers what it fetched.
  contextMessages(conv, uptoIndex = conv.messages.length) {
    const out = [];
    for (const m of conv.messages.slice(0, uptoIndex)) {
      if (m.role === "user" && m.direct) {
        const ids = (m.tasks || []).join(", ");
        out.push({ id: m.id, role: "user", content: `[OpenChat system note: the user sent this straight to OpenCode as task ${ids}, without asking you to reply.]\n${m.content}` });
      } else if (m.role === "user")
        out.push({
          id: m.id,
          role: "user",
          content: m.delegate
            ? `${m.content}\n\n[OpenChat system note: the user switched on "send to OpenCode" for this message. Write a detailed, self-contained prompt for OpenCode and emit a delegate_to_opencode action. Briefly tell the user what you are sending.]`
            : m.content,
          attachments: m.attachments,
        });
      else if (m.role === "agent")
        out.push({
          id: m.id,
          role: "user",
          content: `[OpenChat system note: an OpenCode task finished. This is its result, not a message typed by the user.]\n${m.content}`,
        });
      else if (m.role === "assistant") {
        if (m.trace?.length) {
          m.trace.forEach((step, i) => {
            out.push({ id: `${m.id}#r${i}`, role: "assistant", content: step.raw || " " });
            if (step.fetchResult) out.push({ id: `${m.id}#f${i}`, role: "user", content: step.fetchResult });
          });
        } else if (m.content || m.error) {
          out.push({ id: `${m.id}#r0`, role: "assistant", content: m.content || `(error: ${m.error})` });
        }
      }
    }
    return out.slice(-MAX_CONTEXT_MESSAGES);
  }

  // Everything a prompt needs to know about the user, their other chats and
  // (for chats inside a project) the project.
  async #promptContext(conv, personalize = true) {
    const settings = this.getSettings();
    const excludeId = conv?.id;
    const project = conv?.projectId && this.projects ? await this.projects.get(conv.projectId) : null;
    const projectOnly = project?.memoryMode === "project";
    const [memories, recent, projects] = await Promise.all([
      personalize && settings.memory.enabled && !projectOnly ? this.memory.list() : [],
      personalize && settings.memory.referenceChatHistory ? this.store.listConversations() : [],
      this.projects ? this.projects.list() : [],
    ]);
    // Chats in a project with project-only memory stay inside that project.
    const isolated = new Set(projects.filter((p) => p.memoryMode === "project").map((p) => p.id));
    const usable = recent.filter((c) => c.id !== excludeId && !c.archived && c.messageCount > 0);
    let recentChats = projectOnly ? [] : usable.filter((c) => !c.projectId || (!isolated.has(c.projectId) && c.projectId !== project?.id));
    recentChats = recentChats.slice(0, settings.memory.historyDepth);
    let projectCtx = null;
    if (project) {
      projectCtx = {
        name: project.name,
        description: project.description,
        instructions: project.instructions,
        directory: project.directory,
        memoryMode: project.memoryMode,
        files: await this.projects.fileContext(project),
        chats: recent.filter((c) => c.projectId === project.id && c.id !== excludeId && c.messageCount > 0).slice(0, 30),
      };
    }
    const oc = this.registry.opencode;
    const health = oc.lastHealth.checkedAt > Date.now() - 15000 ? oc.lastHealth : await oc.status();
    return {
      settings,
      memories,
      recentChats,
      project: projectCtx,
      projects: projects.map((p) => ({ id: p.id, name: p.name, description: p.description, chats: recent.filter((c) => c.projectId === p.id).length })),
      opencode: { ...health, baseUrl: settings.agents.opencode.baseUrl, directory: project?.directory || settings.agents.opencode.directory },
      tasks: this.tasks.list({ limit: 8 }),
    };
  }

  async systemPrompt(conv) {
    const personalize = conv.personalize !== false;
    const ctx = await this.#promptContext(conv, personalize);
    return buildSystemPrompt({ ...ctx, temporary: conv.temporary, personalize });
  }

  async livePrompt() {
    return buildLivePrompt(await this.#promptContext(null, true));
  }

  // Cards the assistant shows in the chat when the user asks to see something.
  async resolveWidget({ widget, task_id }) {
    const type = ["task", "job", "changes", "tasks", "jobs", "memories", "status"].includes(widget) ? widget : "status";
    if (type === "task" || type === "job" || type === "changes") {
      const task = (task_id && this.tasks.tasks.get(task_id)) || this.tasks.list({ limit: 1 })[0];
      if (!task) return { type: "note", text: "There are no coding-helper jobs yet." };
      return { type: type === "changes" ? "changes" : "task", taskId: task.id };
    }
    if (type === "tasks" || type === "jobs") return { type: "tasks", taskIds: this.tasks.list({ limit: 8 }).map((t) => t.id) };
    if (type === "memories") return { type: "memories", items: (await this.memory.list()).map((m) => ({ id: m.id, text: m.text })) };
    const st = await this.registry.opencode.status();
    return { type: "status", connected: st.connected, version: st.version, error: st.connected ? null : st.error };
  }

  // ---------- memory sync: short summaries of each chat ----------
  // Every chat gets a 2-3 sentence summary once it has a few messages. The
  // summaries are included (with titles) in every other chat's prompt and in
  // live voice sessions, so what you discussed in one place is known elsewhere.
  scheduleSummary(id) {
    clearTimeout(this.summaryTimers.get(id));
    const t = setTimeout(() => {
      this.summaryTimers.delete(id);
      this.#summarize(id).catch(() => {});
    }, SUMMARY_DELAY);
    t.unref?.();
    this.summaryTimers.set(id, t);
  }

  async #summarize(id) {
    const settings = this.getSettings();
    if (!settings.memory.referenceChatHistory) return;
    const conv = await this.getConv(id);
    if (!conv || conv.temporary) return;
    const visible = conv.messages.filter((m) => m.content);
    if (visible.filter((m) => m.role === "user").length < 1 || visible.length < 2) return;
    if ((conv.summaryCount || 0) >= visible.length) return;
    const text = await this.utilityComplete({
      system: "You write brief memory notes about conversations. Reply with 2 or 3 plain sentences: what the user wanted, what was decided or done, and anything left open. Mention the user's preferences if they stated any. No preamble.",
      prompt: truncate(transcript(visible.slice(-40)), 12000),
    });
    if (!text?.trim()) return;
    await this.update(id, (c) => {
      c.summary = truncate(text.trim(), 600);
      c.summaryCount = visible.length;
    });
  }

  // One-off background completion with whatever model the user has.
  async utilityComplete({ system, prompt }) {
    const settings = this.getSettings();
    let resolved = null;
    try {
      resolved = await this.catalog.resolve(settings.model.selected);
    } catch {}
    if (resolved?.kind === "opencode") {
      const oc = this.registry.opencode;
      const directory = settings.agents.opencode.chatDirectory;
      const session = await oc.createSession({ directory, title: "OpenChat · background", permission: DENY_ALL, metadata: { openchat: { kind: "utility" } } });
      try {
        const res = await oc.prompt(session.id, { parts: [{ type: "text", text: prompt }], model: { providerID: resolved.providerID, modelID: resolved.modelID }, system, tools: { "*": false } }, { directory, timeout: 120000 });
        return (res?.parts || []).filter((p) => p.type === "text" && !p.synthetic).map((p) => p.text).join("\n");
      } finally {
        oc.deleteSession(session.id, directory).catch(() => {});
      }
    }
    if (resolved?.kind === "api") {
      let out = "";
      for await (const ev of streamApi({ connection: resolved.connection, model: resolved.model, system, messages: [{ role: "user", content: prompt }], maxTokens: 800, showReasoning: false, signal: AbortSignal.timeout(60000) })) {
        if (ev.type === "text") out += ev.text;
      }
      return out;
    }
    if (settings.live.apiKey) {
      const base = process.env.OPENCHAT_GEMINI_REST || "https://generativelanguage.googleapis.com/v1beta";
      const res = await fetch(`${base}/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(settings.live.apiKey)}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ systemInstruction: { parts: [{ text: system }] }, contents: [{ role: "user", parts: [{ text: prompt }] }] }),
        signal: AbortSignal.timeout(60000),
      });
      if (!res.ok) return "";
      const data = await res.json();
      return (data.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join("");
    }
    return "";
  }

  // ---------- sending ----------
  // body: { conversationId?, content, attachments?, model?, temporary?, personalize?,
  //         regenerate?: assistantMessageId, editMessageId? }
  async send(body, out, signal) {
    const settings = this.getSettings();
    let conv = await this.getConv(body.conversationId);
    if (!conv) {
      const projectId = body.projectId && (await this.projects?.get(body.projectId)) ? body.projectId : null;
      conv = this.newConversation({ temporary: !projectId && (body.temporary || !settings.data.saveHistory), personalize: body.personalize, projectId });
    }

    return this.#withLock(conv.id, async () => {
      conv = (await this.getConv(conv.id)) || conv;
      let userMsg;
      if (body.regenerate) {
        const idx = conv.messages.findIndex((m) => m.id === body.regenerate);
        if (idx < 0) throw Object.assign(new Error("message to regenerate not found"), { status: 404 });
        conv.messages = conv.messages.slice(0, idx);
        userMsg = [...conv.messages].reverse().find((m) => m.role === "user" || m.role === "agent");
        if (!userMsg) throw Object.assign(new Error("nothing to regenerate from"), { status: 400 });
      } else if (body.editMessageId) {
        const idx = conv.messages.findIndex((m) => m.id === body.editMessageId && m.role === "user");
        if (idx < 0) throw Object.assign(new Error("message to edit not found"), { status: 404 });
        userMsg = { ...conv.messages[idx], id: newId("msg"), content: String(body.content ?? ""), editedAt: Date.now() };
        conv.messages = [...conv.messages.slice(0, idx), userMsg];
      } else {
        const content = String(body.content ?? "").trim();
        if (!content && !(body.attachments || []).length) throw Object.assign(new Error("message is empty"), { status: 400 });
        userMsg = { id: newId("msg"), role: "user", content, attachments: sanitizeAttachments(body.attachments), createdAt: Date.now() };
        if (body.delegate) userMsg.delegate = true;
        conv.messages.push(userMsg);
      }
      const assistantMsg = { id: newId("msg"), role: "assistant", content: "", createdAt: Date.now(), model: null };
      out.send({ type: "start", conversation: summarize(conv), userMessage: userMsg, assistantMessage: assistantMsg });
      await this.#generate(conv, assistantMsg, out, signal, body.model);
      out.send({ type: "done", message: assistantMsg, conversation: summarize(conv) });
      return conv;
    });
  }

  async #generate(conv, assistantMsg, out, signal, modelOverride) {
    const settings = this.getSettings();
    const ctrl = new AbortController();
    const onAbort = () => ctrl.abort(signal.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
    this.active.set(conv.id, ctrl);
    let resolved;
    try {
      resolved = await this.catalog.resolve(modelOverride || conv.model);
      assistantMsg.model = resolved.id;
      conv.model = conv.model || null;
      const system = await this.systemPrompt(conv);
      const history = this.contextMessages(conv);
      const latest = history.pop();
      const trace = [];
      let visible = "";
      let reasoning = "";
      let pending = latest;
      let prior = history;
      for (let round = 0; round <= MAX_FETCH_ROUNDS; round++) {
        let roundText = "";
        const result = await this.#callModel({
          conv,
          resolved,
          system,
          history: prior,
          latest: pending,
          roundId: `${assistantMsg.id}#r${round}`,
          signal: ctrl.signal,
          onEvent: (ev) => {
            if (ev.type === "text") roundText += ev.text;
            if (ev.type === "reasoning") reasoning += ev.text;
            out.send(ev);
          },
        });
        const raw = result.text || roundText;
        if (result.reasoning && !reasoning) reasoning = result.reasoning;
        assistantMsg.usage = mergeUsage(assistantMsg.usage, result.usage);
        const { text, actions, errors } = extractActions(raw);
        visible += (visible && text ? "\n\n" : "") + text;
        const step = { raw };
        const fetches = [];
        for (const action of actions) {
          if (action.type === "fetch_opencode") fetches.push(action);
          else await this.#runAction(action, conv, assistantMsg, out);
        }
        for (const e of errors) (assistantMsg.events ||= []).push({ type: "action_error", text: e });
        trace.push(step);
        if (!fetches.length || round === MAX_FETCH_ROUNDS) break;
        const results = [];
        for (const f of fetches) {
          out.send({ type: "fetch", action: f });
          (assistantMsg.events ||= []).push({ type: "fetched", resource: f.resource, detail: f.session_id || f.path || f.query || "" });
          results.push(`### fetch_opencode ${JSON.stringify(f)}\n${await this.runFetch(f)}`);
        }
        step.fetchResult = `[OpenChat system note: results of your fetch_opencode request(s). The user cannot see these; use them to continue your answer.]\n\n${results.join("\n\n")}`;
        out.send({ type: "text", text: "\n\n" });
        prior = [...prior, pending, { id: `${assistantMsg.id}#r${round}`, role: "assistant", content: raw }];
        pending = { id: `${assistantMsg.id}#f${round}`, role: "user", content: step.fetchResult };
      }
      assistantMsg.content = visible;
      if (reasoning) assistantMsg.reasoning = reasoning;
      if (trace.length > 1 || extractActions(trace[0]?.raw || "").actions.length) assistantMsg.trace = trace;
    } catch (err) {
      const aborted = ctrl.signal.aborted;
      assistantMsg.error = aborted ? null : err.message;
      assistantMsg.stopped = aborted || undefined;
      if (!aborted) out.send({ type: "error", error: err.message });
    } finally {
      this.active.delete(conv.id);
      signal?.removeEventListener("abort", onAbort);
    }
    assistantMsg.completedAt = Date.now();
    conv.messages.push(assistantMsg);
    await this.saveConv(conv);
    if (conv.title === "New chat" && settings.model.autoTitle && !assistantMsg.error) this.#autoTitle(conv, resolved).catch(() => {});
    if (!conv.temporary && !assistantMsg.error) this.scheduleSummary(conv.id);
  }

  async #callModel({ conv, resolved, system, history, latest, roundId, signal, onEvent }) {
    const settings = this.getSettings();
    if (resolved.kind === "opencode") {
      return chatViaOpenCode({
        adapter: this.registry.opencode,
        settings,
        conv,
        system,
        messages: [...history, latest],
        providerID: resolved.providerID,
        modelID: resolved.modelID,
        assistantId: roundId,
        signal,
        onEvent,
      });
    }
    let text = "";
    let reasoning = "";
    let usage = {};
    for await (const ev of streamApi({
      connection: resolved.connection,
      model: resolved.model,
      system,
      messages: [...history, latest],
      temperature: typeof settings.model.temperature === "number" ? settings.model.temperature : undefined,
      maxTokens: settings.model.maxTokens,
      showReasoning: settings.appearance.showReasoning,
      signal,
    })) {
      if (ev.type === "text") text += ev.text;
      else if (ev.type === "reasoning") reasoning += ev.text;
      else if (ev.type === "usage") {
        usage = { ...usage, ...ev.usage };
        continue;
      }
      onEvent(ev);
    }
    return { text, reasoning, usage };
  }

  // ---------- actions ----------
  async #runAction(action, conv, msg, out) {
    const settings = this.getSettings();
    const events = (msg.events ||= []);
    try {
      if (action.type === "delegate_to_opencode") {
        const context = settings.delegation.includeContext
          ? truncate(transcript(conv.messages.filter((m) => m.role !== "agent").slice(-settings.delegation.maxContextMessages)), 6000)
          : "";
        const proj = conv.projectId ? await this.projects?.get(conv.projectId) : null;
        const task = await this.tasks.create({
          conversationId: conv.id,
          project: proj ? { id: proj.id, name: proj.name } : undefined,
          title: action.title,
          prompt: action.prompt,
          directory: action.directory || proj?.directory || undefined,
          followUpOf: action.task_id && this.tasks.tasks.has(action.task_id) ? action.task_id : undefined,
          context,
          source: "chat",
        });
        (msg.tasks ||= []).push(task.id);
        out.send({ type: "task", task });
      } else if (action.type === "save_memory") {
        if (conv.temporary || !settings.memory.enabled || !settings.memory.autoSave) {
          events.push({ type: "memory_skipped", text: action.text });
        } else {
          const m = await this.memory.add(action.text, "model");
          events.push({ type: "memory_saved", id: m.id, text: m.text });
        }
      } else if (action.type === "show_widget") {
        (msg.widgets ||= []).push(await this.resolveWidget(action));
        out.send({ type: "widgets", widgets: msg.widgets });
      } else if (action.type === "forget_memory") {
        const ok = await this.memory.remove(action.id);
        events.push({ type: ok ? "memory_forgotten" : "action_error", text: ok ? action.id : `No memory ${action.id}` });
      } else {
        events.push({ type: "action_error", text: `Unknown action "${action.type}"` });
      }
    } catch (err) {
      events.push({ type: "action_error", text: `${action.type}: ${err.message}` });
    }
    out.send({ type: "events", events });
  }

  async runFetch(f) {
    const oc = this.registry.opencode;
    const cfg = this.getSettings().agents.opencode;
    const dir = f.directory || cfg.directory || undefined;
    const cap = (v) => truncate(typeof v === "string" ? v : JSON.stringify(v, null, 1), 20000);
    try {
      switch (f.resource) {
        case "status":
          return cap(await oc.status());
        case "projects":
          return cap(((await oc.projects()) || []).map((p) => ({ id: p.id, worktree: p.worktree, name: p.name, vcs: p.vcs })));
        case "sessions":
          return cap(
            ((await oc.listSessions({ directory: dir, limit: 30 })) || []).map((s) => ({
              id: s.id,
              title: s.title,
              directory: s.directory,
              updated: new Date(s.time?.updated || 0).toISOString(),
              changes: s.summary ? `+${s.summary.additions}/-${s.summary.deletions} in ${s.summary.files} files` : undefined,
            })),
          );
        case "session": {
          const msgs = (await oc.messages(f.session_id, { directory: dir })) || [];
          return cap(condenseSession(msgs));
        }
        case "diff":
          return cap(((await oc.diff(f.session_id, dir)) || []).map((d) => ({ file: d.file, status: d.status, additions: d.additions, deletions: d.deletions, patch: truncate(d.patch || "", 4000) })));
        case "file": {
          const r = await oc.readFile({ path: f.path, directory: dir });
          return cap(r?.content ?? r);
        }
        case "find_files":
          return cap(await oc.findFiles({ query: f.query, directory: dir }));
        case "find_text":
          return cap(await oc.findText({ pattern: f.query, directory: dir }));
        default:
          return `Unknown resource "${f.resource}". Use one of: sessions, session, diff, file, find_files, find_text, status, projects.`;
      }
    } catch (err) {
      return `Fetch failed: ${err.message}`;
    }
  }

  // ---------- searching past chats (UI search, MCP, live voice) ----------
  async searchChats(q, { projectId, includeArchived = false, limit = 50 } = {}) {
    q = String(q || "").toLowerCase().trim();
    let items = [...[...this.temp.values()].map(summarize), ...(await this.store.listConversations())];
    if (!includeArchived) items = items.filter((c) => !c.archived);
    if (projectId) items = items.filter((c) => c.projectId === projectId);
    if (!q) return items.slice(0, limit);
    const hits = [];
    for (const c of items) {
      if (hits.length >= limit) break;
      if ((c.title || "").toLowerCase().includes(q) || (c.summary || "").toLowerCase().includes(q)) {
        hits.push(c);
        continue;
      }
      const full = await this.getConv(c.id);
      const m = full?.messages.find((x) => (x.content || "").toLowerCase().includes(q));
      if (m) hits.push({ ...c, snippet: snippetAround(m.content, q) });
    }
    return hits;
  }

  // ---------- task results flowing back into chat ----------
  async onTaskFinished(task) {
    if (!task.conversationId) return;
    const conv = await this.getConv(task.conversationId);
    if (!conv) return;
    await this.#withLock(conv.id, async () => {
      const fresh = (await this.getConv(conv.id)) || conv;
      // Voice chats: the assistant says the result out loud and the job line shows
      // "Done"; an extra report message would land in the middle of the call.
      if (fresh.source === "live") return;
      const files = task.result?.files?.length ? `\nFiles changed: ${task.result.files.map((f) => `${f.file} (+${f.additions}/-${f.deletions})`).join(", ")}` : "";
      const msg = {
        id: newId("msg"),
        role: "agent",
        agent: task.agentId,
        taskId: task.id,
        content: `OpenCode task "${task.title}" ${task.status}.${task.error ? ` Error: ${task.error}` : ""}${files}\n\n${task.result?.text || "(no final message)"}`,
        createdAt: Date.now(),
      };
      fresh.messages.push(msg);
      await this.saveConv(fresh);
      if (!this.getSettings().delegation.autoSummarize || fresh.source === "live") return;
      const assistantMsg = { id: newId("msg"), role: "assistant", content: "", createdAt: Date.now(), auto: true };
      const out = {
        send: (evt) => this.bus.publish("chat.stream", { conversationId: fresh.id, messageId: assistantMsg.id, ...evt }),
      };
      out.send({ type: "start", assistantMessage: assistantMsg });
      await this.#generate(fresh, assistantMsg, out);
      out.send({ type: "done", message: assistantMsg, conversation: summarize(fresh) });
    });
  }

  // "/opencode <prompt>": send the text to OpenCode verbatim and record it in the chat.
  async directTask({ conversationId, prompt, temporary, projectId }) {
    const settings = this.getSettings();
    let conv = await this.getConv(conversationId);
    if (!conv) {
      const pid = projectId && (await this.projects?.get(projectId)) ? projectId : null;
      conv = this.newConversation({ title: heuristicTitle(prompt), temporary: !pid && (temporary || !settings.data.saveHistory), projectId: pid });
    }
    return this.#withLock(conv.id, async () => {
      conv = (await this.getConv(conv.id)) || conv;
      const proj = conv.projectId ? await this.projects?.get(conv.projectId) : null;
      const task = await this.tasks.create({ conversationId: conv.id, prompt, title: heuristicTitle(prompt), directory: proj?.directory || undefined, project: proj ? { id: proj.id, name: proj.name } : undefined, confirm: false, source: "direct" });
      conv.messages.push({ id: newId("msg"), role: "user", content: prompt, direct: true, tasks: [task.id], createdAt: Date.now() });
      await this.saveConv(conv);
      return { task: this.tasks.get(task.id), conversation: summarize(conv) };
    });
  }

  // A message pushed into OpenChat from outside (OpenCode via MCP).
  async postExternal({ conversationId, text, title, from = "opencode", reply = false }) {
    let conv = await this.getConv(conversationId);
    if (!conv) {
      conv = this.newConversation({ title: title || "From OpenCode", source: from });
    }
    return this.#withLock(conv.id, async () => {
      conv = (await this.getConv(conv.id)) || conv;
      const msg = { id: newId("msg"), role: "agent", agent: from, content: String(text), createdAt: Date.now(), external: true };
      conv.messages.push(msg);
      await this.saveConv(conv);
      if (reply) {
        const assistantMsg = { id: newId("msg"), role: "assistant", content: "", createdAt: Date.now(), auto: true };
        const out = { send: (evt) => this.bus.publish("chat.stream", { conversationId: conv.id, messageId: assistantMsg.id, ...evt }) };
        out.send({ type: "start", assistantMessage: assistantMsg });
        await this.#generate(conv, assistantMsg, out);
        out.send({ type: "done", message: assistantMsg, conversation: summarize(conv) });
      }
      return { conversationId: conv.id, messageId: msg.id };
    });
  }

  // Titles: a quick heuristic title right away, upgraded to a model-written one
  // when it arrives, unless the user renamed the chat in the meantime.
  async #autoTitle(conv, resolved) {
    const firstUser = conv.messages.find((m) => m.role === "user" || m.role === "agent");
    const fallback = heuristicTitle(firstUser?.content || "New chat");
    const initial = await this.getConv(conv.id);
    if (initial && initial.title === "New chat") {
      initial.title = fallback;
      initial.titleSource = "heuristic";
      await this.saveConv(initial);
    }
    let title = null;
    try {
      if (resolved?.kind === "api") {
        let text = "";
        for await (const ev of streamApi({
          connection: resolved.connection,
          model: this.getSettings().model.titleModel?.replace(/^api:[^/]+\//, "") || resolved.model,
          system: "You write short titles for chat conversations. Reply with the title only: 3 to 6 words, no quotes, no trailing punctuation.",
          messages: [{ role: "user", content: `Title this conversation:\n\n${truncate(firstUser?.content || "", 1500)}` }],
          maxTokens: 400,
          showReasoning: false,
          signal: AbortSignal.timeout(20000),
        })) {
          if (ev.type === "text") text += ev.text;
        }
        if (text.trim()) title = cleanTitle(text);
      } else if (resolved?.kind === "opencode" && conv.opencodeChat?.sessionId) {
        // OpenCode titles new sessions itself with its small model; borrow that.
        for (const wait of [1500, 3000, 6000]) {
          await new Promise((r) => setTimeout(r, wait));
          const s = await this.registry.opencode.getSession(conv.opencodeChat.sessionId, this.getSettings().agents.opencode.chatDirectory);
          if (s?.title && !/^(OpenChat ·|New session)/i.test(s.title)) {
            title = cleanTitle(s.title);
            break;
          }
        }
      }
    } catch {}
    const fresh = await this.getConv(conv.id);
    if (title && fresh && fresh.titleSource === "heuristic" && fresh.title !== title) {
      fresh.title = title;
      fresh.titleSource = "model";
      await this.saveConv(fresh);
    }
  }
}

export function snippetAround(text, q) {
  const i = text.toLowerCase().indexOf(q);
  const start = Math.max(0, i - 40);
  return (start ? "…" : "") + text.slice(start, i + q.length + 60).replace(/\s+/g, " ") + "…";
}

export function summarize(conv) {
  return {
    id: conv.id,
    title: conv.title,
    createdAt: conv.createdAt,
    updatedAt: conv.updatedAt,
    pinned: !!conv.pinned,
    archived: !!conv.archived,
    temporary: !!conv.temporary,
    source: conv.source || "user",
    projectId: conv.projectId || null,
    messageCount: conv.messages.length,
  };
}

function sanitizeAttachments(list) {
  if (!Array.isArray(list)) return undefined;
  return list.slice(0, 10).map((a) => ({
    kind: a.kind === "image" ? "image" : "text",
    name: String(a.name || "file").slice(0, 200),
    mime: String(a.mime || ""),
    dataUrl: a.kind === "image" && typeof a.dataUrl === "string" && a.dataUrl.startsWith("data:image/") ? a.dataUrl : undefined,
    size: Number(a.size) || 0,
  }));
}

function mergeUsage(a = {}, b = {}) {
  return {
    input: (a.input || 0) + (b?.input || 0),
    output: (a.output || 0) + (b?.output || 0),
    cost: (a.cost || 0) + (b?.cost || 0),
  };
}

export function heuristicTitle(text) {
  const words = String(text).replace(/\s+/g, " ").trim().split(" ").slice(0, 7).join(" ");
  return truncate(words || "New chat", 60);
}

function cleanTitle(t) {
  return truncate(t.replace(/^["'#*\s]+|["'.*\s]+$/g, "").split("\n")[0], 60) || "Untitled";
}

export function condenseSession(msgs) {
  return msgs
    .map((m) => {
      const role = m.info?.role || "?";
      const text = (m.parts || [])
        .filter((p) => p.type === "text" && !p.synthetic)
        .map((p) => p.text)
        .join("\n");
      const tools = (m.parts || []).filter((p) => p.type === "tool").map((p) => `${p.tool}${p.state?.title ? `(${p.state.title})` : ""}`);
      return `${role.toUpperCase()}: ${truncate(text, 3000)}${tools.length ? `\n  tools: ${tools.join(", ")}` : ""}`;
    })
    .join("\n\n");
}
