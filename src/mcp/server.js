// OpenChat MCP server (stdio). OpenCode launches this process from its
// opencode.json "mcp" section; it gives OpenCode tools to read from and write
// to OpenChat. It talks to the OpenChat app over localhost and starts the app
// in the background if it isn't running.
//
// The MCP wire protocol is newline-delimited JSON-RPC 2.0 on stdin/stdout.
// Implemented by hand (initialize, ping, tools/list, tools/call) to keep
// OpenChat free of npm dependencies. Anything written to stdout must be protocol,
// so diagnostics go to stderr.
import { spawn } from "node:child_process";
import path from "node:path";
import readline from "node:readline";
import { ROOT, appUrl, dataDir, readVersion } from "../server/paths.js";
import { readFileSyncSafe } from "../server/store.js";
import { tokenFile } from "../server/auth.js";

const SUPPORTED_PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const BASE = (process.env.OPENCHAT_URL || appUrl()).replace(/\/+$/, "");
const log = (...a) => process.stderr.write(`[openchat-mcp] ${a.join(" ")}\n`);

// ---------- talking to the OpenChat app ----------
let startPromise = null;

async function healthy() {
  try {
    const r = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(1500) });
    return r.ok && (await r.json()).app === "openchat";
  } catch {
    return false;
  }
}

async function ensureApp() {
  if (await healthy()) return;
  if (process.env.OPENCHAT_AUTOSTART === "0") throw new Error(`OpenChat is not running at ${BASE}. Start it with: node ${path.join(ROOT, "bin", "openchat.js")} start`);
  startPromise ||= (async () => {
    log("OpenChat app not running; starting it in the background");
    const child = spawn(process.execPath, [path.join(ROOT, "bin", "openchat.js"), "start"], {
      detached: true,
      stdio: "ignore",
      env: process.env,
      cwd: ROOT,
    });
    child.unref();
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 250));
      if (await healthy()) return;
    }
    throw new Error(`Started OpenChat but ${BASE} did not answer within 10s.`);
  })().finally(() => {
    startPromise = null;
  });
  await startPromise;
}

