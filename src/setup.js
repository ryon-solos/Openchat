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
import { spawn, execFile, execFileSync } from "node:child_process";
import { ROOT, appUrl, dataDir } from "./server/paths.js";
// Older versions added a tool-less "openchat" chat agent to OpenCode; setup now removes it.
const OLD_CHAT_AGENT = "openchat";
import { normalizeSettings, applySettingsPatch } from "./server/settings.js";
import { findOpencode } from "./server/agents/find-opencode.js";
export { findOpencode };

const BIN = path.join(ROOT, "bin", "openchat.js");

export function opencodeConfigDir() {
  if (process.env.OPENCODE_CONFIG_DIR) return process.env.OPENCODE_CONFIG_DIR;
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(base, "opencode");
}

export function opencodeConfigFile() {
  const dir = opencodeConfigDir();
  // OpenCode 2.x reads the last of these that exists, so OpenChat edits that one.
  const found = ["config.json", "opencode.json", "opencode.jsonc"].map((n) => path.join(dir, n)).filter((f) => fs.existsSync(f));
  return found.at(-1) || path.join(dir, "opencode.json");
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

// OpenCode 1.x lists MCP servers under `mcp.<name>`; 2.x moved them to
// `mcp.servers.<name>` (and has no `enabled` flag). Write the one the
// installed version reads, and remove the other.
export function mergeOpencodeConfig(cfg, { undo = false, major = 2 } = {}) {
  const next = structuredClone(cfg || {});
  const dropLegacy = () => {
    if (next.mcp && typeof next.mcp === "object") {
      delete next.mcp.openchat;
      if (next.mcp.servers && typeof next.mcp.servers === "object") {
        delete next.mcp.servers.openchat;
        if (!Object.keys(next.mcp.servers).length) delete next.mcp.servers;
      }
      if (!Object.keys(next.mcp).length) delete next.mcp;
    }
    if (next.agent) {
      delete next.agent[OLD_CHAT_AGENT];
      if (!Object.keys(next.agent).length) delete next.agent;
    }
  };
  dropLegacy();
  if (undo) return next;
  next.$schema ||= "https://opencode.ai/config.json";
  const command = [process.execPath, BIN, "mcp"];
  if (major >= 2) {
    next.mcp = { ...(next.mcp || {}) };
    next.mcp.servers = { ...(next.mcp.servers || {}), openchat: { type: "local", command } };
  } else {
    next.mcp = { ...(next.mcp || {}), openchat: { type: "local", command, enabled: true } };
  }
  return next;
}

// The installed OpenCode's major version (2 when unknown: the current release).
export function opencodeMajor(bin) {
  if (!bin) return 2;
  try {
    const winScript = process.platform === "win32" && /\.(cmd|bat)$/i.test(bin);
    const out = execFileSync(winScript ? `"${bin}"` : bin, ["--version"], { stdio: ["ignore", "pipe", "ignore"], timeout: 15000, shell: winScript, windowsHide: true }).toString();
    const v = /(\d+)\.\d+\.\d+/.exec(out);
    return v ? Number(v[1]) : 2;
  } catch {
    return 2;
  }
}

const ICONS = path.join(ROOT, "public", "icons");

function loginItemPaths() {
  const home = os.homedir();
  if (process.platform === "darwin")
    return { login: path.join(home, "Library", "LaunchAgents", "ai.openchat.app.plist"), app: path.join(home, "Applications", "OpenChat.app") };
  if (process.platform === "win32") {
    const programs = path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "Microsoft", "Windows", "Start Menu", "Programs");
    return {
      login: path.join(programs, "Startup", "OpenChat.vbs"),
      shortcut: path.join(programs, "OpenChat.lnk"),
      launcher: path.join(dataDir(), "OpenChat.vbs"),
      oldLauncher: path.join(programs, "OpenChat.vbs"), // earlier versions put the script itself in the menu
    };
  }
  const cfg = process.env.XDG_CONFIG_HOME || path.join(home, ".config");
  const data = process.env.XDG_DATA_HOME || path.join(home, ".local", "share");
  return { login: path.join(cfg, "autostart", "openchat.desktop"), launcher: path.join(data, "applications", "openchat.desktop") };
}

// Files that make OpenChat start at login and show up, with its icon, in the
// app menu / Start menu / Applications folder. Values: text, or { copy, mode }.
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
    // A tiny app bundle so OpenChat has its icon in Launchpad, Spotlight and the Dock.
    files[path.join(p.app, "Contents", "Info.plist")] = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>OpenChat</string>
  <key>CFBundleDisplayName</key><string>OpenChat</string>
  <key>CFBundleIdentifier</key><string>ai.openchat.launcher</string>
  <key>CFBundleExecutable</key><string>OpenChat</string>
  <key>CFBundleIconFile</key><string>openchat</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSUIElement</key><true/>
