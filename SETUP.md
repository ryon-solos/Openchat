# OpenChat setup — exact steps for AI agents

You are an AI coding agent (usually OpenCode) and the user gave you this repository's
link. Your job: make OpenChat **fully working with no further questions to the user**.
When you finish, the user opens OpenChat and can chat, talk, and have you (OpenCode)
do work for them. Do every step in order. Every step has a check; do not skip checks.

The user is probably not technical. Do not ask them to run commands, edit files, or
choose options. Make the default choices below yourself. Only report back at the end.

---

## Step 1 — Node.js 22 or newer

```bash
node --version
```

If the major version is 22 or higher, continue. If Node is missing or older, install the
current LTS with the system's usual installer, then re-check:

- macOS: `brew install node` (if Homebrew exists), otherwise the official installer from nodejs.org
- Windows: `winget install OpenJS.NodeJS.LTS`
- Linux: the distribution's package manager if it offers 22+, otherwise nvm (`nvm install --lts`)

## Step 2 — Git

```bash
git --version
```

Git is required so OpenChat can update itself later. If it is missing, install it the same
way (`brew install git`, `winget install Git.Git`, `apt install git` / `dnf install git`).

## Step 3 — Get OpenChat

Install location (use this unless the user named another one):

- macOS / Linux: `~/.local/share/openchat`
- Windows: `%LOCALAPPDATA%\openchat`

If that folder **already contains OpenChat**, do not clone again: run the update in
"Updating" below, then continue with Step 4. Otherwise:

```bash
git clone https://github.com/ryon-solos/Openchat.git ~/.local/share/openchat
```

There is **no `npm install`**: OpenChat has no dependencies.

Check: `~/.local/share/openchat/bin/openchat.js` exists.

## Step 4 — Run the setup command

```bash
node ~/.local/share/openchat/bin/openchat.js setup --json
```

This one command does all of the wiring, safely and repeatably:

1. registers OpenChat's MCP server and the tool-less `openchat` chat agent in OpenCode's
   global config (`~/.config/opencode/opencode.json`, or `opencode.jsonc` if that exists),
   merging with what is there and saving a timestamped backup next to it
2. tells OpenChat to start OpenCode's server automatically and connect to it
3. adds OpenChat to the user's login items and app menu (Linux `.desktop` files,
   macOS LaunchAgent, Windows Startup/Start-menu scripts)
4. starts OpenChat and waits until it is connected to OpenCode

Optional flags:

- `--opencode-bin=/full/path/to/opencode`: use when OpenCode is not on the PATH (for example
  it runs from a desktop app). Find it with `which opencode` / `where opencode`, or look in
  `~/.opencode/bin/`.
- `--gemini-key=KEY`: if the user already gave you a Google Gemini API key, pass it: it powers
  chat and live voice. Never invent or search for a key.
- `--no-login-item`: only if the user explicitly does not want OpenChat to start at login.

**Check the JSON output.** It looks like:

```json
{ "ok": true, "url": "http://127.0.0.1:4317", "steps": [ { "name": "...", "status": "ok" } ] }
```

- `"ok": true` and every step `ok`, `skip` or `warn`: continue.
- A step `warn` named **OpenCode** ("not found"): rerun with `--opencode-bin=…` (see above).
- A step `warn` "OpenChat is connected to OpenCode" ("not yet"): run
  `node ~/.local/share/openchat/bin/openchat.js doctor`. If OpenCode's server is password
  protected (`OPENCODE_SERVER_PASSWORD` set), the user's password must go in OpenChat →
  Settings → Coding helper → advanced; otherwise wait 20 seconds and run doctor again.
- `"ok": false`: read the failing step's `detail`, fix that one thing, run setup again.
  Setup is safe to run any number of times.

## Step 5 — Verify

```bash
curl -s http://127.0.0.1:4317/api/health
node ~/.local/share/openchat/bin/openchat.js doctor
```

Expected: `{"ok":true,"app":"openchat",...}`, and doctor shows `OK` for Node.js, the
OpenChat app and the OpenCode server.

## Step 6 — Hand over to the user

Tell the user, in plain words (adapt, but keep it this simple):

> OpenChat is set up. Open **http://127.0.0.1:4317** in your browser (it's also in your
> app menu, and it starts by itself when you log in). Just type or press **Talk** to speak.
> When you ask for something to be built or fixed, OpenChat asks me to do it and tells you
> when it's done. The first time it opens, it asks for a free Google AI Studio key (get it
> at aistudio.google.com/apikey): that key powers chat and voice. Please restart OpenCode
> once so it connects.

Do not explain the technical details unless the user asks.

---

## Updating

OpenChat updates itself (Settings → Updates, automatic by default). When the user asks you
to update it, either call the MCP tool **`openchat_update`**, or run:

```bash
node ~/.local/share/openchat/bin/openchat.js update
node ~/.local/share/openchat/bin/openchat.js setup --json
```

`update` fast-forwards the git clone and restarts the running app; nothing is downloaded
again. Running `setup` afterwards keeps OpenCode's config in step with the new version
(it is idempotent). If `update` reports local edits or diverged history, do not force it:
tell the user what it said.

After an update, tell the user to restart OpenCode so it loads the updated OpenChat tools.

## Uninstalling

```bash
node ~/.local/share/openchat/bin/openchat.js setup --undo
```

Then delete the install folder. The user's chats, memories and settings stay in
`~/.openchat`; delete that folder only if the user asks to remove their data too.

## Reference

| Thing | Where |
| --- | --- |
| Web app | `http://127.0.0.1:4317` (`OPENCHAT_PORT` to change) |
| User data | `~/.openchat` (`OPENCHAT_HOME` to change) |
| OpenCode config edited by setup | `~/.config/opencode/opencode.json` (or `.jsonc`) |
| OpenCode server OpenChat connects to | `http://127.0.0.1:4096` |
| Logs and checks | `node bin/openchat.js doctor` |
