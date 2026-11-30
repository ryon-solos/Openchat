// Self-update from GitHub. OpenChat is installed as a git clone, so updating is
// a fast-forward of the clone followed by a restart; nothing is re-downloaded.
// It refuses (with a plain-language reason) rather than clobbering local edits.
import { execFile } from "node:child_process";
import { spawn } from "node:child_process";
import path from "node:path";
import { ROOT } from "./paths.js";

function git(root, args, timeout = 30000) {
  return new Promise((resolve, reject) => {
    execFile("git", ["-C", root, ...args], { timeout, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }, (err, stdout, stderr) => {
      if (err) reject(Object.assign(new Error((stderr || err.message).trim()), { code: err.code }));
      else resolve(stdout.trim());
    });
  });
}

export async function updateStatus({ root = process.env.OPENCHAT_ROOT || ROOT, fetch = true } = {}) {
  const out = { supported: false, checkedAt: Date.now() };
  try {
    await git(root, ["rev-parse", "--is-inside-work-tree"]);
  } catch (err) {
    out.reason = err.code === "ENOENT" ? "Git isn't installed, so OpenChat can't update itself." : "OpenChat wasn't installed from GitHub with git, so it can't update itself. Ask your coding agent to reinstall it by following SETUP.md.";
    return out;
  }
  out.branch = await git(root, ["rev-parse", "--abbrev-ref", "HEAD"]);
  try {
    out.upstream = await git(root, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
  } catch {
    out.upstream = `origin/${out.branch}`;
  }
  const remote = out.upstream.split("/")[0];
  if (fetch) {
    try {
      await git(root, ["fetch", "--quiet", remote], 60000);
    } catch (err) {
      out.reason = `Couldn't reach GitHub to check for updates (${err.message.split("\n")[0]}).`;
      out.offline = true;
    }
  }
  try {
    out.current = await git(root, ["rev-parse", "--short", "HEAD"]);
    out.latest = await git(root, ["rev-parse", "--short", out.upstream]);
    out.behind = Number(await git(root, ["rev-list", "--count", `HEAD..${out.upstream}`]));
    out.ahead = Number(await git(root, ["rev-list", "--count", `${out.upstream}..HEAD`]));
    out.dirty = !!(await git(root, ["status", "--porcelain", "--untracked-files=no"]));
    out.changes = out.behind ? (await git(root, ["log", "--format=%s", "-n", "15", `HEAD..${out.upstream}`])).split("\n").filter(Boolean) : [];
    out.supported = true;
  } catch (err) {
    out.reason ||= `Couldn't compare with ${out.upstream}: ${err.message.split("\n")[0]}`;
  }
  return out;
}

export async function applyUpdate({ root = process.env.OPENCHAT_ROOT || ROOT } = {}) {
  const st = await updateStatus({ root });
  if (!st.supported) throw Object.assign(new Error(st.reason || "Updates aren't available for this install."), { status: 409 });
  if (!st.behind) return { updated: false, status: st };
  if (st.dirty) throw Object.assign(new Error("OpenChat's files were edited on this computer, so the update was skipped to avoid losing those edits."), { status: 409 });
  if (st.ahead) throw Object.assign(new Error("This copy of OpenChat has its own commits that aren't on GitHub, so it can't be fast-forwarded."), { status: 409 });
  await git(root, ["merge", "--ff-only", "--quiet", st.upstream], 60000);
  return { updated: true, from: st.current, to: st.latest, changes: st.changes };
}

// Start a fresh OpenChat process (it waits for this one to release the port), then exit.
export function restartProcess(closeFn) {
  const child = spawn(process.execPath, [path.join(ROOT, "bin", "openchat.js"), "start", "--wait-port"], {
    detached: true,
    stdio: "ignore",
    env: process.env,
    cwd: ROOT,
  });
  child.unref();
  setTimeout(async () => {
    try {
      await closeFn();
    } finally {
      process.exit(0);
    }
  }, 300);
}
