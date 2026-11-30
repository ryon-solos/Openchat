// Live voice mode end to end: a client speaking the browser protocol <-> OpenChat
// <-> a fake Gemini Live server (built on src/server/ws.js), with a fake OpenCode
// running the job the voice assistant starts. Also covers memory sync between chats.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { startMockOpenCode } from "./mocks.js";
import { acceptWebSocket } from "../src/server/ws.js";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "openchat-live-"));
const PORT = 44100 + Math.floor(Math.random() * 800);
process.env.OPENCHAT_HOME = home;
process.env.OPENCHAT_NO_REFRESH_INSTALL = "1"; // never touch the real OpenCode config or launchers
process.env.XDG_STATE_HOME ??= fs.mkdtempSync(path.join(os.tmpdir(), "openchat-xdgstate-")); // never pick up a real OpenCode 2.x service
process.env.OPENCHAT_PORT = String(PORT);
process.env.OPENCHAT_SUMMARY_DELAY_MS = "50";
process.env.OPENCHAT_NO_AUTO_UPDATE = "1";

// ---- fake Gemini (WebSocket Live endpoint + REST) ----
const gemini = { setups: [], audioChunks: 0, toolResponses: [], clientContents: [], texts: [], sockets: [], dropAfterTool: 0, chats: [], reply: () => "ok" };
const gserver = http.createServer(async (req, res) => {
  // Text chat (the default chat provider) streams from the same fake Google API.
  const chatRoute = /^\/rest\/models\/([^/:]+):streamGenerateContent/.exec(req.url);
  if (chatRoute) {
    let raw = "";
    for await (const c of req) raw += c;
    const b = JSON.parse(raw);
    const entry = { model: chatRoute[1], body: b, system: b.systemInstruction?.parts?.[0]?.text || "", text: (b.contents.at(-1)?.parts || []).map((p) => p.text || "").join("") };
    const out = entry.system.startsWith("You write short titles") ? "A title" : gemini.reply(entry);
    if (!entry.system.startsWith("You write short titles")) gemini.chats.push(entry);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: out }] }, finishReason: "STOP" }] })}\n\n`);
    return res.end();
  }
  if (req.url.startsWith("/rest/models?")) {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(
      JSON.stringify({
        models: [
          { name: "models/gemini-live-2.5-flash-preview", supportedGenerationMethods: ["bidiGenerateContent"] },
          { name: "models/gemini-2.5-flash-native-audio-preview-09-2025", supportedGenerationMethods: ["bidiGenerateContent"] },
          { name: "models/gemini-2.5-flash", supportedGenerationMethods: ["generateContent"] },
        ],
      }),
    );
  }
  res.writeHead(404).end();
});
gserver.on("upgrade", (req, socket, head) => {
  const ws = acceptWebSocket(req, socket, head);
  gemini.sockets.push(ws);
  gemini.lastKey = new URL(req.url, "http://x").searchParams.get("key");
  // Gemini sends JSON in binary frames; mimic that.
  const sendBin = (obj) => ws.send(Buffer.from(JSON.stringify(obj)));
  ws.on("message", (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.setup) {
      gemini.setups.push(msg.setup);
      sendBin({ setupComplete: {} });
    } else if (msg.realtimeInput?.audio) {
      if (++gemini.audioChunks === 1) {
        sendBin({ serverContent: { inputTranscription: { text: "Please make me a website " } } });
        sendBin({ serverContent: { inputTranscription: { text: "about cats." } } });
        sendBin({ toolCall: { functionCalls: [{ id: "call-1", name: "ask_coding_helper", args: { title: "Cat website", instructions: "Create a one-page website about cats in a new folder called cats-site." } }] } });
      }
    } else if (msg.realtimeInput?.text) {
      gemini.texts.push(msg.realtimeInput.text);
      if (/what are my projects/.test(msg.realtimeInput.text))
        sendBin({ toolCall: { functionCalls: [{ id: "call-p", name: "my_projects", args: {} }] } });
    } else if (msg.toolResponse) {
      gemini.toolResponses.push(msg.toolResponse);
      if (gemini.dropAfterTool > 0) {
        // What real Gemini does now and then right after a function call.
        gemini.dropAfterTool--;
        ws.close(1007, "The audio content type (CONTENT_TYPE_AUDIO) is not supported for this model configuration.");
        return;
      }
      sendBin({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: Buffer.alloc(4800).toString("base64") } }] } } });
      sendBin({ serverContent: { outputTranscription: { text: "Okay, I've asked your coding helper to build it." } } });
      sendBin({ serverContent: { interrupted: true } });
      sendBin({ serverContent: { turnComplete: true } });
    } else if (msg.clientContent) {
      gemini.clientContents.push(msg.clientContent);
    }
  });
});

let oc, app, base;
async function waitFor(fn, ms = 6000, label = "condition") {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`timed out waiting for ${label}`);
}
async function call(method, p, body) {
  const res = await fetch(base + p, { method, headers: { authorization: `Bearer ${app.token}`, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  return { status: res.status, data: text ? JSON.parse(text) : null };
}
function connectLive() {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/api/live?token=${app.token}`);
  const events = [];
  ws.addEventListener("message", (e) => events.push(JSON.parse(e.data)));
  return { ws, events, opened: new Promise((r, j) => (ws.addEventListener("open", r), ws.addEventListener("error", j))) };
}

