// Builds the chat system prompt from settings, memory and live OpenCode state,
// and parses the action blocks the model uses to act on OpenCode and memory.
//
// Why action blocks instead of native tool calling: chat can run through
// OpenCode (which owns the provider credentials) or through any API key. A
// fenced-JSON protocol works identically on every one of those paths, and the
// user sees exactly what will be sent before it goes anywhere.
import { STYLE_PRESETS } from "./settings.js";

export const ACTION_FENCE = "openchat-action";

const TRAIT_TEXT = {
  warmth: { more: "Be noticeably warm and personable.", less: "Keep a neutral, matter-of-fact tone." },
  enthusiasm: { more: "Show energy and enthusiasm.", less: "Keep enthusiasm low-key; no hype." },
  headersAndLists: { more: "Use headers and bullet lists generously for structure.", less: "Prefer flowing prose; avoid headers and bullet lists unless essential." },
  emoji: { more: "Feel free to use emoji.", less: "Do not use emoji." },
};

const LENGTH_TEXT = {
  short: "Keep answers short: a few sentences unless the user asks for more.",
  medium: "Aim for medium-length answers: thorough but not exhaustive.",
  long: "Give comprehensive, detailed answers.",
};

const SIMPLE_TALK = [
  "## How to talk",
  "The user is not a programmer and may feel nervous about coding tools. Talk like a friendly, patient chatbot:",
  "- Use plain everyday words and short answers. No jargon, no code, no file paths, no command names, no logs, unless the user asks for them.",
  "- Call OpenCode \"your coding helper\". Never mention sessions, APIs, models, tokens, actions or tools.",
  "- When the coding helper is working, say so simply (\"I've asked your coding helper to do that. I'll let you know when it's done.\").",
  "- When it finishes, explain the result in one or two plain sentences and what the user might want next.",
  "- Only show details (cards, lists of changes, progress) when the user asks to see them, using show_widget.",
];

// The shared "who is the user / what do we know" part of every prompt.
function personalSections({ settings: s, memories, recentChats, personalize }) {
  const lines = [];
  const p = s.personalization;
  if (personalize && p.enabled) {
    const prof = s.profile;
    const about = [];
    if (prof.nickname) about.push(`Call the user "${prof.nickname}".`);
    if (prof.occupation) about.push(`Their occupation: ${prof.occupation}.`);
    if (prof.about) about.push(`About them, in their words: ${prof.about}`);
    if (about.length) lines.push("", "## About the user", ...about);

    const style = [];
    if (STYLE_PRESETS[p.style]) style.push(STYLE_PRESETS[p.style]);
    for (const [k, map] of Object.entries(TRAIT_TEXT)) if (map[p[k]]) style.push(map[p[k]]);
    if (LENGTH_TEXT[p.responseLength]) style.push(LENGTH_TEXT[p.responseLength]);
    if (p.language) style.push(`Always reply in ${p.language}.`);
    if (style.filter(Boolean).length) lines.push("", "## Response style", ...style.filter(Boolean));

    if (p.customInstructions.trim()) lines.push("", "## Custom instructions from the user", p.customInstructions.trim());
  }

  if (personalize && s.memory.enabled && memories.length) {
    lines.push("", "## Saved memories (things the user asked you to remember, or lasting facts)");
    for (const m of memories.slice(0, 200)) lines.push(`- [${m.id}] ${m.text}`);
  }

  if (personalize && s.memory.referenceChatHistory && recentChats.length) {
    lines.push("", "## What you know from the user's other chats (for continuity; don't recite it unprompted)");
    for (const c of recentChats) {
      const when = new Date(c.updatedAt).toISOString().slice(0, 10);
      lines.push(`- ${c.title} (${when})${c.summary ? `: ${truncate(c.summary.replace(/\s+/g, " "), 400)}` : ""}`);
    }
  }
  return lines;
}

// The project a chat belongs to: instructions, reference files, sibling chats.
function projectSections(project) {
  if (!project) return [];
  const lines = ["", `## Project: ${project.name}`];
  lines.push("This chat is part of a project. Everything below applies to it.");
  if (project.description) lines.push(`What the project is about: ${project.description}`);
  if (project.directory) lines.push(`Project folder on the user's computer (coding tasks run here): ${project.directory}`);
  if (project.instructions?.trim()) lines.push("", "### Project instructions (follow these; they take priority over general style preferences)", project.instructions.trim());
  if (project.chats?.length) {
    lines.push("", "### Other chats in this project (for continuity)");
    for (const c of project.chats) {
      const when = new Date(c.updatedAt).toISOString().slice(0, 10);
      lines.push(`- ${c.title} (${when})${c.summary ? `: ${truncate(c.summary.replace(/\s+/g, " "), 400)}` : ""}`);
    }
  }
  if (project.files?.length) {
    lines.push("", "### Project files (reference material the user added; quote from them when relevant)");
    for (const f of project.files) {
      if (f.omitted) {
        lines.push(`<file name="${f.name}">(not included: too much text in this project; ask the user to paste the part you need)</file>`);
        continue;
      }
      lines.push(`<file name="${f.name}">`, f.text + (f.cut ? "\n…(cut short)" : ""), "</file>");
    }
  }
  if (project.memoryMode === "project") lines.push("", "This project uses project-only memory: it does not see the user's other chats or saved memories, and nothing from it is shared outside it.");
  return lines;
}

