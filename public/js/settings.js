// Settings modal. Every control saves immediately (debounced) via PATCH /api/settings.
import { get, post, patch, del } from "./api.js";
import { h, fill, icon, toast, confirmDialog, copyText, debounce, dialog } from "./ui.js";
import { THEMES, applyAppearance } from "./theme.js";

// [id, label, simple-mode label, icon, advanced-only]
const ALL_SECTIONS = [
  ["general", "General", "General", "sliders"],
  ["appearance", "Appearance", "Look & feel", "palette"],
  ["personalization", "Personalization", "About you", "user"],
  ["memory", "Memory", "Memory", "brain"],
  ["live", "Live voice", "Live voice", "waves"],
  ["agents", "Coding helper", "Coding helper", "terminal"],
  ["models", "Models & API keys", "AI models & keys", "cpu", true],
  ["delegation", "Delegation", "Delegation", "share", true],
  ["mcp", "MCP & integrations", "MCP & integrations", "plug", true],
  ["updates", "Updates", "Updates", "download"],
  ["data", "Data controls", "Your data", "database"],
  ["shortcuts", "Keyboard shortcuts", "Keyboard shortcuts", "keyboard", true],
  ["about", "About", "About", "info"],
];
const isSimple = () => S().general.simpleMode !== false;
const showAdv = () => !isSimple() || S().general.showAdvanced;
const visibleSections = () => ALL_SECTIONS.filter((x) => !x[4] || showAdv()).map(([id, full, simpleLabel, ic]) => [id, isSimple() ? simpleLabel : full, ic]);
let SECTIONS = ALL_SECTIONS.map(([id, l, , ic]) => [id, l, ic]);

// Extra words people search for that don't appear in a section's labels.
const KEYWORDS = {
  general: "language enter send notifications sound simple beginner advanced dictation voice speed",
  appearance: "theme dark light color colour font size density width timestamps code wrap look",
  personalization: "name nickname call me occupation about custom instructions style tone traits emoji length personality",
  memory: "remember forget import export chatgpt claude history",
  live: "voice talk gemini speak microphone call audio key",
  agents: "opencode coding helper server start port password binary folder",
  models: "model api key openai anthropic openrouter provider llm",
  delegation: "tasks confirm permissions approve context",
  mcp: "integrations tools opencode access",
  updates: "update upgrade version new automatic",
  data: "export import delete archive history clear backup",
  shortcuts: "keyboard keys hotkeys",
  about: "version help",
};

let ctx = null;
let current = "general";
let query = "";
let searchToken = 0;
let bodyEl, headTitle, savedEl, navEl, searchEl;

export function openSettings(section, context) {
  ctx = context;
  current = section && SECTIONS.some(([id]) => id === section) ? section : current;
  const root = document.getElementById("modal-root");
  root.querySelector(".settings-backdrop")?.remove();
  navEl = h("nav", { class: "settings-nav", "aria-label": "Settings sections" });
  query = "";
  searchEl = h("input", { class: "input", type: "search", placeholder: "Search settings", "aria-label": "Search settings" });
  searchEl.addEventListener(
    "input",
    debounce(() => {
      query = searchEl.value.trim();
      renderNav();
      if (query) renderSearch();
      else renderSection();
    }, 160),
  );
  headTitle = h("h3", {});
  savedEl = h("span", { class: "saved" }, "saved ✓");
  bodyEl = h("div", { class: "settings-body" });
  const close = () => {
    backdrop.remove();
    document.removeEventListener("keydown", onKey, true);
    ctx.onChange();
  };
  const onKey = (e) => {
    if (e.key === "Escape" && !document.querySelector(".modal.small")) {
      e.stopPropagation();
      if (query) {
        searchEl.value = query = "";
        renderNav();
        renderSection();
      } else close();
    } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
      e.preventDefault();
      searchEl.focus();
      searchEl.select();
    }
  };
  const backdrop = h(
    "div",
    { class: "modal-backdrop settings-backdrop", onmousedown: (e) => e.target === backdrop && close() },
    h(
      "div",
      { class: "modal", role: "dialog", "aria-modal": "true", "aria-label": "Settings" },
      navEl,
      h("div", { class: "settings-main" }, h("div", { class: "settings-head" }, headTitle, savedEl, h("button", { class: "icon-btn", "aria-label": "Close settings", onclick: close }, icon("x"))), bodyEl),
    ),
  );
  root.append(backdrop);
  document.addEventListener("keydown", onKey, true);
  renderNav();
  renderSection();
  if (matchMedia("(min-width: 821px)").matches) searchEl.focus();
}

function renderNav() {
  SECTIONS = visibleSections();
  if (!SECTIONS.some(([id]) => id === current)) current = "general";
  const advInput = h("input", { type: "checkbox", checked: !!S().general.showAdvanced, "aria-label": "Show advanced settings" });
  advInput.addEventListener("change", async () => {
    await save({ general: { showAdvanced: advInput.checked } });
    renderNav();
    renderSection();
  });
  const go = (id) => {
    current = id;
    if (query) searchEl.value = query = "";
    renderNav();
    renderSection();
  };
  fill(
    navEl,
    h("h2", {}, "Settings"),
    h("div", { class: "search settings-search" }, icon("search"), searchEl),
    ...SECTIONS.map(([id, label, ic]) => h("button", { class: !query && current === id ? "active" : "", onclick: () => go(id) }, icon(ic), h("span", {}, label))),
    isSimple() ? h("label", { class: "adv-toggle" }, h("span", { class: "switch" }, advInput, h("span")), "Show advanced settings") : null,
  );
}

const S = () => ctx.getState().settings;

let flashTimer;
function flashSaved() {
  savedEl.classList.add("show");
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => savedEl.classList.remove("show"), 1200);
}

async function save(p) {
  try {
    await ctx.saveSettings(p);
    flashSaved();
  } catch (e) {
    toast(e.message, "err");
  }
}
const saveLater = debounce(save, 450);

// nested object from a dotted path: set("a.b.c", 1) -> { a: { b: { c: 1 } } }
function nest(path, value) {
  return path
    .split(".")
    .reverse()
    .reduce((acc, k) => ({ [k]: acc }), value);
}
function read(path) {
  return path.split(".").reduce((o, k) => o?.[k], S());
}

