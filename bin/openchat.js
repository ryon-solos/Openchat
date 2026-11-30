#!/usr/bin/env node
// OpenChat command line.
//   openchat [start] [--open]   start the web app (http://127.0.0.1:4317)
//   openchat mcp                run the stdio MCP server (OpenCode launches this)
//   openchat doctor             check Node, the app, OpenCode, and print the MCP config
//   openchat config             print the opencode.json snippet that registers the MCP server
//   openchat setup [--undo] [--no-login-item] [--no-start] [--dry-run] [--json]
//                  [--opencode-bin=/path/to/opencode] [--gemini-key=KEY]
//                               complete setup in one go (see SETUP.md)
//   openchat update [--check]   update OpenChat from GitHub and restart it
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const [, , cmd = "start", ...rest] = process.argv;

const major = Number(process.versions.node.split(".")[0]);
if (major < 22) {
  console.error(`OpenChat needs Node.js 22 or newer (found ${process.versions.node}).`);
  process.exit(1);
}

// Opens OpenChat in its own app window (Chrome, Edge, Brave or Chromium in
// --app mode), so it gets OpenChat's icon in the taskbar or Dock. Falls back to
// a normal browser tab. Settings → General → "Open in its own window" turns it off.
function appBrowser() {
  const exists = (p) => p && fs.existsSync(p);
  if (process.platform === "win32") {
    const pf = [process.env["ProgramFiles(x86)"], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean);
    for (const rel of ["Microsoft\\Edge\\Application\\msedge.exe", "Google\\Chrome\\Application\\chrome.exe", "BraveSoftware\\Brave-Browser\\Application\\brave.exe"])
      for (const base of pf) if (exists(path.join(base, rel))) return path.join(base, rel);
    return null;
  }
  if (process.platform === "darwin") {
    for (const app of ["Google Chrome", "Microsoft Edge", "Brave Browser", "Chromium"]) {
      const bin = `/Applications/${app}.app/Contents/MacOS/${app}`;
      if (exists(bin)) return bin;
    }
    return null;
  }
  for (const name of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge", "brave-browser"]) {
    for (const dir of (process.env.PATH || "").split(":")) if (dir && exists(path.join(dir, name))) return path.join(dir, name);
  }
  return null;
}

function openAsAppWanted() {
  try {
    const home = process.env.OPENCHAT_HOME || path.join(os.homedir(), ".openchat");
    return JSON.parse(fs.readFileSync(path.join(home, "settings.json"), "utf8")).general?.openAsApp !== false;
  } catch {
    return true;
  }
}

