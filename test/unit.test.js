import { test } from "node:test";
import assert from "node:assert/strict";
import { renderMarkdown, visibleText } from "../public/js/markdown.js";
import { extractActions, buildSystemPrompt } from "../src/server/prompt.js";
import { defaultSettings, applySettingsPatch, publicSettings } from "../src/server/settings.js";
import { hostAllowed, originAllowed } from "../src/server/auth.js";
import { parseSelection } from "../src/server/providers/index.js";
import { parseSSE } from "../src/server/sse.js";

test("markdown escapes HTML and refuses javascript: links", () => {
  const out = renderMarkdown('<img src=x onerror=alert(1)> [x](javascript:alert(1)) **b** `<i>`');
  assert.ok(!out.includes("<img"));
  assert.ok(!out.includes('href="javascript'));
  assert.ok(out.includes("<strong>b</strong>"));
  assert.ok(out.includes("<code>&lt;i&gt;</code>"));
});

test("markdown renders code, lists, tables and hides action blocks", () => {
  const md = "# T\n\n- a\n  - b\n1. one\n\n| x | y |\n|---|---|\n| 1 | 2 |\n\n```js\nconst a = '<b>';\n```\n\n```openchat-action\n{\"type\":\"x\"}\n```";
  const out = renderMarkdown(md);
  assert.match(out, /<h1>T<\/h1>/);
  assert.match(out, /<ul><li>a<ul><li>b<\/li><\/ul><\/li><\/ul>/);
  assert.match(out, /<table>/);
  assert.match(out, /const a = &#39;&lt;b&gt;&#39;;/);
  assert.ok(!out.includes("openchat-action"));
  assert.match(renderMarkdown("hi\n```openchat-action\n{\"ty", { streaming: true }), /preparing action/);
  assert.equal(visibleText("hello\n```openchat-action\n{}\n```"), "hello");
});

test("action blocks are extracted and stripped", () => {
  const r = extractActions('Doing it.\n```openchat-action\n{"type":"save_memory","text":"x"}\n```\nDone.\n```openchat-action\nnot json\n```');
  assert.equal(r.text, "Doing it.\n\nDone.");
  assert.equal(r.actions.length, 1);
  assert.equal(r.errors.length, 1);
});

test("system prompt reflects personalization and OpenCode state", () => {
  const s = defaultSettings();
  s.profile.nickname = "Ana";
  s.personalization.emoji = "less";
  s.personalization.language = "Spanish";
  const p = buildSystemPrompt({ settings: s, memories: [{ id: "mem_1", text: "likes Rust" }], opencode: { connected: true, baseUrl: "http://x", directory: "/proj" }, tasks: [] });
  assert.match(p, /Call the user "Ana"/);
  assert.match(p, /Do not use emoji/);
  assert.match(p, /Always reply in Spanish/);
  assert.match(p, /\[mem_1\] likes Rust/);
  assert.match(p, /Default project folder for coding tasks: \/proj/);
  const off = buildSystemPrompt({ settings: { ...s, personalization: { ...s.personalization, enabled: false } }, memories: [], opencode: { connected: false } });
  assert.doesNotMatch(off, /Ana/);
  assert.match(off, /NOT reachable/);
  const temp = buildSystemPrompt({ settings: s, memories: [], opencode: {}, temporary: true });
  assert.doesNotMatch(temp, /save_memory/);
});

test("settings patch ignores unknown keys and keeps masked secrets", () => {
  const cur = applySettingsPatch(defaultSettings(), { agents: { opencode: { password: "hunter2" } }, bogus: 1, general: { sendOnEnter: "yes" } });
  assert.equal(cur.bogus, undefined);
  assert.equal(cur.general.sendOnEnter, true, "wrong type is ignored");
  const pub = publicSettings(cur);
  assert.equal(pub.agents.opencode.password, "••••ter2");
  const next = applySettingsPatch(cur, { agents: { opencode: { password: pub.agents.opencode.password, baseUrl: "http://127.0.0.1:5000" } } });
  assert.equal(next.agents.opencode.password, "hunter2");
  assert.equal(next.agents.opencode.baseUrl, "http://127.0.0.1:5000");
});

test("host and origin checks", () => {
  assert.ok(hostAllowed("127.0.0.1:4317", 4317));
  assert.ok(hostAllowed("localhost:4317", 4317));
  assert.ok(!hostAllowed("evil.com:4317", 4317));
  assert.ok(!hostAllowed("127.0.0.1:9999", 4317));
  assert.ok(originAllowed("http://127.0.0.1:4317", 4317));
  assert.ok(!originAllowed("http://127.0.0.1:4318", 4317));
  assert.ok(!originAllowed("null", 4317));
});

test("model selection parsing", () => {
  assert.deepEqual(parseSelection("gemini/gemini-flash-latest"), { kind: "gemini", model: "gemini-flash-latest" });
  assert.equal(parseSelection("opencode:anthropic/claude-opus-5-5"), null, "chat no longer runs on OpenCode's models");
  assert.deepEqual(parseSelection("api:conn_1/openai/gpt-x"), { kind: "api", connectionId: "conn_1", model: "openai/gpt-x" });
  assert.equal(parseSelection("garbage"), null);
});

test("SSE parser handles split chunks and multi-line data", async () => {
  const chunks = ["data: {\"a\":", "1}\n\nevent: x\ndata: line1\ndata: line2\n\n: comment\n\ndata: last"];
  const body = new ReadableStream({
    start(c) {
      for (const ch of chunks) c.enqueue(new TextEncoder().encode(ch));
      c.close();
    },
  });
  const out = [];
  for await (const e of parseSSE(body)) out.push(e);
  assert.deepEqual(out.map((e) => e.data), ['{"a":1}', "line1\nline2", "last"]);
  assert.equal(out[1].event, "x");
});

test("availability: HTTP answers map to clear reasons", async () => {
  const { classify } = await import("../src/server/providers/availability.js");
  assert.deepEqual(classify(200), { ok: true });
  assert.equal(classify(429, "Quota exceeded for metric: generate_content_free_tier_requests, limit: 0").reason, "Not included in your free plan");
  assert.equal(classify(429, "Rate limit reached, slow down").transient, true);
  assert.equal(classify(429, "You exceeded your current quota, please check your plan and billing details. insufficient_quota").ok, false);
  assert.equal(classify(402, "").reason, "Needs credit (paid model)");
  assert.equal(classify(400, "Your credit balance is too low to access the Anthropic API").reason, "Needs credit (paid model)");
  assert.equal(classify(404, "").ok, false);
  assert.equal(classify(400, "max_tokens must be at least 32").ok, true, "parameter quirks don't hide a model");
  assert.equal(classify(503, "overloaded").transient, true);
});

test("routers: only a wrong key, no provider keys or an unknown model hide their models", async () => {
  const { classifyRouter } = await import("../src/server/providers/availability.js");
  assert.equal(classifyRouter(429, "All models rate-limited. Last error: Insufficient credits").ok, true);
  assert.equal(classifyRouter(502, "All 3 attempted provider key(s) failed authentication").ok, true);
  assert.equal(classifyRouter(413, "too large").ok, true);
  assert.equal(classifyRouter(401, "Invalid API key").ok, false);
  assert.match(classifyRouter(503, "Model 'auto' has no providers with an enabled key.").reason, /No provider keys/);
});
