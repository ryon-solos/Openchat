// OpenCode 2.x speaks a different HTTP API from 1.x: everything lives under
// /api, the server is a password-protected background service that advertises
// itself in a registration file, and events and messages have new shapes.
// This module finds that service and translates its data into the 1.x shapes
// the rest of OpenChat already understands, so tasks, chat and the panel work
// with either version. Shapes follow the generated client in
// anomalyco/opencode packages/client (v2.4).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// The service writes { url, pid, version, password } here (mode 0600), on
// every OS: $XDG_STATE_HOME/opencode/service.json, else ~/.local/state/...
export function registrationFile() {
  return path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state"), "opencode", "service.json");
}

export function readRegistration(file = registrationFile()) {
  try {
    const info = JSON.parse(fs.readFileSync(file, "utf8"));
    if (typeof info?.url !== "string") return null;
    return { url: info.url.replace(/\/+$/, ""), password: typeof info.password === "string" ? info.password : "", version: info.version || null, pid: info.pid || null };
  } catch {
    return null;
  }
}

// ---------- shapes: 2.x -> 1.x ----------
export function v1Rules(permission) {
  if (!Array.isArray(permission)) return undefined;
  return permission.map((r) => ({ action: r.permission ?? r.action ?? "*", resource: r.pattern ?? r.resource ?? "*", effect: r.action === "allow" || r.action === "deny" || r.action === "ask" ? r.action : r.effect || "ask" }));
}

export function session(s) {
  if (!s) return s;
  return {
    id: s.id,
    title: s.title || "",
    directory: s.location?.directory || s.directory || "",
    parentID: s.parentID,
    time: { created: s.time?.created, updated: s.time?.updated },
    metadata: s.metadata,
  };
}

const errName = (e) => (e && /abort|interrupt|cancel/i.test(`${e.type} ${e.message}`) ? "MessageAbortedError" : e?.type || "Error");

function toolPart(c) {
  const st = c.state || {};
  const status = st.status === "streaming" ? "pending" : st.status === "error" ? "error" : st.status || "running";
  return { type: "tool", id: c.id, tool: c.name, state: { status, title: st.title || st.metadata?.title || "", error: st.error?.message || (typeof st.error === "string" ? st.error : undefined) } };
}

// /api/session/{id}/message -> [{ info: { role, time, error, cost }, parts }]
export function messages(list) {
  const out = [];
  for (const m of list || []) {
    if (m.type === "user") out.push({ info: { id: m.id, role: "user", time: m.time }, parts: [{ type: "text", text: m.text || "" }] });
    else if (m.type === "assistant") {
      const parts = (m.content || []).map((c) => (c.type === "text" ? { type: "text", text: c.text } : c.type === "reasoning" ? { type: "reasoning", text: c.text || "" } : c.type === "tool" ? toolPart(c) : null)).filter(Boolean);
      const error = m.error ? { name: errName(m.error), message: m.error.message, data: { message: m.error.message } } : undefined;
      // A turn that ended without an error counts as complete once it has a finish reason.
      const completed = m.time?.completed || (m.finish && m.finish !== "tool-calls" ? m.time?.streamed || m.time?.created : undefined);
      out.push({ info: { id: m.id, role: "assistant", time: { created: m.time?.created, completed }, error, cost: m.cost?.amount ?? (typeof m.cost === "number" ? m.cost : 0) }, parts });
    } else if (m.type === "synthetic" || m.type === "system") {
      out.push({ info: { id: m.id, role: "user", synthetic: true, time: m.time }, parts: [{ type: "text", text: m.text || "", synthetic: true }] });
    }
  }
  return out;
}

export function project(p) {
  return { id: p.id, worktree: p.canonical, name: p.name, vcs: p.vcs };
}

export function agent(a) {
  return { name: a.name || a.id, description: a.description, mode: a.mode, hidden: !!a.hidden };
}

// A form (OpenCode asking the user something) as a 1.x-style question.
export function formQuestion(form) {
  const fields = Array.isArray(form.fields) ? form.fields : [];
  return {
    id: form.id,
    sessionID: form.sessionID,
    form: true,
    title: form.title,
    questions: fields.map((f) => ({
      key: f.key,
      header: form.title,
      question: f.title || f.description || f.key,
      multiple: f.type === "array",
      options: (f.options || f.enum || f.items?.enum || f.items?.options || []).map((o) => (typeof o === "object" ? { label: String(o.label ?? o.value), description: o.description, value: o.value ?? o.label } : { label: String(o), value: o })),
      custom: true,
    })),
  };
}

