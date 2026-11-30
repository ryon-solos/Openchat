// Projects (like ChatGPT Projects): a named home that groups chats and gives
// them shared instructions, reference files, an optional project folder for
// coding tasks, and an optional "project-only" memory that keeps the project's
// chats from seeing (or being seen by) the rest of your history.
//
// Metadata lives in projects.json; each file's text lives in
// projects/<projectId>/<fileId>.txt so the index stays small.
import fsp from "node:fs/promises";
import path from "node:path";
import { newId } from "./store.js";

const DOC = "projects.json";
export const MAX_FILE_CHARS = 400_000; // per file
export const MAX_FILES = 40;
const PROMPT_FILE_BUDGET = 60_000; // characters of file text put into a prompt
export const PROJECT_COLORS = ["accent", "blue", "green", "orange", "pink", "purple", "red", "yellow"];

const clean = (s, n) => String(s ?? "").trim().slice(0, n);

export class ProjectService {
  constructor({ store, bus }) {
    this.store = store;
    this.bus = bus;
    this.dir = path.join(store.dir, "projects");
  }

  async list() {
    const items = (await this.store.getDoc(DOC, { items: [] })).items;
    return items.sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  async get(id) {
    return (await this.list()).find((p) => p.id === id) || null;
  }

  async require(id) {
    const p = await this.get(id);
    if (!p) throw Object.assign(new Error("project not found"), { status: 404 });
    return p;
  }

  #fields(body, base = {}) {
    const out = { ...base };
    if (body.name !== undefined) out.name = clean(body.name, 80) || "Untitled project";
    if (body.emoji !== undefined) out.emoji = clean(body.emoji, 8);
    if (body.color !== undefined) out.color = PROJECT_COLORS.includes(body.color) ? body.color : "accent";
    if (body.description !== undefined) out.description = clean(body.description, 300);
    if (body.instructions !== undefined) out.instructions = clean(body.instructions, 8000);
    if (body.memoryMode !== undefined) out.memoryMode = body.memoryMode === "project" ? "project" : "default";
    if (body.directory !== undefined) out.directory = clean(body.directory, 1000);
    if (body.pinned !== undefined) out.pinned = !!body.pinned;
    return out;
  }

  async create(body = {}) {
    const now = Date.now();
    const project = this.#fields(
      { name: "New project", emoji: "", color: "accent", description: "", instructions: "", memoryMode: "default", directory: "", ...body },
      { id: newId("proj"), files: [], createdAt: now, updatedAt: now },
    );
    await this.store.updateDoc(DOC, { items: [] }, (doc) => {
      doc.items.push(project);
      return doc;
    });
    this.bus.publish("project.updated", project);
    return project;
  }

  async update(id, body = {}) {
    let updated = null;
    await this.store.updateDoc(DOC, { items: [] }, (doc) => {
      const i = doc.items.findIndex((p) => p.id === id);
      if (i < 0) return doc;
      updated = this.#fields(body, doc.items[i]);
      updated.updatedAt = Date.now();
      doc.items[i] = updated;
      return doc;
    });
    if (!updated) throw Object.assign(new Error("project not found"), { status: 404 });
    this.bus.publish("project.updated", updated);
    return updated;
  }

  async touch(id) {
    await this.store.updateDoc(DOC, { items: [] }, (doc) => {
      const p = doc.items.find((x) => x.id === id);
      if (p) p.updatedAt = Date.now();
      return doc;
    });
  }

  async remove(id) {
    let removed = false;
    await this.store.updateDoc(DOC, { items: [] }, (doc) => {
      const before = doc.items.length;
      doc.items = doc.items.filter((p) => p.id !== id);
      removed = before !== doc.items.length;
      return doc;
    });
    if (removed && /^proj_[a-z0-9]+$/i.test(id)) await fsp.rm(path.join(this.dir, id), { recursive: true, force: true });
    this.bus.publish("project.deleted", { id });
    return removed;
  }

  // ---- files ----
  #filePath(projectId, fileId) {
    if (!/^proj_[a-z0-9]+$/i.test(projectId) || !/^file_[a-z0-9]+$/i.test(fileId)) throw Object.assign(new Error("bad id"), { status: 400 });
    return path.join(this.dir, projectId, `${fileId}.txt`);
  }

  async addFile(projectId, { name, mime, text }) {
    const project = await this.require(projectId);
    if ((project.files || []).length >= MAX_FILES) throw Object.assign(new Error(`A project can hold up to ${MAX_FILES} files.`), { status: 400 });
    const body = String(text ?? "");
    if (!body.trim()) throw Object.assign(new Error("That file has no readable text."), { status: 400 });
    const meta = {
      id: newId("file"),
      name: clean(name, 200) || "file.txt",
      mime: clean(mime, 100) || "text/plain",
      chars: Math.min(body.length, MAX_FILE_CHARS),
      truncated: body.length > MAX_FILE_CHARS || undefined,
      addedAt: Date.now(),
    };
    const file = this.#filePath(projectId, meta.id);
    await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await fsp.writeFile(file, body.slice(0, MAX_FILE_CHARS), { mode: 0o600 });
    let updated;
    await this.store.updateDoc(DOC, { items: [] }, (doc) => {
      updated = doc.items.find((p) => p.id === projectId);
      if (updated) {
        (updated.files ||= []).push(meta);
        updated.updatedAt = Date.now();
      }
      return doc;
    });
    this.bus.publish("project.updated", updated);
    return meta;
  }

  async removeFile(projectId, fileId) {
    await fsp.rm(this.#filePath(projectId, fileId), { force: true });
    let updated;
    await this.store.updateDoc(DOC, { items: [] }, (doc) => {
      updated = doc.items.find((p) => p.id === projectId);
      if (updated) updated.files = (updated.files || []).filter((f) => f.id !== fileId);
      return doc;
    });
    if (updated) this.bus.publish("project.updated", updated);
    return { ok: true };
  }

  async readFile(projectId, fileId) {
    try {
      return await fsp.readFile(this.#filePath(projectId, fileId), "utf8");
    } catch {
      return "";
    }
  }

  // Text of the project's files for a prompt, within a character budget.
  async fileContext(project) {
    const out = [];
    let budget = PROMPT_FILE_BUDGET;
    for (const f of project.files || []) {
      if (budget <= 200) {
        out.push({ name: f.name, text: "", omitted: true });
        continue;
      }
      const text = await this.readFile(project.id, f.id);
      const piece = text.slice(0, budget);
      budget -= piece.length;
      out.push({ name: f.name, text: piece, cut: piece.length < text.length });
    }
    return out;
  }
}
