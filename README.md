# OpenChat

A local chat app that is wired straight into [OpenCode](https://opencode.ai). Chat with
the models you already set up in OpenCode, plan work in conversation, then have OpenChat
write a detailed prompt and hand it to OpenCode, and watch it work, approve its permission
requests, and get the result back in the chat. OpenCode can reach back too: through
OpenChat's MCP server it can read your chats, post updates, report results and ask you
questions.

Made for people who find coding agents intimidating: in **simple mode** (the default)
OpenChat answers like a friendly chatbot, calls OpenCode "your coding helper", and only
shows technical details when you ask to see them. Or press **Talk** and just speak.

**Install:** give your coding agent (OpenCode) this repository's link and say "install
this". It follows [SETUP.md](SETUP.md), which ends with OpenChat running, connected to
OpenCode, starting at login, and in your app menu, with no questions for you. There is no
`npm install`: OpenChat has zero dependencies and needs only Node.js 22+ and git.

**Update:** automatic, or tell your agent "update OpenChat". It pulls the new version
and restarts; nothing is downloaded again.

```
            ┌──────────────────────── your machine ───────────────────────┐
 browser ──▶│  OpenChat  (127.0.0.1:4317)                                 │
            │   ├─ chat ──────────────▶ Google AI Studio (Gemini, default) │
            │   │                       or any provider you add a key for│
            │   ├─ tasks ─────────────▶ OpenCode HTTP server (:4096)      │
            │   │   (progress, permissions, questions, diffs stream back) │
            │   └─ local models ──────▶ Ollama / LM Studio / FreeLLMAPI … │
            │                                                             │
            │  OpenCode ──launches──▶ openchat mcp (stdio) ──▶ OpenChat   │
            │   tools: report results, read chats, post messages, ask you │
            └─────────────────────────────────────────────────────────────┘
```

## What it does

### Live voice (Gemini)
Press **Talk** and have a real-time spoken conversation. Interrupt it mid-sentence and it
stops and listens. It can *do things* while you talk: ask your coding helper to build or
fix something (and tell you out loud when it's done), answer the helper's permission
questions by voice ("yes, go ahead"), save memories, look things up, and show cards in the
chat when you ask. An animated visualiser reacts to your voice and to OpenChat's.

- Uses Google's Gemini Live API with your own free key (Settings → Live voice). The key
  stays on your computer: the browser talks to OpenChat, and OpenChat talks to Gemini.
- Picks the best live-capable model automatically. If Gemini drops a call (it sometimes
  closes with "CONTENT_TYPE_AUDIO is not supported" right after a function call), OpenChat
  reconnects with the conversation so far, and moves to the next model if it keeps happening.
- Works like the normal chat: same memories, it can look through your projects and past
  chats, and it can hand a long or hard question to your main chat model and read you the answer.
- Every call is saved as a chat with a transcript, and feeds the shared memory.

### App icon
OpenChat has its own icon in the browser tab, as an installable web app, and in your app
menu: a `.desktop` entry on Linux, a Start-menu shortcut on Windows, and
`~/Applications/OpenChat.app` on macOS. The launcher opens OpenChat in its own window
(Chrome, Edge or Brave in app mode) so the icon shows in the taskbar or Dock; turn that off
in Settings → General → "Open in its own window". Rebuild the icon files from
`public/icons/openchat.svg` with `node scripts/build-icons.mjs` (needs Playwright).

### Projects
Group chats into projects, like ChatGPT Projects. Each project has its own home page with:

- **Instructions** that every chat in the project follows
- **Files** (text, notes, code) that its chats can read and quote
- **Chats**: start a new one from the project page, or move existing chats in and out
- **Memory**: *Default* (uses your saved memories and other chats) or *Project-only*
  (the project sees only its own chats, and nothing leaks out)
- **Project folder**: coding-helper jobs started from the project run there

OpenCode can read projects through the `openchat_list_projects` and `openchat_get_project` MCP tools.

### Memory that follows you across chats
Saved memories go into every chat and every voice call. OpenChat also writes a short note
about each conversation, so in a new chat it knows what you discussed elsewhere. Memories
saved during a voice call show up in text chats right away, and the other way round.

**Import memories** from ChatGPT, Claude, Gemini or a notes file (Settings → Memory →
Import): paste a list or open a file, untick anything you don't want, and import.
Duplicates are skipped. You can export your memories as a file too.

### Models: Gemini by default, any provider you like
- **Google AI Studio (Gemini) is built in and required.** On first start OpenChat asks for
  the free key (aistudio.google.com/apikey); the same key powers live voice. Gemini answers
  every chat until you pick something else.
- **Add providers with your own keys** (Settings → AI models & keys): FreeLLMAPI
  (recommended: free, pools many free tiers behind one key), OpenRouter, NVIDIA NIM,
  TokenRouter, DeepSeek, Anthropic, OpenAI, Kimi, Z.ai, Groq, Mistral, xAI, or any
  OpenAI-compatible server. Each comes with a starter list of model names you can edit;
  nothing has to be fetched (a "Load list from provider" button is there if you want it).
- **Pick the model** per chat from the small menu in the message box (with search), or set a default.
- **Only models that work are listed.** OpenChat sends each model a one-word test and hides
  the ones your keys can't use (for example paid-only models on a free Gemini key, or a
  provider account with no credit). The hidden ones are one click away with the reason.
  It re-checks daily, or press "Check now" in Settings → AI models & keys.
- **Show all models:** a per-provider switch that lists every model the provider offers.
  On FreeLLMAPI it lets you pick a specific model instead of `auto`; on OpenRouter, paid
  models are marked unavailable when your account has no credit.
- **FreeLLMAPI:** install it (desktop app or Docker), add a few free provider keys in its
  dashboard, and paste its unified key (`freellmapi-…`) into OpenChat. The desktop app
  listens on port 31415 and Docker on 3001; OpenChat finds whichever is running.
- **Local models:** "Detect models on this computer" finds Ollama, LM Studio, Jan,
  llama.cpp, vLLM, GPT4All, KoboldCpp, FreeLLMAPI and TokenRouter on their usual ports and
  connects them in one click.
- **Search the web:** the globe button (or a setting, for every message). Gemini uses Google
  Search, Claude and OpenRouter use their own search tools, and for every other provider
  OpenChat searches the web itself and hands the model the results. Answers show their
  sources as links.

OpenCode is only the coding helper now: chat doesn't use OpenCode's models. OpenChat works
with both OpenCode generations and finds whichever is running by itself:

- **OpenCode 2.x** runs a background service that writes its address and password to
  `~/.local/state/opencode/service.json`. OpenChat reads that file, logs in, and uses the
  2.x API (`/api/...`). If the service isn't running, Start (or auto-start) runs
  `opencode service start`.
- **OpenCode 1.x** uses `opencode serve` on port 4096 (or the address in Settings); Start
  runs it in the background and logs to `~/.openchat/opencode-serve.log`.

Auto-start is on by default (Settings → Coding helper). OpenChat finds the `opencode`
program even when your login PATH doesn't include it. Setup registers the OpenChat tools in
the config layout your OpenCode version reads (`mcp.servers` on 2.x, `mcp` on 1.x), and the
first start after an update fixes that entry and your launchers automatically.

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
| `openchat_list_projects` / `openchat_get_project` | Read projects: instructions, files, chats, folder |
| `openchat_send_message` | Post a message into OpenChat (optionally get a reply) |
| `openchat_ask_user` / `openchat_get_answer` | Ask the user a question and wait for the answer |
| `openchat_get_user_context` | Name, occupation, custom instructions, style, memories |
| `openchat_save_memory` / `openchat_search_memory` | Read and write memories |
| `openchat_update` | Update OpenChat from GitHub and restart it |
| `openchat_status` / `openchat_open_url` | Health and the UI's address |

Every permission is a switch in **Settings → MCP & integrations**, enforced server-side.

### Settings
In simple mode only the everyday sections show; "Show advanced settings" reveals the rest.

- **Simple mode** (General): plain-language replies, no technical details unless asked
- **Live voice:** Gemini key, voice, captions; advanced: model and spoken language
- **Updates:** automatic updates, check now, update now, what's new
- **General:** send with Enter, auto-scroll, desktop notifications, sound, read-aloud voice and rate, dictation language
- **Appearance:** 37 OpenCode themes (default OC-2), dark/light/system, font size, density, chat width, code wrap, timestamps, reasoning, token usage and cost
- **Personalization:** what to call you, occupation, about you, custom instructions, base style (default, concise, candid, friendly, professional, nerdy, Socratic), warmth, enthusiasm, headers and lists, emoji, response length, response language
- **Search settings:** type in the box at the top of Settings (or press Ctrl/⌘+F there) to find any setting
- **Memory:** reference saved memories, let OpenChat save memories, reference chat history (and how much), view/edit/delete memories, import and export
- **Models & API keys:** default model, title model, max tokens, temperature, auto-title, extra system prompt, API providers with model discovery
- **Coding helper:** connected agents (OpenCode now; Claude Code, Codex CLI, Gemini CLI and Aider listed for upcoming adapters), server URL and password, auto-start, project folder, agent and model for tasks, chat agent installer
- **Delegation:** review prompts before sending, include chat context, summarize results, notifications, auto-approve permissions (off by default)
- **MCP & integrations:** config snippet, per-capability permissions for OpenCode
- **Data controls:** save history on/off, temporary chats, export/import, archived chats, archive all, delete all, reset
- **Keyboard shortcuts, About**

Also: chat search (titles and content), pin, rename, archive, export a chat as Markdown,
edit and resend, regenerate, stop, image and text-file attachments, voice dictation,
read aloud, slash commands, and a mobile layout.

## Running it yourself

```bash
node bin/openchat.js setup           # wire everything up (what SETUP.md runs)
node bin/openchat.js update          # pull the latest version and restart
node bin/openchat.js start --open    # web UI on http://127.0.0.1:4317
node bin/openchat.js doctor          # check Node, OpenChat and OpenCode; print the MCP config
node bin/openchat.js config          # print the opencode.json snippet
opencode serve --port 4096           # OpenCode's server, which OpenChat connects to
```

Environment variables: `OPENCHAT_PORT` (default 4317), `OPENCHAT_HOME` (default
`~/.openchat`), `OPENCHAT_AUTOSTART=0` (stops the MCP server starting the app),
`OPENCHAT_NO_AUTO_UPDATE=1` (disables background update checks).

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
OpenAI-compatible API, a fake Gemini Live endpoint whose messages follow `@google/genai`
3.6.1, real temporary git repositories for the updater, and the real MCP server over stdio.

**Known limits:** OpenChat has been tested against those fakes, not yet against a live
OpenCode build or the real Gemini service. OpenCode's server API changes quickly; if something breaks, the adapter
is `src/server/agents/opencode.js`. Read-aloud and dictation depend on your browser's
speech support.

## License

MIT. Theme palettes come from OpenCode's `@opencode-ai/ui` package (MIT). OpenChat is an
independent project, not affiliated with the OpenCode team.
