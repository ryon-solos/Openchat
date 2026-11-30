// Finds AI model servers running on this computer by knocking on the ports
// the common ones use, and lists the models each one has loaded.
const CANDIDATES = [
  { name: "Ollama", preset: "ollama", port: 11434 },
  { name: "LM Studio", preset: "lmstudio", port: 1234 },
  { name: "FreeLLMAPI", preset: "freellmapi", port: 3001, needsKey: true },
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
