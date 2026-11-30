import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const PUBLIC_DIR = path.join(ROOT, "public");

export function dataDir() {
  return process.env.OPENCHAT_HOME ? path.resolve(process.env.OPENCHAT_HOME) : path.join(os.homedir(), ".openchat");
}

export const DEFAULT_PORT = 4317;
export const DEFAULT_HOST = "127.0.0.1";

export function appPort() {
  const p = Number(process.env.OPENCHAT_PORT);
  return Number.isInteger(p) && p > 0 && p < 65536 ? p : DEFAULT_PORT;
}

export function appUrl(port = appPort()) {
  return `http://${DEFAULT_HOST}:${port}`;
}

export async function readVersion() {
  const { readFile } = await import("node:fs/promises");
  try {
    return JSON.parse(await readFile(path.join(ROOT, "package.json"), "utf8")).version;
  } catch {
    return "0.0.0";
  }
}
