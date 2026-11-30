// Saved memories (ChatGPT-style): short durable facts injected into the system prompt.
import { newId } from "./store.js";

const DOC = "memory.json";

export class MemoryService {
  constructor({ store, bus }) {
    this.store = store;
    this.bus = bus;
  }

  async list() {
    return (await this.store.getDoc(DOC, { items: [] })).items;
  }

  async add(text, source = "user") {
    text = String(text || "").trim().slice(0, 2000);
    if (!text) throw Object.assign(new Error("memory text is empty"), { status: 400 });
    let created;
    await this.store.updateDoc(DOC, { items: [] }, (doc) => {
      const dupe = doc.items.find((m) => m.text.toLowerCase() === text.toLowerCase());
      if (dupe) {
        created = dupe;
        return doc;
      }
      created = { id: newId("mem"), text, source, createdAt: Date.now() };
      doc.items.push(created);
      return doc;
    });
    this.bus.publish("memory.updated", { added: created });
    return created;
  }

  async update(id, text) {
    let found = null;
    await this.store.updateDoc(DOC, { items: [] }, (doc) => {
      found = doc.items.find((m) => m.id === id);
      if (found) {
        found.text = String(text).trim().slice(0, 2000);
        found.updatedAt = Date.now();
      }
      return doc;
    });
    if (!found) throw Object.assign(new Error(`No memory ${id}`), { status: 404 });
    this.bus.publish("memory.updated", {});
    return found;
  }

  async remove(id) {
    let removed = false;
    await this.store.updateDoc(DOC, { items: [] }, (doc) => {
      const before = doc.items.length;
      doc.items = doc.items.filter((m) => m.id !== id);
      removed = doc.items.length !== before;
      return doc;
    });
    this.bus.publish("memory.updated", {});
    return removed;
  }

  async clear() {
    await this.store.setDoc(DOC, { items: [] });
    this.bus.publish("memory.updated", {});
  }

  // Adds many memories at once (import). Duplicates are skipped.
  async importMany(texts, source = "import") {
    const before = new Set((await this.list()).map((m) => m.text.toLowerCase()));
    let added = 0;
    let skipped = 0;
    await this.store.updateDoc(DOC, { items: [] }, (doc) => {
      for (const raw of texts) {
        const text = String(raw || "").trim().slice(0, 2000);
        if (!text || before.has(text.toLowerCase())) {
          skipped++;
          continue;
        }
        before.add(text.toLowerCase());
        doc.items.push({ id: newId("mem"), text, source, createdAt: Date.now() });
        added++;
      }
      return doc;
    });
    this.bus.publish("memory.updated", {});
    return { added, skipped };
  }

  async search(query) {
    const q = String(query || "").toLowerCase();
    const items = await this.list();
    return q ? items.filter((m) => m.text.toLowerCase().includes(q)) : items;
  }
}

// Turns pasted text or an exported file into a list of memories. Accepts:
// - JSON: ["...", ...], [{text|content|memory|value}], {memories|items|memory: [...]}
// - an OpenChat export (uses its "memory" list)
// - plain text: one memory per line or bullet (ChatGPT's "Manage memories"
//   list, Claude's memory summary, a notes file). Headings are skipped.
export function parseMemoryImport(input) {
  const raw = String(input ?? "").trim();
  if (!raw) return [];
  const pick = (v) => (typeof v === "string" ? v : v && typeof v === "object" ? v.text || v.content || v.memory || v.value || "" : "");
  if (/^[[{]/.test(raw)) {
    try {
      const data = JSON.parse(raw);
      const list = Array.isArray(data) ? data : data.memories || data.memory || data.items || data.saved_memories || [];
      if (Array.isArray(list)) return dedupe(list.map(pick).map((t) => String(t).trim()).filter((t) => t.length > 2));
    } catch {}
  }
  const out = [];
  let para = [];
  const flush = () => {
    if (para.length) out.push(para.join(" "));
    para = [];
  };
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) {
      flush();
      continue;
    }
    if (/^#{1,6}\s/.test(t) || /^(memories|saved memories|memory|here('| i)s what i (know|remember).*)[:：]?$/i.test(t)) {
      flush();
      continue;
    }
    const bullet = /^(?:[-*•‣◦·]|\d+[.)]|\[[ x]\])\s+(.*)$/i.exec(t);
    if (bullet) {
      flush();
      out.push(bullet[1]);
    } else para.push(t);
  }
  flush();
  // Long prose paragraphs become one memory per sentence.
  const items = out.flatMap((t) => (t.length > 400 ? t.split(/(?<=[.!?])\s+(?=[A-Z])/) : [t]));
  return dedupe(items.map((t) => t.replace(/\s+/g, " ").trim()).filter((t) => t.length > 2));
}

function dedupe(list) {
  const seen = new Set();
  return list.filter((t) => {
    const k = t.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  }).slice(0, 500);
}
