# OpenChat — instructions for coding agents

This file is written for an AI coding agent (OpenCode, or any other) that has been
handed this repository's link and asked to **install OpenChat on the user's machine**,
or to work on its code. There is no downloadable installer: SETUP.md tells you exactly what to run.

OpenChat is a local chat app (web UI on `http://127.0.0.1:4317`) that is wired into
OpenCode two ways:

- **OpenChat → OpenCode**: OpenChat calls OpenCode's HTTP API to run coding tasks: the 2.x
  background service (found through `~/.local/state/opencode/service.json`) or a 1.x
  `opencode serve` (default `http://127.0.0.1:4096`). Chat itself runs on Google AI Studio
  (Gemini) or the providers the user adds, not on OpenCode's models.
- **OpenCode → OpenChat**: OpenCode launches OpenChat's MCP server (stdio), which gives
  OpenCode tools such as `openchat_report_task_result`, `openchat_read_conversation`,
  `openchat_send_message` and `openchat_ask_user`.

## Install, update, uninstall

**Follow [SETUP.md](SETUP.md) exactly.** It installs Node and git if needed, clones this
repo, runs `node bin/openchat.js setup --json` (which wires OpenChat into OpenCode, sets up
auto-start and login items, starts everything and verifies the connection), and gives you
the message to hand to the user. The user should not have to answer any questions.

- Update: call the MCP tool `openchat_update`, or run `node <install>/bin/openchat.js update`
  followed by `node <install>/bin/openchat.js setup --json`.
- Uninstall: `node <install>/bin/openchat.js setup --undo`, then delete the folder.

## When OpenChat sends you a task

Prompts coming from OpenChat end with a block like `OpenChat task id: task_…`. When you
finish such a task, call `openchat_report_task_result` with that id and a short summary
(what changed, how you verified it, what is left). Use `openchat_read_conversation` if you
need the chat that led to the task, `openchat_get_user_context` for the user's preferences,
and `openchat_ask_user` when you need a decision. Many OpenChat users are not programmers:
write your summaries and questions in plain words.

## Working on OpenChat's code

- `bin/openchat.js`: CLI (`start`, `setup`, `update`, `mcp`, `doctor`, `config`)
- `src/setup.js`: the setup command; `src/server/updater.js`: git-based self-update
- `src/server/`: HTTP API, storage (`~/.openchat`), chat orchestration, providers, tasks
- `src/server/projects.js`: projects (instructions, files, project-only memory, folder)
- `src/server/agents/find-opencode.js`: locates the `opencode` binary for auto-start
- `src/server/live.js` + `src/server/ws.js`: live voice (browser <-> OpenChat <-> Gemini Live)
- `src/server/agents/`: coding-agent adapters. `opencode.js` is the OpenCode adapter (1.x and
  2.x; `opencode-v2.js` finds the 2.x service and translates its API); add
  new agents by implementing the contract in `registry.js` and flipping `available: true`
- `src/mcp/server.js`: the stdio MCP server (hand-written JSON-RPC, no SDK)
- `public/`: the web UI (plain ES modules, no build step); `public/js/live.js` and
  `public/js/audio-worklet.js` are the voice client
- Tests: `npm test` (Node's built-in runner; uses a fake OpenCode server in `test/mocks.js`)

Rules: Node 22+; keep zero runtime dependencies; keep simple mode free of jargon; every new API route goes through the token check
in `src/server/index.js`; never log or return API keys unmasked.