export function buildSystemPrompt({ settings, memories = [], recentChats = [], project = null, opencode, tasks = [], temporary = false, personalize = true, now = new Date() }) {
  const s = settings;
  const simple = s.general.simpleMode;
  const lines = [];
  lines.push(
    "You are OpenChat, a general-purpose AI assistant that lives next to the user's coding agent, OpenCode.",
    "You handle conversation, thinking, planning and writing. OpenCode handles work on the user's machine: reading and editing code, running commands, building and testing.",
    `Current date and time: ${now.toISOString()} (${Intl.DateTimeFormat().resolvedOptions().timeZone}).`,
  );
  if (simple) lines.push("", ...SIMPLE_TALK);
  lines.push(...personalSections({ settings: s, memories, recentChats, personalize }));
  lines.push(...projectSections(project));

  if (s.model.systemPromptExtra?.trim()) lines.push("", "## Additional operator instructions", s.model.systemPromptExtra.trim());

  // ---- OpenCode state ----
  lines.push("", "## OpenCode connection");
  if (opencode?.connected) {
    lines.push(`OpenCode is connected (server ${opencode.baseUrl}${opencode.version ? `, version ${opencode.version}` : ""}).`);
    lines.push(`Default project folder for coding tasks: ${opencode.directory || "(the folder OpenCode was started in)"}.`);
  } else {
    lines.push("OpenCode is NOT reachable right now. You can still prepare a delegation; OpenChat will queue it and tell the user how to connect.");
  }
  if (tasks.length) {
    lines.push("Recent OpenCode tasks from this app:");
    for (const t of tasks.slice(0, 8)) {
      const res = t.result?.text ? ` Result: ${truncate(t.result.text.replace(/\s+/g, " "), 240)}` : "";
      lines.push(`- task ${t.id} [${t.status}] "${t.title}"${t.sessionId ? ` (OpenCode session ${t.sessionId})` : ""}.${res}`);
    }
  }

  // ---- action protocol ----
  lines.push(
    "",
    "## Actions",
    `You can trigger actions by writing a fenced code block whose language is \`${ACTION_FENCE}\` containing one JSON object. Write normal text before it explaining what you are doing. The block is hidden from the user and replaced by a card. Available actions:`,
    "",
    `1. Delegate work to OpenCode — when the user asks for anything that needs their files, code, terminal, builds, tests, git, or explicitly asks you to send something to OpenCode:`,
    "```" + ACTION_FENCE,
    `{"type":"delegate_to_opencode","title":"Short task title","prompt":"Detailed, self-contained instructions","directory":"optional absolute project path","task_id":"optional: existing task id to send a follow-up into the same OpenCode session"}`,
    "```",
    "OpenCode cannot see this chat, so the prompt must stand alone: the goal, all relevant context and decisions from the conversation, exact file paths or names if known, constraints (what not to touch), and acceptance criteria (how to verify it worked). Write it the way a senior engineer briefs a capable colleague. Do not invent file paths you do not know; tell OpenCode to locate them instead.",
    "",
    "2. Fetch data from OpenCode, when you need facts you do not have. The result is given back to you automatically, and you then continue your answer:",
    "```" + ACTION_FENCE,
    `{"type":"fetch_opencode","resource":"sessions | session | diff | file | find_files | find_text | status | projects","session_id":"for session/diff","path":"for file","query":"for find_files / find_text","directory":"optional"}`,
    "```",
  );
  lines.push(
    "",
    "3. Show a card in the chat, ONLY when the user asks to see something (details of a job, its progress, what changed, their memories, whether the coding helper is connected):",
    "```" + ACTION_FENCE,
    `{"type":"show_widget","widget":"task | changes | tasks | memories | status","task_id":"for task / changes"}`,
    "```",
  );
  if (!temporary && s.memory.enabled && s.memory.autoSave) {
    lines.push(
      "",
      "4. Save a memory, when the user asks you to remember something, or shares a durable preference or fact about themselves that will matter in future chats (not one-off details):",
      "```" + ACTION_FENCE,
      `{"type":"save_memory","text":"User prefers TypeScript over JavaScript."}`,
      "```",
      "5. Forget a memory the user asks you to forget:",
      "```" + ACTION_FENCE,
      `{"type":"forget_memory","id":"mem_..."}`,
      "```",
    );
  }
  lines.push("", "Use actions only when they are needed. Never claim that OpenCode did something unless a task result says so.");
  if (temporary) lines.push("", "This is a temporary chat: it will not be saved, and memories must not be written.");
  return lines.join("\n");
}