before(async () => {
  await new Promise((r) => gserver.listen(0, "127.0.0.1", r));
  const gp = gserver.address().port;
  process.env.OPENCHAT_GEMINI_WS = `ws://127.0.0.1:${gp}/ws`;
  process.env.OPENCHAT_GEMINI_REST = `http://127.0.0.1:${gp}/rest`;
  oc = await startMockOpenCode();
  const { createApp } = await import("../src/server/index.js");
  const { applySettingsPatch } = await import("../src/server/settings.js");
  app = await createApp({ port: PORT, home });
  await app.saveSettings(applySettingsPatch(app.getSettings(), { agents: { opencode: { baseUrl: oc.url } }, profile: { nickname: "Robin" } }));
  await app.listen();
  base = `http://127.0.0.1:${PORT}`;
  await waitFor(() => app.registry.opencode.stream.connected, 5000, "OpenCode events");
});

after(async () => {
  await app.close();
  await oc.close();
  gserver.closeAllConnections?.();
  await new Promise((r) => gserver.close(r));
  fs.rmSync(home, { recursive: true, force: true });
});

test("the live socket requires the token", async () => {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/api/live?token=wrong`);
  const outcome = await new Promise((r) => {
    ws.addEventListener("open", () => r("open"));
    ws.addEventListener("error", () => r("rejected"));
  });
  assert.equal(outcome, "rejected");
});

test("without a Gemini key the user gets a plain explanation", async () => {
  const c = connectLive();
  await c.opened;
  const err = await waitFor(() => c.events.find((e) => e.type === "error"), 3000, "no_key error");
  assert.equal(err.code, "no_key");
  assert.match(err.message, /Gemini API key/);
});

test("voice: talk, the assistant starts an OpenCode job, gets interrupted, and the call is saved", async () => {
  await call("POST", "/api/memory", { text: "Robin likes orange." });
  const s = (await call("PATCH", "/api/settings", { live: { apiKey: "AIza-test-key-1234", voice: "Kore" } })).data;
  assert.equal(s.live.apiKey, "••••1234");
  assert.equal(s.live.hasKey, true);
  const models = (await call("GET", "/api/live/models")).data;
  assert.equal(models.recommended, "gemini-2.5-flash-native-audio-preview-09-2025", "native-audio models are preferred");

  const c = connectLive();
  await c.opened;
  await waitFor(() => c.events.find((e) => e.type === "ready"), 4000, "ready");
  const setup = gemini.setups.at(-1);
  assert.equal(gemini.lastKey, "AIza-test-key-1234", "the key stays server-side and goes only to Gemini");
  assert.equal(setup.model, "models/gemini-2.5-flash-native-audio-preview-09-2025");
  assert.deepEqual(setup.generationConfig.responseModalities, ["AUDIO"]);
  assert.equal(setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, "Kore");
  assert.deepEqual(setup.inputAudioTranscription, {});
  assert.ok(setup.tools[0].functionDeclarations.some((f) => f.name === "ask_coding_helper"));
  assert.match(setup.systemInstruction.parts[0].text, /Robin likes orange/);
  assert.match(setup.systemInstruction.parts[0].text, /Call the user "Robin"/);

  c.ws.send(JSON.stringify({ type: "audio", data: Buffer.alloc(3200).toString("base64") }));
  await waitFor(() => c.events.find((e) => e.type === "turn_complete"), 6000, "turn complete");
  const types = c.events.map((e) => e.type);
  for (const t of ["you", "task", "audio", "bot", "interrupted", "turn_complete", "conversation"]) assert.ok(types.includes(t), `client got ${t}`);
  assert.ok(types.indexOf("interrupted") > types.indexOf("audio"), "interruption follows audio so the client can cut playback");

  const resp = gemini.toolResponses[0].functionResponses[0];
  assert.equal(resp.id, "call-1");
  assert.equal(resp.response.ok, true);
  const taskId = resp.response.job_id;
  const task = (await call("GET", `/api/tasks/${taskId}`)).data;
  assert.equal(task.source, "live");
  assert.match(task.prompt, /website about cats/);

  // The job runs in OpenCode; when it finishes the voice model is told, so it can say so.
  await waitFor(async () => (await call("GET", `/api/tasks/${taskId}`)).data.status === "completed", 6000, "task done");
  await waitFor(() => gemini.texts.find((t) => /finished the job "Cat website"/.test(t)), 4000, "completion note");
  assert.equal(gemini.clientContents.length, 0, "nothing is sent as clientContent mid-call (newer live models reject it)");

  const convId = c.events.find((e) => e.type === "conversation").id;
  const conv = (await call("GET", `/api/conversations/${convId}`)).data;
  assert.equal(conv.source, "live");
  const user = conv.messages.find((m) => m.role === "user");
  assert.equal(user.content, "Please make me a website about cats.");
  assert.equal(user.voice, true);
  const bot = conv.messages.find((m) => m.role === "assistant");
  assert.match(bot.content, /asked your coding helper/);
  assert.deepEqual(bot.tasks, [taskId]);
  assert.ok(!conv.messages.some((m) => m.auto), "no duplicate written summary in voice chats");
  c.ws.close();
});

test("memory sync: chats get summaries that other chats and voice sessions can see", async () => {
  let n = 0;
  gemini.reply = (b) => (b.system.startsWith("You write brief memory notes") ? "Robin is planning a trip to Lisbon in May and wants a budget under 800 euros." : `reply ${n++}`);
  const r = await fetch(base + "/api/chat", { method: "POST", headers: { authorization: `Bearer ${app.token}`, "content-type": "application/json" }, body: JSON.stringify({ content: "Help me plan a trip to Lisbon in May, budget 800 euros" }) });
  const lines = (await r.text()).split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const convId = lines.find((e) => e.type === "done").conversation.id;
  await waitFor(async () => (await call("GET", `/api/conversations/${convId}`)).data.summary, 5000, "summary");

  await fetch(base + "/api/chat", { method: "POST", headers: { authorization: `Bearer ${app.token}`, "content-type": "application/json" }, body: JSON.stringify({ content: "what was my budget again?" }) }).then((x) => x.text());
  const sys = gemini.chats.filter((p) => !p.system.startsWith("You write brief")).at(-1).system;
  assert.match(sys, /What you know from the user's other chats/);
  assert.match(sys, /Lisbon in May and wants a budget under 800 euros/);
  const livePrompt = await app.chat.livePrompt();
  assert.match(livePrompt, /Lisbon/);
});

test("memories saved elsewhere are pushed into a running voice session", async () => {
  const c = connectLive();
  await c.opened;
  await waitFor(() => c.events.find((e) => e.type === "ready"), 4000, "ready");
  const textsBefore = gemini.texts.length;
  await call("POST", "/api/memory", { text: "Robin is allergic to peanuts." });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(gemini.texts.length, textsBefore, "a silent update does not prompt the model to speak");
  const respBefore = gemini.toolResponses.length;
  c.ws.send(JSON.stringify({ type: "text", text: "what are my projects?" }));
  const resp = await waitFor(() => gemini.toolResponses.slice(respBefore)[0], 3000, "tool response");
  assert.match(resp.functionResponses[0].response.context_updates, /allergic to peanuts/, "the update rides along with the next function result");
  c.ws.close();
});

test("a call Gemini drops after a function call reconnects with the conversation so far", async () => {
  const p = (await call("POST", "/api/projects", { name: "Garden planner", description: "Plan the spring vegetable garden" })).data;
  const c = connectLive();
  await c.opened;
  await waitFor(() => c.events.find((e) => e.type === "ready"), 4000, "ready");
  const setupsBefore = gemini.setups.length;
  gemini.dropAfterTool = 1;
  c.ws.send(JSON.stringify({ type: "text", text: "what are my projects?" }));
  await waitFor(() => c.events.filter((e) => e.type === "ready").length >= 2, 5000, "reconnected");
  assert.ok(c.events.some((e) => e.type === "reconnecting"), "client is told it is reconnecting");
  assert.ok(!c.events.some((e) => e.type === "closed"), "the call is not ended");
  const resumed = gemini.setups[setupsBefore];
  assert.match(resumed.systemInstruction.parts[0].text, /This call so far[\s\S]*what are my projects/);
  assert.match(resumed.systemInstruction.parts[0].text, /Garden planner/, "voice knows the user's projects");
  const projResp = gemini.toolResponses.at(-1).functionResponses[0];
  assert.equal(projResp.name, "my_projects");
  assert.equal(projResp.response.projects[0].name, "Garden planner");

  // A model that keeps failing is swapped for the next best one.
  gemini.dropAfterTool = 1;
  c.ws.send(JSON.stringify({ type: "text", text: "what are my projects?" }));
  await waitFor(() => c.events.filter((e) => e.type === "ready").length >= 3, 5000, "second reconnect");
  assert.notEqual(gemini.setups.at(-1).model, resumed.model, "falls back to another live model after repeated drops");
  await call("DELETE", `/api/projects/${p.id}`);
  c.ws.close();
});

test("widgets are shown only through show_widget", async () => {
  gemini.reply = () => 'Here you go.\n```openchat-action\n{"type":"show_widget","widget":"memories"}\n```';
  const r = await fetch(base + "/api/chat", { method: "POST", headers: { authorization: `Bearer ${app.token}`, "content-type": "application/json" }, body: JSON.stringify({ content: "show me what you remember about me" }) });
  const lines = (await r.text()).split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const msg = lines.find((e) => e.type === "done").message;
  assert.equal(msg.content, "Here you go.");
  assert.equal(msg.widgets[0].type, "memories");
  assert.ok(msg.widgets[0].items.some((m) => /orange/.test(m.text)));
});
