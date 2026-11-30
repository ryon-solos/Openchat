// File-backed JSON storage under ~/.openchat (or $OPENCHAT_HOME).
// Every write goes through a temp file + rename so a crash never leaves half a file.
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { dataDir } from "./paths.js";

export function newId(prefix) {
  return `${prefix}_${Date.now().toString(36)}${crypto.randomBytes(5).toString("hex")}`;
}

async function writeJson(file, value, mode = 0o600) {
  await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(value, null, 2), { mode });
  await fsp.rename(tmp, file);
}

async function readJson(file, fallback) {
  try {
    return JSON.parse(await fsp.readFile(file, "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") return fallback;
    // A corrupt file should not take the whole app down: keep a copy, start fresh.
    if (err instanceof SyntaxError) {
      await fsp.rename(file, `${file}.corrupt-${Date.now()}`).catch(() => {});
      return fallback;
    }
    throw err;
  }
}

export class Store {
  constructor(dir = dataDir()) {
    this.dir = dir;
    this.convDir = path.join(dir, "conversations");
    this.queue = Promise.resolve();
    this.cache = new Map();
  }

  async init() {
    await fsp.mkdir(this.convDir, { recursive: true, mode: 0o700 });
    await fsp.mkdir(path.join(this.dir, "chat-workspace"), { recursive: true, mode: 0o700 });
    return this;
  }

  // Serialise writes so two requests can't interleave read-modify-write on the same file.
  #lock(fn) {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  file(name) {
    return path.join(this.dir, name);
  }

  async getDoc(name, fallback) {
    if (this.cache.has(name)) return structuredClone(this.cache.get(name));
    const value = await readJson(this.file(name), fallback);
    this.cache.set(name, value);
    return structuredClone(value);
  }

  setDoc(name, value) {
    return this.#lock(async () => {
      await writeJson(this.file(name), value);
      this.cache.set(name, structuredClone(value));
      return value;
    });
  }

  updateDoc(name, fallback, fn) {
    return this.#lock(async () => {
      const current = this.cache.has(name) ? structuredClone(this.cache.get(name)) : await readJson(this.file(name), fallback);
      const next = (await fn(current)) ?? current;
      await writeJson(this.file(name), next);
      this.cache.set(name, structuredClone(next));
      return next;
    });
  }

  // ---- conversations: one file each, plus an index for the sidebar ----
  convFile(id) {
    if (!/^[a-z]+_[a-z0-9]+$/i.test(id)) throw Object.assign(new Error("bad conversation id"), { status: 400 });
    return path.join(this.convDir, `${id}.json`);
  }

  async listConversations() {
    const index = await this.getDoc("conversations.json", { items: [] });
    return index.items.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  async getConversation(id) {
    return readJson(this.convFile(id), null);
  }

  saveConversation(conv) {
    return this.#lock(async () => {
      conv.updatedAt = conv.updatedAt || Date.now();
      await writeJson(this.convFile(conv.id), conv);
      const index = this.cache.get("conversations.json") || (await readJson(this.file("conversations.json"), { items: [] }));
      const summary = {
        id: conv.id,
        title: conv.title,
        createdAt: conv.createdAt,
        updatedAt: conv.updatedAt,
        pinned: !!conv.pinned,
        archived: !!conv.archived,
        source: conv.source || "user",
        projectId: conv.projectId || undefined,
        messageCount: conv.messages.length,
        summary: conv.summary || undefined,
      };
      const items = index.items.filter((c) => c.id !== conv.id);
      items.push(summary);
      const next = { items };
      await writeJson(this.file("conversations.json"), next);
      this.cache.set("conversations.json", next);
      return conv;
    });
  }

  deleteConversation(id) {
    return this.#lock(async () => {
      await fsp.rm(this.convFile(id), { force: true });
      const index = this.cache.get("conversations.json") || (await readJson(this.file("conversations.json"), { items: [] }));
      const next = { items: index.items.filter((c) => c.id !== id) };
      await writeJson(this.file("conversations.json"), next);
      this.cache.set("conversations.json", next);
    });
  }

  async deleteAllConversations() {
    const items = await this.listConversations();
    for (const c of items) await this.deleteConversation(c.id);
    return items.length;
  }
}

export function readFileSyncSafe(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}
