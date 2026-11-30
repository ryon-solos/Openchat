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
import { startMockOpenCode, startMockOpenAI, startMockGemini } from "./mocks.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const home = fs.mkdtempSync(path.join(os.tmpdir(), "openchat-test-"));
const PORT = 43100 + Math.floor(Math.random() * 800);
process.env.OPENCHAT_HOME = home;
process.env.OPENCHAT_NO_REFRESH_INSTALL = "1"; // never touch the real OpenCode config or launchers
process.env.XDG_STATE_HOME ??= fs.mkdtempSync(path.join(os.tmpdir(), "openchat-xdgstate-")); // never pick up a real OpenCode 2.x service
process.env.OPENCHAT_PORT = String(PORT);

process.env.OPENCHAT_SEARCH_URL = "http://127.0.0.1:1/unused";
const { createApp } = await import("../src/server/index.js");
const { applySettingsPatch } = await import("../src/server/settings.js");

let oc, oa, gm, app, base;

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
  gm = await startMockGemini();
  process.env.OPENCHAT_GEMINI_REST = gm.url;
  app = await createApp({ port: PORT, home });
  await app.saveSettings(applySettingsPatch(app.getSettings(), { agents: { opencode: { baseUrl: oc.url } }, delegation: { autoSummarize: true }, live: { apiKey: "AIza-test-gemini" } }));
  await app.listen();
  base = `http://127.0.0.1:${PORT}`;
  await waitFor(() => app.registry.opencode.stream.connected, 5000, "OpenCode event stream");
});

after(async () => {
  await app.close();
  await oc.close();
  await oa.close();
  await gm.close();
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

test("Gemini is the built-in default: models list, streaming chat, full history each turn, no OpenCode models", async () => {
  gm.state.key = "AIza-test-gemini";
  const models = (await call("GET", "/api/models?refresh=1")).data;
  assert.equal(models.defaultModel, "gemini/gemini-flash-latest");
  assert.ok(models.models.some((m) => m.id === "gemini/gemini-pro-latest"), "curated Gemini models");
  assert.ok(models.models.some((m) => m.id === "gemini/gemini-9-ultra"), "models Google lists for the key");
  assert.ok(!models.models.some((m) => /opencode/.test(m.id)), "OpenCode's models are not used for chat");

  gm.state.reply = ({ text }) => `Hi there! You said: ${text}`;
  const r1 = await chat({ content: "hello world" });
  assert.equal(r1.error, undefined, r1.error?.error);
  assert.equal(r1.done.message.content, "Hi there! You said: hello world");
  assert.equal(r1.text, "Hi there! You said: hello world", "deltas stream to the client");
  assert.equal(r1.done.message.model, "gemini/gemini-flash-latest");
  assert.equal(r1.done.message.usage.input, 11);
  assert.equal(r1.done.message.usage.output, 5);
  const g1 = gm.last();
  assert.equal(g1.model, "gemini-flash-latest");
  assert.match(g1.system, /You are OpenChat/);
  assert.equal(oc.state.prompts.length, 0, "nothing is sent to OpenCode for chat");

  const convId = r1.done.conversation.id;
  const r2 = await chat({ conversationId: convId, content: "second" });
  assert.deepEqual(gm.last().body.contents.map((c) => c.role), ["user", "model", "user"], "the whole conversation goes to Gemini");
  assert.equal(r2.done.message.content, "Hi there! You said: second");
  const r3 = await chat({ conversationId: convId, regenerate: r2.done.message.id });
  assert.ok(r3.done.message.content);
  assert.equal((await call("GET", `/api/conversations/${convId}`)).data.messages.length, 4);
});

test("web search: Gemini uses Google Search and returns sources; other providers get results from OpenChat's own search", async () => {
  gm.state.grounding = [{ uri: "https://example.com/news", title: "Example News" }];
  gm.state.reply = () => "Here is the latest.";
  const r = await chat({ content: "what happened today?", webSearch: true });
  assert.deepEqual(gm.last().body.tools, [{ google_search: {} }]);
  assert.deepEqual(r.done.message.sources, [{ url: "https://example.com/news", title: "Example News" }]);
  assert.ok(r.done.message.events.some((e) => e.type === "searched" && e.native));
  await chat({ content: "no search this time" });
  assert.equal(gm.last().body.tools, undefined);
  gm.state.grounding = null;

  // A provider without its own search: OpenChat searches (fake DuckDuckGo page) and passes results.
  const http = await import("node:http");
  const search = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end('<div><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fnodejs.org%2Fen%2Fblog&amp;rut=x">Node.js <b>Blog</b></a><a class="result__snippet" href="#">Node 26 released &amp; more</a></div>');
  });
  await new Promise((r) => search.listen(0, "127.0.0.1", r));
  process.env.OPENCHAT_SEARCH_URL = `http://127.0.0.1:${search.address().port}/html/`;
  await call("PATCH", "/api/settings", { connections: [{ id: "srch", preset: "deepseek", kind: "openai", name: "DeepSeek", baseUrl: oa.url, apiKey: "sk-x", models: ["gpt-mock"] }] });
  oa.state.replies = ["Node 26 is out."];
  const r2 = await chat({ content: "latest node version?", model: "api:srch/gpt-mock", webSearch: true });
  const sent = oa.state.requests.at(-1).messages.at(-1).content;
  assert.match(sent, /OpenChat searched the web for "latest node version\?"/);
  assert.match(sent, /Node\.js Blog — https:\/\/nodejs\.org\/en\/blog/);
  assert.match(sent, /Node 26 released & more/);
  assert.deepEqual(r2.done.message.sources, [{ url: "https://nodejs.org/en/blog", title: "Node.js Blog" }]);
  search.closeAllConnections();
  search.close();
  await call("PATCH", "/api/settings", { connections: [] });
});

