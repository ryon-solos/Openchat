#!/usr/bin/env node
// OpenChat command line.
//   openchat [start] [--open]   start the web app (http://127.0.0.1:4317)
//   openchat mcp                run the stdio MCP server (OpenCode launches this)
//   openchat doctor             check Node, the app, OpenCode, and print the MCP config
//   openchat config             print the opencode.json snippet that registers the MCP server
import { spawn } from "node:child_process";

const [, , cmd = "start", ...rest] = process.argv;

const major = Number(process.versions.node.split(".")[0]);
if (major < 20) {
  console.error(`OpenChat needs Node.js 20 or newer (found ${process.versions.node}).`);
  process.exit(1);
}

function openBrowser(url) {
  const opener = process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
  try {
    spawn(opener[0], opener[1], { stdio: "ignore", detached: true }).unref();
  } catch {}
}

async function start() {
  const { createApp } = await import("../src/server/index.js");
  const { appUrl, appPort } = await import("../src/server/paths.js");
  const url = appUrl();
  const app = await createApp();
  try {
    await app.listen();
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
  const ocUrl = settings?.agents?.opencode?.baseUrl || "http://127.0.0.1:4096";
  let ocUp = false;
  let ocVersion = "";
  try {
    const r = await fetch(`${ocUrl}/global/health`, { signal: AbortSignal.timeout(2000) });
    if (r.ok) {
      ocUp = true;
      ocVersion = (await r.json()).version || "";
    } else if (r.status === 401) {
      ocUp = true;
      ocVersion = "(password protected)";
    }
  } catch {}
  console.log(`${ok(ocUp)} OpenCode server at ${ocUrl} ${ocVersion}${ocUp ? "" : "  (start it: opencode serve --port 4096)"}`);
  console.log(`     Data directory: ${dataDir()}`);
  console.log("\nAdd this to opencode.json (global: ~/.config/opencode/opencode.json) to give OpenCode the OpenChat tools:\n");
  console.log(JSON.stringify(mcpConfigSnippet(), null, 2));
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
  case "help":
  case "--help":
  case "-h":
    console.log("Usage: openchat [start [--open] | mcp | doctor | config]");
    break;
  default:
    console.error(`Unknown command "${cmd}". Try: openchat help`);
    process.exit(1);
}
