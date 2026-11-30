// `openchat setup`: everything a coding agent would otherwise do by hand, done
// deterministically so setup completes without follow-up questions:
//   1. checks Node.js
//   2. finds the OpenCode binary
//   3. registers the OpenChat MCP server and the tool-less chat agent in
//      OpenCode's global config (merging, with a timestamped backup)
//   4. tells OpenChat to start OpenCode's server automatically
//   5. adds OpenChat to the user's login items and app menu
//   6. starts OpenChat and waits until it has connected to OpenCode
// `openchat setup --undo` reverses 3 and 5. It never deletes chats or settings.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { ROOT, appUrl, dataDir } from "./server/paths.js";
import { CHAT_AGENT_CONFIG, CHAT_AGENT_NAME } from "./server/providers/opencode.js";
import { normalizeSettings, applySettingsPatch } from "./server/settings.js";

const BIN = path.join(ROOT, "bin", "openchat.js");

export function opencodeConfigDir() {
  if (process.env.OPENCODE_CONFIG_DIR) return process.env.OPENCODE_CONFIG_DIR;
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(base, "opencode");
}

export function opencodeConfigFile() {
  const dir = opencodeConfigDir();
  for (const name of ["opencode.json", "opencode.jsonc"]) {
    const f = path.join(dir, name);
    if (fs.existsSync(f)) return f;
  }
  return path.join(dir, "opencode.json");
}

// JSON with comments and trailing commas -> JSON.
export function parseJsonc(text) {
  let out = "";
  let inStr = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const n = text[i + 1];
    if (inStr) {
      out += c;
      if (c === "\\") out += text[++i] ?? "";
      else if (c === '"') inStr = false;
    } else if (c === '"') {
      inStr = true;
      out += c;
    } else if (c === "/" && n === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && n === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
    } else out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1") || "{}");
}

export function findOpencode() {
  const cmd = process.platform === "win32" ? "where" : "which";
  try {
    const p = execFileSync(cmd, ["opencode"], { stdio: ["ignore", "pipe", "ignore"] }).toString().split(/\r?\n/)[0].trim();
    if (p) return p;
  } catch {}
  const home = os.homedir();
  const candidates = [
    path.join(home, ".opencode", "bin", "opencode"),
    path.join(home, ".local", "bin", "opencode"),
    path.join(home, ".bun", "bin", "opencode"),
    path.join(home, ".npm-global", "bin", "opencode"),
    "/opt/homebrew/bin/opencode",
    "/usr/local/bin/opencode",
    "/usr/bin/opencode",
    path.join(process.env.APPDATA || "", "npm", "opencode.cmd"),
  ];
  return candidates.find((c) => c && fs.existsSync(c)) || null;
}

export function mergeOpencodeConfig(cfg, { undo = false } = {}) {
  const next = structuredClone(cfg || {});
  if (undo) {
    if (next.mcp) delete next.mcp.openchat;
    if (next.agent) delete next.agent[CHAT_AGENT_NAME];
    return next;
  }
  next.$schema ||= "https://opencode.ai/config.json";
  next.mcp = { ...(next.mcp || {}), openchat: { type: "local", command: [process.execPath, BIN, "mcp"], enabled: true } };
  next.agent = { ...(next.agent || {}), [CHAT_AGENT_NAME]: CHAT_AGENT_CONFIG };
  return next;
}

function loginItemPaths() {
  const home = os.homedir();
  if (process.platform === "darwin") return { login: path.join(home, "Library", "LaunchAgents", "ai.openchat.app.plist") };
  if (process.platform === "win32") {
    const programs = path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "Microsoft", "Windows", "Start Menu", "Programs");
    return { login: path.join(programs, "Startup", "OpenChat.vbs"), launcher: path.join(programs, "OpenChat.vbs") };
  }
  const cfg = process.env.XDG_CONFIG_HOME || path.join(home, ".config");
  const data = process.env.XDG_DATA_HOME || path.join(home, ".local", "share");
  return { login: path.join(cfg, "autostart", "openchat.desktop"), launcher: path.join(data, "applications", "openchat.desktop") };
}