// ---------- controls ----------
function row(title, desc, control) {
  return h("div", { class: "s-row" }, h("div", { class: "lbl" }, h("div", { class: "t" }, title), desc ? h("div", { class: "d" }, desc) : null), h("div", { class: "ctl" }, control));
}
function toggle(path, title, desc, after) {
  const input = h("input", { type: "checkbox", checked: !!read(path), "aria-label": title });
  input.addEventListener("change", async () => {
    await save(nest(path, input.checked));
    after?.(input.checked);
  });
  return row(title, desc, h("label", { class: "switch" }, input, h("span")));
}
function select(path, title, desc, options, after) {
  const sel = h("select", { class: "select", "aria-label": title }, options.map(([v, l]) => h("option", { value: v, selected: String(read(path) ?? "") === String(v) }, l)));
  sel.addEventListener("change", async () => {
    await save(nest(path, sel.value));
    after?.(sel.value);
  });
  return row(title, desc, sel);
}
function seg(path, title, desc, options) {
  const wrap = h("div", { class: "seg", role: "radiogroup", "aria-label": title });
  const draw = () =>
    fill(wrap, 
      ...options.map(([v, l]) =>
        h(
          "button",
          {
            class: read(path) === v ? "on" : "",
            role: "radio",
            "aria-checked": String(read(path) === v),
            onclick: async () => {
              await save(nest(path, v));
              draw();
            },
          },
          l,
        ),
      ),
    );
  draw();
  return row(title, desc, wrap);
}
function text(path, title, desc, { placeholder = "", type = "text", number = false } = {}) {
  const inp = h("input", { class: "input", type, value: read(path) ?? "", placeholder, "aria-label": title });
  inp.addEventListener("input", () => {
    let v = inp.value;
    if (number) v = v === "" ? null : Number(v);
    saveLater(nest(path, v));
  });
  return row(title, desc, inp);
}
function area(path, title, desc, { placeholder = "", max = 3000, rows = 5 } = {}) {
  const ta = h("textarea", { class: "textarea", rows, placeholder, maxlength: max, "aria-label": title }, read(path) ?? "");
  const counter = h("div", { class: "counter" }, `${(read(path) || "").length}/${max}`);
  ta.addEventListener("input", () => {
    counter.textContent = `${ta.value.length}/${max}`;
    saveLater(nest(path, ta.value));
  });
  return h("div", { class: "s-stack" }, h("div", { class: "t" }, title), desc ? h("div", { class: "d" }, desc) : null, ta, counter);
}
function section(title, desc, ...children) {
  return h("div", { class: "s-section" }, title ? h("h4", {}, title) : null, desc ? h("p", { class: "desc" }, desc) : null, ...children);
}
function snippet(textValue) {
  return h("div", { class: "snippet" }, h("pre", {}, textValue), h("button", { class: "btn sm", onclick: () => copyText(textValue) }, icon("copy"), "Copy"));
}

// ---------- sections ----------
function renderSection() {
  const [, label] = SECTIONS.find(([id]) => id === current) || ["", "Settings"];
  headTitle.textContent = label;
  fill(bodyEl);
  const fn = { general, appearance, personalization, memory, live, models, agents, delegation, mcp, updates, data, shortcuts, about }[current];
  const token = ++searchToken;
  const out = fn();
  if (out instanceof Promise) out.then((nodes) => token === searchToken && fill(bodyEl, ...[].concat(nodes)));
  else fill(bodyEl, ...[].concat(out));
  bodyEl.scrollTop = 0;
}

// Search: render every section off-screen, keep the rows whose text matches,
// and show them grouped by section. The rows are the real controls.
async function renderSearch() {
  const token = ++searchToken;
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = (txt) => words.every((w) => txt.includes(w));
  headTitle.textContent = `Search: “${query}”`;
  const fns = { general, appearance, personalization, memory, live, models, agents, delegation, mcp, updates, data, shortcuts, about };
  const groups = [];
  for (const [id, label, ic] of SECTIONS) {
    let nodes;
    try {
      nodes = [].concat(await fns[id]());
    } catch {
      continue;
    }
    if (token !== searchToken) return;
    const box = h("div", {}, ...nodes.filter(Boolean));
    const rows = [...box.querySelectorAll(".s-row, .s-stack")].filter((el) => matches(el.textContent.toLowerCase()));
    for (const sec of box.querySelectorAll(".s-section")) {
      const head = sec.querySelector(":scope > h4");
      if (head && matches(head.textContent.toLowerCase())) for (const el of sec.querySelectorAll(".s-row, .s-stack")) if (!rows.includes(el)) rows.push(el);
    }
    const sectionHit = matches(`${label} ${KEYWORDS[id] || ""}`.toLowerCase());
    if (!rows.length && !sectionHit) continue;
    groups.push(
      h(
        "div",
        { class: "s-section search-group" },
        h(
          "button",
          {
            class: "search-group-head",
            onclick: () => {
              current = id;
              searchEl.value = query = "";
              renderNav();
              renderSection();
            },
          },
          icon(ic),
          h("span", {}, label),
          h("span", { class: "go" }, "Open section", icon("arrowRight")),
        ),
        ...rows.slice(0, 12),
      ),
    );
  }
  if (token !== searchToken) return;
  fill(bodyEl, ...(groups.length ? groups : [h("div", { class: "empty-note" }, `No settings match “${query}”.`)]));
  bodyEl.scrollTop = 0;
}

function general() {
  const voices = "speechSynthesis" in window ? speechSynthesis.getVoices() : [];
  const nodes = [
    section(
      null,
      null,
      toggle("general.simpleMode", "Simple mode", "Plain, friendly answers and no technical details unless you ask. Turn off if you're a developer.", () => {
        ctx.onChange();
        renderNav();
        renderSection();
      }),
    ),
    section(
      "Chat",
      null,
      toggle("general.sendOnEnter", "Send with Enter", "Off: Enter adds a new line and Ctrl/⌘+Enter sends."),
      toggle("general.autoScroll", "Auto-scroll", "Follow new text while a reply streams in."),
    ),
    section(
      "Notifications",
      "When OpenCode finishes a task, fails, or needs your input.",
      toggle("general.notifications", "Desktop notifications", "Shown when OpenChat is in a background tab.", async (on) => {
        if (on && "Notification" in window && Notification.permission !== "granted") {
          const p = await Notification.requestPermission();
          if (p !== "granted") toast("The browser blocked notifications for this page.", "err");
        }
      }),
      toggle("general.sound", "Sound", "Play a short chime."),
    ),
    section(
      "Voice",
      "Read aloud and dictation use your browser's built-in speech features, so nothing is sent to a third party by OpenChat.",
      select(
        "general.voice.name",
        "Read-aloud voice",
        voices.length ? null : "Your browser has not loaded any voices yet; reopen settings in a moment.",
        [["", "Browser default"], ...voices.map((v) => [v.name, `${v.name} (${v.lang})`])],
      ),
      rateControl(),
      text("general.dictationLanguage", "Dictation language", "BCP-47 code such as en-US or hi-IN. Empty = browser default.", { placeholder: "en-US" }),
    ),
  ];
  if ("speechSynthesis" in window && !voices.length) speechSynthesis.onvoiceschanged = () => current === "general" && renderSection();
  return nodes;
}

