// Coding-agent registry.
//
// OpenChat talks to coding agents through adapters. OpenCode is implemented;
// the others are listed so the Settings → Coding agents page can show them and
// so adding one is a matter of writing an adapter with this contract:
//
//   class XAdapter extends EventEmitter {
//     get id()                                   -> "x"
//     status()                                   -> { connected, version, error }
//     listSessions({ directory })                -> [{ id, title, time }]
//     getSession(id) / messages(id)              -> agent-native objects
//     createSession({ directory, title, metadata })
//     promptAsync(sessionId, { parts, agent, model })
//     abort(sessionId)
//     replyPermission({ requestId, sessionId, reply })
//     startEvents() / stopEvents()
//     emits "agent-event": { type: "part"|"delta"|"message"|"status"|"idle"|
//                            "error"|"permission"|"question", sessionId, ... }
//   }
//
// and registering it below with available: true.
import { OpenCodeAdapter } from "./opencode.js";

export const AGENT_CATALOG = [
  {
    id: "opencode",
    name: "OpenCode",
    available: true,
    description: "Open-source terminal coding agent. Connected through its HTTP server and the OpenChat MCP server.",
    homepage: "https://opencode.ai",
  },
  {
    id: "claude-code",
    name: "Claude Code",
    available: false,
    description: "Anthropic's agentic coding tool. Adapter planned (Agent SDK / headless mode).",
    homepage: "https://docs.anthropic.com/en/docs/claude-code",
  },
  {
    id: "codex",
    name: "Codex CLI",
    available: false,
    description: "OpenAI's terminal coding agent. Adapter planned.",
    homepage: "https://github.com/openai/codex",
  },
  {
    id: "gemini-cli",
    name: "Gemini CLI",
    available: false,
    description: "Google's terminal coding agent. Adapter planned.",
    homepage: "https://github.com/google-gemini/gemini-cli",
  },
  {
    id: "aider",
    name: "Aider",
    available: false,
    description: "AI pair programming in your terminal. Adapter planned.",
    homepage: "https://aider.chat",
  },
];

export class AgentRegistry {
  constructor(getSettings) {
    this.getSettings = getSettings;
    this.adapters = new Map();
    this.adapters.set("opencode", new OpenCodeAdapter(() => this.getSettings().agents.opencode));
  }

  get(id) {
    const a = this.adapters.get(id);
    if (!a) throw Object.assign(new Error(`Coding agent "${id}" is not available yet`), { status: 400 });
    return a;
  }

  get opencode() {
    return this.adapters.get("opencode");
  }

  all() {
    return [...this.adapters.values()];
  }

  async catalog() {
    const out = [];
    for (const entry of AGENT_CATALOG) {
      const adapter = this.adapters.get(entry.id);
      out.push({ ...entry, status: adapter ? await adapter.status() : null });
    }
    return out;
  }
}
