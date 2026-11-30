// Questions OpenCode asks the user through OpenChat (MCP tool openchat_ask_user).
// The MCP call long-polls until the user answers in the UI or the wait times out.
import { newId } from "./store.js";

export class QuestionService {
  constructor({ bus }) {
    this.bus = bus;
    this.items = new Map();
    this.waiters = new Map();
  }

  ask({ question, options = [], conversationId = null, from = "opencode", taskId = null }) {
    if (!question) throw Object.assign(new Error("question is required"), { status: 400 });
    const q = {
      id: newId("q"),
      question: String(question).slice(0, 4000),
      options: Array.isArray(options) ? options.map(String).slice(0, 10) : [],
      conversationId,
      taskId,
      from,
      status: "pending",
      answer: null,
      createdAt: Date.now(),
    };
    this.items.set(q.id, q);
    this.bus.publish("question.asked", q);
    return q;
  }

  get(id) {
    const q = this.items.get(id);
    if (!q) throw Object.assign(new Error(`No question ${id}`), { status: 404 });
    return q;
  }

  pending() {
    return [...this.items.values()].filter((q) => q.status === "pending");
  }

  answer(id, answer) {
    const q = this.get(id);
    if (q.status !== "pending") throw Object.assign(new Error("already answered"), { status: 409 });
    q.status = answer === null ? "dismissed" : "answered";
    q.answer = answer === null ? null : String(answer).slice(0, 8000);
    q.answeredAt = Date.now();
    this.bus.publish("question.answered", q);
    for (const fn of this.waiters.get(id) || []) fn(q);
    this.waiters.delete(id);
    return q;
  }

  wait(id, seconds) {
    const q = this.get(id);
    if (q.status !== "pending" || !seconds) return Promise.resolve(q);
    return new Promise((resolve) => {
      const done = (val) => {
        clearTimeout(timer);
        resolve(val);
      };
      const timer = setTimeout(() => {
        const list = (this.waiters.get(id) || []).filter((f) => f !== done);
        this.waiters.set(id, list);
        resolve(q);
      }, Math.min(seconds, 600) * 1000);
      if (!this.waiters.has(id)) this.waiters.set(id, []);
      this.waiters.get(id).push(done);
    });
  }
}