async function api(method, pathname, body) {
  await ensureApp();
  const token = readFileSyncSafe(tokenFile(dataDir()))?.trim();
  if (!token) throw new Error(`No OpenChat token at ${tokenFile(dataDir())}. Has OpenChat been started at least once on this machine?`);
  const res = await fetch(`${BASE}${pathname}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "x-openchat-client": "mcp",
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok) throw new Error(data?.error || `OpenChat ${method} ${pathname} failed with ${res.status}`);
  return data;
}

const q = (o) => {
  const s = new URLSearchParams();
  for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null && v !== "") s.set(k, String(v));
  const str = s.toString();
  return str ? `?${str}` : "";
};

function transcript(conv, lastN = 30) {
  const msgs = conv.messages.slice(-lastN);
  const lines = [`# ${conv.title} (${conv.id})`, ""];
  for (const m of msgs) {
    const who = m.role === "assistant" ? "OpenChat assistant" : m.role === "agent" ? `${m.agent || "OpenCode"}` : "User";
    lines.push(`## ${who} — ${new Date(m.createdAt).toISOString()}`);
    lines.push(m.content || (m.error ? `(error: ${m.error})` : ""));
    if (m.attachments?.length) lines.push(`(attachments: ${m.attachments.map((a) => a.name).join(", ")})`);
    lines.push("");
  }
  return lines.join("\n");
}

// ---------- tools ----------
const str = (description) => ({ type: "string", description });
const int = (description) => ({ type: "integer", description });

export const TOOLS = [
  {
    name: "openchat_status",
    description: "Check that OpenChat (the user's chat app) is reachable. Returns its URL, the user's name, OpenChat's view of the OpenCode connection, and counts of pending tasks and questions.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    run: async () => {
      const [boot, tasks, questions, agents] = await Promise.all([
        api("GET", "/api/bootstrap"),
        api("GET", "/api/tasks"),
        api("GET", "/api/questions"),
        api("GET", "/api/agents"),
      ]);
      const counts = {};
      for (const t of tasks.items) counts[t.status] = (counts[t.status] || 0) + 1;
      return {
        url: BASE,
        version: boot.version,
        userName: boot.settings.profile.nickname || null,
        opencodeAsSeenByOpenChat: agents.items.find((a) => a.id === "opencode")?.status,
        tasks: counts,
        pendingQuestions: questions.items.length,
      };
    },
  },
  {
    name: "openchat_list_conversations",
    description: "List the user's OpenChat conversations (newest first). Use `query` to search titles and message text.",
    inputSchema: {
      type: "object",
      properties: { query: str("Optional search text"), limit: int("Max results (default 20)") },
      additionalProperties: false,
    },
    run: async ({ query, limit = 20 }) => {
      const r = await api("GET", `/api/conversations${q({ q: query, limit })}`);
      return r.items.map((c) => ({ id: c.id, title: c.title, updated: new Date(c.updatedAt).toISOString(), messages: c.messageCount, snippet: c.snippet }));
    },
  },
  {
    name: "openchat_list_projects",
    description: "List the user's OpenChat projects (named groups of chats with shared instructions, reference files and an optional project folder).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    run: async () =>
      (await api("GET", "/api/projects")).items.map((p) => ({ id: p.id, name: p.name, description: p.description || undefined, folder: p.directory || undefined, chats: p.chatCount, files: (p.files || []).map((f) => f.name) })),
  },
  {
    name: "openchat_get_project",
    description: "Read one OpenChat project: its instructions, folder, chats, and (optionally) the text of its reference files. Use it when a task comes from a project chat.",
    inputSchema: {
      type: "object",
      properties: { project_id: str("Project id (proj_...)"), include_files: { type: "boolean", description: "Also return the text of the project's files (default false)" } },
      required: ["project_id"],
      additionalProperties: false,
    },
    run: async ({ project_id, include_files = false }) => {
      const p = await api("GET", `/api/projects/${encodeURIComponent(project_id)}`);
      const out = {
        id: p.id,
        name: p.name,
        description: p.description || undefined,
        instructions: p.instructions || undefined,
        folder: p.directory || undefined,
        memory: p.memoryMode,
        chats: p.chats.map((c) => ({ id: c.id, title: c.title, summary: c.summary })),
        files: (p.files || []).map((f) => ({ id: f.id, name: f.name, chars: f.chars })),
      };
      if (include_files) {
        for (const f of out.files) f.text = (await api("GET", `/api/projects/${encodeURIComponent(p.id)}/files/${encodeURIComponent(f.id)}`)).text.slice(0, 40000);
      }
      return out;
    },
  },
  {
    name: "openchat_read_conversation",
    description: "Read an OpenChat conversation as a transcript, to get the context or requirements the user discussed in chat.",
    inputSchema: {
      type: "object",
      properties: { conversation_id: str("Conversation id (conv_...)"), last_n: int("Only the last N messages (default 30)") },
      required: ["conversation_id"],
      additionalProperties: false,
    },
    run: async ({ conversation_id, last_n = 30 }) => transcript(await api("GET", `/api/conversations/${encodeURIComponent(conversation_id)}`), last_n),
  },
  {
    name: "openchat_send_message",
    description:
      "Post a message into OpenChat so the user sees it in their chat app (progress updates, results, findings). Omit conversation_id to start a new conversation. Set request_reply to have OpenChat's assistant respond to it.",
    inputSchema: {
      type: "object",
      properties: {
        text: str("Message text (Markdown supported)"),
        conversation_id: str("Existing conversation id; omit to create a new conversation"),
        title: str("Title for a new conversation"),
        request_reply: { type: "boolean", description: "Ask OpenChat's assistant to reply to this message" },
      },
      required: ["text"],
      additionalProperties: false,
    },
    run: async ({ text, conversation_id, title, request_reply }) => api("POST", "/api/inbox", { text, conversationId: conversation_id, title, reply: !!request_reply, from: "opencode" }),
  },
  {
    name: "openchat_list_tasks",
    description: "List tasks that OpenChat delegated to coding agents, with their status and results.",
    inputSchema: {
      type: "object",
      properties: { status: { type: "string", enum: ["awaiting_confirmation", "running", "waiting_input", "completed", "failed", "cancelled"] } },
      additionalProperties: false,
    },
    run: async ({ status }) =>
      (await api("GET", `/api/tasks${q({ status })}`)).items.map((t) => ({
        id: t.id,
        title: t.title,
        status: t.status,
        sessionId: t.sessionId,
        directory: t.directory,
        created: new Date(t.createdAt).toISOString(),
        reported: !!t.report,
      })),
  },
  {
    name: "openchat_get_task",
    description: "Get one delegated task in full: the original prompt from OpenChat, the chat context it came from, status and result.",
    inputSchema: { type: "object", properties: { task_id: str("Task id (task_...)") }, required: ["task_id"], additionalProperties: false },
    run: async ({ task_id }) => {
      const t = await api("GET", `/api/tasks/${encodeURIComponent(task_id)}`);
      return { id: t.id, title: t.title, status: t.status, prompt: t.prompt, context: t.context, directory: t.directory, sessionId: t.sessionId, result: t.result, report: t.report, error: t.error };
    },
  },
  {
    name: "openchat_report_task_result",
    description:
      "Report the outcome of a task that OpenChat sent you (its prompt contains an 'OpenChat task id'). Call this when you finish: what you changed, how you verified it, what is left.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: str("The OpenChat task id from the prompt (task_...)"),
        summary: str("Concise summary for the user"),
        status: { type: "string", enum: ["completed", "partial", "failed"], description: "Outcome (default completed)" },
        details: str("Optional longer details: files touched, commands run, follow-ups"),
      },
      required: ["task_id", "summary"],
      additionalProperties: false,
    },
    run: async ({ task_id, summary, status = "completed", details }) => {
      const t = await api("POST", `/api/tasks/${encodeURIComponent(task_id)}/report`, { summary, status, details });
      return `Reported to OpenChat for task ${t.id}.`;
    },
  },
  {
    name: "openchat_get_user_context",
    description: "Get the user's profile from OpenChat: preferred name, occupation, about, custom instructions, response style and saved memories. Use it to tailor your work to the user.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    run: async () => api("GET", "/api/profile"),
  },
  {
    name: "openchat_save_memory",
    description: "Save a durable fact or preference about the user to OpenChat's memory (for example 'prefers pnpm over npm'). Only for things that will matter in future conversations.",
    inputSchema: { type: "object", properties: { text: str("The memory, one sentence") }, required: ["text"], additionalProperties: false },
    run: async ({ text }) => {
      const m = await api("POST", "/api/memory", { text });
      return `Saved memory ${m.id}.`;
    },
  },
  {
    name: "openchat_search_memory",
    description: "Search the user's saved OpenChat memories.",
    inputSchema: { type: "object", properties: { query: str("Text to search for; omit to list all") }, additionalProperties: false },
    run: async ({ query }) => (await api("GET", `/api/memory${q({ q: query })}`)).items.map((m) => ({ id: m.id, text: m.text })),
  },
  {
    name: "openchat_ask_user",
    description:
      "Ask the user a question through OpenChat and wait for the answer. Use when you need a decision you cannot make yourself. If the user has not answered within wait_seconds, you get the question id: call openchat_get_answer later.",
    inputSchema: {
      type: "object",
      properties: {
        question: str("The question"),
        options: { type: "array", items: { type: "string" }, description: "Optional suggested answers" },
        conversation_id: str("Optional conversation to attach the question to"),
        task_id: str("Optional OpenChat task id this question is about"),
        wait_seconds: int("How long to wait for an answer (default 90, max 600)"),
      },
      required: ["question"],
      additionalProperties: false,
    },
    run: async ({ question, options, conversation_id, task_id, wait_seconds = 90 }) => {
      const qn = await api("POST", "/api/questions", { question, options, conversationId: conversation_id, taskId: task_id, from: "opencode" });
      const r = await api("GET", `/api/questions/${qn.id}?wait=${Math.min(Math.max(wait_seconds, 0), 600)}`);
      if (r.status === "answered") return { answered: true, answer: r.answer };
      if (r.status === "dismissed") return { answered: false, dismissed: true, note: "The user dismissed the question." };
      return { answered: false, question_id: r.id, note: "No answer yet. Call openchat_get_answer with this question_id later." };
    },
  },
  {
    name: "openchat_get_answer",
    description: "Check for (or wait for) the answer to a question asked with openchat_ask_user.",
    inputSchema: {
      type: "object",
      properties: { question_id: str("Question id (q_...)"), wait_seconds: int("How long to wait (default 30)") },
      required: ["question_id"],
      additionalProperties: false,
    },
    run: async ({ question_id, wait_seconds = 30 }) => {
      const r = await api("GET", `/api/questions/${encodeURIComponent(question_id)}?wait=${Math.min(Math.max(wait_seconds, 0), 600)}`);
      return { status: r.status, answer: r.answer };
    },
  },
  {
    name: "openchat_update",
    description:
      "Update OpenChat to the latest version from GitHub and restart it. Use when the user asks to update OpenChat. Set check_only to just see whether an update exists.",
    inputSchema: { type: "object", properties: { check_only: { type: "boolean", description: "Only check, don't install" } }, additionalProperties: false },
    run: async ({ check_only }) => {
      if (check_only) {
        const st = await api("GET", "/api/update/status");
        if (!st.supported) return st.reason;
        return st.behind ? `An update is available (${st.behind} change(s)):\n- ${st.changes.join("\n- ")}` : "OpenChat is up to date.";
      }
      const r = await api("POST", "/api/update/apply", {});
      if (!r.updated) return "OpenChat is already up to date.";
      return `Updated OpenChat (${r.from} → ${r.to}) and ${r.restarting ? "restarted it" : "it will use the new version on next start"}. Changes:\n- ${(r.changes || []).join("\n- ")}\nTell the user to restart OpenCode so it picks up the updated OpenChat tools.`;
    },
  },
  {
    name: "openchat_open_url",
    description: "Get the local URL of the OpenChat web app, to tell the user where to open it.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    run: async () => {
      await ensureApp();
      return { url: BASE };
    },
  },
];

