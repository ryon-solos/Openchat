// OpenCode 2.x: a fake background service that follows the v2.4 API (routes
// under /api, basic auth with the password from the registration file, v2
// events and message shapes). Covers: finding the service, the whole
// coding-job flow (permission, tools, text, result, diff) and "Start" running
// `opencode service start`.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import net from "node:net";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openchat-oc2-"));
process.env.OPENCHAT_HOME = path.join(tmp, "home");
process.env.OPENCHAT_NO_REFRESH_INSTALL = "1"; // never touch the real OpenCode config or launchers
process.env.XDG_STATE_HOME = path.join(tmp, "state");
process.env.OPENCHAT_NO_AUTO_UPDATE = "1";
const regFile = path.join(tmp, "state", "opencode", "service.json");

const PASSWORD = "s3cret-service-pw";
const st = { sessions: new Map(), messages: new Map(), prompts: [], agentSet: [], replies: [], interrupts: [], askPermission: true, clients: new Set(), pending: null };
let seq = 0;
const now = () => Date.now();
const emit = (type, data) => {
  const e = { id: `evt_${++seq}`, created: now(), type, data };
  for (const c of st.clients) c.write(`data: ${JSON.stringify(e)}\n\n`);
};

function finishRun(sid) {
  const msgID = `msg_a${seq}`;
  emit("session.tool.input.started", { sessionID: sid, assistantMessageID: msgID, id: "call_1", name: "edit" });
  emit("session.tool.called", { sessionID: sid, assistantMessageID: msgID, id: "call_1", input: { filePath: "src/app.js" }, executed: true });
  emit("session.tool.success", { sessionID: sid, assistantMessageID: msgID, id: "call_1", content: [{ type: "text", text: "ok" }], executed: true });
  emit("session.text.delta", { sessionID: sid, assistantMessageID: msgID, ordinal: 0, delta: "Fixed src/app.js; " });
  emit("session.text.delta", { sessionID: sid, assistantMessageID: msgID, ordinal: 0, delta: "tests pass." });
  st.messages.get(sid).push({
    id: msgID,
    type: "assistant",
    agent: "build",
    model: { id: "m", providerID: "p" },
    time: { created: now(), completed: now() },
    finish: "stop",
    cost: { amount: 0.02 },
    content: [
      { type: "tool", id: "call_1", name: "edit", state: { status: "completed", title: "src/app.js" }, time: { created: now() } },
      { type: "text", text: "Fixed src/app.js; tests pass." },
    ],
  });
  emit("session.execution.succeeded", { sessionID: sid });
  emit("session.idle", { sessionID: sid });
}

