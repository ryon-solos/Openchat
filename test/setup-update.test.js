// `openchat setup` and the self-updater, against temp dirs and real git repos.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openchat-setup-"));
process.env.XDG_CONFIG_HOME = path.join(tmp, "config");
process.env.XDG_DATA_HOME = path.join(tmp, "data");
process.env.OPENCHAT_HOME = path.join(tmp, "openchat-home");
process.env.XDG_STATE_HOME ??= fs.mkdtempSync(path.join(os.tmpdir(), "openchat-xdgstate-")); // never pick up a real OpenCode 2.x service
process.env.OPENCHAT_PORT = String(45100 + Math.floor(Math.random() * 800)); // nothing listens here

const { parseJsonc, mergeOpencodeConfig, runSetup, opencodeConfigFile, refreshInstall } = await import("../src/setup.js");
const { updateStatus, applyUpdate } = await import("../src/server/updater.js");

test("JSONC parsing handles comments, trailing commas and slashes inside strings", () => {
  const cfg = parseJsonc(`{
    // a comment
    "url": "https://example.com/a//b", /* block */
    "list": [1, 2,],
  }`);
  assert.deepEqual(cfg, { url: "https://example.com/a//b", list: [1, 2] });
});

test("config merge keeps the user's settings, is idempotent, and undo removes only OpenChat", () => {
  // OpenCode 2.x: MCP servers live under mcp.servers.
  const user = { theme: "tokyonight", mcp: { servers: { github: { type: "remote", url: "https://x" } } }, agent: { review: { mode: "subagent" }, openchat: { mode: "primary" } } };
  const once = mergeOpencodeConfig(user);
  const twice = mergeOpencodeConfig(once);
  assert.deepEqual(once, twice);
  assert.equal(once.theme, "tokyonight");
  assert.ok(once.mcp.servers.github && once.mcp.servers.openchat);
  assert.deepEqual(Object.keys(once.mcp.servers.openchat).sort(), ["command", "type"], "2.x has no `enabled` flag");
  assert.equal(once.mcp.servers.openchat.command[0], process.execPath, "absolute node path survives nvm PATH differences");
  assert.ok(once.agent.review && !once.agent.openchat, "the old chat agent from earlier versions is cleaned up");
  const undone = mergeOpencodeConfig(once, { undo: true });
  assert.ok(!undone.mcp.servers.openchat && !undone.agent.openchat);
  assert.ok(undone.mcp.servers.github && undone.agent.review && undone.theme);

  // An entry written by an older OpenChat in the 1.x place moves to the 2.x place.
  const migrated = mergeOpencodeConfig({ mcp: { openchat: { type: "local", command: ["x"], enabled: true } } });
  assert.equal(migrated.mcp.openchat, undefined);
  assert.ok(migrated.mcp.servers.openchat);

  // OpenCode 1.x: mcp.<name> with enabled.
  const v1 = mergeOpencodeConfig({ mcp: { github: { type: "remote", url: "https://x" } } }, { major: 1 });
  assert.equal(v1.mcp.openchat.enabled, true);
  assert.ok(v1.mcp.github);
  assert.equal(v1.mcp.servers, undefined);
});

test("after an update, OpenChat moves its OpenCode entry to the 2.x layout but never re-adds a removed one", async () => {
  const dir = path.join(process.env.XDG_CONFIG_HOME, "opencode");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "opencode.json");
  fs.writeFileSync(file, JSON.stringify({ theme: "x", mcp: { openchat: { type: "local", command: ["old"], enabled: true } } }));
  const changes = await refreshInstall();
  const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(cfg.mcp.openchat, undefined);
  assert.equal(cfg.mcp.servers.openchat.type, "local");
  assert.equal(cfg.theme, "x");
  assert.ok(changes.some((c) => /OpenCode config updated/.test(c)));
  fs.writeFileSync(file, JSON.stringify({ theme: "x" }));
  await refreshInstall();
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { theme: "x" }, "not registered = left alone");
  fs.rmSync(file);
});