function rateControl() {
  const cur = String(S().general.voice.rate || 1);
  const sel = h("select", { class: "select", "aria-label": "Speaking rate" }, ["0.75", "1", "1.25", "1.5", "2"].map((v) => h("option", { value: v, selected: v === cur }, `${v}×`)));
  sel.addEventListener("change", () => save({ general: { voice: { rate: Number(sel.value) } } }));
  return row("Speaking rate", null, sel);
}

function appearance() {
  const grid = h("div", { class: "theme-grid" });
  const drawGrid = () =>
    fill(grid, 
      ...Object.entries(THEMES).map(([id, t]) => {
        const p = t.dark || t.light;
        return h(
          "button",
          {
            class: `theme-swatch ${S().appearance.theme === id ? "on" : ""}`,
            title: t.name,
            onclick: async () => {
              await save({ appearance: { theme: id } });
              drawGrid();
            },
          },
          h("div", { class: "prev", style: { background: p.neutral } }, h("i", { style: { background: p.primary } }), h("i", { style: { background: p.accent } }), h("i", { style: { background: p.success } }), h("i", { style: { background: p.ink } })),
          h("div", { class: "nm" }, t.name),
        );
      }),
    );
  drawGrid();
  const size = h("input", { type: "range", min: 12, max: 18, step: 1, value: S().appearance.fontSize, "aria-label": "Font size" });
  const sizeLbl = h("span", { class: "mono" }, `${S().appearance.fontSize}px`);
  size.addEventListener("input", () => {
    sizeLbl.textContent = `${size.value}px`;
    applyAppearance({ ...S().appearance, fontSize: Number(size.value) });
    saveLater({ appearance: { fontSize: Number(size.value) } });
  });
  return [
    section("Theme", "Palettes from OpenCode's own theme set, so OpenChat matches your OpenCode setup.", grid),
    section(
      null,
      null,
      seg("appearance.mode", "Mode", "System follows your OS setting.", [["dark", "Dark"], ["light", "Light"], ["system", "System"]]),
      row("Font size", null, h("div", { style: { display: "flex", gap: "8px", alignItems: "center" } }, size, sizeLbl)),
      seg("appearance.density", "Density", null, [["comfortable", "Comfortable"], ["compact", "Compact"]]),
      seg("appearance.chatWidth", "Chat width", null, [["narrow", "Narrow"], ["normal", "Normal"], ["wide", "Wide"]]),
      toggle("appearance.codeWrap", "Wrap long lines in code blocks"),
      toggle("appearance.showTimestamps", "Show message timestamps"),
      toggle("appearance.showReasoning", "Show model reasoning", "Display the model's thinking when the provider returns it."),
      toggle("appearance.showTokenUsage", "Show token usage and cost", "Under each reply, when the provider reports it."),
    ),
  ];
}

function personalization() {
  const trait = (key, label) => seg(`personalization.${key}`, label, null, [["more", "More"], ["default", "Default"], ["less", "Less"]]);
  return [
    section(null, null, toggle("personalization.enabled", "Enable customizations", "Use your profile, style and custom instructions in every new reply.")),
    section(
      "About you",
      null,
      text("profile.nickname", "What should OpenChat call you?", null, { placeholder: "Your name or nickname" }),
      text("profile.occupation", "What do you do?", null, { placeholder: "e.g. Backend engineer" }),
      area("profile.about", "More about you", "Interests, values, context that helps OpenChat help you.", { max: 1500, rows: 4, placeholder: "I work mostly in Go and TypeScript, deploy on Kubernetes…" }),
    ),
    section(
      "How OpenChat should respond",
      null,
      area("personalization.customInstructions", "Custom instructions", "Standing guidance applied to every reply.", { max: 3000, rows: 6, placeholder: "Be direct. Show code first, then explain. Push back when I'm wrong." }),
      select("personalization.style", "Base style and tone", null, [
        ["default", "Default"],
        ["concise", "Concise"],
        ["candid", "Candid (brutally honest)"],
        ["friendly", "Friendly"],
        ["professional", "Professional"],
        ["nerdy", "Nerdy"],
        ["socratic", "Socratic (teaches by asking)"],
      ]),
      trait("warmth", "Warmth"),
      trait("enthusiasm", "Enthusiasm"),
      trait("headersAndLists", "Headers and lists"),
      trait("emoji", "Emoji"),
      seg("personalization.responseLength", "Response length", null, [["auto", "Auto"], ["short", "Short"], ["medium", "Medium"], ["long", "Long"]]),
      text("personalization.language", "Response language", "Empty = reply in the language you write in.", { placeholder: "e.g. English, Hindi, Español" }),
    ),
  ];
}