const server = http.createServer(async (req, res) => {
  let raw = "";
  for await (const c of req) raw += c;
  const body = raw ? JSON.parse(raw) : {};
  const send = (status, data) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(data === undefined ? "" : JSON.stringify(data));
  };
  if (req.headers.authorization !== "Basic " + Buffer.from(`opencode:${PASSWORD}`).toString("base64")) return send(401, { error: { message: "Unauthorized" } });
  const u = new URL(req.url, "http://x");
  const p = u.pathname;
  let m;
  if (p === "/api/info") return send(200, { version: "2.4.3", pid: process.pid });
  if (p === "/api/event") {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(": hi\n\n");
    st.clients.add(res);
    req.on("close", () => st.clients.delete(res));
    return;
  }
  if (p === "/api/project") return send(200, [{ id: "prj_1", canonical: "/work/app", name: "app", time: {}, sandboxes: [] }]);
  if (p === "/api/agent") return send(200, { location: { directory: "/work/app" }, data: [{ id: "build", name: "build", mode: "primary", hidden: false, description: "Builds", permissions: [], request: {} }] });
  if (p === "/api/session/active") return send(200, { data: {} });
  if (p === "/api/session" && req.method === "POST") {
    const id = `ses_${++seq}`;
    const info = { id, projectID: "prj_1", title: body.title, metadata: body.metadata, permissions: body.permissions, cost: 0, tokens: {}, time: { created: now(), updated: now() }, location: { directory: body.location?.directory || "/work/app" } };
    st.sessions.set(id, info);
    st.messages.set(id, []);
    return send(200, { data: info });
  }
  if (p === "/api/session" && req.method === "GET") return send(200, { data: [...st.sessions.values()], cursor: {} });
  if ((m = /^\/api\/session\/([^/]+)$/.exec(p))) return st.sessions.has(m[1]) ? send(200, { data: st.sessions.get(m[1]) }) : send(404, { error: { message: "no session" } });
  if ((m = /^\/api\/session\/([^/]+)\/agent$/.exec(p))) return st.agentSet.push(body.agent), send(204);
  if ((m = /^\/api\/session\/([^/]+)\/model$/.exec(p))) return send(204);
  if ((m = /^\/api\/session\/([^/]+)\/prompt$/.exec(p))) {
    const sid = m[1];
    st.prompts.push({ sid, body });
    st.messages.get(sid).push({ id: `msg_u${++seq}`, type: "user", text: body.text, time: { created: now() } });
    send(200, { data: { id: `inb_${seq}`, sessionID: sid } });
    setTimeout(() => {
      emit("session.execution.started", { sessionID: sid });
      if (st.askPermission) {
        st.pending = sid;
        emit("permission.asked", { id: "per_1", sessionID: sid, action: "bash", resources: ["npm test"], metadata: { command: "npm test" }, message: "Run the tests" });
      } else finishRun(sid);
    }, 30);
    return;
  }
  if ((m = /^\/api\/session\/([^/]+)\/permission\/([^/]+)\/reply$/.exec(p))) {
    st.replies.push({ sid: m[1], rid: m[2], ...body });
    send(204);
    emit("permission.replied", { sessionID: m[1], requestID: m[2], reply: body.decision });
    setTimeout(() => finishRun(m[1]), 30);
    return;
  }
  if ((m = /^\/api\/session\/([^/]+)\/message$/.exec(p))) return send(200, { data: st.messages.get(m[1]) || [], cursor: {} });
  if ((m = /^\/api\/session\/([^/]+)\/diff$/.exec(p))) return send(200, { data: [{ file: "src/app.js", patch: "@@", additions: 3, deletions: 1, status: "modified" }] });
  if ((m = /^\/api\/session\/([^/]+)\/interrupt$/.exec(p))) return st.interrupts.push(m[1]), send(200, {});
  send(404, { error: { message: `no route ${p}` } });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const serviceUrl = `http://127.0.0.1:${server.address().port}`;
const register = () => {
  fs.mkdirSync(path.dirname(regFile), { recursive: true });
  fs.writeFileSync(regFile, JSON.stringify({ id: "svc", version: "2.4.3", url: serviceUrl, pid: process.pid, password: PASSWORD }), { mode: 0o600 });
};

const freePort = () =>
  new Promise((r) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const port = s.address().port;
      s.close(() => r(port));
    });
  });

// A fake `opencode` 2.x binary: --version, and `service start` registers the service.
const fakeBin = path.join(tmp, "opencode");
fs.writeFileSync(
  fakeBin,
  `#!${process.execPath}
const fs = require("node:fs");
const a = process.argv.slice(2);
if (a[0] === "--version") { console.log("2.4.3"); process.exit(0); }
if (a[0] === "service" && a[1] === "start") {
  fs.mkdirSync(${JSON.stringify(path.dirname(regFile))}, { recursive: true });
  fs.writeFileSync(${JSON.stringify(regFile)}, JSON.stringify({ id: "svc", version: "2.4.3", url: ${JSON.stringify(serviceUrl)}, pid: ${process.pid}, password: ${JSON.stringify(PASSWORD)} }));
  fs.writeFileSync(${JSON.stringify(path.join(tmp, "started"))}, "yes");
  console.log(${JSON.stringify(serviceUrl)});
  process.exit(0);
}
process.exit(2);
`,
  { mode: 0o755 },
);

const { createApp } = await import("../src/server/index.js");
const { applySettingsPatch } = await import("../src/server/settings.js");
const app = await createApp({ port: await freePort(), home: process.env.OPENCHAT_HOME });
await app.saveSettings(applySettingsPatch(app.getSettings(), { agents: { opencode: { binary: fakeBin, autoStart: false } }, delegation: { confirmBeforeSend: false } }));
await app.listen();
const base = `http://127.0.0.1:${app.port}`;
const call = async (method, p, b) => {
  const r = await fetch(base + p, { method, headers: { authorization: `Bearer ${app.token}`, ...(b ? { "content-type": "application/json" } : {}) }, body: b ? JSON.stringify(b) : undefined });
  const t = await r.text();
  return { status: r.status, data: t ? JSON.parse(t) : null };
};
async function waitFor(fn, ms = 6000, label = "condition") {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`timed out waiting for ${label}`);
}

