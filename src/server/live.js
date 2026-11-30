// Live voice mode: browser <-> OpenChat <-> Gemini Live API.
//
// The browser streams 16 kHz PCM from the mic over a local WebSocket; OpenChat
// forwards it to Gemini Live (keeping the API key on this machine), plays back
// Gemini's 24 kHz audio, and runs Gemini's function calls here: sending jobs to
// OpenCode, answering OpenCode's permission requests, saving memories, looking
// things up and showing cards in the chat. Barge-in is native to Gemini Live:
// when the user talks over the model the server sends `interrupted`, and the
// browser drops its queued audio.
import { truncate, extractActions } from "./prompt.js";

const WS_BASE = () => process.env.OPENCHAT_GEMINI_WS || "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
const REST_BASE = () => process.env.OPENCHAT_GEMINI_REST || "https://generativelanguage.googleapis.com/v1beta";
export const FALLBACK_LIVE_MODEL = "gemini-2.5-flash-native-audio-preview-09-2025";
export const LIVE_VOICES = ["Puck", "Charon", "Kore", "Fenrir", "Aoede", "Leda", "Orus", "Zephyr"];

const S = (description, extra = {}) => ({ type: "STRING", description, ...extra });

export const LIVE_TOOLS = [
  {
    functionDeclarations: [
      {
        name: "ask_coding_helper",
        description:
          "Give a job to the user's coding helper (OpenCode), which works on their computer: making apps or websites, changing files, fixing code, running programs. Write detailed, self-contained instructions: the helper cannot hear this conversation.",
        parameters: {
          type: "OBJECT",
          properties: {
            title: S("A short name for the job, in plain words"),
            instructions: S("Detailed, self-contained instructions for the coding helper: the goal, every detail the user gave, what to avoid, and how to check it worked"),
            follow_up_of: S("Optional: id of an earlier job to continue in the same place"),
          },
          required: ["title", "instructions"],
        },
      },
      { name: "check_jobs", description: "Find out how the coding helper's recent jobs are going." },
      {
        name: "answer_permission",
        description: "Answer the coding helper's request for permission, after you asked the user and they decided.",
        parameters: {
          type: "OBJECT",
          properties: {
            job_id: S("The job id"),
            allow: { type: "BOOLEAN", description: "true if the user said yes" },
            always: { type: "BOOLEAN", description: "true if the user said to always allow this kind of thing" },
          },
          required: ["job_id", "allow"],
        },
      },
      { name: "stop_job", description: "Stop a coding-helper job the user wants stopped.", parameters: { type: "OBJECT", properties: { job_id: S("The job id") }, required: ["job_id"] } },
      { name: "remember", description: "Save a lasting fact or preference about the user for future chats.", parameters: { type: "OBJECT", properties: { text: S("One sentence to remember") }, required: ["text"] } },
      {
        name: "look_up",
        description: "Read information from the coding helper when the user asks about their project or the helper's work.",
        parameters: {
          type: "OBJECT",
          properties: {
            resource: S("What to read", { enum: ["sessions", "session", "diff", "file", "find_files", "find_text", "status", "projects"] }),
            session_id: S("For session or diff"),
            path: S("For file"),
            query: S("For find_files or find_text"),
          },
          required: ["resource"],
        },
      },
      { name: "my_projects", description: "List the user's projects in OpenChat, with their recent chats." },
      {
        name: "search_chats",
        description: "Search the user's past OpenChat chats by words or topic. Returns titles, short summaries and matching snippets.",
        parameters: { type: "OBJECT", properties: { query: S("Words to look for; leave empty for the most recent chats"), project: S("Optional project name to search inside") } },
      },
      {
        name: "read_chat",
        description: "Read one past chat (its summary and latest messages), by the id from search_chats or my_projects.",
        parameters: { type: "OBJECT", properties: { chat_id: S("The chat id") }, required: ["chat_id"] },
      },
      {
        name: "ask_chat_assistant",
        description:
          "Ask the user's main chat assistant (the same one as in normal text chat, with their memories and chats) a question that needs a careful or long answer. You get its full answer back; summarise it out loud in a few sentences.",
        parameters: { type: "OBJECT", properties: { question: S("The full question, with all the details the user gave") }, required: ["question"] },
      },
      {
        name: "show_in_chat",
        description: "Show a card in the OpenChat window. Only when the user asks to see something (details, progress, what changed, their memories).",
        parameters: {
          type: "OBJECT",
          properties: { what: S("Which card", { enum: ["job", "changes", "jobs", "memories", "status"] }), job_id: S("For job or changes") },
          required: ["what"],
        },
      },
    ],
  },
];