test("setup writes OpenCode's config (with a backup), OpenChat settings and login items; --undo reverses it", async () => {
  const dir = path.join(process.env.XDG_CONFIG_HOME, "opencode");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "opencode.jsonc"), '{\n  // my config\n  "model": "anthropic/claude-sonnet-5-5",\n}\n');
  const logs = [];
  const r = await runSetup({ start: false, log: (l) => logs.push(l) });
  assert.equal(r.ok, true, logs.join("\n"));
  const file = opencodeConfigFile();
  assert.ok(file.endsWith("opencode.jsonc"), "an existing .jsonc file is the one updated");
  const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(cfg.model, "anthropic/claude-sonnet-5-5");
  assert.equal(cfg.mcp.servers.openchat.type, "local", "OpenCode 2.x format when the version is unknown");
  assert.equal(cfg.agent?.openchat, undefined, "no chat agent: chat no longer runs inside OpenCode");
  assert.ok(fs.readdirSync(dir).some((f) => f.startsWith("opencode.jsonc.bak-")), "backup kept");
  if (process.platform === "linux") {
    const autostart = fs.readFileSync(path.join(process.env.XDG_CONFIG_HOME, "autostart", "openchat.desktop"), "utf8");
    assert.match(autostart, /openchat\.js" start/);
    const launcher = fs.readFileSync(path.join(process.env.XDG_DATA_HOME, "applications", "openchat.desktop"), "utf8");
    const icon = /^Icon=(.+)$/m.exec(launcher)?.[1];
    assert.ok(icon && fs.existsSync(icon), "the app-menu entry points at OpenChat's icon");
    assert.ok(fs.existsSync(path.join(process.env.XDG_DATA_HOME, "applications", "openchat.desktop")));
  }
  const settings = JSON.parse(fs.readFileSync(path.join(process.env.OPENCHAT_HOME, "settings.json"), "utf8"));
  assert.equal(settings.agents.opencode.enabled, true);

  const u = await runSetup({ undo: true, log: () => {} });
  assert.equal(u.ok, true);
  const after = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.ok(!after.mcp?.servers?.openchat && !after.mcp?.openchat && !after.agent?.openchat);
  assert.equal(after.model, "anthropic/claude-sonnet-5-5");
  if (process.platform === "linux") assert.ok(!fs.existsSync(path.join(process.env.XDG_CONFIG_HOME, "autostart", "openchat.desktop")));
});

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "init.defaultBranch=main", ...args], { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString().trim();

test("updater: detects new commits on GitHub, fast-forwards, and refuses to clobber local edits", async () => {
  const remote = path.join(tmp, "remote.git");
  const install = path.join(tmp, "install");
  const dev = path.join(tmp, "dev");
  git(tmp, "init", "--bare", remote);
  git(tmp, "clone", remote, dev);
  fs.writeFileSync(path.join(dev, "a.txt"), "v1\n");
  git(dev, "add", ".");
  git(dev, "commit", "-m", "first");
  git(dev, "push", "origin", "HEAD:main");
  git(tmp, "clone", "--branch", "main", remote, install);

  let st = await updateStatus({ root: install });
  assert.equal(st.supported, true);
  assert.equal(st.behind, 0);

  fs.writeFileSync(path.join(dev, "a.txt"), "v2\n");
  git(dev, "commit", "-am", "Add voice mode");
  git(dev, "push", "origin", "HEAD:main");
  st = await updateStatus({ root: install });
  assert.equal(st.behind, 1);
  assert.deepEqual(st.changes, ["Add voice mode"]);

  const r = await applyUpdate({ root: install });
  assert.equal(r.updated, true);
  assert.equal(fs.readFileSync(path.join(install, "a.txt"), "utf8"), "v2\n");
  assert.equal((await updateStatus({ root: install })).behind, 0);
  assert.equal((await applyUpdate({ root: install })).updated, false, "a second update is a no-op");

  fs.writeFileSync(path.join(dev, "a.txt"), "v3\n");
  git(dev, "commit", "-am", "third");
  git(dev, "push", "origin", "HEAD:main");
  fs.writeFileSync(path.join(install, "a.txt"), "my local edit\n");
  await assert.rejects(applyUpdate({ root: install }), /edited on this computer/);
  assert.equal(fs.readFileSync(path.join(install, "a.txt"), "utf8"), "my local edit\n", "local edits are untouched");

  const notGit = fs.mkdtempSync(path.join(tmp, "zip-"));
  const ng = await updateStatus({ root: notGit });
  assert.equal(ng.supported, false);
  assert.match(ng.reason, /SETUP\.md/);
});
