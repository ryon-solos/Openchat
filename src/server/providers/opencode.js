// Chat through OpenCode: OpenCode already holds the user's provider credentials
// (Anthropic, OpenAI, OpenRouter, GitHub Copilot, local models, ...), so OpenChat
// can use any model configured there without a separate API key.
//
// Each OpenChat conversation maps to one OpenCode session that lives in a
// separate folder (~/.openchat/chat-workspace) so it never clutters the user's
// code projects. The session is created with every tool denied: chat must not
// touch files. Coding work goes through tasks.js instead.
import { summarizeParts } from "../agents/opencode.js";
import { transcript } from "../prompt.js";

export const CHAT_AGENT_NAME = "openchat";

export const CHAT_AGENT_CONFIG = {
  description: "OpenChat conversation agent (no tools). Used by the OpenChat app for plain chat.",
  mode: "primary",
  hidden: true,
  prompt:
    "You are OpenChat, a helpful general-purpose assistant. You are in a plain chat: you have no tools and must not try to read or modify files. Follow the system instructions that accompany each message.",
  permission: "deny",
};

const DENY_ALL = [{ permission: "*", pattern: "*", action: "deny" }];

let agentCache = { at: 0, names: [] };

async function chatAgentAvailable(adapter, directory) {
  if (Date.now() - agentCache.at < 60000) return agentCache.names.includes(CHAT_AGENT_NAME);
  try {
    const list = await adapter.agents(directory);
    agentCache = { at: Date.now(), names: (list || []).map((a) => a.name) };
  } catch {
    agentCache = { at: Date.now(), names: [] };
  }
  return agentCache.names.includes(CHAT_AGENT_NAME);
}

export function resetAgentCache() {
  agentCache = { at: 0, names: [] };
}

function sameIds(a = [], b = []) {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

export async function chatViaOpenCode({ adapter, settings, conv, system, messages, providerID, modelID, assistantId, signal, onEvent }) {
  const cfg = settings.agents.opencode;
  const directory = cfg.chatDirectory;
  const latest = messages[messages.length - 1];
  const history = messages.slice(0, -1);
  const historyIds = history.map((m) => m.id);

  let state = conv.opencodeChat;
  let reuse = !!(state?.sessionId && sameIds(state.syncedIds, historyIds));
  if (reuse) {
    try {
      await adapter.getSession(state.sessionId, directory);
    } catch {
      reuse = false;
    }
  }
  if (!reuse) {
    const session = await adapter.createSession({
      directory,
      // Leave the title unset on a brand-new chat so OpenCode auto-titles it
      // with its small model; chat.js borrows that title.
      title: conv.title && conv.title !== "New chat" ? `OpenChat · ${conv.title}` : undefined,
      permission: DENY_ALL,
      metadata: { openchat: { conversationId: conv.id, kind: "chat" } },
    });
    state = { sessionId: session.id, syncedIds: [] };
  }
  const sessionId = state.sessionId;

  let text = latest.content;
  if (!reuse && history.length) {
    text =
      "<conversation_history>\n" +
      transcript(history) +
      "\n</conversation_history>\n\nThe conversation above happened earlier. Continue it. The user's new message:\n\n" +
      latest.content;
  }
  const parts = [{ type: "text", text }];
  for (const a of latest.attachments || []) {
    if (a.kind === "image" && a.dataUrl) parts.push({ type: "file", mime: a.mime || "image/png", filename: a.name || "image", url: a.dataUrl });
  }

  // Stream deltas from the event bus while the blocking prompt call runs.
  const assistantMsgIds = new Set();
  const seen = new Map(); // partId -> { kind, text }
  const listener = (e) => {
    if (e.sessionId !== sessionId) return;
    if (e.type === "message" && e.info?.role === "assistant") assistantMsgIds.add(e.info.id);
    else if (e.type === "part" && e.part && assistantMsgIds.has(e.part.messageID)) {
      const kind = e.part.type === "reasoning" ? "reasoning" : e.part.type === "text" ? "text" : null;
      if (!kind || e.part.synthetic) return;
      const prev = seen.get(e.part.id)?.text || "";
      const next = e.part.text || "";
      seen.set(e.part.id, { kind, text: next });
      if (next.startsWith(prev) && next.length > prev.length) onEvent({ type: kind, text: next.slice(prev.length) });
    } else if (e.type === "delta" && assistantMsgIds.has(e.messageId) && (e.field === "text" || !e.field)) {
      const entry = seen.get(e.partId) || { kind: "text", text: "" };
      entry.text += e.delta || "";
      seen.set(e.partId, entry);
      onEvent({ type: entry.kind, text: e.delta || "" });
    }
  };
  adapter.on("agent-event", listener);
  const onAbort = () => adapter.abort(sessionId, directory).catch(() => {});
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    const useAgent = cfg.useChatAgent && (await chatAgentAvailable(adapter, directory));
    const body = {
      parts,
      model: { providerID, modelID },
      system,
      tools: { "*": false },
    };
    if (useAgent) body.agent = CHAT_AGENT_NAME;
    const res = await adapter.prompt(sessionId, body, { directory, signal });
    const info = res?.info || {};
    if (info.error) {
      const msg = info.error.data?.message || info.error.message || info.error.name || "OpenCode returned an error";
      throw Object.assign(new Error(`OpenCode: ${msg}`), { status: 502 });
    }
    const summary = summarizeParts(res?.parts || []);
    // If the event stream missed anything, make sure the client has the full text.
    const streamed = [...seen.values()].filter((x) => x.kind === "text").map((x) => x.text).join("");
    if (!streamed && summary.text) onEvent({ type: "text", text: summary.text });
    conv.opencodeChat = { sessionId, syncedIds: [...historyIds, latest.id, assistantId] };
    return {
      text: summary.text,
      reasoning: summary.reasoning,
      usage: { input: info.tokens?.input, output: info.tokens?.output, cost: info.cost },
      usedAgent: useAgent,
    };
  } finally {
    adapter.off("agent-event", listener);
    signal?.removeEventListener("abort", onAbort);
  }
}
