// Test doubles: a fake OpenCode server (endpoint + event shapes follow the
// @opencode-ai/sdk v2 types) and a fake OpenAI-compatible API.
import http from "node:http";

function json(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(body === undefined ? "" : JSON.stringify(body));
}
async function body(req) {
  let s = "";
  for await (const c of req) s += c;
  return s ? JSON.parse(s) : {};
}
const listen = (server) => new Promise((r) => server.listen(0, "127.0.0.1", () => r(server.address().port)));

export async function startMockOpenCode() {
  const state = {
    sessions: new Map(),
    messages: new Map(), // sessionId -> [{info, parts}]
    prompts: [], // every prompt body received
    asyncPrompts: [],
    permissionReplies: [],
    configPatches: [],
    sseClients: new Set(),
    reply: (b) => `echo: ${b.parts?.[0]?.text?.slice(-40)}`,
    taskReply: () => "I changed src/app.js and the tests pass.",
    askPermission: false,
    seq: 0,
  };
  const id = (p) => `${p}_${(++state.seq).toString().padStart(6, "0")}`;
  const emit = (directory, payload) => {
    const data = `data: ${JSON.stringify({ directory, payload: { id: id("evt"), ...payload } })}\n\n`;
    for (const c of state.sseClients) c.write(data);
  };
  state.emit = emit;

  async function runAssistant(sessionId, b, directory, text) {
    const userMsg = { info: { id: id("msg"), sessionID: sessionId, role: "user", time: { created: Date.now() } }, parts: b.parts.map((p) => ({ ...p, id: id("prt"), sessionID: sessionId })) };
    const msgs = state.messages.get(sessionId);
    msgs.push(userMsg);
    const aId = id("msg");
    const info = { id: aId, sessionID: sessionId, role: "assistant", time: { created: Date.now() }, tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0.001, parentID: userMsg.info.id, modelID: "mock-model", providerID: "mockprov" };
    emit(directory, { type: "message.updated", properties: { sessionID: sessionId, info } });
    const partId = id("prt");
    emit(directory, { type: "message.part.updated", properties: { sessionID: sessionId, part: { id: partId, sessionID: sessionId, messageID: aId, type: "text", text: "" }, time: Date.now() } });
    const half = Math.ceil(text.length / 2);
    emit(directory, { type: "message.part.delta", properties: { sessionID: sessionId, messageID: aId, partID: partId, field: "text", delta: text.slice(0, half) } });
    emit(directory, { type: "message.part.delta", properties: { sessionID: sessionId, messageID: aId, partID: partId, field: "text", delta: text.slice(half) } });
    await new Promise((r) => setTimeout(r, 20));
    info.time.completed = Date.now();
    const parts = [{ id: partId, sessionID: sessionId, messageID: aId, type: "text", text }];
    msgs.push({ info, parts });
    return { info, parts };
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    const p = url.pathname;
    const directory = url.searchParams.get("directory") || "/mock/cwd";
    let m;
    try {
      if (p === "/global/health") return json(res, 200, { healthy: true, version: "1.19.6-mock" });
      if (p === "/global/event") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(": hi\n\n");
        state.sseClients.add(res);
        req.on("close", () => state.sseClients.delete(res));
        return;
      }
      if (p === "/config/providers")
        return json(res, 200, {
          providers: [{ id: "mockprov", name: "Mock Provider", source: "config", env: [], options: {}, models: { "mock-model": { id: "mock-model", providerID: "mockprov", name: "Mock Model", capabilities: { reasoning: true, input: { image: true } } } } }],
          default: { mockprov: "mock-model" },
        });
      if (p === "/agent") return json(res, 200, [{ name: "build", mode: "primary", permission: [], options: {} }, { name: "plan", mode: "primary", permission: [], options: {} }]);
      if (p === "/project") return json(res, 200, [{ id: "prj_1", worktree: "/mock/project", time: {}, sandboxes: [] }]);
      if (p === "/global/config" && req.method === "PATCH") {
        state.configPatches.push(await body(req));
        return json(res, 200, {});
      }
      if (p === "/session" && req.method === "POST") {
        const b = await body(req);
        const s = { id: id("ses"), slug: "s", projectID: "prj", directory, title: b.title || "New session - mock", permission: b.permission, metadata: b.metadata, version: "1", time: { created: Date.now(), updated: Date.now() } };
        state.sessions.set(s.id, s);
        state.messages.set(s.id, []);
        return json(res, 200, s);
      }
      if (p === "/session" && req.method === "GET") return json(res, 200, [...state.sessions.values()].filter((s) => s.directory === directory));
      if (p === "/session/status") return json(res, 200, {});
      if ((m = /^\/session\/([^/]+)$/.exec(p)) && req.method === "DELETE") {
        state.sessions.delete(m[1]);
        return json(res, 200, true);
      }
      if ((m = /^\/session\/([^/]+)$/.exec(p))) {
        const s = state.sessions.get(m[1]);
        return s ? json(res, 200, s) : json(res, 404, { name: "NotFoundError", data: { message: "no session" } });
      }
      if ((m = /^\/session\/([^/]+)\/message$/.exec(p))) {
        if (!state.sessions.has(m[1])) return json(res, 404, { data: { message: "no session" } });
        if (req.method === "GET") return json(res, 200, state.messages.get(m[1]));
        const b = await body(req);
        state.prompts.push({ sessionId: m[1], directory, body: b });
        const out = await runAssistant(m[1], b, directory, state.reply(b));
        return json(res, 200, out);
      }
      if ((m = /^\/session\/([^/]+)\/prompt_async$/.exec(p))) {
        const b = await body(req);
        const sid = m[1];
        state.asyncPrompts.push({ sessionId: sid, directory, body: b });
        json(res, 204);
        setTimeout(async () => {
          emit(directory, { type: "session.status", properties: { sessionID: sid, status: { type: "busy" } } });
          emit(directory, { type: "message.part.updated", properties: { sessionID: sid, part: { id: id("prt"), sessionID: sid, messageID: "x", type: "tool", tool: "edit", callID: "c1", state: { status: "completed", title: "src/app.js" } } } });
          if (state.askPermission) {
            state.askPermission = false;
            const reqId = id("per");
            state.pendingPermission = { reqId, sid, directory };
            emit(directory, { type: "permission.asked", properties: { id: reqId, sessionID: sid, permission: "bash", patterns: ["npm test"], metadata: { command: "npm test" }, always: [] } });
            return; // resumes after permission reply
          }
          await runAssistant(sid, b, directory, state.taskReply(b));
          emit(directory, { type: "session.status", properties: { sessionID: sid, status: { type: "idle" } } });
          emit(directory, { type: "session.idle", properties: { sessionID: sid } });
        }, 30);
        return;
      }
      if ((m = /^\/permission\/([^/]+)\/reply$/.exec(p))) {
        const b = await body(req);
        state.permissionReplies.push({ id: m[1], ...b });
        json(res, 200, true);
        const pp = state.pendingPermission;
        if (pp && pp.reqId === m[1]) {
          state.pendingPermission = null;
          emit(pp.directory, { type: "permission.replied", properties: { sessionID: pp.sid, requestID: pp.reqId, reply: b.reply } });
          const last = state.asyncPrompts[state.asyncPrompts.length - 1];
          await runAssistant(pp.sid, last.body, pp.directory, state.taskReply(last.body));
          emit(pp.directory, { type: "session.status", properties: { sessionID: pp.sid, status: { type: "idle" } } });
          emit(pp.directory, { type: "session.idle", properties: { sessionID: pp.sid } });
        }
        return;
      }
      if ((m = /^\/session\/([^/]+)\/diff$/.exec(p))) return json(res, 200, [{ file: "src/app.js", additions: 3, deletions: 1, status: "modified", patch: "@@ -1 +1 @@" }]);
      if ((m = /^\/session\/([^/]+)\/abort$/.exec(p))) return json(res, 200, true);
      if (p === "/file/content") return json(res, 200, { type: "text", content: `contents of ${url.searchParams.get("path")}` });
      json(res, 404, { data: { message: `mock: no route ${req.method} ${p}` } });
    } catch (e) {
      json(res, 500, { data: { message: e.message } });
    }
  });
  const port = await listen(server);
  return {
    state,
    url: `http://127.0.0.1:${port}`,
    close: () => {
      for (const c of state.sseClients) c.end();
      return new Promise((r) => server.close(r));
    },
  };
}