async function memory() {
  const list = h("div");
  const draw = async () => {
    const items = (await get("/api/memory")).items;
    fill(list, 
      ...(items.length
        ? items.map((m) => {
            const txt = h("div", { class: "txt", contenteditable: "plaintext-only", spellcheck: "false" }, m.text);
            txt.addEventListener("blur", async () => {
              if (txt.textContent.trim() && txt.textContent.trim() !== m.text) {
                await patch(`/api/memory/${m.id}`, { text: txt.textContent.trim() });
                flashSaved();
              }
            });
            return h(
              "div",
              { class: "mem-item" },
              h("div", { style: { flex: 1 } }, txt, h("div", { class: "src" }, `${m.source} · ${new Date(m.createdAt).toLocaleDateString()}`)),
              h("button", { class: "icon-btn", "aria-label": "Delete memory", onclick: async () => (await del(`/api/memory/${m.id}`), draw()) }, icon("trash")),
            );
          })
        : [h("div", { class: "empty-note" }, "No memories yet. Tell OpenChat “remember that…” or add one below.")]),
    );
  };
  await draw();
  const add = h("input", { class: "input", placeholder: "Add a memory, e.g. “I prefer pnpm over npm”" });
  const doAdd = async () => {
    if (!add.value.trim()) return;
    await post("/api/memory", { text: add.value.trim() });
    add.value = "";
    draw();
  };
  add.addEventListener("keydown", (e) => e.key === "Enter" && doAdd());
  const depth = h("input", { class: "input", type: "number", min: 0, max: 50, value: S().memory.historyDepth, style: { width: "90px", minWidth: "0" } });
  depth.addEventListener("input", () => saveLater({ memory: { historyDepth: Number(depth.value) || 0 } }));
  return [
    section(
      null,
      "Memories are short facts about you that OpenChat includes in every chat. Turning a switch off stops OpenChat using memories; it does not delete them.",
      toggle("memory.enabled", "Reference saved memories", "Include your saved memories in chats."),
      toggle("memory.autoSave", "Let OpenChat save memories", "The assistant can save a memory when you share a lasting preference or ask it to remember something."),
      toggle("memory.referenceChatHistory", "Remember across chats", "OpenChat keeps a short note about each chat (and voice call), so it knows what you talked about elsewhere."),
      showAdv() ? row("Recent chats to reference", null, depth) : null,
    ),
    section(
      "Saved memories",
      "Click a memory to edit it.",
      list,
      h("div", { class: "inline-form" }, add, h("button", { class: "btn", onclick: doAdd }, "Add")),
    ),
    section(
      "Import & export",
      "Bring memories over from ChatGPT, Claude, Gemini or a notes file, or save yours as a file.",
      h(
        "div",
        { class: "btn-row" },
        h("button", { class: "btn primary", onclick: () => importMemoriesDialog(draw) }, icon("upload"), "Import memories"),
        h(
          "button",
          {
            class: "btn",
            onclick: async () => {
              const items = (await get("/api/memory")).items;
              ctx.download("openchat-memories.json", JSON.stringify({ memories: items.map((m) => ({ text: m.text, createdAt: m.createdAt })) }, null, 2));
            },
          },
          icon("download"),
          "Export memories",
        ),
      ),
    ),
    section(
      null,
      null,
      h(
        "div",
        {},
        h(
          "button",
          {
            class: "btn danger",
            onclick: async () => {
              if (await confirmDialog({ title: "Delete all memories?", message: "This cannot be undone.", confirmText: "Delete all", danger: true })) {
                await del("/api/memory");
                draw();
              }
            },
          },
          "Delete all memories",
        ),
      ),
    ),
  ];
}

// Paste or open a file, preview what will be saved, then import.
function importMemoriesDialog(onDone) {
  const ta = h("textarea", {
    class: "textarea",
    rows: 8,
    placeholder: "Paste your memories here: one per line, a bulleted list, or a JSON export.",
  });
  const fileIn = h("input", { type: "file", accept: ".txt,.md,.json,.csv,text/*,application/json", hidden: true });
  const preview = h("div", { class: "import-preview" });
  let items = [];
  const checks = [];
  const importBtn = h("button", { class: "btn primary", disabled: true }, "Import");
  const updateBtn = () => {
    const n = checks.filter((c) => c.checked).length;
    importBtn.disabled = !n;
    importBtn.textContent = n ? `Import ${n} ${n === 1 ? "memory" : "memories"}` : "Import";
  };
  const parse = debounce(async () => {
    if (!ta.value.trim()) {
      items = [];
      fill(preview);
      checks.length = 0;
      return updateBtn();
    }
    items = (await post("/api/memory/import", { text: ta.value, dryRun: true })).items;
    checks.length = 0;
    fill(
      preview,
      items.length
        ? h("div", { class: "import-head" }, h("b", {}, `${items.length} found`), h("span", { class: "muted" }, "Untick anything you don't want to keep."))
        : h("div", { class: "empty-note" }, "No memories found in that text yet."),
      ...items.map((t) => {
        const c = h("input", { type: "checkbox", checked: true, onchange: updateBtn });
        checks.push(c);
        return h("label", { class: "import-item" }, c, h("span", {}, t));
      }),
    );
    updateBtn();
  }, 250);
  ta.addEventListener("input", parse);
  fileIn.addEventListener("change", async () => {
    const f = fileIn.files[0];
    if (!f) return;
    if (f.size > 2 * 1024 * 1024) return toast("That file is too big (over 2 MB).", "err");
    ta.value = await f.text();
    parse();
  });
  const { close } = dialog({
    title: "Import memories",
    wide: true,
    body: [
      h(
        "details",
        { class: "how-to" },
        h("summary", {}, "Where do I get my memories?"),
        h(
          "ul",
          {},
          h("li", {}, h("b", {}, "ChatGPT: "), "Settings → Personalization → Memory → Manage. Select the list, copy it, and paste it here."),
          h("li", {}, h("b", {}, "Any assistant: "), "ask it “List everything you remember about me, one fact per line”, then paste the answer here."),
          h("li", {}, h("b", {}, "OpenChat: "), "use a memories file or a full export from another computer."),
        ),
      ),
      ta,
      h("div", { class: "btn-row" }, h("button", { class: "btn", onclick: () => fileIn.click() }, icon("file"), "Open a file…"), fileIn),
      preview,
    ],
    actions: [h("button", { class: "btn", onclick: () => close() }, "Cancel"), importBtn],
  });
  importBtn.addEventListener("click", async () => {
    const chosen = items.filter((_, i) => checks[i]?.checked);
    if (!chosen.length) return;
    importBtn.disabled = true;
    try {
      const r = await post("/api/memory/import", { items: chosen });
      toast(`Imported ${r.added} ${r.added === 1 ? "memory" : "memories"}${r.skipped ? ` (${r.skipped} already saved)` : ""}`, "ok");
      close();
      onDone?.();
    } catch (e) {
      toast(e.message, "err");
      importBtn.disabled = false;
    }
  });
}