after(async () => {
  await app.close();
  for (const c of st.clients) c.end();
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("Start runs `opencode service start`, then OpenChat finds the 2.x service from its registration file", async () => {
  let s = (await call("GET", "/api/opencode/status")).data;
  assert.equal(s.connected, false, "nothing registered yet");
  const r = await call("POST", "/api/opencode/start");
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.protocol, "v2");
  assert.ok(fs.existsSync(path.join(tmp, "started")));
  s = (await call("GET", "/api/opencode/status")).data;
  assert.equal(s.connected, true);
  assert.equal(s.version, "2.4.3");
  assert.equal(s.protocol, "v2");
  assert.equal(s.url, serviceUrl);
  await waitFor(() => app.registry.opencode.stream.connected, 4000, "v2 event stream");
});

test("a coding job runs on OpenCode 2.x: permission, tool progress, result and changed files", async () => {
  const t = (await call("POST", "/api/tasks", { prompt: "Fix the failing test in src/app.js", confirm: false })).data;
  const waiting = await waitFor(async () => {
    const x = (await call("GET", `/api/tasks/${t.id}`)).data;
    return x.status === "waiting_input" && x;
  }, 6000, "permission request");
  const perm = waiting.pendingPermissions[0];
  assert.equal(perm.permission, "bash");
  assert.deepEqual(perm.patterns, ["npm test"]);
  assert.equal(perm.metadata.command, "npm test");
  const sent = st.prompts.at(-1);
  assert.match(sent.body.text, /Fix the failing test in src\/app\.js/);
  assert.match(sent.body.text, new RegExp(`OpenChat task id: ${t.id}`));
  assert.equal(st.agentSet.at(-1), "build");
  const session = st.sessions.get(sent.sid);
  assert.equal(session.title, `OpenChat: ${waiting.title}`);
  assert.equal(session.metadata.openchat.taskId, t.id);

  await call("POST", `/api/tasks/${t.id}/permission`, { requestId: perm.id, reply: "once" });
  assert.deepEqual(st.replies.at(-1), { sid: sent.sid, rid: "per_1", decision: "once" });
  const done = await waitFor(async () => {
    const x = (await call("GET", `/api/tasks/${t.id}`)).data;
    return x.status === "completed" && x;
  }, 6000, "completion");
  assert.equal(done.result.text, "Fixed src/app.js; tests pass.");
  assert.deepEqual(done.result.files, [{ file: "src/app.js", additions: 3, deletions: 1, status: "modified" }]);
  assert.ok(done.progress.some((p) => p.tool === "edit" && p.status === "completed"));
  assert.equal(done.result.cost, 0.02);
});

test("2.x sessions, messages and projects show up in the OpenCode panel", async () => {
  const sessions = (await call("GET", "/api/opencode/sessions")).data.items;
  assert.ok(sessions.length >= 1);
  assert.equal(sessions[0].directory, "/work/app");
  const msgs = (await call("GET", `/api/opencode/sessions/${sessions[0].id}/messages`)).data;
  assert.match(msgs.text, /Fixed src\/app\.js/);
  const projects = (await call("GET", "/api/opencode/projects")).data;
  assert.equal(projects[0].worktree, "/work/app");
  const agents = (await call("GET", "/api/opencode/agents")).data;
  assert.equal(agents[0].name, "build");
});

test("a wrong password in the registration file is reported clearly", async () => {
  const good = fs.readFileSync(regFile, "utf8");
  fs.writeFileSync(regFile, JSON.stringify({ ...JSON.parse(good), password: "stale" }));
  const s = (await call("GET", "/api/opencode/status")).data;
  assert.equal(s.connected, false);
  assert.match(s.error, /refused OpenChat's login/);
  fs.writeFileSync(regFile, good);
  assert.equal((await call("GET", "/api/opencode/status")).data.connected, true);
});