export async function startMockOpenAI() {
  const state = { requests: [], replies: [] };
  const server = http.createServer(async (req, res) => {
    if (req.url === "/v1/models") return json(res, 200, { data: [{ id: "gpt-mock" }, { id: "gpt-mock-mini" }] });
    if (req.url === "/v1/chat/completions") {
      const b = await body(req);
      // Availability checks (a one-word prompt, a few tokens) never consume scripted replies.
      if (b.messages?.length === 1 && b.messages[0].content === "hi" && (b.max_tokens || b.max_completion_tokens) <= 16) {
        (state.probes ||= []).push(b.model);
        if ((state.paidModels || []).includes(b.model)) return json(res, 402, { error: { message: "Insufficient credits" } });
        return json(res, 200, { choices: [{ message: { content: "H" } }] });
      }
      // Background title requests get their own answer so they never consume scripted replies.
      const isTitle = String(b.messages?.[0]?.content || "").startsWith("You write short titles");
      if (isTitle) (state.titleRequests ||= []).push(b);
      else state.requests.push(b);
      const text = isTitle ? "Mock Title" : state.replies.shift() ?? "Hello from the mock API.";
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const piece of text.match(/[\s\S]{1,12}/g) || [""]) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 7, completion_tokens: 3 } })}\n\n`);
      res.end("data: [DONE]\n\n");
      return;
    }
    json(res, 404, { error: { message: "nope" } });
  });
  const port = await listen(server);
  return { state, url: `http://127.0.0.1:${port}/v1`, close: () => new Promise((r) => server.close(r)) };
}