async function models() {
  const st = ctx.getState();
  const cat = st.models;
  const opts = [["", "Automatic (OpenCode's default model)"], ...cat.models.map((m) => [m.id, `${m.group} — ${m.name}`])];
  const connWrap = h("div");
  const presets = st.boot.apiPresets;
  const drawConns = () => {
    const conns = S().connections;
    fill(connWrap, ...(conns.length ? conns.map(connCard) : [h("div", { class: "empty-note" }, "No API keys added. You only need one if you want models that OpenCode doesn't provide.")]));
  };
  const saveConns = async (conns) => {
    await save({ connections: conns });
    ctx.reloadModels();
    drawConns();
  };
  const connCard = (c) => {
    const name = h("input", { class: "input", value: c.name });
    const base = h("input", { class: "input", value: c.baseUrl, placeholder: "https://…" });
    const key = h("input", { class: "input", type: "password", value: c.apiKey, placeholder: c.preset === "ollama" || c.preset === "lmstudio" ? "not needed for local servers" : "API key", autocomplete: "off" });
    const modelsTa = h("textarea", { class: "textarea", rows: 2, style: { minHeight: "54px" }, placeholder: "model ids, comma or newline separated" }, c.models.join(", "));
    const enabled = h("input", { type: "checkbox", checked: c.enabled });
    const kind = h("select", { class: "select" }, h("option", { value: "openai", selected: c.kind === "openai" }, "OpenAI-compatible API"), h("option", { value: "anthropic", selected: c.kind === "anthropic" }, "Anthropic Messages API"));
    const collect = () => ({
      ...c,
      name: name.value,
      baseUrl: base.value.trim(),
      apiKey: key.value,
      kind: kind.value,
      enabled: enabled.checked,
      models: modelsTa.value.split(/[\s,]+/).filter(Boolean),
    });
    return h(
      "div",
      { class: `card ${c.enabled ? "" : "disabled"}` },
      h("div", { class: "card-head" }, h("span", { class: "nm" }, c.name), h("span", { class: `pill ${c.hasKey ? "ok" : ""}` }, c.hasKey ? "key saved" : "no key"), h("label", { class: "switch", title: "Enabled" }, enabled, h("span"))),
      h(
        "div",
        { class: "grid2", style: { marginTop: "10px" } },
        h("div", { class: "field" }, h("label", {}, "Name"), name),
        h("div", { class: "field" }, h("label", {}, "API type"), kind),
        h("div", { class: "field" }, h("label", {}, "Base URL"), base),
        h("div", { class: "field" }, h("label", {}, "API key (stored locally in ~/.openchat, never shown again)"), key),
      ),
      h("div", { class: "field", style: { marginTop: "8px" } }, h("label", {}, `Models (${c.models.length})`), modelsTa),
      h(
        "div",
        { class: "t-actions", style: { marginTop: "10px", display: "flex", gap: "6px", flexWrap: "wrap" } },
        h(
          "button",
          {
            class: "btn sm primary",
            onclick: async () => {
              const all = S().connections.map((x) => (x.id === c.id ? collect() : x));
              await saveConns(all);
              toast("Saved", "ok");
            },
          },
          "Save",
        ),
        h(
          "button",
          {
            class: "btn sm",
            onclick: async (e) => {
              e.target.disabled = true;
              try {
                await saveConns(S().connections.map((x) => (x.id === c.id ? collect() : x)));
                const r = await post(`/api/connections/${c.id}/models`);
                ctx.getState().settings = await get("/api/settings");
                toast(`Found ${r.models.length} models`, "ok");
                ctx.reloadModels();
                drawConns();
              } catch (err) {
                toast(err.message, "err", 6000);
                e.target.disabled = false;
              }
            },
          },
          icon("refresh"),
          "Save & fetch models",
        ),
        h(
          "button",
          {
            class: "btn sm danger",
            onclick: async () => {
              if (await confirmDialog({ title: `Remove ${c.name}?`, message: "Its API key will be deleted from this computer.", confirmText: "Remove", danger: true })) saveConns(S().connections.filter((x) => x.id !== c.id));
            },
          },
          "Remove",
        ),
      ),
    );
  };
  drawConns();
  const presetSel = h("select", { class: "select", style: { width: "auto" } }, Object.entries(presets).map(([id, p]) => h("option", { value: id }, p.name)));
  const titleOpts = [["", "Same as the chat model"], ...cat.models.filter((m) => m.source === "api").map((m) => [m.id, `${m.group} — ${m.name}`])];
  return [
    section(
      "Default chat model",
      cat.errors?.length ? `Some models could not be loaded: ${cat.errors.map((e) => `${e.source}: ${e.error}`).join("; ")}` : "Models from OpenCode use the providers and keys you already set up in OpenCode, so no extra key is needed.",
      select("model.selected", "Default model", "Used for new chats. You can switch per chat from the top bar.", opts),
      select("model.titleModel", "Title model (API keys only)", "Model used to name chats. Chats through OpenCode use OpenCode's own small model.", titleOpts),
      text("model.maxTokens", "Max output tokens", "Upper limit for each reply (API keys).", { type: "number", number: true }),
      text("model.temperature", "Temperature", "Empty = provider default. Ignored by models that don't accept it (e.g. current Claude models).", { type: "number", number: true, placeholder: "default" }),
      toggle("model.autoTitle", "Name chats automatically"),
      area("model.systemPromptExtra", "Extra system prompt", "Advanced: appended to OpenChat's system prompt for every chat.", { max: 4000, rows: 3 }),
    ),
    section(
      "Your own API keys",
      "Optional fallback for when OpenCode isn't running or doesn't have the model you want. Keys are stored only on this computer, in ~/.openchat/settings.json (file mode 600).",
      connWrap,
      h(
        "div",
        { style: { display: "flex", gap: "8px", marginTop: "10px", alignItems: "center" } },
        presetSel,
        h(
          "button",
          {
            class: "btn",
            onclick: async () => {
              const p = presets[presetSel.value];
              const conns = [...S().connections, { id: `conn_${Math.random().toString(36).slice(2, 10)}`, preset: presetSel.value, kind: p.kind, name: p.name, baseUrl: p.baseUrl, apiKey: "", models: [], enabled: true }];
              await saveConns(conns);
            },
          },
          icon("plus"),
          "Add provider",
        ),
      ),
    ),
  ];
}

