# OpenChat — instructions for coding agents

This file is written for an AI coding agent (OpenCode, or any other) that has been
handed this repository's link and asked to **install OpenChat on the user's machine**,
or to work on its code. There is no installer by design: follow these steps.

OpenChat is a local chat app (web UI on `http://127.0.0.1:4317`) that is wired into
OpenCode two ways:

- **OpenChat → OpenCode**: OpenChat calls OpenCode's HTTP server (`opencode serve`,
  default `http://127.0.0.1:4096`) to use OpenCode's models for chat and to run coding tasks.
- **OpenCode → OpenChat**: OpenCode launches OpenChat's MCP server (stdio), which gives
  OpenCode tools such as `openchat_report_task_result`, `openchat_read_conversation`,
  `openchat_send_message` and `openchat_ask_user`.

## Install (do these in order; verify each step)

### 1. Check Node.js

```bash
node --version
```

Needs **v20 or newer**. If missing or older, ask the user how they want Node installed
(nvm, their package manager, nodejs.org). Do not pick for them.

### 2. Clone the repository

Pick a stable location; the MCP config will point at it by absolute path. Default:

```bash
git clone https://github.com/ryon-solos/Openchat.git ~/.local/share/openchat
```

(Windows: `%LOCALAPPDATA%\openchat`.) If the user named a folder, use theirs.
**There is no `npm install` step:** OpenChat has zero npm dependencies.

### 3. Verify

```bash
node ~/.local/share/openchat/bin/openchat.js doctor
```

It prints the Node version, whether the app and OpenCode's server are reachable, and the
exact MCP config snippet for this install (with absolute paths).

### 4. Register the MCP server with OpenCode

Print the snippet:

```bash
node ~/.local/share/openchat/bin/openchat.js config
```

Merge its `mcp.openchat` entry into the user's **global** OpenCode config
`~/.config/opencode/opencode.json` (create the file if it does not exist). **Merge; do not
overwrite** existing keys such as other MCP servers, providers or agents. The entry looks like:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "openchat": {
      "type": "local",
      "command": ["node", "/ABSOLUTE/PATH/TO/openchat/bin/openchat.js", "mcp"],
      "enabled": true
    }
  }
}
```

If `node` is not on the PATH OpenCode sees (common with nvm), use the absolute path from
`command -v node` (Windows: `where node`) as the first element of `command`.

### 5. (Recommended) Add the tool-less chat agent

OpenChat can chat through any model configured in OpenCode. It works best with a hidden
`openchat` agent that has no tools. Add this under `agent` in the same `opencode.json`,
merging with any existing agents:

```json
{
  "agent": {
    "openchat": {
      "description": "OpenChat conversation agent (no tools). Used by the OpenChat app for plain chat.",
      "mode": "primary",
      "hidden": true,
      "prompt": "You are OpenChat, a helpful general-purpose assistant. You are in a plain chat: you have no tools and must not try to read or modify files. Follow the system instructions that accompany each message.",
      "permission": "deny"
    }
  }
}
```

(The user can also do this later from OpenChat → Settings → Coding agents → Install.)

### 6. Make OpenCode's server reachable

OpenChat needs OpenCode's HTTP server. Tell the user one of:

- run `opencode serve --port 4096` in a terminal (from their project folder), or
- in OpenChat → Settings → Coding agents, turn on **Start OpenCode automatically**.

If the user protects the server with `OPENCODE_SERVER_PASSWORD`, they enter the same
password in Settings → Coding agents.

### 7. Start OpenChat and hand over

```bash
node ~/.local/share/openchat/bin/openchat.js start --open
```

OpenChat also starts automatically in the background whenever OpenCode launches the MCP
server, so after an OpenCode restart it is simply there. Check it is up:

```bash
curl -s http://127.0.0.1:4317/api/health
```

Expected: `{"ok":true,"app":"openchat",...}`. Then tell the user:

- open **http://127.0.0.1:4317**
- restart OpenCode so it loads the `openchat` MCP server
- chat models come from OpenCode; API keys are optional (Settings → Models & API keys)

### Uninstall

1. Remove `mcp.openchat` (and `agent.openchat`) from `~/.config/opencode/opencode.json`.
2. Delete the clone folder.
3. Optionally delete the data folder `~/.openchat` (chats, memories, settings, API keys).

## When OpenChat sends you a task

Prompts coming from OpenChat end with a block like `OpenChat task id: task_…`. When you
finish such a task, call `openchat_report_task_result` with that id and a short summary
(what changed, how you verified it, what is left). Use `openchat_read_conversation` if you
need the chat that led to the task, `openchat_get_user_context` for the user's preferences,
and `openchat_ask_user` when you need a decision.

## Working on OpenChat's code

- `bin/openchat.js`: CLI (`start`, `mcp`, `doctor`, `config`)
- `src/server/`: HTTP API, storage (`~/.openchat`), chat orchestration, providers, tasks
- `src/server/agents/`: coding-agent adapters. `opencode.js` is the OpenCode adapter; add
  new agents by implementing the contract in `registry.js` and flipping `available: true`
- `src/mcp/server.js`: the stdio MCP server (hand-written JSON-RPC, no SDK)
- `public/`: the web UI (plain ES modules, no build step)
- Tests: `npm test` (Node's built-in runner; uses a fake OpenCode server in `test/mocks.js`)

Rules: keep zero runtime dependencies; every new API route goes through the token check
in `src/server/index.js`; never log or return API keys unmasked.