test("without a Google AI Studio key, chat explains how to connect", async () => {
  const key = app.getSettings().live.apiKey;
  await call("PATCH", "/api/settings", { live: { apiKey: "" } });
  const r = await chat({ content: "hi" });
  assert.match(r.done.message.error, /Google AI Studio key/);
  await call("PATCH", "/api/settings", { live: { apiKey: key } });
});

test("availability: models a free key can't use are hidden; paid-only provider models too", async () => {
  gm.state.paidOnly = new Set(["gemini-pro-latest"]);
  const checked = (await call("POST", "/api/models/check")).data;
  const pro = checked.models.find((m) => m.id === "gemini/gemini-pro-latest");
  assert.equal(pro.status, "unavailable");
  assert.equal(pro.reason, "Not included in your free plan");
  assert.equal(checked.models.find((m) => m.id === "gemini/gemini-flash-latest").status, "ok");
  assert.ok(gm.state.probes.includes("gemini-flash-latest"));

  oa.state.paidModels = ["gpt-paid"];
  await call("PATCH", "/api/settings", { connections: [{ id: "chk", preset: "custom", kind: "openai", name: "Mixed", baseUrl: oa.url, apiKey: "sk-y", models: ["gpt-mock", "gpt-paid"] }] });
  const after = (await call("POST", "/api/models/check")).data.models;
  assert.equal(after.find((m) => m.id === "api:chk/gpt-mock").status, "ok");
  const paid = after.find((m) => m.id === "api:chk/gpt-paid");
  assert.equal(paid.status, "unavailable");
  assert.equal(paid.reason, "Needs credit (paid model)");

  // "Show all models": every model the provider lists joins the menu.
  await call("PATCH", "/api/settings", { connections: [{ id: "chk", preset: "custom", kind: "openai", name: "Mixed", baseUrl: oa.url, apiKey: "sk-y", models: ["gpt-mock"], listAll: true }] });
  const all = (await call("GET", "/api/models?refresh=1")).data.models.filter((m) => m.connectionId === "chk").map((m) => m.model);
  assert.deepEqual(all.sort(), ["gpt-mock", "gpt-mock-mini"]);
  await call("PATCH", "/api/settings", { connections: [] });
  gm.state.paidOnly = new Set();
});

