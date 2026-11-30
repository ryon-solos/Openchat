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

  async search(query) {
    const q = String(query || "").toLowerCase();
    const items = await this.list();
    return q ? items.filter((m) => m.text.toLowerCase().includes(q)) : items;
  }
}
