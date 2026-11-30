// Locates the OpenCode binary. Used by setup and by the adapter's auto-start:
// apps launched at login often get a short PATH that misses ~/.opencode/bin,
// so "opencode" alone is not enough.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const win = process.platform === "win32";

function onPath() {
  try {
    const out = execFileSync(win ? "where" : "which", win ? ["opencode"] : ["-a", "opencode"], { stdio: ["ignore", "pipe", "ignore"], timeout: 4000 })
      .toString()
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    // On Windows `where` lists the extensionless npm shim first; it can't be spawned.
    if (win) return out.find((p) => /\.(exe|cmd|bat)$/i.test(p)) || null;
    return out[0] || null;
  } catch {
    return null;
  }
}

export function opencodeCandidates() {
  const home = os.homedir();
  if (win) {
    const appdata = process.env.APPDATA || path.join(home, "AppData", "Roaming");
    const local = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    return [
      path.join(home, ".opencode", "bin", "opencode.exe"),
      path.join(appdata, "npm", "opencode.cmd"),
      path.join(local, "Programs", "opencode", "opencode.exe"),
      path.join(home, "scoop", "shims", "opencode.exe"),
      path.join(home, ".bun", "bin", "opencode.exe"),
      path.join(process.env.ChocolateyInstall || "C:\\ProgramData\\chocolatey", "bin", "opencode.exe"),
    ];
  }
  return [
    path.join(home, ".opencode", "bin", "opencode"),
    path.join(home, ".local", "bin", "opencode"),
    path.join(home, ".bun", "bin", "opencode"),
    path.join(home, ".npm-global", "bin", "opencode"),
    path.join(home, ".volta", "bin", "opencode"),
    "/opt/homebrew/bin/opencode",
    "/usr/local/bin/opencode",
    "/usr/bin/opencode",
    "/home/linuxbrew/.linuxbrew/bin/opencode",
  ];
}

export function findOpencode() {
  return onPath() || opencodeCandidates().find((c) => c && fs.existsSync(c)) || null;
}

// The command to run for auto-start: the configured one when it is a real
// path, otherwise whatever we can find, otherwise the bare name.
export function resolveOpencodeBinary(configured) {
  const c = (configured || "").trim();
  if (c && (path.isAbsolute(c) || c.includes("/") || c.includes("\\"))) {
    if (fs.existsSync(c)) return c;
  }
  return findOpencode() || c || "opencode";
}