test("providers: presets come with editable model lists, and local servers are detected", async () => {
  const boot = (await call("GET", "/api/bootstrap")).data;
  for (const id of ["freellmapi", "openrouter", "nvidia", "tokenrouter", "deepseek", "anthropic", "openai", "kimi", "zai"]) assert.ok(boot.apiPresets[id], id);
  assert.equal(boot.apiPresets.freellmapi.recommended, true);
  assert.equal(boot.apiPresets.gemini, undefined, "Gemini is built in, not an add-on");
  const s = (await call("PATCH", "/api/settings", { connections: [{ id: "kimi1", preset: "kimi", apiKey: "sk-kimi" }] })).data;
  assert.deepEqual(s.connections[0].models, boot.apiPresets.kimi.models, "a new provider starts with its preset models");
  assert.equal(s.connections[0].baseUrl, "https://api.moonshot.ai/v1");
  const m = (await call("GET", "/api/models?refresh=1")).data;
  assert.ok(m.models.some((x) => x.id === "api:kimi1/kimi-k2.6" && x.ready));
  await call("PATCH", "/api/settings", { connections: [] });

  // The fake OpenAI API stands in for a local model server on its port.
  const port = Number(new URL(oa.url).port);
  const found = (await call("POST", "/api/local/detect", { ports: [{ port }] })).data.items;
  assert.equal(found.length, 1);
  assert.deepEqual(found[0].models, ["gpt-mock", "gpt-mock-mini"]);
  assert.equal(found[0].baseUrl, `http://127.0.0.1:${port}/v1`);
});

test("delegation: the model writes a task, the user confirms, OpenCode runs it, the result comes back", async () => {
  let n = 0;
  gm.state.reply = () =>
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
  gm.state.reply = () => "ok";
  await call("POST", "/api/memory", { text: "The user's cat is called Miso." });
  const p = (await call("POST", "/api/projects", { name: "Bakery site", emoji: "🍳", color: "green", instructions: "Prices are in rupees.", directory: "/tmp/bakery" })).data;
  assert.match(p.id, /^proj_/);
  const f = (await call("POST", `/api/projects/${p.id}/files`, { name: "menu.txt", text: "Croissant 120\nBaguette 90" })).data;
  assert.equal(f.name, "menu.txt");
  assert.equal((await call("POST", `/api/projects/${p.id}/files`, { name: "empty.txt", text: "  " })).status, 400);

  const r = await chat({ content: "What's on the menu?", projectId: p.id });
  const convId = r.done.conversation.id;
  assert.equal(r.done.conversation.projectId, p.id);
  let sys = gm.last().system;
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
  gm.state.reply = () => 'On it.\n```openchat-action\n{"type":"delegate_to_opencode","title":"Add prices","prompt":"Add the menu prices to the site."}\n```';
  const d = await chat({ conversationId: convId, content: "add the prices to the website" });
  const task = d.events.find((e) => e.type === "task").task;
  assert.equal(task.directory, "/tmp/bakery");
  if (task.status === "awaiting_confirmation") await call("POST", `/api/tasks/${task.id}/cancel`);

  // Project-only memory: no saved memories, no chats from outside the project.
  gm.state.reply = () => "ok";
  await call("PATCH", `/api/projects/${p.id}`, { memoryMode: "project" });
  await chat({ conversationId: convId, content: "and now?" });
  sys = gm.last().system;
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

test("OpenCode not running: a coding job says why, after trying to start it", async () => {
  const net = await import("node:net");
  const free = await new Promise((r) => {
    const srv = net.createServer().listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => r(port));
    });
  });
  await app.saveSettings(applySettingsPatch(app.getSettings(), { agents: { opencode: { baseUrl: `http://127.0.0.1:${free}`, binary: "/nonexistent/opencode-bin", autoStart: true } } }));
  app.registry.opencode.lastStartAttempt = 0;
  const t = (await call("POST", "/api/tasks", { prompt: "do something", confirm: false })).data;
  const failed = await waitFor(async () => {
    const x = (await call("GET", `/api/tasks/${t.id}`)).data;
    return x.status === "failed" && x;
  }, 8000, "task failure");
  assert.match(failed.error, /not reachable/);
  assert.match(failed.error, /tried to start it: OpenCode isn't installed/);
  await app.saveSettings(applySettingsPatch(app.getSettings(), { agents: { opencode: { baseUrl: oc.url } } }));
});