</dict></plist>
`;
    files[path.join(p.app, "Contents", "MacOS", "OpenChat")] = { text: `#!/bin/sh\nexec "${node}" "${BIN}" start --open\n`, mode: 0o755 };
    files[path.join(p.app, "Contents", "Resources", "openchat.icns")] = { copy: path.join(ICONS, "openchat.icns") };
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
Icon=${path.join(ICONS, "openchat-256.png")}
Terminal=false
Categories=Utility;Chat;
StartupWMClass=OpenChat
${extra}
`;
    files[p.login] = entry("start", "X-GNOME-Autostart-enabled=true\nNoDisplay=true");
    files[p.launcher] = entry("start --open", "");
  }
  return files;
}

function writeLoginItems({ undo, dryRun }) {
  const p = loginItemPaths();
  const files = loginItemFiles();
  const touched = Object.keys(files);
  if (dryRun) return touched;
  if (undo) {
    for (const f of touched) fs.rmSync(f, { force: true });
    if (p.app) fs.rmSync(p.app, { recursive: true, force: true });
    if (p.shortcut) fs.rmSync(p.shortcut, { force: true });
    if (p.oldLauncher) fs.rmSync(p.oldLauncher, { force: true });
    return touched;
  }
  for (const [f, v] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    if (typeof v === "string") fs.writeFileSync(f, v);
    else if (v.copy) fs.copyFileSync(v.copy, f);
    else fs.writeFileSync(f, v.text, { mode: v.mode });
  }
  if (p.oldLauncher) fs.rmSync(p.oldLauncher, { force: true });
  // Windows: a real Start-menu shortcut, so it gets OpenChat's icon.
  if (p.shortcut) {
    const q = (x) => x.replace(/'/g, "''");
    const ps = `$s=(New-Object -ComObject WScript.Shell).CreateShortcut('${q(p.shortcut)}');$s.TargetPath=(Join-Path $env:WINDIR 'System32\\wscript.exe');$s.Arguments='"${q(p.launcher)}"';$s.IconLocation='${q(path.join(ICONS, "openchat.ico"))},0';$s.Description='OpenChat';$s.Save()`;
    execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { stdio: "ignore", timeout: 20000 });
    touched.push(p.shortcut);
  }
  if (p.app) touched.push(p.app);
  return touched;
}

// After an update (which only pulls new code), bring the install in line with
// it: move OpenChat's entry in OpenCode's config to the layout the installed
// OpenCode reads, and rewrite launchers that already exist (new icon, paths).
// Only touches things setup created; never adds what the user removed.
export async function refreshInstall({ log = () => {} } = {}) {
  const changes = [];
  const cfgFile = opencodeConfigFile();
  try {
    if (fs.existsSync(cfgFile)) {
      const text = fs.readFileSync(cfgFile, "utf8");
      const cfg = parseJsonc(text);
      const registered = cfg?.mcp?.openchat || cfg?.mcp?.servers?.openchat;
      if (registered) {
        const bin = findOpencode();
        const major = bin ? await new Promise((resolve) => {
          const winScript = process.platform === "win32" && /\.(cmd|bat)$/i.test(bin);
          execFile(winScript ? `"${bin}"` : bin, ["--version"], { timeout: 15000, shell: winScript, windowsHide: true }, (err, out) => resolve(err ? 2 : Number(/(\d+)\.\d+\.\d+/.exec(String(out))?.[1] || 2)));
        }) : 2;
        const next = mergeOpencodeConfig(cfg, { major });
        if (JSON.stringify(next) !== JSON.stringify(cfg)) {
          fs.copyFileSync(cfgFile, `${cfgFile}.bak-${new Date().toISOString().replace(/[:.]/g, "-")}`);
          fs.writeFileSync(cfgFile, JSON.stringify(next, null, 2) + "\n");
          changes.push(`OpenCode config updated for OpenCode ${major}.x`);
        }
      }
    }
  } catch (err) {
    log(`could not check OpenCode's config: ${err.message}`);
  }
  try {
    const p = loginItemPaths();
    const installed = [p.launcher, p.login, p.shortcut, p.app].filter(Boolean).some((f) => fs.existsSync(f));
    if (installed) {
      writeLoginItems({ undo: false, dryRun: false });
      changes.push("launchers refreshed");
    }
  } catch (err) {
    log(`could not refresh launchers: ${err.message}`);
  }
  return changes;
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
    const major = undo ? 2 : opencodeMajor(opencode);
    const next = mergeOpencodeConfig(cfg, { undo, major });
    if (!dryRun) {
      fs.mkdirSync(path.dirname(cfgFile), { recursive: true });
      if (exists) fs.copyFileSync(cfgFile, `${cfgFile}.bak-${new Date().toISOString().replace(/[:.]/g, "-")}`);
      fs.writeFileSync(cfgFile, JSON.stringify(next, null, 2) + "\n");
    }
    step(undo ? "Removed OpenChat from OpenCode's config" : `Connected OpenChat to OpenCode ${major}.x (MCP server)`, "ok", cfgFile + (exists && !dryRun ? " (backup saved next to it)" : ""));
  } catch (err) {
    step("OpenCode config", "fail", `${cfgFile}: ${err.message}`);
  }

  // 4. auto-start OpenCode's server from OpenChat
  if (!undo) {
    try {
      // Auto-start stays on even if OpenCode isn't found now: OpenChat looks for it
      // again each time, so installing OpenCode later just works.
      if (!dryRun) await patchSettings({ agents: { opencode: { enabled: true, autoStart: true, ...(opencode ? { binary: opencode } : {}) } } });
      step("OpenCode starts automatically with OpenChat", opencode ? "ok" : "warn", opencode ? "" : "on, but OpenCode isn't installed yet: it will start once it is");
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
      const touched = writeLoginItems({ undo, dryRun });
      step(undo ? "Removed OpenChat from login items and app menu" : "OpenChat starts when you log in and appears in your app menu with its icon", "ok", touched.join(", "));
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
