import fs from "node:fs";
import os from "node:os";
import path from "node:path";
// Finds AI model servers running on this computer by knocking on the ports
// the common ones use, and lists the models each one has loaded.
const CANDIDATES = [
  { name: "Ollama", preset: "ollama", port: 11434 },
  { name: "LM Studio", preset: "lmstudio", port: 1234 },
  { name: "FreeLLMAPI", preset: "freellmapi", port: 3001, needsKey: true },
  { name: "FreeLLMAPI (desktop app)", preset: "freellmapi", port: 31415, needsKey: true },
  { name: "TokenRouter", preset: "tokenrouter", port: 7050, needsKey: true },
  { name: "Jan", preset: "local", port: 1337 },
  { name: "llama.cpp / LocalAI", preset: "local", port: 8080 },
  { name: "vLLM", preset: "local", port: 8000 },
  { name: "GPT4All", preset: "local", port: 4891 },
  { name: "KoboldCpp", preset: "local", port: 5001 },
  { name: "text-generation-webui", preset: "local", port: 5000 },
];

async function probe(c, host) {
  const baseUrl = `http://${host}:${c.port}/v1`;
  try {
    const res = await fetch(`${baseUrl}/models`, { signal: AbortSignal.timeout(1500) });
    if (res.status === 401 || res.status === 403) return { ...c, baseUrl, models: [], needsKey: true };
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    if (!data) return null;
    const list = Array.isArray(data) ? data : data.data || data.models || [];
    const models = list.map((m) => (typeof m === "string" ? m : m.id || m.name)).filter(Boolean);
    return { ...c, baseUrl, models };
  } catch {
    return null;
  }
}

export async function detectLocalServers({ host = "127.0.0.1", ports } = {}) {
  const list = ports ? ports.map((p) => ({ name: `Server on port ${p.port}`, preset: "local", ...p })) : CANDIDATES;
  const found = await Promise.all(list.map((c) => probe(c, host)));
  return found.filter(Boolean);
}

// Any HTTP answer (even 401 "wrong key") means something is listening there.
async function answers(baseUrl) {
  try {
    await fetch(`${baseUrl}/models`, { signal: AbortSignal.timeout(1500) });
    return true;
  } catch {
    return false;
  }
}

// A local provider that doesn't answer at its saved address: try the other
// ports its app is known to use (FreeLLMAPI: 3001 for Docker/source, 31415
// for the desktop app). Returns the address that answers, or null.
// FreeLLMAPI's desktop app lets you change its port and keeps it in its own
// config.json (in the usual app-data folder). Best effort: a missing or
// differently named file just means we stick to the known ports.
function freellmapiConfiguredPorts() {
  const home = os.homedir();
  const dirs =
    process.platform === "win32"
      ? [process.env.APPDATA, process.env.LOCALAPPDATA].filter(Boolean)
      : process.platform === "darwin"
        ? [path.join(home, "Library", "Application Support")]
        : [process.env.XDG_CONFIG_HOME || path.join(home, ".config")];
  const ports = [];
  for (const dir of dirs)
    for (const name of ["FreeLLMAPI", "freellmapi", "free-llm-api"]) {
      try {
        const cfg = JSON.parse(fs.readFileSync(path.join(dir, name, "config.json"), "utf8"));
        const port = Number(cfg?.port ?? cfg?.server?.port ?? cfg?.api?.port);
        if (port > 0 && port < 65536) ports.push(port);
      } catch {}
    }
  return ports;
}

export async function findLocalBaseUrl(connection, ports = []) {
  if (await answers(connection.baseUrl)) return null;
  if (connection.preset === "freellmapi") ports = [...freellmapiConfiguredPorts(), ...ports];
  const extra = String(process.env.OPENCHAT_EXTRA_LOCAL_PORTS || "")
    .split(",")
    .map(Number)
    .filter((p) => p > 0);
  for (const port of [...ports, ...extra]) {
    const url = `http://127.0.0.1:${port}/v1`;
    if (url !== connection.baseUrl && (await answers(url))) return url;
  }
  return null;
}