let modelCache = { at: 0, key: "", models: [] };

export async function listLiveModels(apiKey) {
  if (modelCache.key === apiKey && Date.now() - modelCache.at < 3600_000) return modelCache.models;
  const res = await fetch(`${REST_BASE()}/models?pageSize=1000&key=${encodeURIComponent(apiKey)}`, { signal: AbortSignal.timeout(10000) });
  if (!res.ok) {
    const t = await res.text().catch(() => "");
    let msg = t;
    try {
      msg = JSON.parse(t).error?.message || t;
    } catch {}
    throw Object.assign(new Error(res.status === 400 || res.status === 403 ? `Google rejected the Gemini key: ${msg.slice(0, 200)}` : `Gemini model list failed (${res.status})`), { status: 400 });
  }
  const data = await res.json();
  const models = (data.models || [])
    .filter((m) => (m.supportedGenerationMethods || []).includes("bidiGenerateContent"))
    .map((m) => ({ id: m.name.replace(/^models\//, ""), name: m.displayName || m.name }));
  modelCache = { at: Date.now(), key: apiKey, models };
  return models;
}

// Best-first list of live models to try. Newest generation first (3.x "live"
// models), then dated native-audio snapshots, newest first. Floating "-latest"
// aliases and the 12-2025 snapshot go last: both have been reported to drop
// calls with "CONTENT_TYPE_AUDIO is not supported" mid-conversation, mostly
// around function calls.
export function rankLiveModels(models) {
  const score = (id) => {
    const v = /gemini-(\d+)(?:\.(\d+))?/.exec(id);
    const gen = v ? Number(v[1]) * 10 + Number(v[2] || 0) : 0;
    const d = /(\d{2})-(\d{4})/.exec(id);
    const date = d ? Number(d[2]) * 12 + Number(d[1]) : 0;
    let sc = gen * 1e5 + date;
    if (/native-audio|flash-live|live-preview/.test(id)) sc += 1e7;
    if (/latest/.test(id)) sc -= 2e7;
    if (/12-2025/.test(id)) sc -= 1e6;
    if (/exp|tts|image|thinking-dialog/.test(id)) sc -= 3e7;
    return sc;
  };
  return [...models].sort((a, b) => score(b.id) - score(a.id)).map((m) => m.id);
}

export function pickLiveModel(models) {
  return models.length ? rankLiveModels(models)[0] : FALLBACK_LIVE_MODEL;
}

export class LiveService {
  constructor(deps) {
    this.deps = deps;
    this.sessions = new Set();
  }

  handle(ws) {
    const session = new LiveSession(this.deps, ws);
    this.sessions.add(session);
    ws.on("close", () => this.sessions.delete(session));
    session.start().catch((err) => {
      ws.sendJson({ type: "error", message: err.message });
      ws.close(1011, "live start failed");
    });
  }
}

class LiveSession {
  constructor({ bus, chat, tasks, memory, getSettings }, ws) {
    Object.assign(this, { bus, chat, tasks, memory, getSettings, ws });
    this.up = null;
    this.ready = false;
    this.convId = null;
    this.userText = "";
    this.botText = "";
    this.turn = { tasks: [], widgets: [], events: [] };
    this.myTasks = new Set();
    this.taskState = new Map();
    this.ownMemoryWrites = new Set();
    this.onBus = (e) => this.#onBus(e).catch(() => {});
  }

  send(obj) {
    if (this.ws.open) this.ws.sendJson(obj);
  }

  async start() {
    const s = this.getSettings().live;
    if (!s.apiKey) {
      this.send({ type: "error", code: "no_key", message: "Live voice needs a Gemini API key. Add one in Settings → Live voice." });
      this.ws.close(1000, "no key");
      return;
    }
    let candidates = [];
    try {
      candidates = rankLiveModels(await listLiveModels(s.apiKey));
    } catch (err) {
      if (err.status === 400) throw err;
    }
    if (!candidates.length) candidates = [FALLBACK_LIVE_MODEL];
    // The user's pick goes first; the ranked list is the fallback if Gemini keeps dropping it.
    this.candidates = s.model ? [s.model, ...candidates.filter((m) => m !== s.model)] : candidates;
    this.modelIndex = 0;
    this.failures = 0;
    this.history = []; // [{ who, text }] of this call, to restore context after a reconnect
    this.ws.on("message", (m) => this.#onClient(m));
    this.ws.on("close", () => this.end());
    this.bus.on("event", this.onBus);
    await this.#connect();
  }

  async #connect(resumed = false) {
    const s = this.getSettings().live;
    const model = this.candidates[this.modelIndex] || FALLBACK_LIVE_MODEL;
    this.model = model;
    this.ready = false;
    let system = await this.chat.livePrompt();
    if (resumed && this.history.length) {
      system +=
        "\n\n## This call so far\nThe connection dropped for a moment and has been restored. Carry on naturally from here; don't greet the user again or mention the reconnect unless they ask.\n" +
        this.history
          .slice(-16)
          .map((h) => `${h.who === "you" ? "User" : "You"}: ${truncate(h.text, 400)}`)
          .join("\n");
    }
    const setup = {
      setup: {
        model: `models/${model}`,
        generationConfig: {
          responseModalities: ["AUDIO"],
          speechConfig: {
            ...(s.voice ? { voiceConfig: { prebuiltVoiceConfig: { voiceName: s.voice } } } : {}),
            ...(s.language ? { languageCode: s.language } : {}),
          },
        },
        systemInstruction: { parts: [{ text: system }] },
        tools: LIVE_TOOLS,
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        contextWindowCompression: { slidingWindow: {} },
      },
    };
    this.send({ type: resumed ? "reconnecting" : "connecting", model });
    const up = new WebSocket(`${WS_BASE()}?key=${encodeURIComponent(s.apiKey)}`);
    up.binaryType = "arraybuffer";
    this.up = up;
    up.addEventListener("open", () => up.send(JSON.stringify(setup)));
    up.addEventListener("message", (ev) => {
      if (this.up === up) this.#onUpstream(ev.data).catch((err) => this.send({ type: "error", message: err.message }));
    });
    up.addEventListener("close", (ev) => {
      if (this.up !== up || this.ending) return;
      this.#onUpstreamClose(ev.code, ev.reason || "");
    });
    up.addEventListener("error", () => {});
  }

  // Gemini sometimes drops a call mid-conversation (close 1007/1011, often
  // right after a function call). Reconnect with the conversation so far,
  // moving to the next model if the same one keeps failing.
  #onUpstreamClose(code, reason) {
    const wasReady = this.ready || this.everReady;
    this.ready = false;
    const notFound = /not found|not supported in the live api|unsupported model|is not supported for generateContent/i.test(reason) && !this.everReady;
    const auth = /API key not valid|invalid api key|PERMISSION_DENIED/i.test(reason);
    const quota = /quota|RESOURCE_EXHAUSTED/i.test(reason);
    const retryable = !auth && !quota && code !== 1000 && this.failures < 4 && this.ws.open;
    if (retryable) {
      this.failures++;
      if (notFound || !wasReady || this.failures >= 2) this.modelIndex++;
      if (this.modelIndex < this.candidates.length) {
        setTimeout(() => this.#connect(wasReady).catch((err) => this.send({ type: "closed", reason: err.message })), 400);
        return;
      }
    }
    const why = reason || (code === 1006 ? "the connection to Gemini dropped" : `code ${code}`);
    this.send({ type: "closed", reason: friendlyClose(code, why, this.everReady) });
    this.ws.close(1000, "upstream closed");
  }

  end() {
    this.ending = true;
    this.bus.off("event", this.onBus);
    this.#persist().catch(() => {});
    try {
      this.up?.close();
    } catch {}
  }

  #upSend(obj) {
    if (this.up?.readyState === 1) this.up.send(JSON.stringify(obj));
  }

  #onClient(raw) {
    let msg;
    try {
      msg = JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8"));
    } catch {
      return;
    }
    if (!this.ready) return;
    if (msg.type === "audio" && typeof msg.data === "string") this.#upSend({ realtimeInput: { audio: { data: msg.data, mimeType: "audio/pcm;rate=16000" } } });
    else if (msg.type === "audio_end") this.#upSend({ realtimeInput: { audioStreamEnd: true } });
    else if (msg.type === "text" && msg.text) {
      this.userText += (this.userText ? " " : "") + msg.text;
      this.history.push({ who: "you", text: String(msg.text) });
      // Mid-call text goes in realtimeInput: newer live models only accept
      // clientContent for seeding history, and reject it later in the call.
      this.#upSend({ realtimeInput: { text: String(msg.text) } });
    }
  }

  async #onUpstream(data) {
    const text = typeof data === "string" ? data : Buffer.from(data).toString("utf8");
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (msg.setupComplete) {
      this.ready = true;
      this.everReady = true;
      this.send({ type: "ready", model: this.model });
      // A healthy minute resets the failure budget.
      clearTimeout(this.healthyTimer);
      this.healthyTimer = setTimeout(() => (this.failures = 0), 60000);
      this.healthyTimer.unref?.();
    }
    const sc = msg.serverContent;
    if (sc) {
      if (sc.inputTranscription?.text) {
        // A new user utterance after a finished model turn starts a new exchange.
        if (this.botText && this.turnDone) await this.#persist();
        this.turnDone = false;
        this.userText += sc.inputTranscription.text;
        const last = this.history[this.history.length - 1];
        if (last?.who === "you" && !this.turnDoneSinceYou) last.text += sc.inputTranscription.text;
        else this.history.push({ who: "you", text: sc.inputTranscription.text });
        this.turnDoneSinceYou = false;
        this.send({ type: "you", text: sc.inputTranscription.text });
      }
      for (const part of sc.modelTurn?.parts || []) {
        if (part.inlineData?.data && /^audio\//.test(part.inlineData.mimeType || "audio/pcm")) this.send({ type: "audio", data: part.inlineData.data, mime: part.inlineData.mimeType });
      }
      if (sc.outputTranscription?.text) {
        this.botText += sc.outputTranscription.text;
        this.send({ type: "bot", text: sc.outputTranscription.text });
      }
      if (sc.interrupted) {
        this.botText += this.botText ? " …" : "";
        this.send({ type: "interrupted" });
      }
      if (sc.turnComplete) {
        this.turnDone = true;
        if (this.botText.trim()) this.history.push({ who: "bot", text: this.botText.trim() });
        this.turnDoneSinceYou = true;
        this.send({ type: "turn_complete" });
        await this.#persist();
      }
    }
    if (msg.toolCall?.functionCalls?.length) {
      // Save what the user asked before any job starts, so the transcript reads in order.
      await this.#persistUser();
      const functionResponses = [];
      for (const call of msg.toolCall.functionCalls) {
        this.send({ type: "tool", name: call.name, state: "start" });
        let response;
        try {
          response = await this.#runTool(call.name, call.args || {});
        } catch (err) {
          response = { error: err.message };
        }
        this.send({ type: "tool", name: call.name, state: "done", ok: !response.error });
        functionResponses.push({ id: call.id, name: call.name, response: compactResponse(response) });
      }
      const notes = this.#takeNotes();
      if (notes && functionResponses[0]) functionResponses[0].response = { ...functionResponses[0].response, context_updates: notes };
      this.#upSend({ toolResponse: { functionResponses } });
    }
    if (msg.goAway) this.send({ type: "notice", text: "The voice session will end soon. Start a new one to keep talking." });
  }

  async #ensureConv() {
    if (this.convId) return this.convId;
    const conv = this.chat.newConversation({ title: `Voice chat · ${new Date().toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}`, source: "live" });
    conv.titleSource = "heuristic";
    await this.chat.saveConv(conv);
    this.convId = conv.id;
    this.send({ type: "conversation", id: conv.id });
    return conv.id;
  }

  async #persistUser() {
    const user = this.userText.trim();
    if (!user) return;
    this.userText = "";
    const id = await this.#ensureConv();
    await this.chat.update(id, (conv) => {
      conv.messages.push({ id: this.chat.newMessageId(), role: "user", content: user, voice: true, createdAt: Date.now() });
    });
  }

  async #persist() {
    const user = this.userText.trim();
    const bot = this.botText.trim();
    const turn = this.turn;
    if (!user && !bot && !turn.widgets.length && !turn.tasks.length) return;
    this.userText = "";
    this.botText = "";
    this.turn = { tasks: [], widgets: [], events: [] };
    const id = await this.#ensureConv();
    await this.chat.update(id, (conv) => {
      const now = Date.now();
      if (user) conv.messages.push({ id: this.chat.newMessageId(), role: "user", content: user, voice: true, createdAt: now });
      const msg = { id: this.chat.newMessageId(), role: "assistant", content: bot, voice: true, createdAt: now, model: `gemini:${this.model}` };
      if (turn.tasks.length) msg.tasks = turn.tasks;
      if (turn.widgets.length) msg.widgets = turn.widgets;
      if (turn.events.length) msg.events = turn.events;
      if (bot || msg.tasks || msg.widgets || msg.events) conv.messages.push(msg);
    });
    this.chat.scheduleSummary(id);
  }

  async #runTool(name, args) {
    const settings = this.getSettings();
    switch (name) {
      case "ask_coding_helper": {
        const convId = await this.#ensureConv();
        const followUp = args.follow_up_of && this.tasks.tasks.has(args.follow_up_of) ? args.follow_up_of : undefined;
        const task = await this.tasks.create({
          conversationId: convId,
          title: args.title,
          prompt: args.instructions || args.title,
          followUpOf: followUp,
          context: truncate(`User said (voice): ${this.userText}`, 2000),
          source: "live",
          confirm: false, // the user asked out loud; the model confirms verbally first
        });
        this.myTasks.add(task.id);
        this.taskState.set(task.id, task.status);
        this.turn.tasks.push(task.id);
        this.send({ type: "task", task });
        if (task.status === "failed") return { ok: false, job_id: task.id, problem: task.error };
        return { ok: true, job_id: task.id, status: "started", note: "Tell the user it has started; you will be told when it finishes." };
      }
      case "check_jobs":
        return {
          jobs: this.tasks.list({ limit: 6 }).map((t) => ({
            job_id: t.id,
            title: t.title,
            status: t.status,
            needs: t.pendingPermissions?.length ? `permission: ${t.pendingPermissions.map((p) => p.permission + " " + (p.patterns || []).join(" ")).join("; ")}` : undefined,
            result: t.result?.text ? truncate(t.result.text, 400) : undefined,
            error: t.error || undefined,
          })),
        };
      case "answer_permission": {
        const task = this.tasks.get(args.job_id);
        const req = task.pendingPermissions?.[0];
        if (!req) return { ok: false, problem: "That job is not waiting for permission." };
        await this.tasks.replyPermission(task.id, req.id, args.allow ? (args.always ? "always" : "once") : "reject");
        return { ok: true };
      }
      case "stop_job":
        await this.tasks.cancel(args.job_id);
        return { ok: true };
      case "remember": {
        if (!settings.memory.enabled || !settings.memory.autoSave) return { ok: false, problem: "The user has turned memory saving off." };
        const m = await this.memory.add(args.text, "voice");
        this.ownMemoryWrites.add(m.id);
        this.turn.events.push({ type: "memory_saved", id: m.id, text: m.text });
        return { ok: true };
      }
      case "look_up":
        return { result: await this.chat.runFetch({ resource: args.resource, session_id: args.session_id, path: args.path, query: args.query }) };
      case "my_projects": {
        const projects = (await this.chat.projects?.list()) || [];
        if (!projects.length) return { projects: [], note: "The user has no projects in OpenChat yet. They can make one from the sidebar (New project)." };
        const chats = await this.chat.searchChats("", { limit: 500 });
        return {
          projects: projects.map((p) => ({
            name: p.name,
            about: p.description || undefined,
            files: (p.files || []).map((f) => f.name),
            chats: chats.filter((c) => c.projectId === p.id).slice(0, 6).map((c) => ({ chat_id: c.id, title: c.title, summary: c.summary ? truncate(c.summary, 200) : undefined })),
          })),
        };
      }
      case "search_chats": {
        let projectId;
        if (args.project) {
          const want = String(args.project).toLowerCase();
          projectId = ((await this.chat.projects?.list()) || []).find((p) => p.name.toLowerCase().includes(want))?.id;
        }
        const hits = await this.chat.searchChats(args.query || "", { projectId, limit: 8 });
        return { chats: hits.map((c) => ({ chat_id: c.id, title: c.title, date: new Date(c.updatedAt).toISOString().slice(0, 10), summary: c.summary ? truncate(c.summary, 240) : undefined, match: c.snippet })) };
      }
      case "read_chat": {
        const conv = await this.chat.getConv(args.chat_id);
        if (!conv) return { error: "No chat with that id." };
        const msgs = conv.messages.filter((m) => m.content).slice(-12).map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${truncate(m.content, 500)}`);
        return { title: conv.title, summary: conv.summary || undefined, latest_messages: msgs.join("\n") };
      }
      case "ask_chat_assistant": {
        const system = await this.chat.systemPrompt({ id: null, personalize: true, temporary: true, messages: [] });
        const answer = await this.chat.utilityComplete({
          system: system + "\n\nYour answer will be read aloud by a voice assistant: write plain prose, no tables or code unless essential.",
          prompt: String(args.question || ""),
        });
        if (!answer?.trim()) return { error: "The chat assistant isn't available right now (no chat model is connected). Answer yourself as best you can." };
        return { answer: truncate(extractActions(answer).text.trim(), 5000) };
      }
      case "show_in_chat": {
        const widget = await this.chat.resolveWidget({ widget: args.what, task_id: args.job_id });
        await this.#ensureConv();
        this.turn.widgets.push(widget);
        this.send({ type: "widget", widget });
        return { ok: true, shown: args.what };
      }
      default:
        return { error: `unknown function ${name}` };
    }
  }

  // Tell the model about things that happen while it is talking to the user.
  async #onBus({ type, data }) {
    if (!this.ready) return;
    if (type === "task.updated" && this.myTasks.has(data.id)) {
      const prev = this.taskState.get(data.id);
      this.taskState.set(data.id, data.status);
      if (prev === data.status) return;
      if (data.status === "completed" || data.status === "failed") {
        const files = data.result?.files?.length ? ` Files changed: ${data.result.files.map((f) => f.file).join(", ")}.` : "";
        this.#note(`The coding helper ${data.status === "completed" ? "finished" : "could not finish"} the job "${data.title}" (job ${data.id}).${files} Its report: ${truncate(data.result?.text || data.error || "", 1200)} Tell the user briefly and simply.`, true);
      } else if (data.status === "waiting_input" && data.pendingPermissions?.length) {
        const p = data.pendingPermissions[0];
        const what = p.metadata?.command || (p.patterns || []).join(", ") || p.permission;
        this.#note(`The coding helper is asking for permission on job ${data.id} ("${data.title}"): it wants to ${p.permission === "bash" ? "run the command" : p.permission} ${what}. Ask the user in plain words whether to allow it, then call answer_permission.`, true);
      }
    } else if (type === "memory.updated" && data?.added && !this.ownMemoryWrites.has(data.added.id)) {
      this.#note(`New memory about the user (saved from another chat): ${data.added.text}`, false);
    }
  }

  // Silent context (e.g. a memory saved in another chat) must not make the
  // model speak, and newer live models refuse clientContent mid-call. So it
  // waits and rides along with the next function result or spoken note.
  #note(text, respond) {
    const line = `[OpenChat system note, not said by the user] ${text}`;
    if (!respond) {
      (this.pendingNotes ||= []).push(line);
      this.pendingNotes = this.pendingNotes.slice(-10);
      return;
    }
    const queued = (this.pendingNotes || []).splice(0);
    this.#upSend({ realtimeInput: { text: [...queued, line].join("\n") } });
  }

  #takeNotes() {
    const queued = (this.pendingNotes || []).splice(0);
    return queued.length ? queued.join("\n") : undefined;
  }
}

function friendlyClose(code, reason, wasConnected) {
  if (/API key not valid|invalid api key|PERMISSION_DENIED/i.test(reason)) return "Google rejected the Gemini key. Check it in Settings → Live voice.";
  if (/quota|RESOURCE_EXHAUSTED/i.test(reason)) return "Your Gemini quota is used up for now. Try again later, or check your plan in Google AI Studio.";
  if (!wasConnected && /not found|is not supported/i.test(reason)) return `None of the Gemini voice models worked with your key (${reason}). Pick another in Settings → Live voice.`;
  return `The voice call ended: Gemini closed the connection (${reason}). Start it again to keep talking.`;
}

// Live tool results go straight into the audio model's context: keep them small.
function compactResponse(response) {
  const json = JSON.stringify(response ?? {});
  if (json.length <= 6000) return response;
  if (typeof response?.result === "string") return { ...response, result: truncate(response.result, 5500) };
  return { result: truncate(json, 5500), note: "Shortened; ask for something more specific if you need more." };
}
