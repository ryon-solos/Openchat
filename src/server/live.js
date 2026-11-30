// Live voice mode: browser <-> OpenChat <-> Gemini Live API.
//
// The browser streams 16 kHz PCM from the mic over a local WebSocket; OpenChat
// forwards it to Gemini Live (keeping the API key on this machine), plays back
// Gemini's 24 kHz audio, and runs Gemini's function calls here: sending jobs to
// OpenCode, answering OpenCode's permission requests, saving memories, looking
// things up and showing cards in the chat. Barge-in is native to Gemini Live:
// when the user talks over the model the server sends `interrupted`, and the
// browser drops its queued audio.
import { buildLivePrompt, truncate } from "./prompt.js";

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

// Prefer native-audio models (most natural voice, best barge-in), newest first.
export function pickLiveModel(models) {
  if (!models.length) return FALLBACK_LIVE_MODEL;
  const score = (id) => {
    const d = /(\d{2})-(\d{4})/.exec(id);
    const date = d ? Number(d[2]) * 12 + Number(d[1]) : 0;
    return (id.includes("native-audio") ? 1e6 : 0) + date;
  };
  return [...models].sort((a, b) => score(b.id) - score(a.id))[0].id;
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
    let model = s.model;
    if (!model) {
      try {
        model = pickLiveModel(await listLiveModels(s.apiKey));
      } catch (err) {
        if (err.status === 400) throw err;
        model = FALLBACK_LIVE_MODEL;
      }
    }
    this.model = model;
    const system = await this.chat.livePrompt();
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
    this.send({ type: "connecting", model });
    const up = new WebSocket(`${WS_BASE()}?key=${encodeURIComponent(s.apiKey)}`);
    up.binaryType = "arraybuffer";
    this.up = up;
    up.addEventListener("open", () => up.send(JSON.stringify(setup)));
    up.addEventListener("message", (ev) => this.#onUpstream(ev.data).catch((err) => this.send({ type: "error", message: err.message })));
    up.addEventListener("close", (ev) => {
      const why = ev.reason || (ev.code === 1006 ? "the connection to Gemini dropped" : `code ${ev.code}`);
      this.send({ type: "closed", reason: friendlyClose(ev.code, why) });
      this.ws.close(1000, "upstream closed");
    });
    up.addEventListener("error", () => {});
    this.ws.on("message", (m) => this.#onClient(m));
    this.ws.on("close", () => this.end());
    this.bus.on("event", this.onBus);
  }

  end() {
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
      this.#upSend({ clientContent: { turns: [{ role: "user", parts: [{ text: String(msg.text) }] }], turnComplete: true } });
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
      this.send({ type: "ready", model: this.model });
    }
    const sc = msg.serverContent;
    if (sc) {
      if (sc.inputTranscription?.text) {
        // A new user utterance after a finished model turn starts a new exchange.
        if (this.botText && this.turnDone) await this.#persist();
        this.turnDone = false;
        this.userText += sc.inputTranscription.text;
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
        functionResponses.push({ id: call.id, name: call.name, response });
      }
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

  #note(text, respond) {
    this.#upSend({ clientContent: { turns: [{ role: "user", parts: [{ text: `[OpenChat system note, not said by the user] ${text}` }] }], turnComplete: respond } });
  }
}

function friendlyClose(code, reason) {
  if (/API key not valid|invalid api key|PERMISSION_DENIED/i.test(reason)) return "Google rejected the Gemini key. Check it in Settings → Live voice.";
  if (/not found|is not supported/i.test(reason)) return `This Gemini model can't do live voice (${reason}). Pick another in Settings → Live voice.`;
  if (/quota|RESOURCE_EXHAUSTED/i.test(reason)) return "Your Gemini quota is used up for now.";
  return `Voice session ended: ${reason}`;
}
