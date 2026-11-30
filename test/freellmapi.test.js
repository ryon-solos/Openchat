// FreeLLMAPI: a fake server that behaves like the real one (Bearer key,
// 401 "Invalid API key", 503 "no_providers_configured", /v1/models with an
// `available` flag) running on a port OpenChat doesn't expect, as when the
// desktop app listens on 31415 instead of 3001.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import net from "node:net";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "openchat-fla-"));
process.env.OPENCHAT_HOME = home;
process.env.OPENCHAT_NO_REFRESH_INSTALL = "1"; // never touch the real OpenCode config or launchers
process.env.XDG_STATE_HOME ??= fs.mkdtempSync(path.join(os.tmpdir(), "openchat-xdgstate-")); // never pick up a real OpenCode 2.x service
process.env.OPENCHAT_NO_AUTO_UPDATE = "1";

const KEY = "freellmapi-unified-123";
const fla = { providers: true, chats: [], mode: "ok" };
const server = http.createServer(async (req, res) => {
  let raw = "";
  for await (const c of req) raw += c;
  const send = (status, body) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (req.headers.authorization !== `Bearer ${KEY}`) return send(401, { error: { message: "Invalid API key", type: "authentication_error" } });
  if (req.url.startsWith("/v1/models"))
    return send(200, {
      object: "list",
      data: [
        { id: "auto", name: "Auto (router picks the best available model)", available: true },
        { id: "fusion", available: true },
        { id: "llama-3.3-70b-versatile", name: "Llama 3.3 70B", available: true, execution_status: "ready" },
        { id: "mistral-large-latest", available: false, unavailable_reason: "no_key", execution_status: "needsKey" },
      ],
    });
  if (req.url === "/v1/chat/completions") {
    const b = JSON.parse(raw);
    if (!fla.providers) return send(503, { error: { message: `Model '${b.model}' has no providers with an enabled key.`, type: "service_unavailable", code: "no_providers_configured" } });
    if (fla.mode === "ratelimited") {
      res.setHeader("retry-after", "120");
      return send(429, { error: { message: "All models rate-limited after 4 attempts. Soonest cooldown reset in 2m. Attempt trail: groq/llama (rate_limited), openrouter/x (out_of_credits). Last error: Insufficient credits. Add more credits.", type: "rate_limit_error", code: "rate_limit_exceeded" } });
    }
    if (fla.mode === "badkeys") return send(502, { error: { message: "All 3 attempted provider key(s) failed authentication. Check the provider keys in the dashboard.", type: "provider_error", code: "provider_authentication_failed" } });
    if (!b.stream) return send(200, { choices: [{ message: { content: "H" } }] });
    fla.chats.push(b);
    res.writeHead(200, { "content-type": "text/event-stream", "x-routed-via": "groq/llama-3.3-70b-versatile" });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Hello from FreeLLMAPI" } }] })}\n\n`);
    return res.end("data: [DONE]\n\n");
  }
  send(404, { error: { message: "not found" } });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const flaPort = server.address().port;
process.env.OPENCHAT_EXTRA_LOCAL_PORTS = String(flaPort); // stands in for 31415

const freePort = () =>
  new Promise((r) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const port = s.address().port;
      s.close(() => r(port));
    });
  });