// Beginner view of the coding-helper connection: is it working, and one button to fix it.
async function agentsSimple() {
  const statusEl = h("div", { class: "row-flex" }, h("span", { class: "dot" }), h("b", {}, "Checking…"));
  const startBtn = h(
    "button",
    {
      class: "btn primary",
      onclick: async (e) => {
        e.target.disabled = true;
        try {
          await post("/api/opencode/start");
          toast("Your coding helper is running", "ok");
        } catch (err) {
          toast(err.message, "err", 8000);
        }
        e.target.disabled = false;
        refresh();
        ctx.reloadModels();
      },
    },
    "Start coding helper",
  );
  const refresh = async () => {
    await ctx.refreshOcStatus();
    const s = ctx.getState().oc;
    fill(
      statusEl,
      h("span", { class: `dot ${s.connected ? "ok" : s.starting ? "busy" : "bad"}` }),
      h("b", {}, s.connected ? "Connected and ready" : s.starting ? "Starting…" : "Not running"),
    );
    startBtn.hidden = !!s.connected;
    whyEl.hidden = !!s.connected || !(s.startError || s.error);
    startRow.hidden = noteEl.hidden = !!s.connected;
    fill(whyEl, s.startError || s.error || "");
  };
  const whyEl = h("div", { class: "why", hidden: true });
  const startRow = h("div", { class: "btn-row", hidden: true }, startBtn);
  const noteEl = h("p", { class: "fine", hidden: true }, "Having OpenCode open in a terminal isn't enough: OpenChat needs OpenCode's server. Press Start (or keep “Start it automatically” on) and OpenChat runs it for you in the background.");
  refresh();
  return [
    section(
      "Your coding helper",
      "OpenChat uses OpenCode as its coding helper: it does the real work on your computer when you ask for things like a website or a fix. You don't need to open it yourself.",
      h(
        "div",
        { class: "card status-card" },
        statusEl,
        whyEl,
        startRow,
        noteEl,
      ),
      toggle("agents.opencode.autoStart", "Start it automatically", "Recommended. OpenChat starts your coding helper whenever it needs it."),
      text("agents.opencode.directory", "Folder for its work", "Where new projects and changes should go. Leave empty to use the default.", { placeholder: "e.g. /home/you/projects" }),
      text("agents.opencode.binary", "Where OpenCode is installed", "Only needed if OpenChat says it can't find OpenCode. Paste the full path to the opencode program.", { placeholder: "found automatically" }),
      toggle("delegation.confirmBeforeSend", "Ask me before starting a job", "OpenChat shows what it's about to ask for and waits for you to say go."),
    ),
  ];
}

async function agents() {
  if (isSimple() && !S().general.showAdvanced) return agentsSimple();
  const st = ctx.getState();
  const oc = S().agents.opencode;
  let catalog = [];
  try {
    catalog = (await get("/api/agents")).items;
  } catch {}
  let ocAgents = [];
  let ocModels = [];
  try {
    ocAgents = ((await get("/api/opencode/agents")) || []).filter((a) => a.mode !== "subagent" && !a.hidden);
  } catch {}
  ocModels = st.models.models.filter((m) => m.source === "opencode");
  const statusEl = h("span", { class: "pill" }, "…");
  const refresh = async () => {
    await ctx.refreshOcStatus();
    const s = ctx.getState().oc;
    statusEl.className = `pill ${s.connected ? "ok" : "bad"}`;
    statusEl.textContent = s.connected ? `connected${s.version ? ` v${s.version}` : ""}` : s.starting ? "starting…" : "not connected";
    statusEl.title = s.error || "";
    errEl.hidden = !!s.connected;
    errEl.textContent = s.startError ? `${s.error} — auto-start: ${s.startError}` : s.error || "";
  };
  const errEl = h("div", { class: "why", hidden: true });
  refresh();
  const cards = catalog.map((a) =>
    h(
      "div",
      { class: `card ${a.available ? "" : "disabled"}` },
      h("div", { class: "card-head" }, h("span", { class: "nm" }, a.name), a.available ? (a.id === "opencode" ? statusEl : null) : h("span", { class: "pill" }, "coming soon")),
      h("div", { class: "card-desc" }, a.description),
    ),
  );
  const agentOpts = [["", "OpenCode's default agent"], ...ocAgents.map((a) => [a.name, `${a.name}${a.description ? ` — ${a.description.slice(0, 60)}` : ""}`])];
  if (oc.agent && !agentOpts.some(([v]) => v === oc.agent)) agentOpts.push([oc.agent, oc.agent]);
  const modelOpts = [["", "OpenCode's default model"], ...ocModels.map((m) => [m.id.replace(/^opencode:/, ""), `${m.group.replace("OpenCode · ", "")} — ${m.name}`])];
  if (oc.model && !modelOpts.some(([v]) => v === oc.model)) modelOpts.push([oc.model, oc.model]);
  return [
    section("Connected coding agents", "OpenChat sends coding work to these agents. OpenCode is supported today; the others are on the roadmap and will appear here when their adapters land.", ...cards),
    section(
      "OpenCode connection",
      "OpenChat talks to OpenCode's HTTP server (`opencode serve`). The OpenCode terminal app does not open that port by itself, so keep auto-start on or run `opencode serve --port 4096` yourself.",
      errEl,
      toggle("agents.opencode.enabled", "Enable OpenCode"),
      text("agents.opencode.baseUrl", "Server URL", "Where `opencode serve` listens.", { placeholder: "http://127.0.0.1:4096" }),
      text("agents.opencode.username", "Username", "Only if you set OPENCODE_SERVER_PASSWORD.", { placeholder: "opencode" }),
      text("agents.opencode.password", "Password", "Only if your OpenCode server is password-protected.", { type: "password" }),
      toggle("agents.opencode.autoStart", "Start OpenCode automatically", "Run `opencode serve` in the background whenever OpenChat needs it and nothing answers."),
      text("agents.opencode.binary", "OpenCode command", "Command or full path used for auto-start. OpenChat also looks in the usual install folders.", { placeholder: "opencode" }),
      row(
        "Connection",
        null,
        h(
          "div",
          { style: { display: "flex", gap: "6px" } },
          h("button", { class: "btn sm", onclick: refresh }, "Test"),
          h(
            "button",
            {
              class: "btn sm",
              onclick: async (e) => {
                e.target.disabled = true;
                try {
                  const r = await post("/api/opencode/start");
                  toast(r.started ? "OpenCode server started" : "OpenCode is already running", "ok");
                } catch (err) {
                  toast(err.message, "err", 7000);
                }
                e.target.disabled = false;
                refresh();
                ctx.reloadModels();
              },
            },
            "Start server now",
          ),
        ),
      ),
    ),
    section(
      "Tasks sent to OpenCode",
      null,
      text("agents.opencode.directory", "Default project folder", "Absolute path of the project OpenCode should work in. Empty = the folder OpenCode was started in.", { placeholder: "/home/you/projects/app" }),
      select("agents.opencode.agent", "Agent for tasks", "Which OpenCode agent runs delegated work (build can edit files; plan only reads).", agentOpts),
      select("agents.opencode.model", "Model for tasks", null, modelOpts),
    ),
    section(
      "Chatting through OpenCode",
      `OpenChat's chats run as tool-less OpenCode sessions in ${oc.chatDirectory}, kept apart from your code projects.`,
      toggle("agents.opencode.useChatAgent", "Use the dedicated “openchat” agent", "A hidden OpenCode agent with no tools and a chat prompt. Without it, chats use OpenCode's default agent with every tool denied."),
      row(
        "Install the “openchat” agent",
        "Adds the agent to OpenCode's global config through its API. Restart OpenCode if it doesn't show up.",
        h(
          "button",
          {
            class: "btn sm",
            onclick: async () => {
              try {
                await post("/api/opencode/install-chat-agent");
                toast("Installed the openchat agent in OpenCode's global config", "ok");
              } catch (e) {
                toast(e.message, "err", 7000);
              }
            },
          },
          "Install",
        ),
      ),
      h("details", {}, h("summary", { class: "d", style: { cursor: "pointer", fontSize: "12px", color: "var(--muted)" } }, "Or add it to opencode.json yourself"), snippet(JSON.stringify({ agent: { [st.boot.chatAgent.name]: st.boot.chatAgent.config } }, null, 2))),
    ),
  ];
}