const INSTRUCTIONS =
  "OpenChat is the user's chat app, connected to you. Tasks sent from OpenChat contain an 'OpenChat task id'; when you finish one, call openchat_report_task_result. Use openchat_read_conversation for requirements discussed in chat, openchat_get_user_context for the user's preferences, openchat_send_message to post updates the user will see, and openchat_ask_user when you need a decision. When the user asks to update OpenChat, call openchat_update.";

// ---------- JSON-RPC plumbing ----------
function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
}
function fail(id, code, message) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }) + "\n");
}

export async function handle(msg, version) {
  const { id, method, params } = msg;
  const isRequest = id !== undefined && id !== null;
  switch (method) {
    case "initialize": {
      const requested = params?.protocolVersion;
      return {
        protocolVersion: SUPPORTED_PROTOCOLS.includes(requested) ? requested : SUPPORTED_PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "openchat", title: "OpenChat", version },
        instructions: INSTRUCTIONS,
      };
    }
    case "ping":
      return {};
    case "tools/list":
      return { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) };
    case "tools/call": {
      const tool = TOOLS.find((t) => t.name === params?.name);
      if (!tool) throw Object.assign(new Error(`Unknown tool: ${params?.name}`), { code: -32602 });
      try {
        const out = await tool.run(params.arguments || {});
        return { content: [{ type: "text", text: typeof out === "string" ? out : JSON.stringify(out, null, 2) }] };
      } catch (err) {
        return { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true };
      }
    }
    case "resources/list":
      return { resources: [] };
    case "prompts/list":
      return { prompts: [] };
    default:
      if (!isRequest) return undefined; // notifications (initialized, cancelled, ...) need no reply
      throw Object.assign(new Error(`Method not found: ${method}`), { code: -32601 });
  }
}

export async function runMcpServer() {
  const version = await readVersion();
  // Warm the app up in the background so the first tool call is fast.
  ensureApp().catch((e) => log(e.message));
  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", async (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return fail(null, -32700, "Parse error");
    }
    const batch = Array.isArray(msg) ? msg : [msg];
    for (const m of batch) {
      const isRequest = m.id !== undefined && m.id !== null;
      try {
        const result = await handle(m, version);
        if (isRequest) reply(m.id, result ?? {});
      } catch (err) {
        if (isRequest) fail(m.id, err.code || -32603, err.message);
      }
    }
  });
  rl.on("close", () => process.exit(0));
}
