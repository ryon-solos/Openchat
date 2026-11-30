// OpenAI-compatible Chat Completions (OpenAI, OpenRouter, NVIDIA NIM, DeepSeek,
// Kimi, Z.ai, Groq, Mistral, xAI, FreeLLMAPI, TokenRouter, local servers, ...).
import { parseSSE } from "../sse.js";

function toOpenAIMessages(system, messages) {
  const out = [];
  if (system) out.push({ role: "system", content: system });
  for (const m of messages) {
    const images = (m.attachments || []).filter((a) => a.kind === "image" && a.dataUrl);
    if (m.role === "user" && images.length) {
      out.push({
        role: "user",
        content: [{ type: "text", text: m.content }, ...images.map((a) => ({ type: "image_url", image_url: { url: a.dataUrl } }))],
      });
    } else {
      out.push({ role: m.role === "assistant" ? "assistant" : "user", content: m.content });
    }
  }
  return out;
}

export async function* streamOpenAI({ connection, model, system, messages, temperature, maxTokens, signal, webSearch }) {
  const body = {
    model,
    messages: toOpenAIMessages(system, messages),
    stream: true,
  };
  // OpenAI's own API wants max_completion_tokens (reasoning models reject max_tokens);
  // most compatible servers only understand max_tokens.
  if (maxTokens) body[connection.preset === "openai" ? "max_completion_tokens" : "max_tokens"] = maxTokens;
  if (typeof temperature === "number") body.temperature = temperature;
  if (webSearch) body.plugins = [{ id: "web" }]; // OpenRouter's web search
  if (connection.preset === "openai" || connection.preset === "openrouter") body.stream_options = { include_usage: true };

  const headers = { "content-type": "application/json", accept: "text/event-stream" };
  if (connection.apiKey) headers.authorization = `Bearer ${connection.apiKey}`;
  if (connection.preset === "openrouter") {
    headers["x-title"] = "OpenChat";
  }
  let res;
  try {
    res = await fetch(`${connection.baseUrl}/chat/completions`, { method: "POST", headers, body: JSON.stringify(body), signal });
  } catch (err) {
    if (signal?.aborted) throw err;
    throw new Error(`${connection.name} isn't reachable at ${connection.baseUrl}${/127\.0\.0\.1|localhost/.test(connection.baseUrl) ? ". Is it running on this computer?" : ` (${err.cause?.code || err.message}).`}`);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    let msg = text;
    try {
      msg = JSON.parse(text).error?.message || text;
    } catch {}
    throw Object.assign(new Error(`${connection.name} error ${res.status}: ${msg.slice(0, 500)}`), { status: res.status });
  }
  const sources = new Map();
  for await (const evt of parseSSE(res.body, signal)) {
    if (evt.data === "[DONE]") break;
    let data;
    try {
      data = JSON.parse(evt.data);
    } catch {
      continue;
    }
    if (data.error) throw new Error(data.error.message || JSON.stringify(data.error));
    const choice = data.choices?.[0];
    const delta = choice?.delta || {};
    const reasoning = delta.reasoning_content ?? delta.reasoning;
    if (typeof reasoning === "string" && reasoning) yield { type: "reasoning", text: reasoning };
    if (typeof delta.content === "string" && delta.content) yield { type: "text", text: delta.content };
    for (const a of delta.annotations || []) if (a.type === "url_citation" && a.url_citation?.url) sources.set(a.url_citation.url, a.url_citation.title || a.url_citation.url);
    if (data.usage) yield { type: "usage", usage: { input: data.usage.prompt_tokens, output: data.usage.completion_tokens } };
    if (choice?.finish_reason === "content_filter") yield { type: "notice", text: "The provider stopped this response with its content filter." };
  }
  if (sources.size) yield { type: "sources", sources: [...sources].slice(0, 8).map(([url, title]) => ({ url, title })) };
}

export async function listOpenAIModels(connection) {
  const headers = { accept: "application/json" };
  if (connection.apiKey) headers.authorization = `Bearer ${connection.apiKey}`;
  const res = await fetch(`${connection.baseUrl}/models`, { headers, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`${connection.name} /models returned ${res.status}`);
  const data = await res.json();
  const list = Array.isArray(data) ? data : data.data || data.models || [];
  return list
    .map((m) => (typeof m === "string" ? m : m.id || m.name))
    .filter(Boolean)
    .map((id) => id.replace(/^models\//, ""))
    .sort();
}