// Fake Google AI Studio REST API (Gemini): the default chat provider.
// state.reply({ system, text, body, model }) returns the reply text; title
// requests get their own answer so they never consume scripted replies.
export async function startMockGemini() {
  const state = {
    requests: [],
    titleRequests: [],
    reply: ({ text }) => `Gemini says: ${text}`,
    grounding: null, // [{ uri, title }] to attach as search sources
    probes: [],
    paidOnly: new Set(), // model ids a free key can't use
    models: [{ name: "models/gemini-flash-latest", displayName: "Gemini Flash Latest", supportedGenerationMethods: ["generateContent"] }, { name: "models/gemini-9-ultra", displayName: "Gemini 9 Ultra", supportedGenerationMethods: ["generateContent"] }],
  };
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, "http://x");
    if (req.method === "GET" && u.pathname.endsWith("/models")) return json(res, 200, { models: state.models });
    // Availability check: one tiny non-streaming request per model.
    const probe = /\/models\/([^/:]+):generateContent$/.exec(u.pathname);
    if (probe && req.method === "POST") {
      await body(req);
      const id = decodeURIComponent(probe[1]);
      state.probes.push(id);
      if (state.paidOnly.has(id)) return json(res, 429, { error: { code: 429, message: `Quota exceeded for metric: generate_content_free_tier_requests, limit: 0, model: ${id}`, status: "RESOURCE_EXHAUSTED" } });
      return json(res, 200, { candidates: [{ content: { parts: [{ text: "H" }] }, finishReason: "MAX_TOKENS" }] });
    }
    const m = /\/models\/([^/:]+):streamGenerateContent$/.exec(u.pathname);
    if (m && req.method === "POST") {
      if (req.headers["x-goog-api-key"] !== state.key && state.key) return json(res, 400, { error: { message: "API key not valid" } });
      const b = await body(req);
      const system = b.systemInstruction?.parts?.map((p) => p.text).join("") || "";
      const last = b.contents?.at(-1);
      const text = (last?.parts || []).map((p) => p.text || "").join("");
      const entry = { model: decodeURIComponent(m[1]), body: b, system, text };
      const isTitle = system.startsWith("You write short titles");
      if (isTitle) state.titleRequests.push(entry);
      else state.requests.push(entry);
      const out = isTitle ? "Mock Title" : await state.reply(entry);
      res.writeHead(200, { "content-type": "text/event-stream" });
      const pieces = String(out).match(/[\s\S]{1,14}/g) || [""];
      pieces.forEach((piece, i) => {
        const cand = { content: { role: "model", parts: [{ text: piece }] } };
        if (i === pieces.length - 1) {
          cand.finishReason = "STOP";
          if (state.grounding && b.tools?.some((t) => t.google_search)) cand.groundingMetadata = { groundingChunks: state.grounding.map((g) => ({ web: g })) };
        }
        res.write(`data: ${JSON.stringify({ candidates: [cand], usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 5 } })}\n\n`);
      });
      return res.end();
    }
    json(res, 404, { error: { message: "not found" } });
  });
  const port = await listen(server);
  return {
    state,
    url: `http://127.0.0.1:${port}/v1beta`,
    last: () => state.requests.at(-1),
    close: () => {
      server.closeAllConnections?.();
      return new Promise((r) => server.close(r));
    },
  };
}
