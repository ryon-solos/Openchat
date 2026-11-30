// Localhost apps are reachable by any web page the user opens, so OpenChat
// guards its API three ways:
//  1. a random bearer token stored in ~/.openchat/token (0600). The browser gets
//     it inside index.html, which other origins cannot read; the MCP server reads
//     the file directly.
//  2. a Host header check, which defeats DNS-rebinding attacks.
//  3. an Origin check on every request that carries one.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { dataDir } from "./paths.js";

export function tokenFile(dir = dataDir()) {
  return path.join(dir, "token");
}

export function loadOrCreateToken(dir = dataDir()) {
  const file = tokenFile(dir);
  try {
    const t = fs.readFileSync(file, "utf8").trim();
    if (t.length >= 32) return t;
  } catch {}
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const token = crypto.randomBytes(32).toString("hex");
  fs.writeFileSync(file, token, { mode: 0o600 });
  return token;
}

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

export function hostAllowed(hostHeader, port) {
  if (!hostHeader) return false;
  const m = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(hostHeader.toLowerCase());
  if (!m) return false;
  return LOCAL_HOSTS.has(m[1]) && (!m[2] || Number(m[2]) === port);
}

export function originAllowed(origin, port) {
  if (!origin || origin === "null") return !origin;
  try {
    const u = new URL(origin);
    return LOCAL_HOSTS.has(u.hostname === "::1" ? "[::1]" : u.hostname) && Number(u.port || 80) === port;
  } catch {
    return false;
  }
}

export function tokenMatches(given, expected) {
  if (typeof given !== "string" || given.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

export function requestToken(req, url) {
  const h = req.headers.authorization;
  if (h && h.startsWith("Bearer ")) return h.slice(7).trim();
  if (req.headers["x-openchat-token"]) return String(req.headers["x-openchat-token"]);
  // EventSource can't send headers, so the event stream accepts ?token=.
  return url.searchParams.get("token");
}