function openBrowser(url) {
  const app = openAsAppWanted() ? appBrowser() : null;
  const opener = app
    ? [app, [`--app=${url}`, "--class=OpenChat", "--name=OpenChat"]]
    : process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["cmd", ["/c", "start", "", url]]
        : ["xdg-open", [url]];
  try {
    const child = spawn(opener[0], opener[1], { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
  } catch {}
}

async function start() {
  const { createApp } = await import("../src/server/index.js");
  const { appUrl, appPort } = await import("../src/server/paths.js");
  const url = appUrl();
  const app = await createApp();
  try {
    // After an update the old process may still hold the port for a moment.
    for (let i = 0; ; i++) {
      try {
        await app.listen();
        break;
      } catch (err) {
        if (err.code !== "EADDRINUSE" || !rest.includes("--wait-port") || i > 60) throw err;
        await new Promise((r) => setTimeout(r, 250));
      }
    }
  } catch (err) {
    if (err.code === "EADDRINUSE") {
      try {
        const r = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(2000) });
        if (r.ok && (await r.json()).app === "openchat") {
          console.log(`OpenChat is already running at ${url}`);
          if (rest.includes("--open")) openBrowser(url);
          process.exit(0);
        }
      } catch {}
      console.error(`Port ${appPort()} is in use by another program. Set OPENCHAT_PORT to use a different port.`);
      process.exit(1);
    }
    throw err;
  }
  console.log(`OpenChat running at ${url}`);
  if (rest.includes("--open")) openBrowser(url);
  const shutdown = () => app.close().finally(() => process.exit(0));
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

async function doctor() {
  const { mcpConfigSnippet } = await import("../src/server/index.js");
  const { appUrl, dataDir } = await import("../src/server/paths.js");
  const { readFileSyncSafe } = await import("../src/server/store.js");
  const path = await import("node:path");
  const ok = (b) => (b ? "OK  " : "FAIL");
  console.log(`${ok(true)} Node.js ${process.versions.node}`);
  let appUp = false;
  try {
    const r = await fetch(`${appUrl()}/api/health`, { signal: AbortSignal.timeout(2000) });
    appUp = r.ok;
  } catch {}
  console.log(`${ok(appUp)} OpenChat app at ${appUrl()}${appUp ? "" : "  (start it: node bin/openchat.js start)"}`);
  const settings = JSON.parse(readFileSyncSafe(path.join(dataDir(), "settings.json")) || "{}");
  const { OpenCodeAdapter } = await import("../src/server/agents/opencode.js");
  const { normalizeSettings } = await import("../src/server/settings.js");
  const ocCfg = normalizeSettings(settings).agents.opencode;
  const st = await new OpenCodeAdapter(() => ({ ...ocCfg, enabled: false })).status();
  console.log(`${ok(st.connected)} OpenCode ${st.connected ? `${st.version || ""} at ${st.url} (${st.protocol === "v2" ? "2.x background service" : "1.x server"})` : `not reachable: ${st.error}`}`);
  console.log(`     Data directory: ${dataDir()}`);
  console.log("\nOpenCode gets the OpenChat tools from this entry in ~/.config/opencode/opencode.json (\"node bin/openchat.js setup\" adds it for you):\n");
  console.log(JSON.stringify(mcpConfigSnippet(st.protocol === "v1" ? 1 : 2), null, 2));
}

switch (cmd) {
  case "start":
  case "serve":
    await start();
    break;
  case "mcp": {
    const { runMcpServer } = await import("../src/mcp/server.js");
    await runMcpServer();
    break;
  }
  case "doctor":
    await doctor();
    break;
  case "config": {
    const { mcpConfigSnippet } = await import("../src/server/index.js");
    console.log(JSON.stringify(mcpConfigSnippet(), null, 2));
    break;
  }
  case "setup": {
    const { runSetup } = await import("../src/setup.js");
    const json = rest.includes("--json");
    const flag = (name) => rest.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) || null;
    const r = await runSetup({
      opencodeBin: flag("opencode-bin"),
      geminiKey: flag("gemini-key"),
      undo: rest.includes("--undo"),
      dryRun: rest.includes("--dry-run"),
      loginItem: !rest.includes("--no-login-item"),
      start: !rest.includes("--no-start"),
      log: json ? () => {} : console.log,
    });
    if (json) console.log(JSON.stringify(r, null, 2));
    else if (r.ok && !rest.includes("--undo")) console.log(`\nOpenChat is ready: ${r.url}`);
    process.exit(r.ok ? 0 : 1);
  }
  case "update": {
    const { appUrl, dataDir } = await import("../src/server/paths.js");
    const { updateStatus, applyUpdate } = await import("../src/server/updater.js");
    const fs = await import("node:fs");
    const path = await import("node:path");
    if (rest.includes("--check")) {
      const st = await updateStatus();
      console.log(st.supported ? (st.behind ? `Update available: ${st.behind} new change(s).\n- ${st.changes.join("\n- ")}` : "OpenChat is up to date.") : st.reason);
      break;
    }
    let running = false;
    try {
      running = (await fetch(`${appUrl()}/api/health`, { signal: AbortSignal.timeout(1500) })).ok;
    } catch {}
    try {
      let r;
      if (running) {
        const token = fs.readFileSync(path.join(dataDir(), "token"), "utf8").trim();
        const res = await fetch(`${appUrl()}/api/update/apply`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{}" });
        r = await res.json();
        if (!res.ok) throw new Error(r.error);
      } else r = await applyUpdate();
      if (!r.updated) console.log("OpenChat is already up to date.");
      else console.log(`Updated OpenChat (${r.from} → ${r.to})${r.restarting ? " and restarted it" : ""}.\n- ${(r.changes || []).join("\n- ")}`);
      if (r.updated) console.log("If OpenCode is open, restart it so it loads the updated OpenChat tools.");
    } catch (err) {
      console.error(`Update failed: ${err.message}`);
      process.exit(1);
    }
    break;
  }
  case "help":
  case "--help":
  case "-h":
    console.log("Usage: openchat [start [--open] | setup [--undo] | update [--check] | doctor | config | mcp]");
    break;
  default:
    console.error(`Unknown command "${cmd}". Try: openchat help`);
    process.exit(1);
}
