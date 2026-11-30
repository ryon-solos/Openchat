// Anthropic Messages API over raw HTTP. OpenChat ships with zero npm
// dependencies (so an agent can install it with a plain `git clone`), which is
// why this uses fetch instead of @anthropic-ai/sdk.
import { parseSSE } from "../sse.js";

const API_VERSION = "2023-06-01";
// Models that take adaptive thinking (and reject sampling parameters).
const MODERN = /^claude-(opus|sonnet|haiku|fable|mythos)-(4-[6-9]|5)/;
// Models for which Anthropic recommends opting into server-side refusal fallbacks.
const FALLBACK_MODELS = /^claude-(fable-5-[12]|opus-5-5|opus-5$|sonnet-5-5)/;

function toAnthropicMessages(messages) {
  const out = [];
  for (const m of messages) {
    const role = m.role === "assistant" ? "assistant" : "user";
    const images = role === "user" ? (m.attachments || []).filter((a) => a.kind === "image" && a.dataUrl) : [];
    const blocks = images.map((a) => {
      const [, mediaType, data] = /^data:([^;]+);base64,(.*)$/s.exec(a.dataUrl) || [];
      return { type: "image", source: { type: "base64", media_type: mediaType, data } };
    });
    blocks.push({ type: "text", text: m.content || " " });
    out.push({ role, content: blocks });
  }
  // The first message must come from the user.
  while (out.length && out[0].role !== "user") out.shift();
  return out;
}

export async function* streamAnthropic({ connection, model, system, messages, temperature, maxTokens, signal, showReasoning, webSearch }) {
  const body = {
    model,
    max_tokens: maxTokens || 16000,
    messages: toAnthropicMessages(messages),
    stream: true,
  };
  if (system) body.system = system;
  if (webSearch) body.tools = [{ type: "web_search_20250305", name: "web_search", max_uses: 5 }];
  const headers = {
    "content-type": "application/json",
    accept: "text/event-stream",
    "x-api-key": connection.apiKey,
    "anthropic-version": API_VERSION,
  };
  if (MODERN.test(model)) {
    if (showReasoning) body.thinking = { type: "adaptive", display: "summarized" };
  } else if (typeof temperature === "number") {
    body.temperature = temperature;
  }
  if (FALLBACK_MODELS.test(model)) {
    headers["anthropic-beta"] = "server-side-fallback-2026-07-01";
    body.fallbacks = "default";
  }

  const res = await fetch(`${connection.baseUrl}/v1/messages`, { method: "POST", headers, body: JSON.stringify(body), signal });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    let msg = text;
    try {
      msg = JSON.parse(text).error?.message || text;
    } catch {}
    throw Object.assign(new Error(`Anthropic error ${res.status}: ${msg.slice(0, 500)}`), { status: res.status });
  }
  let usage = {};
  const sources = new Map();
  for await (const evt of parseSSE(res.body, signal)) {
    let data;
    try {
      data = JSON.parse(evt.data);
    } catch {
      continue;
    }
    switch (data.type) {
      case "message_start":
        usage.input = data.message?.usage?.input_tokens;
        break;
      case "content_block_delta":
        if (data.delta?.type === "text_delta") yield { type: "text", text: data.delta.text };
        else if (data.delta?.type === "citations_delta" && data.delta.citation?.url) sources.set(data.delta.citation.url, data.delta.citation.title || data.delta.citation.url);
        else if (data.delta?.type === "thinking_delta" && data.delta.thinking) yield { type: "reasoning", text: data.delta.thinking };
        break;
      case "message_delta":
        if (data.usage?.output_tokens) usage.output = data.usage.output_tokens;
        if (data.delta?.stop_reason === "refusal") {
          const why = data.delta?.stop_details?.explanation;
          yield { type: "notice", text: `Claude declined to continue this response${why ? `: ${why}` : "."}` };
        } else if (data.delta?.stop_reason === "max_tokens") {
          yield { type: "notice", text: "The response hit the max-tokens limit (Settings → Models)." };
        }
        break;
      case "error":
        throw new Error(data.error?.message || "Anthropic stream error");
    }
  }
  if (sources.size) yield { type: "sources", sources: [...sources].slice(0, 8).map(([url, title]) => ({ url, title })) };
  yield { type: "usage", usage };
}

export async function listAnthropicModels(connection) {
  const res = await fetch(`${connection.baseUrl}/v1/models?limit=100`, {
    headers: { "x-api-key": connection.apiKey, "anthropic-version": API_VERSION },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`Anthropic /v1/models returned ${res.status}`);
  const data = await res.json();
  return (data.data || []).map((m) => m.id);
}