async function live() {
  const st = ctx.getState();
  const voices = [["", "Default"], ...(st.boot.liveVoices || []).map((v) => [v, v])];
  const modelSel = h("select", { class: "select", "aria-label": "Voice model" }, h("option", { value: "" }, "Automatic (best available)"));
  if (S().live.model) modelSel.append(h("option", { value: S().live.model, selected: true }, S().live.model));
  modelSel.addEventListener("change", () => save({ live: { model: modelSel.value } }));
  if (S().live.hasKey && showAdv()) {
    get("/api/live/models")
      .then((r) => {
        const cur = S().live.model;
        fill(modelSel, h("option", { value: "" }, `Automatic (${r.recommended})`), ...r.models.map((m) => h("option", { value: m.id, selected: m.id === cur }, m.id)));
      })
      .catch((e) => toast(e.message, "err", 6000));
  }
  return [
    section(
      "Talk with OpenChat",
      "Press Talk and just speak. You can interrupt it any time, and it can do things for you: ask your coding helper to build or fix something, remember things, and show you results.",
      text("live.apiKey", "Gemini API key", "Live voice uses Google Gemini. Get a free key at aistudio.google.com/apikey and paste it here. It stays on this computer.", { type: "password", placeholder: "Paste your key" }),
      select("live.voice", "Voice", null, voices),
      toggle("live.showCaptions", "Show captions", "Show what you and OpenChat say as text while you talk."),
    ),
    showAdv()
      ? section(
          "Advanced",
          null,
          row("Voice model", "Automatic is recommended. If Gemini keeps dropping a call, OpenChat reconnects and moves to the next model by itself.", modelSel),
          text("live.language", "Spoken language", "A code like en-US or hi-IN. Leave empty for automatic.", { placeholder: "automatic" }),
        )
      : null,
  ].filter(Boolean);
}

async function updates() {
  const box = h("div", { class: "card" }, h("div", { class: "empty-note" }, "Checking for updates…"));
  const draw = (st) => {
    if (!st.supported) {
      fill(box, h("div", {}, st.reason || "Updates aren't available for this install."));
      return;
    }
    fill(
      box,
      h("div", { class: "row-flex" }, h("span", { class: `dot ${st.behind ? "busy" : "ok"}` }), h("b", {}, st.behind ? `An update is ready (${st.behind} change${st.behind === 1 ? "" : "s"})` : "You're on the latest version")),
      st.offline ? h("div", { class: "warn-note", style: { marginTop: "6px" } }, st.reason) : null,
      st.behind ? h("ul", { class: "w-list" }, st.changes.map((c) => h("li", {}, c))) : null,
      st.behind
        ? h(
            "button",
            {
              class: "btn primary",
              style: { marginTop: "10px" },
              onclick: async (e) => {
                e.target.disabled = true;
                try {
                  const r = await post("/api/update/apply", {});
                  toast(r.updated ? "Updated. OpenChat is restarting…" : "Already up to date", "ok", 6000);
                } catch (err) {
                  toast(err.message, "err", 8000);
                  e.target.disabled = false;
                }
              },
            },
            "Update now",
          )
        : null,
      h("div", { class: "d", style: { marginTop: "8px", fontSize: "12px", color: "var(--muted)" } }, `Version ${ctx.getState().boot.version} · ${st.branch} @ ${st.current}`),
    );
  };
  get("/api/update/status").then(draw).catch((e) => fill(box, h("div", {}, e.message)));
  return [
    section(
      "Updates",
      "OpenChat updates itself from GitHub. You never need to download it again: it can update automatically, or you can tell your coding agent “update OpenChat”.",
      box,
      toggle("updates.auto", "Update automatically", "Installs new versions in the background when you're not in the middle of something."),
      row("Check again", null, h("button", { class: "btn sm", onclick: () => (fill(box, h("div", { class: "empty-note" }, "Checking…")), get("/api/update/status").then(draw).catch((e) => toast(e.message, "err"))) }, "Check now")),
    ),
  ];
}

function delegation() {
  return [
    section(
      null,
      "How OpenChat hands work to OpenCode. Ask in chat (“have OpenCode fix the failing test”), switch on “→ opencode” in the composer, or type /opencode to send text verbatim.",
      toggle("delegation.confirmBeforeSend", "Review prompts before sending", "Show the prompt OpenChat wrote so you can edit or cancel it before OpenCode starts."),
      toggle("delegation.includeContext", "Include chat context", "Attach a short excerpt of the conversation to the task."),
      text("delegation.maxContextMessages", "Context messages", "How many recent messages to include.", { type: "number", number: true }),
      toggle("delegation.autoSummarize", "Summarize results in chat", "When a task finishes, OpenChat explains the result and suggests next steps."),
      toggle("delegation.notifyOnComplete", "Notify when a task finishes"),
      toggle("delegation.autoApprovePermissions", "Auto-approve OpenCode permission requests", "Dangerous: OpenCode will run commands and edit files without asking you. Leave off unless you trust the project and the prompts."),
    ),
  ];
}