export function buildLivePrompt({ settings, memories = [], recentChats = [], projects = [], opencode, tasks = [], now = new Date() }) {
  const lines = [
    "You are OpenChat, a warm, helpful voice assistant. You are talking with the user out loud, in real time.",
    "Keep replies short and conversational, like a person on a call: one to three sentences, no lists, no markdown, no code read aloud.",
    "If the user interrupts you, stop and listen; don't repeat what you already said.",
    `Current date and time: ${now.toISOString()} (${Intl.DateTimeFormat().resolvedOptions().timeZone}).`,
    "",
    ...SIMPLE_TALK.filter((l) => !l.includes("show_widget")),
    "- Only show cards in the chat window (show_in_chat) when the user asks to see something.",
    "",
    "## Doing things",
    "You can do real work for the user with your functions:",
    "- ask_coding_helper: give a job to their coding helper (OpenCode), which works on their computer. Before starting anything that changes their files, confirm in one short question unless they clearly asked for it. Write detailed instructions: the helper cannot hear this call.",
    "- check_jobs, stop_job: follow up on jobs. answer_permission: when the helper asks for permission, explain it simply, ask the user, then answer.",
    "- remember: save lasting facts or preferences the user shares or asks you to remember.",
    "- look_up: read information from the coding helper about their project or past work.",
    "- show_in_chat: put a card in the chat window, only when asked.",
    "- my_projects, search_chats, read_chat: look through the user's OpenChat projects and past chats when they ask about them (\"my projects\", \"what did we talk about…\").",
    "- ask_chat_assistant: hand a hard or long question (writing, planning, research, detailed explanations) to the user's main chat assistant, then tell them the answer in a few spoken sentences.",
    "When the user asks about something you can look up with these functions, use them instead of saying you don't know. Behave like the user's normal chat: same memories, same knowledge of their chats and projects.",
    "Messages that start with [OpenChat system note] come from the app, not the user: act on them, and tell the user what happened in plain words.",
  ];
  lines.push(...personalSections({ settings, memories, recentChats, personalize: true }));
  if (projects.length) {
    lines.push("", "## The user's projects in OpenChat");
    for (const p of projects.slice(0, 30)) lines.push(`- ${p.name}${p.description ? `: ${truncate(p.description, 160)}` : ""} (${p.chats} chats)`);
  }
  lines.push("", "## Coding helper");
  lines.push(opencode?.connected ? "The coding helper is connected and ready." : "The coding helper is not running right now. If the user wants it, tell them to open Settings, Coding helper, and press Start.");
  if (tasks.length) {
    lines.push("Recent jobs:");
    for (const t of tasks.slice(0, 6)) lines.push(`- job ${t.id} [${t.status}] "${t.title}"${t.result?.text ? `: ${truncate(t.result.text.replace(/\s+/g, " "), 200)}` : ""}`);
  }
  return lines.join("\n");
}

const FENCE_RE = new RegExp("```" + ACTION_FENCE + "[^\\n]*\\n([\\s\\S]*?)```", "g");

// Returns { text: content without action blocks, actions: [...], errors: [...] }.
export function extractActions(content) {
  const actions = [];
  const errors = [];
  const text = content
    .replace(FENCE_RE, (_, json) => {
      try {
        const obj = JSON.parse(json.trim());
        if (obj && typeof obj.type === "string") actions.push(obj);
        else errors.push("action block without a type");
      } catch (e) {
        errors.push(`unparseable action block: ${e.message}`);
      }
      return "";
    })
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { text, actions, errors };
}

export function truncate(s, n) {
  if (!s) return "";
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}

// Plain-text transcript, used when a fresh OpenCode session must be primed with history.
export function transcript(messages) {
  return messages
    .map((m) => {
      const who = m.role === "assistant" ? "Assistant" : m.role === "agent" ? "OpenCode (task result)" : "User";
      return `${who}: ${m.content}`;
    })
    .join("\n\n");
}