export function formAnswer(question, answers) {
  const out = {};
  question.questions.forEach((q, i) => {
    const a = Array.isArray(answers?.[i]) ? answers[i] : answers?.[i] != null ? [answers[i]] : [];
    if (!a.length) return;
    out[q.key] = q.multiple ? a.map(String) : String(a[0]);
  });
  return out;
}

// ---------- events: 2.x bus -> the adapter's normalised vocabulary ----------
// Returns zero or more { type, sessionId, ... } objects (see opencode.js #dispatch).
export function createEventTranslator() {
  const toolNames = new Map(); // tool call id -> name
  const texts = new Map(); // `${messageId}:${ordinal}` -> text so far
  return function translate(e) {
    const d = e?.data || {};
    const sid = d.sessionID;
    const base = { directory: e.location?.directory, raw: e };
    switch (e?.type) {
      case "session.status":
        return [{ ...base, type: "status", sessionId: sid, status: d.status?.type === "idle" ? "idle" : d.status?.type === "retry" ? "retry" : "busy", detail: d.status }];
      case "session.execution.started":
        return [{ ...base, type: "status", sessionId: sid, status: "busy" }];
      case "session.idle":
      case "session.execution.succeeded":
      case "session.execution.interrupted":
        return [{ ...base, type: "idle", sessionId: sid }];
      case "session.execution.failed":
        return [
          { ...base, type: "error", sessionId: sid, error: { name: errName(d.error), message: d.error?.message, data: { message: d.error?.message } } },
          { ...base, type: "idle", sessionId: sid },
        ];
      case "session.retry.scheduled":
        return [{ ...base, type: "status", sessionId: sid, status: "retry", detail: { message: d.error?.message } }];
      case "session.tool.input.started":
        toolNames.set(d.id, d.name);
        return [{ ...base, type: "part", sessionId: sid, part: { type: "tool", id: d.id, messageID: d.assistantMessageID, tool: d.name, state: { status: "pending" } } }];
      case "session.tool.called":
        return [{ ...base, type: "part", sessionId: sid, part: { type: "tool", id: d.id, messageID: d.assistantMessageID, tool: toolNames.get(d.id) || "tool", state: { status: "running", title: summarizeInput(d.input) } } }];
      case "session.tool.success":
        return [{ ...base, type: "part", sessionId: sid, part: { type: "tool", id: d.id, messageID: d.assistantMessageID, tool: toolNames.get(d.id) || "tool", state: { status: "completed", title: d.metadata?.title || "" } } }];
      case "session.tool.failed":
        return [{ ...base, type: "part", sessionId: sid, part: { type: "tool", id: d.id, messageID: d.assistantMessageID, tool: toolNames.get(d.id) || "tool", state: { status: "error", error: d.error?.message } } }];
      case "session.text.delta": {
        const key = `${d.assistantMessageID}:${d.ordinal}`;
        const text = (texts.get(key) || "") + (d.delta || "");
        texts.set(key, text);
        if (texts.size > 200) texts.delete(texts.keys().next().value);
        return [{ ...base, type: "part", sessionId: sid, part: { type: "text", id: key, messageID: d.assistantMessageID, text } }];
      }
      case "session.text.ended":
        texts.delete(`${d.assistantMessageID}:${d.ordinal}`);
        return [{ ...base, type: "part", sessionId: sid, part: { type: "text", id: `${d.assistantMessageID}:${d.ordinal}`, messageID: d.assistantMessageID, text: d.text || "" } }];
      case "permission.asked":
        return [{ ...base, type: "permission", sessionId: sid, request: { id: d.id, sessionID: sid, permission: d.action, patterns: d.resources || [], metadata: d.metadata || {}, title: d.message } }];
      case "permission.replied":
        return [{ ...base, type: "permission.replied", sessionId: sid, requestId: d.requestID, reply: d.reply }];
      case "form.created":
        return d.form ? [{ ...base, type: "question", sessionId: d.form.sessionID, request: formQuestion(d.form) }] : [];
      case "session.created":
        return [{ ...base, type: "session.created", sessionId: d.sessionID ?? d.info?.id ?? d.session?.id, info: d.info || d.session }];
      case "session.renamed":
      case "session.metadata.updated":
      case "session.moved":
        return [{ ...base, type: "session.updated", sessionId: sid }];
      case "session.deleted":
        return [{ ...base, type: "session.deleted", sessionId: sid }];
      default:
        return [{ ...base, type: "other", name: e?.type }];
    }
  };
}

function summarizeInput(input) {
  if (!input || typeof input !== "object") return "";
  const v = input.command || input.filePath || input.path || input.pattern || input.url || input.description || "";
  return String(v).slice(0, 120);
}