const { createApp } = await import("../src/server/index.js");
const { applySettingsPatch } = await import("../src/server/settings.js");
const app = await createApp({ port: await freePort(), home });
await app.listen();
const base = `http://127.0.0.1:${app.port}`;
const call = async (method, p, body) => {
  const r = await fetch(base + p, { method, headers: { authorization: `Bearer ${app.token}`, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text();
  return t ? JSON.parse(t) : null;
};

after(async () => {
  await app.close();
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  fs.rmSync(home, { recursive: true, force: true });
});

test("FreeLLMAPI on another port (desktop app) is found, checked and usable", async () => {
  const dead = await freePort();
  // Saved with "localhost" and the wrong port, like an older setup.
  await app.saveSettings(applySettingsPatch(app.getSettings(), { connections: [{ id: "fla", preset: "freellmapi", baseUrl: `http://localhost:${dead}/v1`, apiKey: KEY }] }));
  assert.equal(app.getSettings().connections[0].baseUrl, `http://127.0.0.1:${dead}/v1`, "localhost becomes 127.0.0.1");

  const r = await call("POST", "/api/models/check");
  assert.deepEqual(r.repaired.map((x) => x.to), [`http://127.0.0.1:${flaPort}/v1`]);
  assert.equal(app.getSettings().connections[0].baseUrl, `http://127.0.0.1:${flaPort}/v1`);
  const flaModels = r.models.filter((m) => m.connectionId === "fla");
  assert.deepEqual(flaModels.map((m) => [m.model, m.status]), [["auto", "ok"], ["auto:fast", "ok"], ["auto:smart", "ok"]]);

  const chat = await fetch(base + "/api/chat", { method: "POST", headers: { authorization: `Bearer ${app.token}`, "content-type": "application/json" }, body: JSON.stringify({ content: "hi there", model: "api:fla/auto" }) });
  const done = (await chat.text()).split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.type === "done");
  assert.equal(done.message.content, "Hello from FreeLLMAPI");
  assert.equal(fla.chats.at(-1).model, "auto");
});

test("FreeLLMAPI problems say what to fix; Show all models lists only what it can serve", async () => {
  fla.providers = false;
  let m = (await call("POST", "/api/models/check")).models.find((x) => x.id === "api:fla/auto");
  assert.equal(m.status, "unavailable");
  assert.match(m.reason, /No provider keys added yet/);
  fla.providers = true;

  const c = app.getSettings().connections[0];
  await app.saveSettings(applySettingsPatch(app.getSettings(), { connections: [{ ...c, apiKey: "freellmapi-wrong" }] }));
  m = (await call("POST", "/api/models/check")).models.find((x) => x.id === "api:fla/auto");
  assert.match(m.reason, /Wrong key: copy the unified key/);

  await app.saveSettings(applySettingsPatch(app.getSettings(), { connections: [{ ...c, apiKey: KEY, listAll: true }] }));
  const all = (await call("GET", "/api/models?refresh=1")).models.filter((x) => x.connectionId === "fla").map((x) => x.model);
  assert.ok(all.includes("llama-3.3-70b-versatile"));
  assert.ok(all.includes("fusion"));
  assert.ok(!all.includes("mistral-large-latest"), "models FreeLLMAPI has no key for are left out");
});

test("a busy FreeLLMAPI pool isn't mistaken for 'no credit', and chat errors explain the fix", async () => {
  const c = app.getSettings().connections[0];
  await app.saveSettings(applySettingsPatch(app.getSettings(), { connections: [{ ...c, apiKey: KEY, listAll: false }] }));
  const chatOnce = async () => {
    const r = await fetch(base + "/api/chat", { method: "POST", headers: { authorization: `Bearer ${app.token}`, "content-type": "application/json" }, body: JSON.stringify({ content: "hello", model: "api:fla/auto" }) });
    return (await r.text()).split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.type === "done").message;
  };

  fla.mode = "ratelimited";
  const m = (await call("POST", "/api/models/check")).models.find((x) => x.id === "api:fla/auto");
  assert.equal(m.status, "ok", "an 'all models rate-limited … credits' answer is a passing state, not a missing account");
  let msg = await chatOnce();
  assert.match(msg.errorHint, /All of FreeLLMAPI's free models are busy or rate-limited right now\. Try again in about 2 min/);
  assert.match(msg.error, /Attempt trail/, "the full error is still kept for Details");

  fla.mode = "badkeys";
  msg = await chatOnce();
  assert.match(msg.errorHint, /provider keys inside FreeLLMAPI were rejected/);

  fla.mode = "ok";
  msg = await chatOnce();
  assert.equal(msg.content, "Hello from FreeLLMAPI");
  assert.equal(fla.chats.at(-1).max_tokens, undefined, "no 16000-token request by default: the provider's own limit applies");
});
