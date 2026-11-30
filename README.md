# OpenChat

A local chat app that is wired straight into [OpenCode](https://opencode.ai). Chat with
the models you already set up in OpenCode, plan work in conversation, then have OpenChat
write a detailed prompt and hand it to OpenCode, and watch it work, approve its permission
requests, and get the result back in the chat. OpenCode can reach back too: through
OpenChat's MCP server it can read your chats, post updates, report results and ask you
questions.

**Install:** give your coding agent this repository's link and ask it to install OpenChat.
The steps it follows are in [AGENTS.md](AGENTS.md). There is no installer and no
`npm install`: OpenChat has zero dependencies and needs only Node.js 20+.

```
            ┌──────────────────────── your machine ───────────────────────┐
 browser ──▶│  OpenChat  (127.0.0.1:4317)                                 │
            │   ├─ chat ──────────────▶ OpenCode HTTP server (:4096)      │
            │   │   (OpenCode's models, tool-less session)                │
            │   ├─ tasks ─────────────▶ OpenCode sessions in your project │
            │   │   (progress, permissions, questions, diffs stream back) │
            │   └─ optional API keys ─▶ OpenAI / Anthropic / OpenRouter … │
            │                                                             │
            │  OpenCode ──launches──▶ openchat mcp (stdio) ──▶ OpenChat   │
            │   tools: report results, read chats, post messages, ask you │
            └─────────────────────────────────────────────────────────────┘
```

## What it does

### Use OpenCode's models directly
OpenCode already holds your provider credentials (Anthropic, OpenAI, OpenRouter, Copilot,
local models, …). OpenChat lists every model from OpenCode's `/config/providers` and chats
through it. No second API key is needed. Each OpenChat conversation maps to an OpenCode
session that:

- lives in a separate folder (`~/.openchat/chat-workspace`), so it never clutters your code projects
- is created with every tool **denied** at the session level (and `tools: {"*": false}` per
  prompt), so chat can never touch files
- uses a hidden, tool-less `openchat` agent when you install it (one click in Settings)

If OpenCode isn't running, or you want a model it doesn't have, add your own key for
OpenAI, Anthropic, OpenRouter, Gemini, Groq, DeepSeek, Mistral, xAI, Ollama, LM Studio, or
any OpenAI-compatible endpoint.

### Full control of OpenCode from chat
- **Delegate:** ask in plain language (“have OpenCode fix the failing auth test”), flip the
  **→ opencode** toggle, or use `/delegate`. OpenChat writes a detailed, self-contained
  prompt (goal, context, constraints, acceptance criteria), shows it for review, and sends
  it to OpenCode.
- **Send verbatim:** `/opencode <text>` skips the rewrite.
- **Watch and steer:** live tool progress, **approve or reject permission requests**, answer
  OpenCode's questions, stop a task, or follow up in the same session.
- **Results come back:** the final answer and changed files are posted into the chat, and
  OpenChat summarizes them and suggests next steps.
- **Fetch data:** the assistant can read OpenCode sessions, diffs, files and search results
  mid-answer (`fetch_opencode`) to answer questions like “what did OpenCode change?”
- **OpenCode panel:** all tasks, every session in a project, send messages into any
  session, abort, view diffs, start the OpenCode server.

### OpenCode → OpenChat (MCP server)

| Tool | What it does |
| --- | --- |
| `openchat_report_task_result` | Report the outcome of a task OpenChat sent |
| `openchat_get_task` / `openchat_list_tasks` | Read delegated tasks, their prompts and the chat context |
| `openchat_read_conversation` / `openchat_list_conversations` | Read the user's chats |
| `openchat_send_message` | Post a message into OpenChat (optionally get a reply) |
| `openchat_ask_user` / `openchat_get_answer` | Ask the user a question and wait for the answer |
| `openchat_get_user_context` | Name, occupation, custom instructions, style, memories |
| `openchat_save_memory` / `openchat_search_memory` | Read and write memories |
| `openchat_status` / `openchat_open_url` | Health and the UI's address |

Every permission is a switch in **Settings → MCP & integrations**, enforced server-side.

### Settings
- **General:** send with Enter, auto-scroll, desktop notifications, sound, read-aloud voice and rate, dictation language
- **Appearance:** 37 OpenCode themes (default OC-2), dark/light/system, font size, density, chat width, code wrap, timestamps, reasoning, token usage and cost
- **Personalization:** what to call you, occupation, about you, custom instructions, base style (default, concise, candid, friendly, professional, nerdy, Socratic), warmth, enthusiasm, headers and lists, emoji, response length, response language
- **Memory:** reference saved memories, let OpenChat save memories, reference chat history (and how much), view/edit/delete memories
- **Models & API keys:** default model, title model, max tokens, temperature, auto-title, extra system prompt, API providers with model discovery
- **Coding agents:** connected agents (OpenCode now; Claude Code, Codex CLI, Gemini CLI and Aider listed for upcoming adapters), server URL and password, auto-start, project folder, agent and model for tasks, chat agent installer
- **Delegation:** review prompts before sending, include chat context, summarize results, notifications, auto-approve permissions (off by default)
- **MCP & integrations:** config snippet, per-capability permissions for OpenCode
- **Data controls:** save history on/off, temporary chats, export/import, archived chats, archive all, delete all, reset
- **Keyboard shortcuts, About**

Also: chat search (titles and content), pin, rename, archive, export a chat as Markdown,
edit and resend, regenerate, stop, image and text-file attachments, voice dictation,
read aloud, slash commands, and a mobile layout.

## Running it yourself

```bash
node bin/openchat.js start --open    # web UI on http://127.0.0.1:4317
node bin/openchat.js doctor          # check Node, OpenChat and OpenCode; print the MCP config
node bin/openchat.js config          # print the opencode.json snippet
opencode serve --port 4096           # OpenCode's server, which OpenChat connects to
```

Environment variables: `OPENCHAT_PORT` (default 4317), `OPENCHAT_HOME` (default
`~/.openchat`), `OPENCHAT_AUTOSTART=0` (stops the MCP server starting the app).

## Security model

- Listens on `127.0.0.1` only.
- Every API call needs a random bearer token from `~/.openchat/token` (mode 600). The
  browser gets it inside the served page, which other origins cannot read; the MCP
  server reads the file.
- The `Host` header must be localhost (blocks DNS rebinding), cross-origin requests are
  refused, and the page ships with a strict Content-Security-Policy.
- API keys and the OpenCode password live in `~/.openchat/settings.json` (mode 600) and
  are only ever returned masked.
- Chat sessions in OpenCode deny all tools. Delegated tasks use OpenCode's normal
  permission prompts, relayed to you, and auto-approve is off by default.

## Development

```bash
npm test
```

The suite runs OpenChat against a fake OpenCode server (`test/mocks.js`) whose endpoints
and event shapes follow the generated types of `@opencode-ai/sdk` 1.19.6, a fake
OpenAI-compatible API, and the real MCP server over stdio.

**Known limits:** OpenChat has been tested against that fake, not yet against a live
OpenCode build. OpenCode's server API changes quickly; if something breaks, the adapter
is `src/server/agents/opencode.js`. Read-aloud and dictation depend on your browser's
speech support.

## License

MIT. Theme palettes come from OpenCode's `@opencode-ai/ui` package (MIT). OpenChat is an
independent project, not affiliated with the OpenCode team.