function loginItemFiles() {
  const node = process.execPath;
  const p = loginItemPaths();
  const files = {};
  if (process.platform === "darwin") {
    files[p.login] = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>ai.openchat.app</string>
  <key>ProgramArguments</key><array><string>${node}</string><string>${BIN}</string><string>start</string></array>
  <key>RunAtLoad</key><true/>
</dict></plist>
`;
  } else if (process.platform === "win32") {
    const vbs = (args) => `CreateObject("WScript.Shell").Run """${node}"" ""${BIN}"" ${args}", 0, False\r\n`;
    files[p.login] = vbs("start");
    files[p.launcher] = vbs("start --open");
  } else {
    const entry = (args, extra) => `[Desktop Entry]
Type=Application
Name=OpenChat
Comment=Chat with AI and your coding helper
Exec="${node}" "${BIN}" ${args}
Terminal=false
Categories=Utility;
${extra}
`;
    files[p.login] = entry("start", "X-GNOME-Autostart-enabled=true\nNoDisplay=true");
    files[p.launcher] = entry("start --open", "");
  }
  return files;
}

async function health() {
  try {
    const r = await fetch(`${appUrl()}/api/health`, { signal: AbortSignal.timeout(1500) });
    return r.ok && (await r.json()).app === "openchat";
  } catch {
    return false;
  }
}

function token() {
  try {
    return fs.readFileSync(path.join(dataDir(), "token"), "utf8").trim();
  } catch {
    return null;
  }
}

async function api(method, p, body) {
  const r = await fetch(appUrl() + p, {
    method,
    headers: { authorization: `Bearer ${token()}`, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000),
  });
  const data = await r.json().catch(() => null);
  if (!r.ok) throw new Error(data?.error || `${method} ${p} failed (${r.status})`);
  return data;
}

// Apply a settings patch whether or not OpenChat is running.
async function patchSettings(patch) {
  if (await health()) return api("PATCH", "/api/settings", patch);
  const file = path.join(dataDir(), "settings.json");
  let current = {};
  try {
    current = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {}
  const next = applySettingsPatch(normalizeSettings(current), patch);
  fs.mkdirSync(dataDir(), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(next, null, 2), { mode: 0o600 });
  return next;
}

export async function runSetup({ undo = false, dryRun = false, loginItem = true, start = true, waitOpencode = true, opencodeBin = null, geminiKey = null, log = console.log } = {}) {
  const steps = [];
  const step = (name, status, detail) => {
    steps.push({ name, status, detail });
    log(`${status === "ok" ? "✓" : status === "skip" ? "–" : status === "warn" ? "!" : "✗"} ${name}${detail ? `: ${detail}` : ""}`);
  };

  // 1. Node
  const major = Number(process.versions.node.split(".")[0]);
  if (major < 22) {
    step("Node.js", "fail", `version ${process.versions.node} is too old; OpenChat needs 22 or newer`);
    return { ok: false, steps };
  }
  step("Node.js", "ok", process.versions.node);

  // 2. OpenCode binary
  if (opencodeBin && !fs.existsSync(opencodeBin)) {
    step("OpenCode", "fail", `--opencode-bin ${opencodeBin} does not exist`);
    return { ok: false, steps };
  }
  const opencode = undo ? null : opencodeBin || findOpencode();
  if (!undo) step("OpenCode", opencode ? "ok" : "warn", opencode || "not found on this computer; install OpenCode, then run setup again (OpenChat still works with an API key)");

  // 3. OpenCode config
  const cfgFile = opencodeConfigFile();
  try {
    let cfg = {};
    const exists = fs.existsSync(cfgFile);
    if (exists) cfg = parseJsonc(fs.readFileSync(cfgFile, "utf8"));
    const next = mergeOpencodeConfig(cfg, { undo });
    if (!dryRun) {
      fs.mkdirSync(path.dirname(cfgFile), { recursive: true });
      if (exists) fs.copyFileSync(cfgFile, `${cfgFile}.bak-${new Date().toISOString().replace(/[:.]/g, "-")}`);
      fs.writeFileSync(cfgFile, JSON.stringify(next, null, 2) + "\n");
    }
    step(undo ? "Removed OpenChat from OpenCode's config" : "Connected OpenChat to OpenCode (MCP server + chat agent)", "ok", cfgFile + (exists && !dryRun ? " (backup saved next to it)" : ""));
  } catch (err) {
    step("OpenCode config", "fail", `${cfgFile}: ${err.message}`);
  }

  // 4. auto-start OpenCode's server from OpenChat
  if (!undo) {
    try {
      if (!dryRun) await patchSettings({ agents: { opencode: { enabled: true, autoStart: !!opencode, ...(opencode ? { binary: opencode } : {}) } } });
      step("OpenCode starts automatically with OpenChat", opencode ? "ok" : "skip", opencode ? "" : "skipped until OpenCode is installed");
    } catch (err) {
      step("OpenChat settings", "fail", err.message);
    }
  }

  // 4b. optional Gemini key for live voice
  if (!undo && geminiKey) {
    try {
      if (!dryRun) await patchSettings({ live: { apiKey: geminiKey } });
      step("Live voice key saved", "ok");
    } catch (err) {
      step("Live voice key", "fail", err.message);
    }
  }

  // 5. login item + app launcher
  if (loginItem || undo) {
    try {
      const files = loginItemFiles();
      for (const [f, content] of Object.entries(files)) {
        if (dryRun) continue;
        if (undo) fs.rmSync(f, { force: true });
        else {
          fs.mkdirSync(path.dirname(f), { recursive: true });
          fs.writeFileSync(f, content);
        }
      }
      step(undo ? "Removed OpenChat from login items and app menu" : "OpenChat starts when you log in and appears in your app menu", "ok", Object.keys(files).join(", "));
    } catch (err) {
      step("Login item", "warn", err.message);
    }
  } else step("Login item", "skip", "--no-login-item");

  if (undo) return { ok: steps.every((s) => s.status !== "fail"), steps };

  // 6. start OpenChat and wait for the OpenCode connection
  if (start && !dryRun) {
    if (!(await health())) {
      spawn(process.execPath, [BIN, "start"], { detached: true, stdio: "ignore", cwd: ROOT, env: process.env }).unref();
      for (let i = 0; i < 40 && !(await health()); i++) await new Promise((r) => setTimeout(r, 250));
    }
    if (await health()) step("OpenChat is running", "ok", appUrl());
    else step("OpenChat", "fail", `did not start; run: node "${BIN}" start`);
    if (opencode && waitOpencode && (await health())) {
      let st = null;
      for (let i = 0; i < 30; i++) {
        st = await api("GET", "/api/opencode/status").catch(() => null);
        if (st?.connected) break;
        if (i === 2) await api("POST", "/api/opencode/start").catch(() => {});
        await new Promise((r) => setTimeout(r, 1000));
      }
      step("OpenChat is connected to OpenCode", st?.connected ? "ok" : "warn", st?.connected ? `OpenCode ${st.version || ""}`.trim() : st?.error || "not yet; OpenChat keeps retrying");
    }
  }
  const ok = steps.every((s) => s.status !== "fail");
  return { ok, url: appUrl(), steps };
}
