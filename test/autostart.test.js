// Auto-start: when nothing answers at the OpenCode URL, OpenChat runs
// `opencode serve --port … --hostname …` itself and then loads the models.
// A tiny fake `opencode` script stands in for the real binary.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "openchat-autostart-"));
process.env.OPENCHAT_HOME = home;
process.env.OPENCHAT_NO_REFRESH_INSTALL = "1"; // never touch the real OpenCode config or launchers
process.env.XDG_STATE_HOME ??= fs.mkdtempSync(path.join(os.tmpdir(), "openchat-xdgstate-")); // never pick up a real OpenCode 2.x service
process.env.OPENCHAT_NO_AUTO_UPDATE = "1";

const freePort = () =>
  new Promise((r) => {
    const srv = net.createServer().listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => r(port));
    });
  });

const fake = path.join(home, "opencode");
fs.writeFileSync(
  fake,
  `#!${process.execPath}
const http = require("node:http");
const args = process.argv.slice(2);
const port = Number(args[args.indexOf("--port") + 1]);
const host = args[args.indexOf("--hostname") + 1];
require("node:fs").writeFileSync(${JSON.stringify(path.join(home, "args.json"))}, JSON.stringify({ args, pid: process.pid }));
http.createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  if (req.url.startsWith("/global/health")) return res.end(JSON.stringify({ healthy: true, version: "fake-1" }));
  if (req.url.startsWith("/config/providers")) return res.end(JSON.stringify({ providers: [{ id: "acme", name: "Acme", models: { m1: { id: "m1", name: "Acme One" } } }], default: { acme: "m1" } }));
  if (req.url.startsWith("/global/event")) { res.setHeader("content-type", "text/event-stream"); return; }
  res.end("[]");
}).listen(port, host, () => console.log("fake opencode listening on " + port));
`,
  { mode: 0o755 },
);

let pid = null;
after(() => {
  try {
    if (pid) process.kill(pid);
  } catch {}
  fs.rmSync(home, { recursive: true, force: true });
});

test("OpenChat starts OpenCode's server by itself when a coding job needs it", async () => {
  const port = await freePort();
  const { createApp } = await import("../src/server/index.js");
  const { applySettingsPatch } = await import("../src/server/settings.js");
  const app = await createApp({ port: await freePort(), home });
  assert.equal(app.getSettings().agents.opencode.autoStart, true, "auto-start is on by default");
  await app.saveSettings(applySettingsPatch(app.getSettings(), { agents: { opencode: { baseUrl: `http://127.0.0.1:${port}`, binary: fake } } }));
  assert.equal(await app.registry.opencode.ensureRunning(), true);
  const started = JSON.parse(fs.readFileSync(path.join(home, "args.json"), "utf8"));
  pid = started.pid;
  assert.deepEqual(started.args, ["serve", "--port", String(port), "--hostname", "127.0.0.1"]);
  assert.match(fs.readFileSync(path.join(home, "opencode-serve.log"), "utf8"), /fake opencode listening/);
  const st = await app.registry.opencode.status();
  assert.equal(st.connected, true);
  assert.equal(st.version, "fake-1");
  app.registry.opencode.stopEvents();
});