function mcp() {
  const cfg = JSON.stringify(ctx.getState().boot.mcpConfig, null, 2);
  return [
    section(
      "OpenChat MCP server",
      "Gives OpenCode tools to read your chats, post messages, report task results, read your profile and memories, and ask you questions. Add this to ~/.config/opencode/opencode.json (or a project's opencode.json), then restart OpenCode.",
      snippet(cfg),
    ),
    section(
      "What OpenCode may do",
      "Enforced by OpenChat's server for every MCP call.",
      toggle("mcp.allowReadConversations", "Read conversations", "openchat_list_conversations, openchat_read_conversation"),
      toggle("mcp.allowWriteMessages", "Post messages into OpenChat", "openchat_send_message"),
      toggle("mcp.allowReadMemory", "Read memories and profile", "openchat_get_user_context, openchat_search_memory"),
      toggle("mcp.allowWriteMemory", "Save memories", "openchat_save_memory"),
      toggle("mcp.allowAskUser", "Ask you questions", "openchat_ask_user"),
    ),
  ];
}

async function data() {
  const archived = (await get("/api/conversations?archived=1")).items;
  const archList = h(
    "div",
    {},
    archived.length
      ? archived.map((c) =>
          h(
            "div",
            { class: "mem-item" },
            h("div", { class: "txt" }, c.title),
            h("button", { class: "btn sm", onclick: async () => (await patch(`/api/conversations/${c.id}`, { archived: false }), ctx.reloadConversations(), renderSection()) }, "Unarchive"),
            h("button", { class: "icon-btn", "aria-label": "Delete", onclick: async () => (await del(`/api/conversations/${c.id}`), renderSection()) }, icon("trash")),
          ),
        )
      : h("div", { class: "empty-note" }, "No archived chats."),
  );
  const fileIn = h("input", { type: "file", accept: "application/json", hidden: true });
  fileIn.addEventListener("change", async () => {
    const f = fileIn.files[0];
    if (!f) return;
    try {
      const r = await post("/api/import", JSON.parse(await f.text()));
      toast(`Imported ${r.conversations} chats and ${r.memories} memories`, "ok");
      ctx.reloadConversations();
    } catch (e) {
      toast(`Import failed: ${e.message}`, "err");
    }
  });
  const boot = ctx.getState().boot;
  return [
    section(
      null,
      `Everything is stored on this computer in ${boot.dataDir}. Nothing is sent anywhere except to the model provider you chat with and to your local OpenCode.`,
      toggle("data.saveHistory", "Save chat history", "Off: every new chat is temporary and disappears when OpenChat restarts."),
    ),
    section(
      "Export and import",
      null,
      row(
        "Export data",
        "Chats, memories, tasks and settings (API keys are masked).",
        h(
          "button",
          {
            class: "btn sm",
            onclick: async () => {
              const d = await get("/api/export");
              ctx.download(`openchat-export-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(d, null, 2));
            },
          },
          icon("download"),
          "Export",
        ),
      ),
      row("Import data", "From an OpenChat export file.", h("button", { class: "btn sm", onclick: () => fileIn.click() }, icon("upload"), "Import")),
      fileIn,
    ),
    section("Archived chats", null, archList),
    section(
      "Danger zone",
      null,
      row("Archive all chats", null, h("button", { class: "btn sm", onclick: async () => (await post("/api/conversations/archive-all"), ctx.reloadConversations(), renderSection()) }, "Archive all")),
      row(
        "Delete all chats",
        "Permanently deletes every conversation.",
        h(
          "button",
          {
            class: "btn sm danger",
            onclick: async () => {
              if (await confirmDialog({ title: "Delete all chats?", message: "Every conversation will be permanently deleted. This cannot be undone.", confirmText: "Delete all", danger: true })) {
                const r = await del("/api/conversations");
                toast(`Deleted ${r.deleted} chats`, "ok");
                ctx.reloadConversations();
                renderSection();
              }
            },
          },
          "Delete all",
        ),
      ),
      row(
        "Reset settings",
        "Restore every setting to its default (API keys are kept).",
        h(
          "button",
          {
            class: "btn sm danger",
            onclick: async () => {
              if (await confirmDialog({ title: "Reset all settings?", confirmText: "Reset", danger: true })) {
                ctx.getState().settings = await post("/api/settings/reset", {});
                applyAppearance(ctx.getState().settings.appearance);
                renderSection();
              }
            },
          },
          "Reset",
        ),
      ),
    ),
  ];
}

function shortcuts() {
  const mod = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl";
  const list = [
    ["New chat", `${mod} ⇧ O`],
    ["Search chats", `${mod} K`],
    ["Settings", `${mod} ,`],
    ["Toggle OpenCode panel", `${mod} .`],
    ["Toggle sidebar", `${mod} ⇧ S`],
    ["Toggle “→ opencode” delegate mode", `${mod} ⇧ D`],
    ["Copy last reply", `${mod} ⇧ C`],
    ["Stop generating", "Esc"],
    ["Focus the message box", "⇧ Esc"],
    ["Edit your last message", "↑ (in an empty message box)"],
    ["Slash commands", "/"],
  ];
  return [section(null, null, ...list.map(([a, k]) => h("div", { class: "shortcut-row" }, h("span", {}, a), h("span", { class: "kbd" }, k))))];
}

function about() {
  const boot = ctx.getState().boot;
  return [
    section(
      "OpenChat",
      null,
      row("Version", null, h("span", { class: "mono" }, boot.version)),
      row("Data folder", null, h("span", { class: "mono", style: { fontSize: "12px" } }, boot.dataDir)),
      row("License", null, h("span", {}, "MIT")),
    ),
    section("Credits", "Theme palettes come from OpenCode's desktop UI package (@opencode-ai/ui, MIT). OpenChat is an independent project and is not affiliated with the OpenCode team."),
  ];
}
