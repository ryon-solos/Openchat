// Google AI Studio (Gemini) over its native REST API: the built-in default chat
// provider. Native rather than the OpenAI-compatible endpoint so "Search the
// web" can use Google Search grounding and cite its sources.
import { parseSSE } from "../sse.js";

const REST = () => process.env.OPENCHAT_GEMINI_REST || "https://generativelanguage.googleapis.com/v1beta";

function toContents(messages) {
  const out = [];
  for (const m of messages) {
    const role = m.role === "assistant" ? "model" : "user";
    const parts = [];
    if (role === "user") {
      for (const a of m.attachments || []) {
        const [, mimeType, data] = /^data:([^;]+);base64,(.*)$/s.exec(a.dataUrl || "") || [];
        if (a.kind === "image" && data) parts.push({ inlineData: { mimeType, data } });
      }
    }
    parts.push({ text: m.content || " " });
    const last = out[out.length - 1];
    if (last?.role === role) last.parts.push(...parts);
    else out.push({ role, parts });
  }
  while (out.length && out[0].role !== "user") out.shift();
  return out;
}

export async function* streamGemini({ apiKey, model, system, messages, temperature, maxTokens, signal, webSearch, showReasoning }) {
  if (!apiKey) throw Object.assign(new Error("Add your Google AI Studio key in Settings → Models (it's free) to start chatting."), { status: 400 });
  const body = { contents: toContents(messages), generationConfig: {} };
  if (system) body.systemInstruction = { parts: [{ text: system }] };
  if (maxTokens) body.generationConfig.maxOutputTokens = maxTokens;
  if (typeof temperature === "number") body.generationConfig.temperature = temperature;
  if (showReasoning) body.generationConfig.thinkingConfig = { includeThoughts: true };
  if (webSearch) body.tools = [{ google_search: {} }];
  const res = await fetch(`${REST()}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    let msg = text;
    try {
      msg = JSON.parse(text).error?.message || text;
    } catch {}
    if (res.status === 400 && /API key/i.test(msg)) msg = "Google rejected the key. Check it in Settings → Models.";
    if (res.status === 404) msg = `The Gemini model "${model}" doesn't exist (any more). Pick another one in the model menu.`;
    throw Object.assign(new Error(`Gemini error ${res.status}: ${msg.slice(0, 500)}`), { status: res.status });
  }
  const sources = new Map();
  let usage = {};
  for await (const evt of parseSSE(res.body, signal)) {
    let data;
    try {
      data = JSON.parse(evt.data);
    } catch {
      continue;
    }
    if (data.error) throw new Error(data.error.message || "Gemini stream error");
    const cand = data.candidates?.[0];
    for (const part of cand?.content?.parts || []) {
      if (typeof part.text !== "string" || !part.text) continue;
      yield { type: part.thought ? "reasoning" : "text", text: part.text };
    }
    for (const ch of cand?.groundingMetadata?.groundingChunks || []) if (ch.web?.uri) sources.set(ch.web.uri, ch.web.title || ch.web.uri);
    if (data.usageMetadata) usage = { input: data.usageMetadata.promptTokenCount, output: data.usageMetadata.candidatesTokenCount };
    if (cand?.finishReason === "SAFETY" || cand?.finishReason === "PROHIBITED_CONTENT") yield { type: "notice", text: "Gemini stopped this response for safety reasons." };
    if (cand?.finishReason === "MAX_TOKENS") yield { type: "notice", text: "The response hit the max-tokens limit (Settings → Models)." };
  }
  if (sources.size) yield { type: "sources", sources: [...sources].slice(0, 8).map(([url, title]) => ({ url, title })) };
  yield { type: "usage", usage };
}

// Text models available to a key, best first. Only used to offer extra
// choices in the model menu; the built-in list works without it.
let cache = { key: "", at: 0, models: [] };
export async function listGeminiModels(apiKey) {
  if (!apiKey) return [];
  if (cache.key === apiKey && Date.now() - cache.at < 3600_000) return cache.models;
  const res = await fetch(`${REST()}/models?pageSize=1000`, { headers: { "x-goog-api-key": apiKey }, signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`Gemini model list failed (${res.status})`);
  const data = await res.json();
  const models = (data.models || [])
    .filter((m) => (m.supportedGenerationMethods || []).includes("generateContent"))
    .map((m) => ({ id: m.name.replace(/^models\//, ""), name: m.displayName || m.name }))
    .filter((m) => /^gemini/.test(m.id) && !/embed|tts|image|live|audio|robotics|computer-use|aqa/.test(m.id));
  cache = { key: apiKey, at: Date.now(), models };
  return models;
}
