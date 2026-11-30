// End-to-end tests: OpenChat server + fake OpenCode + fake OpenAI API + the real
// MCP server process speaking JSON-RPC over stdio.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { startMockOpenCode, startMockOpenAI } from "./mocks.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const home = fs.mkdtempSync(path.join(os.tmpdir(), "openchat-test-"));
const PORT = 43100 + Math.floor(Math.random() * 800);
process.env.OPENCHAT_HOME = home;
process.env.OPENCHAT_PORT = String(PORT);

const { createApp } = await import("../src/server/index.js");
const { applySettingsPatch } = await import("../src/server/settings.js");

let oc, oa, app, base;

async function waitFor(fn, ms = 6000, label = "condition") {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function call(method, p, body, headers = {}) {
  const res = await fetch(base + p, {
    method,
    headers: { authorization: `Bearer ${app.token}`, ...(body ? { "content-type": "application/json" } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, data: text ? JSON.parse(text) : null };
}

async function chat(body) {
  const res = await fetch(base + "/api/chat", { method: "POST", headers: { authorization: `Bearer ${app.token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  const lines = (await res.text()).split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const done = lines.find((e) => e.type === "done");
  const error = lines.find((e) => e.type === "error");
  return { events: lines, done, error, text: lines.filter((e) => e.type === "text").map((e) => e.text).join("") };
}

before(async () => {
  oc = await startMockOpenCode();
  oa = await startMockOpenAI();
  app = await createApp({ port: PORT, home });
  await app.saveSettings(applySettingsPatch(app.getSettings(), { agents: { opencode: { baseUrl: oc.url } }, delegation: { autoSummarize: true } }));
  await app.listen();
  base = `http://127.0.0.1:${PORT}`;
  await waitFor(() => app.registry.opencode.stream.connected, 5000, "OpenCode event stream");
});

after(async () => {
  await app.close();
  await oc.close();
  await oa.close();
  fs.rmSync(home, { recursive: true, force: true });
});

test("rejects missing tokens, foreign Host headers and cross-origin requests", async () => {
  assert.equal((await fetch(base + "/api/settings")).status, 401);
  assert.equal((await fetch(base + "/api/settings", { headers: { authorization: "Bearer nope" } })).status, 401);
  const evil = await call("GET", "/api/settings", null, { origin: "https://evil.example" });
  assert.equal(evil.status, 403);
  // DNS rebinding: a request whose Host isn't localhost is refused before anything else.
  const r = await new Promise((resolve) => {
    import("node:http").then(({ request }) => {
      const req = request({ host: "127.0.0.1", port: PORT, path: "/", headers: { host: "attacker.example" } }, (res) => resolve(res.statusCode));
      req.end();
    });
  });
  assert.equal(r, 421);
  const health = await fetch(base + "/api/health").then((x) => x.json());
  assert.equal(health.app, "openchat");
  const html = await fetch(base + "/").then((x) => x.text());
  assert.match(html, new RegExp(app.token));
});

test("lists OpenCode's models and chats through OpenCode with streaming", async () => {
  const models = (await call("GET", "/api/models?refresh=1")).data;
  assert.ok(models.models.some((m) => m.id === "opencode:mockprov/mock-model"));
  assert.equal(models.opencodeDefault, "opencode:mockprov/mock-model");

  oc.state.reply = (b) => `Hi there! You said: ${b.parts[0].text.split("\n").pop()}`;
  const r1 = await chat({ content: "hello world" });
  assert.equal(r1.error, undefined, r1.error?.error);
  assert.equal(r1.done.message.content, "Hi there! You said: hello world");
  assert.equal(r1.text, "Hi there! You said: hello world", "deltas from the event stream reach the client");
  const p1 = oc.state.prompts.at(-1);
  assert.deepEqual(p1.body.model, { providerID: "mockprov", modelID: "mock-model" });
  assert.deepEqual(p1.body.tools, { "*": false });
  assert.match(p1.body.system, /You are OpenChat/);
  assert.equal(p1.directory, app.getSettings().agents.opencode.chatDirectory, "chat sessions live outside code projects");
  const session = oc.state.sessions.get(p1.sessionId);
  assert.deepEqual(session.permission, [{ permission: "*", pattern: "*", action: "deny" }], "chat sessions deny every tool");

  const convId = r1.done.conversation.id;
  const r2 = await chat({ conversationId: convId, content: "second" });
  const p2 = oc.state.prompts.at(-1);
  assert.equal(p2.sessionId, p1.sessionId, "the OpenCode session is reused");
  assert.equal(p2.body.parts[0].text, "second", "only the new message is sent");
  assert.equal(r2.done.message.content, "Hi there! You said: second");

  // Regenerating changes history, so OpenChat primes a fresh session with the transcript.
  const r3 = await chat({ conversationId: convId, regenerate: r2.done.message.id });
  const p3 = oc.state.prompts.at(-1);
  assert.notEqual(p3.sessionId, p1.sessionId);
  assert.match(p3.body.parts[0].text, /<conversation_history>[\s\S]*hello world[\s\S]*<\/conversation_history>/);
  assert.ok(r3.done.message.content);
  const conv = (await call("GET", `/api/conversations/${convId}`)).data;
  assert.equal(conv.messages.length, 4);
});

test("delegation: the model writes a task, the user confirms, OpenCode runs it, the result comes back", async () => {
  let n = 0;
  oc.state.reply = () =>
    n++ === 0
      ? 'I will have OpenCode fix it.\n```openchat-action\n{"type":"delegate_to_opencode","title":"Fix failing test","prompt":"Fix the failing test in src/app.js. Run npm test to verify."}\n```'
      : "OpenCode fixed src/app.js and the tests pass. Next: review the diff.";
  const r = await chat({ content: "the test in app.js is failing, get opencode to fix it" });
  assert.equal(r.done.message.content, "I will have OpenCode fix it.", "action blocks are stripped from visible text");
  assert.equal(r.done.message.tasks.length, 1);
  const taskId = r.done.message.tasks[0];
  let task = (await call("GET", `/api/tasks/${taskId}`)).data;
  assert.equal(task.status, "awaiting_confirmation");
  assert.equal(task.title, "Fix failing test");

  await call("PATCH", `/api/tasks/${taskId}`, { prompt: task.prompt + " Do not touch package.json." });
  await call("POST", `/api/tasks/${taskId}/start`);
  task = await waitFor(async () => {
    const t = (await call("GET", `/api/tasks/${taskId}`)).data;
    return t.status === "completed" && t;
  }, 6000, "task completion");
  const sent = oc.state.asyncPrompts.at(-1);
  assert.match(sent.body.parts[0].text, /Fix the failing test in src\/app\.js/);
  assert.match(sent.body.parts[0].text, /Do not touch package\.json/);
  assert.match(sent.body.parts[0].text, new RegExp(`OpenChat task id: ${taskId}`));
  assert.equal(sent.body.agent, "build");
  assert.equal(task.result.text, "I changed src/app.js and the tests pass.");
  assert.deepEqual(task.result.files[0], { file: "src/app.js", additions: 3, deletions: 1, status: "modified" });
  assert.ok(task.progress.some((p) => p.tool === "edit"));

  const convId = r.done.conversation.id;
  const conv = await waitFor(async () => {
    const c = (await call("GET", `/api/conversations/${convId}`)).data;
    return c.messages.some((m) => m.role === "assistant" && m.auto && m.content) && c;
  }, 6000, "auto summary");
  await new Promise((r) => setTimeout(r, 300)); // give a duplicate finalisation time to show up
  const settled = (await call("GET", `/api/conversations/${convId}`)).data;
  assert.equal(settled.messages.filter((m) => m.role === "agent").length, 1, "the result is posted exactly once");
  assert.equal(settled.messages.filter((m) => m.auto).length, 1, "exactly one auto-summary");
  const agentMsg = conv.messages.find((m) => m.role === "agent");
  assert.equal(agentMsg.taskId, taskId);
  assert.match(agentMsg.content, /I changed src\/app\.js/);
  assert.match(conv.messages.at(-1).content, /OpenCode fixed src\/app\.js/);
});

test("OpenCode permission requests are relayed to OpenChat and answered", async () => {
  oc.state.askPermission = true;
  const t = (await call("POST", "/api/tasks", { prompt: "run the tests", confirm: false })).data;
  const waiting = await waitFor(async () => {
    const x = (await call("GET", `/api/tasks/${t.id}`)).data;
    return x.status === "waiting_input" && x;
  }, 5000, "permission request");
  assert.equal(waiting.pendingPermissions[0].permission, "bash");
  assert.equal(waiting.pendingPermissions[0].metadata.command, "npm test");
  await call("POST", `/api/tasks/${t.id}/permission`, { requestId: waiting.pendingPermissions[0].id, reply: "once" });
  assert.equal(oc.state.permissionReplies.at(-1).reply, "once");
  await waitFor(async () => (await call("GET", `/api/tasks/${t.id}`)).data.status === "completed", 5000, "completion after permission");
});

test("API-key models stream, and fetch_opencode lets the model read OpenCode data mid-answer", async () => {
  const s = (await call("PATCH", "/api/settings", { connections: [{ id: "mock", preset: "custom", kind: "openai", name: "Mock API", baseUrl: oa.url, apiKey: "sk-secret-1234", models: [] }] })).data;
  assert.equal(s.connections[0].apiKey, "••••1234", "keys are masked when read back");
  assert.equal(app.getSettings().connections[0].apiKey, "sk-secret-1234");
  // Sending the mask back must not overwrite the stored key.
  await call("PATCH", "/api/settings", { connections: [{ ...s.connections[0], name: "Mock API 2" }] });
  assert.equal(app.getSettings().connections[0].apiKey, "sk-secret-1234");

  const fetched = (await call("POST", "/api/connections/mock/models")).data;
  assert.deepEqual(fetched.models, ["gpt-mock", "gpt-mock-mini"]);

  oa.state.replies = ['Let me look.\n```openchat-action\n{"type":"fetch_opencode","resource":"file","path":"README.md"}\n```', "The README says it is a mock."];
  const r = await chat({ content: "what does the readme say?", model: "api:mock/gpt-mock" });
  assert.equal(r.error, undefined, r.error?.error);
  assert.equal(r.done.message.content, "Let me look.\n\nThe README says it is a mock.");
  assert.ok(r.done.message.events.some((e) => e.type === "fetched" && e.resource === "file"));
  const second = oa.state.requests.at(-1);
  assert.match(second.messages.at(-1).content, /contents of README\.md/);
  assert.equal(second.messages[0].role, "system");
  assert.equal(second.model, "gpt-mock");
  assert.equal(second.stream, true);
  // A quick title appears at once and is then upgraded to the model-written one.
  await waitFor(async () => (await call("GET", `/api/conversations/${r.done.conversation.id}`)).data.title === "Mock Title", 4000, "model-written title");
});

test("memory: the model can save memories and they reach the system prompt", async () => {
  await call("PATCH", "/api/settings", { profile: { nickname: "Sam" }, personalization: { style: "candid", customInstructions: "Always show code first." } });
  oa.state.replies = ['Noted.\n```openchat-action\n{"type":"save_memory","text":"Sam prefers pnpm over npm."}\n```', "ok"];
  const r = await chat({ content: "remember I use pnpm", model: "api:mock/gpt-mock" });
  assert.ok(r.done.message.events.some((e) => e.type === "memory_saved"));
  const mem = (await call("GET", "/api/memory")).data.items;
  assert.ok(mem.some((m) => m.text === "Sam prefers pnpm over npm."));
  await chat({ content: "next", model: "api:mock/gpt-mock" });
  const sys = oa.state.requests.at(-1).messages[0].content;
  assert.match(sys, /Call the user "Sam"/);
  assert.match(sys, /Sam prefers pnpm over npm/);
  assert.match(sys, /Always show code first/);
  assert.match(sys, /brutally honest/);
});

test("temporary chats are never written to disk", async () => {
  oa.state.replies = ["temp reply"];
  const r = await chat({ content: "secret stuff", model: "api:mock/gpt-mock", temporary: true });
  assert.equal(r.done.conversation.temporary, true);
  const file = path.join(home, "conversations", `${r.done.conversation.id}.json`);
  assert.equal(fs.existsSync(file), false);
});

test("/opencode direct tasks are recorded in the chat and sent verbatim", async () => {
  const r = (await call("POST", "/api/tasks/direct", { prompt: "list the files in src" })).data;
  assert.equal(r.task.source, "direct");
  const conv = (await call("GET", `/api/conversations/${r.conversation.id}`)).data;
  assert.deepEqual(conv.messages[0].tasks, [r.task.id]);
  await waitFor(() => oc.state.asyncPrompts.some((p) => p.body.parts[0].text.startsWith("list the files in src")), 4000, "direct prompt");
});

test("installing the chat agent patches OpenCode's global config", async () => {
  await call("POST", "/api/opencode/install-chat-agent");
  const patchBody = oc.state.configPatches.at(-1);
  assert.equal(patchBody.agent.openchat.permission, "deny");
  assert.equal(patchBody.agent.openchat.hidden, true);
});

test("MCP server: OpenCode can read and write OpenChat over stdio", async () => {
  const child = spawn(process.execPath, [path.join(ROOT, "bin", "openchat.js"), "mcp"], {
    env: { ...process.env, OPENCHAT_HOME: home, OPENCHAT_PORT: String(PORT), OPENCHAT_AUTOSTART: "0" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const rl = readline.createInterface({ input: child.stdout });
  const pending = new Map();
  rl.on("line", (l) => {
    const msg = JSON.parse(l);
    pending.get(msg.id)?.(msg);
  });
  let nextId = 1;
  const rpc = (method, params) =>
    new Promise((resolve) => {
      const id = nextId++;
      pending.set(id, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  const tool = async (name, args = {}) => {
    const r = await rpc("tools/call", { name, arguments: args });
    return { isError: !!r.result.isError, text: r.result.content[0].text };
  };
  try {
    const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "opencode", version: "test" } });
    assert.equal(init.result.protocolVersion, "2025-06-18");
    assert.equal(init.result.serverInfo.name, "openchat");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    const list = await rpc("tools/list", {});
    const names = list.result.tools.map((t) => t.name);
    for (const n of ["openchat_send_message", "openchat_report_task_result", "openchat_read_conversation", "openchat_ask_user", "openchat_get_user_context"]) assert.ok(names.includes(n), n);

    const sent = await tool("openchat_send_message", { text: "Build finished: 42 tests passed.", title: "CI report" });
    assert.equal(sent.isError, false, sent.text);
    const { conversationId } = JSON.parse(sent.text);
    const conv = (await call("GET", `/api/conversations/${conversationId}`)).data;
    assert.equal(conv.title, "CI report");
    assert.equal(conv.messages[0].content, "Build finished: 42 tests passed.");

    const read = await tool("openchat_read_conversation", { conversation_id: conversationId });
    assert.match(read.text, /42 tests passed/);

    const t = (await call("POST", "/api/tasks", { prompt: "noop", confirm: true })).data;
    const rep = await tool("openchat_report_task_result", { task_id: t.id, summary: "Did the thing", details: "Edited a.js" });
    assert.equal(rep.isError, false, rep.text);
    assert.equal((await call("GET", `/api/tasks/${t.id}`)).data.report.summary, "Did the thing");

    const profile = JSON.parse((await tool("openchat_get_user_context")).text);
    assert.equal(profile.nickname, "Sam");
    assert.ok(profile.memories.includes("Sam prefers pnpm over npm."));

    // ask_user long-polls until the user answers in the UI
    const ask = tool("openchat_ask_user", { question: "Use Postgres or SQLite?", options: ["Postgres", "SQLite"], wait_seconds: 10 });
    const q = await waitFor(async () => (await call("GET", "/api/questions")).data.items[0], 4000, "question");
    await call("POST", `/api/questions/${q.id}/answer`, { answer: "SQLite" });
    assert.deepEqual(JSON.parse((await ask).text), { answered: true, answer: "SQLite" });

    // The user's privacy switches are enforced server-side.
    await call("PATCH", "/api/settings", { mcp: { allowReadConversations: false } });
    const denied = await tool("openchat_list_conversations", {});
    assert.equal(denied.isError, true);
    assert.match(denied.text, /turned off/);
    await call("PATCH", "/api/settings", { mcp: { allowReadConversations: true } });

    const unknown = await rpc("does/not/exist", {});
    assert.equal(unknown.error.code, -32601);
  } finally {
    child.kill();
  }
});

test("export contains chats and memories without raw secrets", async () => {
  const d = (await call("GET", "/api/export")).data;
  assert.ok(d.conversations.length > 0);
  assert.ok(d.memory.length > 0);
  assert.ok(!JSON.stringify(d).includes("sk-secret-1234"));
});

test("projects: chats inside get the project's instructions, files and sibling chats; project-only memory stays separate", async () => {
  oc.state.reply = () => "ok";
  await call("POST", "/api/memory", { text: "The user's cat is called Miso." });
  const p = (await call("POST", "/api/projects", { name: "Bakery site", emoji: "🍳", color: "green", instructions: "Prices are in rupees.", directory: "/tmp/bakery" })).data;
  assert.match(p.id, /^proj_/);
  const f = (await call("POST", `/api/projects/${p.id}/files`, { name: "menu.txt", text: "Croissant 120\nBaguette 90" })).data;
  assert.equal(f.name, "menu.txt");
  assert.equal((await call("POST", `/api/projects/${p.id}/files`, { name: "empty.txt", text: "  " })).status, 400);

  const r = await chat({ content: "What's on the menu?", projectId: p.id });
  const convId = r.done.conversation.id;
  assert.equal(r.done.conversation.projectId, p.id);
  let sys = oc.state.prompts.at(-1).body.system;
  assert.match(sys, /## Project: Bakery site/);
  assert.match(sys, /Prices are in rupees/);
  assert.match(sys, /<file name="menu.txt">\nCroissant 120/);
  assert.match(sys, /Miso/, "default memory mode still sees saved memories");

  // Listing: project chats stay out of the main list but show up in the project.
  const main = (await call("GET", "/api/conversations?project=none")).data.items;
  assert.ok(!main.some((c) => c.id === convId));
  const home = (await call("GET", `/api/projects/${p.id}`)).data;
  assert.deepEqual(home.chats.map((c) => c.id), [convId]);
  assert.equal((await call("GET", "/api/projects")).data.items.find((x) => x.id === p.id).chatCount, 1);

  // Coding jobs from a project chat run in the project's folder.
  oc.state.reply = () => 'On it.\n```openchat-action\n{"type":"delegate_to_opencode","title":"Add prices","prompt":"Add the menu prices to the site."}\n```';
  const d = await chat({ conversationId: convId, content: "add the prices to the website" });
  const task = d.events.find((e) => e.type === "task").task;
  assert.equal(task.directory, "/tmp/bakery");
  if (task.status === "awaiting_confirmation") await call("POST", `/api/tasks/${task.id}/cancel`);

  // Project-only memory: no saved memories, no chats from outside the project.
  oc.state.reply = () => "ok";
  await call("PATCH", `/api/projects/${p.id}`, { memoryMode: "project" });
  await chat({ conversationId: convId, content: "and now?" });
  sys = oc.state.prompts.at(-1).body.system;
  assert.doesNotMatch(sys, /Miso/);
  assert.match(sys, /project-only memory/);

  // Move a normal chat in and out.
  const other = (await chat({ content: "unrelated chat" })).done.conversation.id;
  assert.equal((await call("PATCH", `/api/conversations/${other}`, { projectId: p.id })).data.projectId, p.id);
  assert.equal((await call("PATCH", `/api/conversations/${other}`, { projectId: null })).data.projectId, null);
  assert.equal((await call("PATCH", `/api/conversations/${other}`, { projectId: "proj_nope" })).status, 404);

  // Deleting the project keeps its chats unless asked otherwise.
  const del = (await call("DELETE", `/api/projects/${p.id}`)).data;
  assert.equal(del.chats, 1);
  const kept = (await call("GET", `/api/conversations/${convId}`)).data;
  assert.equal(kept.projectId, null);
  assert.equal((await call("GET", `/api/projects/${p.id}`)).status, 404);
});

test("memory import: parses pasted lists and JSON, previews, and skips duplicates", async () => {
  const text = "Memories:\n- Prefers dark mode\n- The user's cat is called Miso.\n1. Lives in Pune\n## Work\nWorks as a baker.";
  const preview = (await call("POST", "/api/memory/import", { text, dryRun: true })).data.items;
  assert.deepEqual(preview, ["Prefers dark mode", "The user's cat is called Miso.", "Lives in Pune", "Works as a baker."]);
  const before = (await call("GET", "/api/memory")).data.items.length;
  const r = (await call("POST", "/api/memory/import", { items: preview })).data;
  assert.equal(r.added, 3);
  assert.equal(r.skipped, 1, "Miso was already saved");
  assert.equal((await call("GET", "/api/memory")).data.items.length, before + 3);
  const json = (await call("POST", "/api/memory/import", { text: JSON.stringify({ memories: [{ text: "Likes jazz" }, "Drinks tea"] }), dryRun: true })).data.items;
  assert.deepEqual(json, ["Likes jazz", "Drinks tea"]);
  assert.equal((await call("POST", "/api/memory/import", { text: "   " })).status, 400);
});

test("OpenCode not running: the model list says why, and auto-start is attempted", async () => {
  const net = await import("node:net");
  const free = await new Promise((r) => {
    const srv = net.createServer().listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => r(port));
    });
  });
  await app.saveSettings(applySettingsPatch(app.getSettings(), { agents: { opencode: { baseUrl: `http://127.0.0.1:${free}`, binary: "/nonexistent/opencode-bin", autoStart: true } } }));
  app.registry.opencode.lastStartAttempt = 0;
  const m = (await call("GET", "/api/models?refresh=1")).data;
  const err = m.errors.find((e) => e.source === "opencode");
  assert.equal(err.unreachable, true);
  assert.match(err.error, new RegExp(`Nothing is answering at http://127\\.0\\.0\\.1:${free}`));
  assert.match(err.error, /Tried to start it/);
  await app.saveSettings(applySettingsPatch(app.getSettings(), { agents: { opencode: { baseUrl: oc.url } } }));
});
