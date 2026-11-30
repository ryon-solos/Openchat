import { get, post, patch, del, streamChat, subscribe } from "./api.js";
import { h, fill, icon, toast, popover, closePopover, menuItems, confirmDialog, promptDialog, copyText, timeAgo, debounce, dialog } from "./ui.js";
import { renderMarkdown, visibleText } from "./markdown.js";
import { applyAppearance } from "./theme.js";
import { openSettings } from "./settings.js";
import { openLive, isLiveOpen } from "./live.js";

// Simple mode: plain language and no technical details unless asked.
const simple = () => S.settings?.general.simpleMode !== false;

// ---------------------------------------------------------------- state
const S = {
  boot: null,
  settings: null,
  conversations: [],
  currentId: null,
  current: null,
  models: { models: [], errors: [], defaultModel: null },
  webSearch: null, // null = follow Settings → Models; true/false = toggled in the composer
  modelOverride: null, // model picked for the next new chat
  temporary: false,
  delegate: false,
  sending: null, // { convId, ctrl }
  live: new Map(), // assistant messageId -> { convId, raw, reasoning, el }
  tasks: new Map(),
  questions: [],
  oc: { connected: false, version: null, events: false, baseUrl: "" },
  panelOpen: localStorage.getItem("oc.panel") === "1",
  panelTab: "tasks",
  panelSession: null,
  panelDir: null, // null = not chosen yet: use the configured project folder
  sidebarCollapsed: localStorage.getItem("oc.sidebar") === "0",
  attachments: [],
  search: "",
  searchResults: null,
  projects: [],
  projectColors: [],
  home: null, // project shown on the project home page: { ...project, chats }
  projectsOpen: localStorage.getItem("oc.projects") !== "0",
};
window.__openchat = S; // handy for debugging in devtools

const $ = (id) => document.getElementById(id);
const app = $("app");

// ---------------------------------------------------------------- boot
async function init() {
  S.boot = await get("/api/bootstrap");
  S.settings = S.boot.settings;
  applyAppearance(S.settings.appearance);
  buildSidebar();
  buildComposer();
  renderTopbar();
  renderThread();
  applyLayout();
  await Promise.all([loadConversations(), loadProjects(), loadTasks(), loadQuestions(), refreshOcStatus()]);
  loadModels();
  subscribe(onServerEvent);
  window.addEventListener("hashchange", route);
  route();
  setInterval(refreshOcStatus, 15000);
}

async function loadConversations() {
  const r = await get("/api/conversations");
  S.conversations = r.items.filter((c) => !c.temporary);
  renderConvList();
}
async function loadProjects() {
  try {
    const r = await get("/api/projects");
    S.projects = r.items;
    S.projectColors = r.colors;
  } catch {
    S.projects = [];
  }
  renderConvList();
  if (S.home) {
    const fresh = S.projects.find((p) => p.id === S.home.id);
    if (!fresh) return newChat();
  }
  renderTopbar();
}
const projectOf = (id) => (id ? S.projects.find((p) => p.id === id) : null);
async function loadTasks() {
  const r = await get("/api/tasks");
  S.tasks = new Map(r.items.map((t) => [t.id, t]));
  renderPanel();
  renderTopbar();
}
async function loadQuestions() {
  S.questions = (await get("/api/questions")).items;
  renderQuestions();
}
async function loadModels(refresh = false) {
  try {
    S.models = await get(`/api/models${refresh ? "?refresh=1" : ""}`);
  } catch (e) {
    S.models = { models: [], errors: [{ source: "app", error: e.message }] };
  }
  renderTopbar();
  if (composerBar) renderComposerBar();
  S.redrawModelMenu?.();
}
async function refreshOcStatus() {
  const was = S.oc.connected;
  try {
    S.oc = await get("/api/opencode/status");
  } catch {
    S.oc = { connected: false };
  }
  const first = !S.ocChecked;
  S.ocChecked = true;
  if ((first || was !== S.oc.connected) && !S.current) renderThread();
  renderSideFooter();
  renderPanelStatus();
}

function route() {
  const m = /^#\/c\/([a-z]+_[a-z0-9]+)$/i.exec(location.hash);
  const p = /^#\/p\/(proj_[a-z0-9]+)$/i.exec(location.hash);
  if (m && m[1] !== S.currentId) openConversation(m[1]);
  else if (p && S.home?.id !== p[1]) openProject(p[1]);
  else if (!m && !p && (S.home || (S.currentId && !S.current?.temporary))) newChat(false);
}

// ---------------------------------------------------------------- layout
function applyLayout() {
  app.classList.toggle("panel-open", S.panelOpen);
  app.classList.toggle("sidebar-collapsed", S.sidebarCollapsed);
  renderPanel();
}
function togglePanel(force) {
  S.panelOpen = force ?? !S.panelOpen;
  localStorage.setItem("oc.panel", S.panelOpen ? "1" : "0");
  applyLayout();
}
function toggleSidebar() {
  if (matchMedia("(max-width: 820px)").matches) {
    const open = !app.classList.contains("sidebar-open");
    app.classList.toggle("sidebar-open", open);
    $("scrim").hidden = !open;
  } else {
    S.sidebarCollapsed = !S.sidebarCollapsed;
    localStorage.setItem("oc.sidebar", S.sidebarCollapsed ? "0" : "1");
    applyLayout();
    renderTopbar();
  }
}
$("scrim").addEventListener("click", () => {
  app.classList.remove("sidebar-open");
  $("scrim").hidden = true;
});
function closeMobileSidebar() {
  app.classList.remove("sidebar-open");
  $("scrim").hidden = true;
}

// ---------------------------------------------------------------- sidebar
let convListEl, sideFooterEl, searchInput;
function buildSidebar() {
  searchInput = h("input", { class: "input", placeholder: "Search chats", "aria-label": "Search chats", type: "search" });
  searchInput.addEventListener(
    "input",
    debounce(async () => {
      S.search = searchInput.value.trim();
      S.searchResults = S.search ? (await get(`/api/conversations?q=${encodeURIComponent(S.search)}`)).items.filter((c) => !c.temporary) : null;
      renderConvList();
    }, 220),
  );
  convListEl = h("nav", { class: "conv-list" });
  sideFooterEl = h("div", { class: "side-footer" });
  fill($("sidebar"), 
    h(
      "div",
      { class: "brand" },
      h("span", { class: "brand-mark" }, "open", h("b", {}, "chat")),
      h("span", { class: "spacer" }),
      h("button", { class: "icon-btn", title: "Hide sidebar", "aria-label": "Hide sidebar", onclick: toggleSidebar }, icon("sidebar")),
    ),
    h(
      "div",
      { class: "side-actions" },
      h("button", { class: "btn", onclick: () => newChat() }, icon("plus"), "New chat", h("span", { class: "kbd" }, isMac() ? "⌘⇧O" : "Ctrl⇧O")),
      h("div", { class: "search" }, icon("search"), searchInput),
    ),
    convListEl,
    sideFooterEl,
  );
  renderSideFooter();
}

function groupOf(ts) {
  const d = new Date(ts);
  const now = new Date();
  const day = 86400000;
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (ts >= startToday) return "Today";
  if (ts >= startToday - day) return "Yesterday";
  if (ts >= startToday - 7 * day) return "Previous 7 days";
  if (ts >= startToday - 30 * day) return "Previous 30 days";
  return d.toLocaleString(undefined, { month: "long", year: "numeric" });
}

function renderProjects() {
  if (S.searchResults) return [];
  const head = h(
    "div",
    { class: "conv-group with-action" },
    h(
      "button",
      {
        class: "group-toggle",
        "aria-expanded": String(S.projectsOpen),
        onclick: () => {
          S.projectsOpen = !S.projectsOpen;
          localStorage.setItem("oc.projects", S.projectsOpen ? "1" : "0");
          renderConvList();
        },
      },
      h("span", { class: `caret ${S.projectsOpen ? "open" : ""}` }, icon("chevron")),
      "Projects",
    ),
    h("button", { class: "icon-btn xs", title: "New project", "aria-label": "New project", onclick: () => projectDialog() }, icon("plus")),
  );
  if (!S.projectsOpen) return [head];
  const items = S.projects.map((p) =>
    h(
      "div",
      {
        class: `conv-item project-item ${S.home?.id === p.id || (S.current?.projectId === p.id && !S.home) ? "active" : ""}`,
        role: "link",
        tabindex: "0",
        onclick: () => (location.hash = `#/p/${p.id}`),
        onkeydown: (e) => e.key === "Enter" && (location.hash = `#/p/${p.id}`),
      },
      projectBadge(p),
      h("span", { class: "title" }, p.name),
      p.chatCount ? h("span", { class: "count" }, String(p.chatCount)) : null,
    ),
  );
  if (!items.length) items.push(h("button", { class: "conv-item ghost-item", onclick: () => projectDialog() }, icon("folderPlus"), h("span", { class: "title" }, "New project")));
  return [head, ...items];
}

function projectBadge(p, big = false) {
  return h("span", { class: `proj-badge c-${p.color || "accent"} ${big ? "big" : ""}`, "aria-hidden": "true" }, p.emoji || icon("folder"));
}

function renderConvList() {
  if (!convListEl) return;
  const list = S.searchResults ?? S.conversations.filter((c) => !c.archived && !c.projectId);
  const nodes = [...renderProjects()];
  if (!list.length) {
    nodes.push(h("div", { class: "conv-group" }, S.search ? "Results" : "Chats"), h("div", { class: "empty-note" }, S.search ? "No chats match." : "No chats yet."));
    fill(convListEl, ...nodes);
    return;
  }
  const pinned = S.searchResults ? [] : list.filter((c) => c.pinned);
  if (pinned.length) {
    nodes.push(h("div", { class: "conv-group" }, "Pinned"));
    pinned.forEach((c) => nodes.push(convItem(c)));
  }
  let last = null;
  for (const c of list) {
    if (pinned.includes(c)) continue;
    const g = S.searchResults ? "Results" : groupOf(c.updatedAt);
    if (g !== last) {
      nodes.push(h("div", { class: "conv-group" }, g));
      last = g;
    }
    nodes.push(convItem(c));
  }
  fill(convListEl, ...nodes);
}

function convItem(c) {
  const menuBtn = h("button", { class: "icon-btn menu-btn", "aria-label": "Chat options", "aria-haspopup": "menu", onclick: (e) => (e.stopPropagation(), convMenu(menuBtn, c)) }, icon("dots"));
  return h(
    "div",
    {
      class: `conv-item ${c.id === S.currentId ? "active" : ""}`,
      role: "link",
      tabindex: "0",
      "data-id": c.id,
      onclick: () => (location.hash = `#/c/${c.id}`),
      onkeydown: (e) => e.key === "Enter" && (location.hash = `#/c/${c.id}`),
    },
    h(
      "span",
      { class: "title" },
      c.title,
      c.snippet || (S.searchResults && projectOf(c.projectId))
        ? h("span", { class: "snippet" }, [projectOf(c.projectId) && S.searchResults ? `${projectOf(c.projectId).name} · ` : "", c.snippet || ""].join(""))
        : null,
    ),
    c.source === "opencode" ? h("span", { class: "badge-src", title: "Started by OpenCode" }, "oc") : null,
    menuBtn,
  );
}

function convMenu(anchor, c) {
  popover(
    anchor,
    menuItems([
      { icon: "edit", text: "Rename", onClick: () => renameConv(c) },
      { icon: "pin", text: c.pinned ? "Unpin" : "Pin", onClick: () => patchConv(c.id, { pinned: !c.pinned }) },
      { icon: "move", text: c.projectId ? "Move to another project" : "Add to project", onClick: () => moveToProject(c, anchor) },
      { icon: "archive", text: c.archived ? "Unarchive" : "Archive", onClick: () => patchConv(c.id, { archived: !c.archived }) },
      { icon: "download", text: "Export as Markdown", onClick: () => exportConv(c.id) },
      "-",
      { icon: "trash", text: "Delete", danger: true, onClick: () => deleteConv(c) },
    ]),
    { align: "end" },
  );
}

function moveToProject(c, anchor) {
  const items = [{ label: "Move to" }];
  for (const p of S.projects) if (p.id !== c.projectId) items.push({ text: p.name, icon: "folder", onClick: () => doMove(c, p.id) });
  items.push({ icon: "folderPlus", text: "New project…", onClick: () => projectDialog({ moveChat: c }) });
  if (c.projectId) items.push("-", { icon: "back", text: `Remove from ${projectOf(c.projectId)?.name || "project"}`, onClick: () => doMove(c, null) });
  setTimeout(() => popover(anchor?.isConnected ? anchor : document.querySelector(`.conv-item[data-id="${c.id}"]`) || $("topbar"), menuItems(items), { align: "end" }), 0);
}
async function doMove(c, projectId) {
  try {
    await patchConv(c.id, { projectId });
    if (S.current?.id === c.id) S.current.projectId = projectId;
    await loadProjects();
    if (S.home) openProject(S.home.id);
    toast(projectId ? `Moved to ${projectOf(projectId)?.name}` : "Removed from project", "ok");
    renderTopbar();
  } catch (e) {
    toast(e.message, "err");
  }
}

async function renameConv(c) {
  const title = await promptDialog({ title: "Rename chat", value: c.title });
  if (title?.trim()) await patchConv(c.id, { title: title.trim() });
}
async function patchConv(id, body) {
  const s = await patch(`/api/conversations/${id}`, body);
  upsertConv(s);
  if (body.archived && id === S.currentId) newChat();
}
async function deleteConv(c) {
  if (!(await confirmDialog({ title: "Delete chat?", message: `"${c.title}" will be permanently deleted.`, confirmText: "Delete", danger: true }))) return;
  await del(`/api/conversations/${c.id}`);
  S.conversations = S.conversations.filter((x) => x.id !== c.id);
  if (c.id === S.currentId) newChat();
  renderConvList();
}
async function exportConv(id) {
  const conv = await get(`/api/conversations/${id}`);
  const md = [`# ${conv.title}`, ""];
  for (const m of conv.messages) {
    const who = m.role === "user" ? "You" : m.role === "agent" ? "OpenCode" : "OpenChat";
    md.push(`### ${who}`, "", m.content || "", "");
  }
  download(`${conv.title.replace(/[^\w.-]+/g, "_").slice(0, 60) || "chat"}.md`, md.join("\n"), "text/markdown");
}
function upsertConv(s) {
  if (s.temporary) return;
  const i = S.conversations.findIndex((c) => c.id === s.id);
  if (i >= 0) S.conversations[i] = { ...S.conversations[i], ...s };
  else S.conversations.unshift(s);
  S.conversations.sort((a, b) => b.updatedAt - a.updatedAt);
  if (S.current?.id === s.id) {
    S.current.title = s.title;
    S.current.projectId = s.projectId;
  }
  renderConvList();
  renderTopbar();
}

function renderSideFooter() {
  if (!sideFooterEl) return;
  const active = [...S.tasks.values()].filter((t) => ["running", "starting", "waiting_input"].includes(t.status)).length;
  const name = S.settings?.profile.nickname || "You";
  fill(sideFooterEl, 
    h(
      "button",
      { class: "side-row", onclick: () => togglePanel(true), title: S.oc.connected ? `OpenCode ${S.oc.version || ""} at ${S.oc.baseUrl}` : S.oc.error || "OpenCode not reachable" },
      h("span", { class: `dot ${active ? "busy" : S.oc.connected ? "ok" : "bad"}` }),
      h("span", {}, simple() ? "Coding helper" : "OpenCode"),
      h("span", { class: "sub" }, active ? (simple() ? "working…" : `${active} running`) : S.oc.connected ? (simple() ? "ready" : "connected") : simple() ? "not running" : "offline"),
    ),
    h("button", { class: "side-row", onclick: () => showSettings() }, icon("settings"), h("span", {}, "Settings"), simple() ? null : h("span", { class: "sub" }, isMac() ? "⌘," : "Ctrl,")),
    h("button", { class: "side-row", onclick: () => showSettings("personalization") }, h("span", { class: "avatar" }, name.slice(0, 1).toUpperCase()), h("span", {}, name)),
  );
}

// ---------------------------------------------------------------- top bar
function currentModelId() {
  // A saved default that doesn't work with the key is skipped for the working default.
  const saved = S.settings.model.selected;
  const savedOk = saved && S.models.models.find((m) => m.id === saved)?.status !== "unavailable";
  return S.current?.model || S.modelOverride || (savedOk ? saved : "") || S.models.defaultModel || "";
}
function modelLabel(id) {
  const m = S.models.models.find((x) => x.id === id);
  if (m) return { name: m.name, src: m.group };
  if (!id) return { name: "No model", src: "set one up" };
  return { name: id.split("/").slice(1).join("/") || id, src: id.startsWith("gemini/") ? "Google AI Studio" : "" };
}
const aiConnected = () => !!S.settings?.live.hasKey || S.models.models.some((m) => m.ready && m.source === "api");
const webSearchOn = () => (S.webSearch ?? !!S.settings?.model.webSearch);

function renderTopbar() {
  if (!S.settings) return;
  const id = currentModelId();
  const lbl = modelLabel(id);
  const active = [...S.tasks.values()].filter((t) => ["running", "starting", "waiting_input", "awaiting_confirmation"].includes(t.status)).length;
  const isTemp = S.current ? S.current.temporary : S.temporary;
  fill($("topbar"), 
    h("button", { class: "icon-btn only-mobile", "aria-label": "Open sidebar", onclick: toggleSidebar }, icon("menu")),
    S.sidebarCollapsed ? h("button", { class: "icon-btn", "aria-label": "Show sidebar", title: "Show sidebar", onclick: toggleSidebar }, icon("sidebar")) : null,
    h("span", { class: "brand-mark topbar-brand" }, "open", h("b", {}, "chat")),
    isTemp ? h("span", { class: "temp-pill" }, simple() ? "not saved" : "temporary") : null,
    crumbs(),
    h("span", { class: "spacer" }),
    (!S.current || !S.current.messages.length) && !S.home
      ? h("button", { class: `icon-btn ${S.temporary ? "active" : ""}`, title: "Temporary chat: not saved, no memory", "aria-pressed": String(S.temporary), onclick: toggleTemporary }, icon("ghost"))
      : null,
    h("button", { class: "icon-btn only-mobile", "aria-label": "New chat", onclick: () => newChat() }, icon("plus")),
    h("button", { class: "talk-btn", title: "Talk with OpenChat (live voice)", "aria-label": "Start live voice chat", onclick: openVoice }, icon("waves"), h("span", {}, "Talk")),
    h("button", { class: `icon-btn ${S.panelOpen ? "active" : ""}`, title: simple() ? "What your coding helper is doing" : "OpenCode panel", "aria-label": simple() ? "Coding helper activity" : "OpenCode panel", onclick: () => togglePanel() }, icon("terminal"), active ? h("span", { class: "badge", "aria-label": `${active} active tasks` }, String(active)) : null),
  );
}

// "Project › Chat" in the top bar, so you always know where you are.
function crumbs() {
  const proj = S.home || projectOf(S.current?.projectId);
  const parts = [];
  if (proj) parts.push(h("a", { class: "crumb-proj", href: `#/p/${proj.id}` }, projectBadge(proj), h("span", {}, proj.name)));
  if (S.current && !S.current.temporary && S.current.messages?.length) {
    if (parts.length) parts.push(h("span", { class: "crumb-sep" }, "/"));
    parts.push(h("span", { class: "crumb-title" }, S.current.title));
  }
  return parts.length ? h("div", { class: "crumbs" }, parts) : null;
}

function openVoice() {
  if (isLiveOpen()) return;
  speechSynthesis?.cancel?.();
  openLive({
    getState: () => S,
    renderWidget,
    renderTaskLine,
    onClose: (convId) => {
      loadConversations();
      if (convId) location.hash = `#/c/${convId}`;
    },
  });
}

function friendlyError(msg) {
  if (!simple()) return msg;
  const why = /Tried to start it: (.*?)(?: Start OpenCode from|$)/.exec(msg)?.[1];
  if (/isn't reachable at/i.test(msg)) return msg.replace(/^.*?(\S+ isn't reachable)/, "$1");
  if (/No AI is connected|Google AI Studio key/i.test(msg)) return "I can't answer yet: no AI is connected. Add your free Google AI Studio key (Settings → AI models & keys).";
  if (/No chat model available/i.test(msg))
    return why
      ? `I can't answer yet: your coding helper isn't running, and I couldn't start it. ${why}`
      : "I can't answer yet because no AI is connected. Open Settings → Coding helper and press Start, or add an AI key.";
  if (/Cannot reach OpenCode|not reachable|Nothing is answering/i.test(msg)) return "Your coding helper isn't running right now. Open Settings → Coding helper and press Start.";
  if (/401|403|api key|invalid.*key/i.test(msg)) return "The AI service didn't accept the key. Check it in Settings.";
  if (/429|rate|quota/i.test(msg)) return "The AI service is busy or your limit is used up. Try again in a little while.";
  return "Something went wrong. Please try again.";
}

function toggleTemporary() {
  S.temporary = !S.temporary;
  toast(S.temporary ? "Temporary chat on: this chat won't be saved or use memory." : "Temporary chat off");
  renderTopbar();
}

// The model picker lives in the message box. It lists only models that work
// with your keys; the ones that don't are one click away, greyed out with the reason.
function modelMenu(anchor) {
  const filter = h("input", { class: "mm-search", placeholder: "Search models", "aria-label": "Search models", type: "search" });
  const listEl = h("div", { class: "mm-list" });
  let showHidden = false;
  const draw = () => {
    const q = filter.value.toLowerCase().trim();
    const match = (m) => !q || `${m.name} ${m.model || ""} ${m.group}`.toLowerCase().includes(q);
    const usable = S.models.models.filter((m) => m.status !== "unavailable" && match(m));
    const hidden = S.models.models.filter((m) => m.status === "unavailable" && m.ready && match(m));
    const cur = currentModelId();
    const nodes = [];
    let group = null;
    const item = (m, off) => {
      if (m.group !== group) {
        nodes.push(h("div", { class: "menu-label" }, m.group));
        group = m.group;
      }
      nodes.push(
        h(
          "button",
          { class: `menu-item ${m.id === cur ? "selected" : ""} ${off ? "off" : ""}`, title: off ? m.reason : m.model, onclick: () => pickModel(m.id) },
          h("span", { class: "mm-name" }, m.name),
          h("span", { class: "meta" }, off ? m.reason : m.status === "unknown" && m.probe ? "checking…" : m.free ? "free" : m.local ? "local" : ""),
          m.id === cur ? icon("check") : null,
        ),
      );
    };
    usable.slice(0, 300).forEach((m) => item(m, false));
    if (usable.length > 300) nodes.push(h("div", { class: "empty" }, `${usable.length - 300} more: type to search`));
    if (showHidden) {
      group = null;
      if (hidden.length) nodes.push(h("div", { class: "menu-sep" }));
      hidden.slice(0, 200).forEach((m) => item(m, true));
    }
    if (!usable.length && !(showHidden && hidden.length)) {
      nodes.push(
        h(
          "div",
          { class: "empty" },
          q ? "No models match." : "No models yet. Connect Google AI Studio (free) or add a provider.",
          q ? null : h("div", { class: "btn-row" }, h("button", { class: "btn sm primary", onclick: () => (closePopover(), showSettings("models")) }, "Set up models")),
        ),
      );
    }
    fill(listEl, ...nodes);
    fill(
      footer,
      hidden.length
        ? h("button", { class: "mm-link", onclick: () => ((showHidden = !showHidden), draw()) }, showHidden ? "Hide models that don't work" : `${hidden.length} hidden: your keys can't use them`)
        : h("span", { class: "mm-note" }, S.models.checking ? "Checking which models work…" : ""),
      h("span", { class: "spacer" }),
      h("button", { class: "icon-btn xs", title: "Check again", "aria-label": "Check which models work", onclick: () => recheckModels(draw) }, icon("refresh")),
      h("button", { class: "icon-btn xs", title: "Add a provider or local model", "aria-label": "Add a provider", onclick: () => (closePopover(), showSettings("models")) }, icon("plus")),
    );
  };
  const footer = h("div", { class: "mm-foot" });
  filter.addEventListener("input", draw);
  filter.addEventListener("keydown", (e) => {
    if (e.key === "Enter") listEl.querySelector(".menu-item:not(.off)")?.click();
  });
  draw();
  popover(anchor, h("div", { class: "model-menu compact" }, filter, listEl, footer), { className: "model-menu-pop", align: "start" });
  S.redrawModelMenu = draw;
}

async function recheckModels(after) {
  toast("Checking which models work with your keys…");
  try {
    S.models = await post("/api/models/check");
    renderComposerBar();
    after?.();
    const off = S.models.models.filter((m) => m.status === "unavailable" && m.ready).length;
    toast(off ? `${off} models hidden: your keys can't use them` : "All your models work", "ok");
  } catch (e) {
    toast(e.message, "err");
  }
}

function startOpenCodeButton(label = simple() ? "Start coding helper" : "Start OpenCode") {
  return h(
    "button",
    {
      class: "btn sm primary",
      onclick: async (e) => {
        e.target.disabled = true;
        e.target.textContent = "Starting…";
        try {
          await post("/api/opencode/start");
          toast(simple() ? "Your coding helper is running" : "OpenCode server started", "ok");
          closePopover();
        } catch (err) {
          toast(err.message, "err", 9000);
          e.target.disabled = false;
          e.target.textContent = label;
        }
        refreshOcStatus();
        loadModels(true);
      },
    },
    label,
  );
}

async function pickModel(id) {
  closePopover();
  if (S.current && !S.current.temporary && S.current.messages.length) {
    await patch(`/api/conversations/${S.current.id}`, { model: id });
    S.current.model = id;
  } else if (S.current) {
    S.current.model = id;
  }
  S.modelOverride = id;
  renderTopbar();
  renderComposerBar();
}

// ---------------------------------------------------------------- conversations
function newChat(updateHash = true) {
  S.currentId = null;
  S.current = null;
  S.home = null;
  S.modelOverride = null;
  if (updateHash && location.hash) history.pushState(null, "", location.pathname);
  renderThread();
  renderTopbar();
  renderConvList();
  closeMobileSidebar();
  composerInput?.focus();
}

async function openConversation(id) {
  try {
    const conv = await get(`/api/conversations/${id}`);
    S.currentId = id;
    S.current = conv;
    S.home = null;
    S.temporary = false;
    renderThread(true);
    renderTopbar();
    renderConvList();
    closeMobileSidebar();
  } catch (e) {
    toast(e.message, "err");
    newChat();
  }
}

// ---------------------------------------------------------------- projects
// A project groups chats and gives them shared instructions, files, an
// optional project-only memory and a folder for coding-helper jobs.
async function openProject(id, { quiet = false } = {}) {
  try {
    const p = await get(`/api/projects/${id}`);
    S.home = p;
    if (!quiet) {
      S.current = null;
      S.currentId = null;
      S.temporary = false;
    }
    if (!S.current) {
      renderThread();
      messagesEl.scrollTop = 0;
    }
    renderTopbar();
    renderConvList();
    closeMobileSidebar();
    if (!quiet) composerInput?.focus();
  } catch (e) {
    toast(e.message, "err");
    newChat();
  }
}

const refreshHomeChats = debounce(() => S.home && !S.current && openProject(S.home.id, { quiet: true }), 400);

function projectHome(p) {
  const chats = p.chats || [];
  const files = p.files || [];
  const menuBtn = h("button", { class: "icon-btn", "aria-label": "Project options", onclick: () => projectMenu(menuBtn, p) }, icon("dots"));
  const fileIn = h("input", { type: "file", multiple: true, hidden: true, accept: ".txt,.md,.markdown,.csv,.json,.html,.css,.js,.ts,.py,.yaml,.yml,.xml,.log,.ini,.toml,text/*" });
  fileIn.addEventListener("change", async () => {
    await addProjectFiles(p, [...fileIn.files]);
    fileIn.value = "";
  });
  const card = (title, action, ...body) => h("section", { class: "ph-card" }, h("div", { class: "ph-card-head" }, h("h3", {}, title), action), ...body);
  return h(
    "div",
    { class: "project-home" },
    h(
      "header",
      { class: "ph-head" },
      projectBadge(p, true),
      h("div", { class: "ph-titles" }, h("h1", {}, p.name), p.description ? h("p", {}, p.description) : null),
      menuBtn,
    ),
    h(
      "div",
      { class: "ph-grid" },
      h(
        "div",
        { class: "ph-main" },
        h(
          "div",
          { class: "ph-start" },
          icon("chat"),
          h("span", {}, simple() ? "Type below to start a new chat in this project." : "Type below to start a new chat in this project. It will follow the project's instructions and can use its files."),
        ),
        h("h3", { class: "ph-list-title" }, `Chats`, chats.length ? h("span", { class: "count" }, String(chats.length)) : null),
        chats.length
          ? h(
              "div",
              { class: "ph-chats" },
              chats.map((c) =>
                h(
                  "a",
                  { class: "ph-chat", href: `#/c/${c.id}` },
                  h("span", { class: "t" }, c.title),
                  c.summary ? h("span", { class: "s" }, c.summary) : null,
                  h("span", { class: "when" }, timeAgo(c.updatedAt)),
                ),
              ),
            )
          : h("div", { class: "ph-empty" }, "No chats yet. Your first message below starts one."),
      ),
      h(
        "aside",
        { class: "ph-side" },
        card(
          "Instructions",
          h("button", { class: "btn ghost sm", onclick: () => editInstructions(p) }, p.instructions ? "Edit" : "Add"),
          p.instructions
            ? h("p", { class: "ph-instr" }, p.instructions)
            : h("p", { class: "muted" }, "Tell OpenChat how to behave in this project: tone, goals, things to always or never do."),
        ),
        card(
          "Files",
          h("button", { class: "btn ghost sm", onclick: () => fileIn.click() }, icon("plus"), "Add"),
          fileIn,
          files.length
            ? h(
                "ul",
                { class: "ph-files" },
                files.map((f) =>
                  h(
                    "li",
                    {},
                    icon("file"),
                    h("span", { class: "nm", title: f.name }, f.name),
                    h("span", { class: "sz" }, fmtChars(f.chars)),
                    h(
                      "button",
                      {
                        class: "icon-btn xs",
                        "aria-label": `Remove ${f.name}`,
                        onclick: async () => {
                          await del(`/api/projects/${p.id}/files/${f.id}`);
                          openProject(p.id, { quiet: true });
                        },
                      },
                      icon("x"),
                    ),
                  ),
                ),
              )
            : h("p", { class: "muted" }, "Add notes, documents or code as reference. Chats in this project can read them. Text files only."),
        ),
        card(
          "Settings",
          null,
          h(
            "div",
            { class: "ph-setting" },
            h("div", {}, h("b", {}, "Memory"), h("span", { class: "muted" }, p.memoryMode === "project" ? "Project-only: chats here don't see your other chats or saved memories." : "Default: uses your saved memories and other chats.")),
            h(
              "div",
              { class: "seg" },
              [["default", "Default"], ["project", "Project-only"]].map(([v, l]) =>
                h("button", { class: (p.memoryMode || "default") === v ? "on" : "", onclick: () => updateProject(p, { memoryMode: v }) }, l),
              ),
            ),
          ),
          h(
            "div",
            { class: "ph-setting" },
            h("div", {}, h("b", {}, simple() ? "Folder for the coding helper" : "Project folder"), h("span", { class: "muted" }, p.directory || (simple() ? "Not set: uses the default folder." : "Not set: coding tasks use the default folder."))),
            h("button", { class: "btn sm", onclick: () => editFolder(p) }, p.directory ? "Change" : "Set"),
          ),
        ),
      ),
    ),
  );
}

function fmtChars(n = 0) {
  return n > 1e6 ? `${(n / 1e6).toFixed(1)}M chars` : n > 1000 ? `${Math.round(n / 1000)}k chars` : `${n} chars`;
}

async function updateProject(p, body) {
  try {
    await patch(`/api/projects/${p.id}`, body);
    await loadProjects();
    if (S.home?.id === p.id) openProject(p.id, { quiet: true });
  } catch (e) {
    toast(e.message, "err");
  }
}

async function addProjectFiles(p, files) {
  for (const f of files) {
    if (f.size > 2 * 1024 * 1024) {
      toast(`${f.name} is over 2 MB. Add a smaller text file.`, "err");
      continue;
    }
    const text = await f.text();
    if (/\u0000/.test(text.slice(0, 4000))) {
      toast(`${f.name} isn't a text file. PDFs and Word files aren't supported yet: copy the text into a .txt file instead.`, "err", 6000);
      continue;
    }
    try {
      await post(`/api/projects/${p.id}/files`, { name: f.name, mime: f.type, text });
    } catch (e) {
      toast(e.message, "err");
    }
  }
  openProject(p.id, { quiet: true });
}

function editInstructions(p) {
  const ta = h("textarea", { class: "textarea", rows: 10, maxlength: 8000, placeholder: "e.g. This project is my bakery's website. Keep the tone warm and simple. Prices are in euros. Never change the logo." }, p.instructions || "");
  const { close } = dialog({
    title: `Instructions for ${p.name}`,
    wide: true,
    body: [h("p", {}, "Every chat in this project follows these, on top of your general custom instructions."), ta],
    actions: [
      h("button", { class: "btn", onclick: () => close() }, "Cancel"),
      h("button", { class: "btn primary", onclick: async () => (await updateProject(p, { instructions: ta.value }), close()) }, "Save"),
    ],
  });
}

function editFolder(p) {
  const inp = h("input", { class: "input", value: p.directory || "", placeholder: "e.g. /home/you/projects/bakery-site" });
  const { close } = dialog({
    title: "Project folder",
    body: [h("p", {}, "The folder on this computer where the coding helper should work for this project. Leave empty to use the default folder."), inp],
    actions: [
      h("button", { class: "btn", onclick: () => close() }, "Cancel"),
      h("button", { class: "btn primary", onclick: async () => (await updateProject(p, { directory: inp.value.trim() }), close()) }, "Save"),
    ],
  });
}

function projectMenu(anchor, p) {
  popover(
    anchor,
    menuItems([
      { icon: "edit", text: "Edit name & icon", onClick: () => projectDialog({ project: p }) },
      { icon: "pin", text: p.pinned ? "Unpin" : "Pin to top", onClick: () => updateProject(p, { pinned: !p.pinned }) },
      "-",
      { icon: "trash", text: "Delete project", danger: true, onClick: () => deleteProject(p) },
    ]),
    { align: "end" },
  );
}

async function deleteProject(p) {
  const n = (p.chats || []).length || p.chatCount || 0;
  let deleteChats = false;
  if (n) {
    const choice = await new Promise((resolve) => {
      const { close } = dialog({
        title: `Delete “${p.name}”?`,
        onClose: () => resolve(null),
        body: [h("p", {}, `It has ${n} ${n === 1 ? "chat" : "chats"}. You can keep them (they move to your normal chat list) or delete them too. Files and instructions are deleted either way.`)],
        actions: [
          h("button", { class: "btn", onclick: () => (resolve("keep"), close()) }, "Keep the chats"),
          h("button", { class: "btn danger solid", onclick: () => (resolve("delete"), close()) }, "Delete chats too"),
        ],
      });
    });
    if (!choice) return;
    deleteChats = choice === "delete";
  } else if (!(await confirmDialog({ title: `Delete “${p.name}”?`, message: "Its files and instructions will be deleted.", confirmText: "Delete", danger: true }))) return;
  await del(`/api/projects/${p.id}${deleteChats ? "?deleteChats=1" : ""}`);
  toast("Project deleted", "ok");
  await Promise.all([loadProjects(), loadConversations()]);
  newChat();
}

const EMOJIS = ["", "📁", "💡", "🚀", "🧪", "📚", "✍️", "🎨", "💼", "🏠", "🛒", "🎮", "🌱", "🍳", "✈️", "💰", "❤️", "🔧"];

function projectDialog({ project = null, moveChat = null } = {}) {
  const editing = !!project;
  const state = { emoji: project?.emoji || "", color: project?.color || "accent", memoryMode: project?.memoryMode || "default" };
  const name = h("input", { class: "input", value: project?.name || "", placeholder: "e.g. Bakery website, Trip to Lisbon, Thesis", maxlength: 80 });
  const desc = h("input", { class: "input", value: project?.description || "", placeholder: "Optional: what is this project about?", maxlength: 300 });
  const preview = h("span");
  const drawPreview = () => fill(preview, projectBadge({ emoji: state.emoji, color: state.color }, true));
  const emojiRow = h("div", { class: "emoji-row" });
  const colorRow = h("div", { class: "color-row" });
  const drawPickers = () => {
    fill(emojiRow, ...EMOJIS.map((e) => h("button", { class: `emoji-opt ${state.emoji === e ? "on" : ""}`, "aria-label": e || "Folder icon", onclick: () => ((state.emoji = e), drawPickers()) }, e || icon("folder"))));
    fill(colorRow, ...(S.projectColors.length ? S.projectColors : ["accent"]).map((c) => h("button", { class: `color-opt c-${c} ${state.color === c ? "on" : ""}`, "aria-label": c, onclick: () => ((state.color = c), drawPickers()) })));
    drawPreview();
  };
  drawPickers();
  const memSeg = h("div", { class: "seg" });
  const drawMem = () => fill(memSeg, ...[["default", "Default"], ["project", "Project-only"]].map(([v, l]) => h("button", { class: state.memoryMode === v ? "on" : "", onclick: () => ((state.memoryMode = v), drawMem()) }, l)));
  drawMem();
  const submit = async () => {
    const body = { name: name.value.trim() || "Untitled project", description: desc.value.trim(), emoji: state.emoji, color: state.color, memoryMode: state.memoryMode };
    try {
      const p = editing ? await patch(`/api/projects/${project.id}`, body) : await post("/api/projects", body);
      close();
      if (moveChat) await patch(`/api/conversations/${moveChat.id}`, { projectId: p.id }).then(upsertConv);
      await loadProjects();
      if (editing && S.home?.id === p.id) openProject(p.id, { quiet: true });
      else if (!editing && !moveChat) location.hash = `#/p/${p.id}`;
      if (moveChat) toast(`Moved to ${p.name}`, "ok");
    } catch (e) {
      toast(e.message, "err");
    }
  };
  name.addEventListener("keydown", (e) => e.key === "Enter" && submit());
  const { close } = dialog({
    title: editing ? "Edit project" : "New project",
    body: [
      h("div", { class: "proj-name-row" }, preview, name),
      h("div", { class: "field" }, h("label", {}, "Icon"), emojiRow),
      h("div", { class: "field" }, h("label", {}, "Colour"), colorRow),
      h("div", { class: "field" }, h("label", {}, "Description"), desc),
      h(
        "div",
        { class: "field" },
        h("label", {}, "Memory"),
        memSeg,
        h("span", { class: "hint" }, "Project-only keeps this project separate: its chats don't see your other chats or saved memories, and nothing leaks out."),
      ),
    ],
    actions: [h("button", { class: "btn", onclick: () => close() }, "Cancel"), h("button", { class: "btn primary", onclick: submit }, editing ? "Save" : "Create project")],
  });
}

// ---------------------------------------------------------------- thread
const messagesEl = $("messages");
let threadEl = null;

function nearBottom() {
  return messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 140;
}
function scrollToBottom(force = false) {
  if (force || (S.settings.general.autoScroll && nearBottom())) messagesEl.scrollTop = messagesEl.scrollHeight;
}

function renderThread(jump = false) {
  updatePlaceholder();
  if (S.home && !S.current) {
    threadEl = null;
    fill(messagesEl, projectHome(S.home));
    return;
  }
  if (!S.current || !S.current.messages.length) {
    threadEl = null;
    fill(messagesEl, emptyState());
    return;
  }
  threadEl = h("div", { class: "thread" });
  const msgs = S.current.messages;
  msgs.forEach((m, i) => threadEl.append(renderMessage(m, i === msgs.length - 1)));
  for (const [id, live] of S.live) if (live.convId === S.current.id && !msgs.some((m) => m.id === id)) threadEl.append(live.el);
  fill(messagesEl, threadEl);
  if (jump) messagesEl.scrollTop = messagesEl.scrollHeight;
}

function emptyState() {
  const name = S.settings?.profile.nickname;
  const starters = simple()
    ? [
        ["write", "Help me write a friendly email to my landlord"],
        ["learn", "Explain how websites work, like I'm new to this"],
        ["build", "Make me a simple personal website with my name on it"],
        ["check", "What has my coding helper done today?"],
      ]
    : [
        ["chat", "Explain the trade-offs between REST and GraphQL for a small team"],
        ["opencode", "Ask OpenCode to summarize the structure of my current project"],
        ["plan", "Help me plan a feature, then send the plan to OpenCode"],
        ["review", "What did OpenCode change in its latest session?"],
      ];
  return h(
    "div",
    { class: "empty-state" },
    h("div", { class: "logo" }, "open", h("b", {}, "chat")),
    h(
      "p",
      {},
      simple() ? (name ? `Hi ${name}! What can I help with?` : "Hi! What can I help with?") : name ? `What are we working on, ${name}?` : "Chat, plan, and hand work to OpenCode.",
      S.temporary ? " This chat won't be saved." : "",
    ),
    aiConnected() ? null : connectGeminiCard(),
    aiConnected() ? h("button", { class: "btn talk-big", onclick: openVoice }, icon("waves"), "Talk instead") : null,
    h(
      "div",
      { class: "starters" },
      starters.map(([k, text]) =>
        h(
          "button",
          {
            class: "starter",
            onclick: () => {
              composerInput.value = text;
              autosize();
              composerInput.focus();
            },
          },
          h("span", { class: "k" }, k),
          text,
        ),
      ),
    ),
  );
}

// First run: OpenChat needs a Google AI Studio key (free) before it can answer.
function connectGeminiCard() {
  const inp = h("input", { class: "input", type: "password", placeholder: "Paste your Google AI Studio key", autocomplete: "off", "aria-label": "Google AI Studio key" });
  const go = async (e) => {
    const key = inp.value.trim();
    if (!key) return inp.focus();
    const btn = e?.currentTarget;
    if (btn) btn.disabled = true;
    try {
      await saveSettings({ live: { apiKey: key } });
      await loadModels(true);
      toast("Connected. Ask me anything!", "ok");
      renderThread();
      renderTopbar();
      composerInput.focus();
    } catch (err) {
      toast(err.message, "err");
      if (btn) btn.disabled = false;
    }
  };
  inp.addEventListener("keydown", (e) => e.key === "Enter" && go());
  return h(
    "div",
    { class: "connect-card" },
    h("div", { class: "cc-head" }, icon("key"), h("b", {}, "One step first: connect Google AI Studio")),
    h(
      "p",
      {},
      "OpenChat runs on Google's Gemini by default. The key is free: open ",
      h("a", { href: "https://aistudio.google.com/apikey", target: "_blank", rel: "noopener" }, "aistudio.google.com/apikey"),
      ", press “Create API key”, copy it and paste it here. It stays on this computer.",
    ),
    h("div", { class: "inline-form" }, inp, h("button", { class: "btn primary", onclick: go }, "Connect")),
    h("button", { class: "btn ghost sm", onclick: () => showSettings("models") }, "Or use another provider (OpenRouter, Claude, a local model…)"),
  );
}

function fmtTime(ts) {
  return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function renderMessage(m, isLast) {
  const showTime = S.settings.appearance.showTimestamps;
  if (m.role === "user") {
    const actions = h(
      "div",
      { class: "msg-actions" },
      showTime ? h("span", { class: "meta" }, fmtTime(m.createdAt)) : null,
      h("button", { class: "icon-btn", title: "Copy", "aria-label": "Copy", onclick: () => copyText(m.content) }, icon("copy")),
      !m.direct ? h("button", { class: "icon-btn", title: "Edit and resend", "aria-label": "Edit", onclick: () => editMessage(m, el) }, icon("edit")) : null,
    );
    const tags = [
      m.voice ? h("span", { class: "chip" }, icon("mic"), "spoken") : null,
      m.delegate ? h("span", { class: "chip" }, simple() ? "→ coding helper" : "→ opencode") : null,
      m.direct ? h("span", { class: "chip" }, simple() ? "sent to coding helper" : "sent to opencode") : null,
    ].filter(Boolean);
    const el = h(
      "div",
      { class: "msg user", "data-id": m.id },
      h(
        "div",
        { class: "user-col" },
        tags.length ? h("div", { class: "user-tags" }, tags) : null,
        m.attachments?.length
          ? h("div", { class: "attachments" }, m.attachments.map((a) => (a.kind === "image" && a.dataUrl ? h("img", { src: a.dataUrl, alt: a.name }) : h("span", { class: "chip" }, icon("file"), a.name))))
          : null,
        m.content ? h("div", { class: "bubble" }, m.content) : null,
        actions,
      ),
      (m.tasks || []).map((id) => taskCardFor(id)),
    );
    return el;
  }
  if (m.role === "agent" && simple()) {
    // In simple mode the assistant explains results; the raw report is one click away.
    const t = m.taskId ? S.tasks.get(m.taskId) : null;
    const details = h("div", { class: "agent-card", hidden: true }, h("div", { class: "body md", html: renderMarkdown(m.content) }));
    return h(
      "div",
      { class: "msg agent simple", "data-id": m.id },
      h(
        "div",
        { class: "agent-line" },
        icon("terminal"),
        h("span", {}, m.taskId ? `Your coding helper ${t?.status === "failed" ? "couldn't finish" : "finished"}${t ? ` “${t.title}”` : ""}.` : "A message from your coding helper."),
        h("button", { class: "btn ghost sm", onclick: (e) => ((details.hidden = !details.hidden), (e.target.textContent = details.hidden ? "Show details" : "Hide details")) }, "Show details"),
      ),
      details,
    );
  }
  if (m.role === "agent") {
    const long = (m.content || "").length > 900;
    const card = h(
      "div",
      { class: `agent-card ${long ? "collapsed" : ""}` },
      h(
        "div",
        { class: "head" },
        icon("terminal"),
        h("span", {}, m.taskId ? "opencode · task result" : `${m.agent || "opencode"} · message`),
        h("span", { style: { flex: 1 } }),
        showTime ? h("span", {}, fmtTime(m.createdAt)) : null,
        long ? h("button", { class: "btn ghost sm", onclick: (e) => (card.classList.toggle("collapsed"), (e.target.textContent = card.classList.contains("collapsed") ? "Show more" : "Show less")) }, "Show more") : null,
      ),
      h("div", { class: "body md", html: renderMarkdown(m.content) }),
    );
    return h("div", { class: "msg agent", "data-id": m.id }, card);
  }
  // assistant
  const el = h("div", { class: `msg assistant ${isLast ? "last" : ""}`, "data-id": m.id });
  fillAssistant(el, m);
  return el;
}

function fillAssistant(el, m, streaming = false) {
  const st = S.settings;
  const parts = [];
  parts.push(
    h(
      "div",
      { class: "who" },
      "openchat",
      m.model && !simple() ? h("span", {}, "· " + modelLabel(m.model).name) : null,
      st.appearance.showTimestamps ? h("span", { class: "time" }, fmtTime(m.createdAt)) : null,
      m.voice ? h("span", { class: "chip" }, "🎙 spoken") : null,
      m.auto && !simple() ? h("span", { class: "chip" }, "auto") : null,
    ),
  );
  if (m.reasoning && st.appearance.showReasoning) {
    parts.push(h("details", { class: "reasoning", open: streaming && !m.content }, h("summary", {}, streaming && !m.content ? "thinking…" : "thought process"), h("div", { class: "md", html: renderMarkdown(m.reasoning) })));
  }
  const content = h("div", { class: `md content ${streaming ? "cursor" : ""}`, html: renderMarkdown(m.content, { streaming }) });
  parts.push(content);
  const chips = (m.events || []).map((e) => {
    if (e.type === "memory_saved") return h("span", { class: "chip ok", title: e.text }, simple() ? "✓ I'll remember that" : "✓ memory saved");
    if (e.type === "memory_forgotten") return h("span", { class: "chip" }, simple() ? "✓ Forgotten" : "memory forgotten");
    if (e.type === "memory_skipped") return h("span", { class: "chip warn", title: e.text }, simple() ? "Memory is turned off" : "memory not saved (off/temporary)");
    if (e.type === "fetched") return simple() ? null : h("span", { class: "chip" }, `fetched ${e.resource}${e.detail ? `: ${e.detail}` : ""}`);
    if (e.type === "searched") return h("span", { class: "chip", title: e.query || "" }, icon("globe"), e.native ? "searched the web" : e.count ? `searched the web · ${e.count} results` : "web search found nothing");
    if (e.type === "searching") return h("span", { class: "chip" }, icon("globe"), "searching the web…");
    if (e.type === "action_error") return simple() ? null : h("span", { class: "chip err", title: e.text }, "action failed");
    return null;
  });
  if (chips.some(Boolean)) parts.push(h("div", { class: "chips" }, chips));
  if (m.sources?.length)
    parts.push(
      h(
        "div",
        { class: "sources" },
        h("span", { class: "lbl" }, "Sources"),
        m.sources.map((src, i) => {
          let host = "";
          try {
            host = new URL(src.url).hostname.replace(/^www\./, "");
          } catch {}
          return h("a", { class: "source", href: src.url, target: "_blank", rel: "noopener noreferrer", title: src.title }, h("span", { class: "n" }, String(i + 1)), h("span", { class: "t" }, src.title && src.title !== src.url ? src.title : host), host ? h("span", { class: "host" }, host) : null);
        }),
      ),
    );
  (m.tasks || []).forEach((id) => parts.push(taskCardFor(id)));
  (m.widgets || []).forEach((w) => parts.push(renderWidget(w)));
  if (m.error) {
    // The plain-words reason when there is one, else a friendly summary; the
    // full error is one click away (simple mode used to hide it entirely).
    const full = h("div", { class: "error-detail mono", hidden: true }, m.error);
    const shown = m.errorHint || friendlyError(m.error);
    parts.push(
      h(
        "div",
        { class: "error-box" },
        h(
          "span",
          { class: "grow", title: m.error },
          shown,
          shown !== m.error ? h("button", { class: "linkish", onclick: (e) => ((full.hidden = !full.hidden), (e.target.textContent = full.hidden ? "Details" : "Hide details")) }, "Details") : null,
          full,
        ),
        h("button", { class: "btn sm", onclick: () => regenerate(m) }, "Retry"),
        /model|key|OpenCode|reachable|provider/i.test(m.error) ? h("button", { class: "btn sm", onclick: () => showSettings(/OpenCode/.test(m.error) ? "agents" : "models") }, "Settings") : null,
      ),
    );
  }
  if (m.stopped) parts.push(h("div", { class: "chips" }, h("span", { class: "chip" }, "stopped")));
  if (!streaming) {
    const usage = st.appearance.showTokenUsage && m.usage ? `${m.usage.input || 0}→${m.usage.output || 0} tok${m.usage.cost ? ` · $${m.usage.cost.toFixed(4)}` : ""}` : "";
    parts.push(
      h(
        "div",
        { class: "msg-actions" },
        h("button", { class: "icon-btn", title: "Copy", "aria-label": "Copy", onclick: () => copyText(visibleText(m.content)) }, icon("copy")),
        h("button", { class: "icon-btn", title: "Regenerate", "aria-label": "Regenerate", onclick: () => regenerate(m) }, icon("refresh")),
        "speechSynthesis" in window ? h("button", { class: "icon-btn", title: "Read aloud", "aria-label": "Read aloud", onclick: () => speak(m.content) }, icon("speaker")) : null,
        usage ? h("span", { class: "meta" }, usage) : null,
      ),
    );
  }
  fill(el, ...parts);
}

function speak(text) {
  if (speechSynthesis.speaking) return speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(visibleText(text).replace(/[#*_`>|]/g, ""));
  const v = speechSynthesis.getVoices().find((x) => x.name === S.settings.general.voice.name);
  if (v) u.voice = v;
  u.rate = S.settings.general.voice.rate || 1;
  speechSynthesis.speak(u);
}

function editMessage(m, el) {
  const ta = h("textarea", { class: "textarea" }, m.content);
  const bubble = el.querySelector(".bubble");
  const box = h(
    "div",
    { class: "edit-box" },
    ta,
    h(
      "div",
      { style: { display: "flex", gap: "6px", marginTop: "6px", justifyContent: "flex-end" } },
      h("button", { class: "btn sm", onclick: () => renderThread() }, "Cancel"),
      h("button", { class: "btn primary sm", onclick: () => send({ editMessageId: m.id, content: ta.value }) }, "Send"),
    ),
  );
  bubble.replaceWith(box);
  ta.focus();
}

function regenerate(m) {
  send({ regenerate: m.id });
}

// ---------------------------------------------------------------- sending & streaming
async function send(extra = {}) {
  if (S.sending) return;
  let content = extra.content ?? composerInput.value;
  const attachments = S.attachments;
  if (!extra.regenerate && !extra.editMessageId) {
    const textFiles = attachments.filter((a) => a.kind === "text");
    for (const f of textFiles) content += `\n\n<file name="${f.name}">\n${f.text}\n</file>`;
    if (!content.trim() && !attachments.length) return;
  }
  const body = {
    conversationId: S.current?.id,
    content,
    attachments: attachments.filter((a) => a.kind === "image").map(({ kind, name, mime, dataUrl, size }) => ({ kind, name, mime, dataUrl, size })),
    model: currentModelId() || undefined,
    temporary: !S.current && !S.home && S.temporary,
    projectId: !S.current && S.home ? S.home.id : undefined,
    delegate: S.delegate && !extra.regenerate,
    webSearch: webSearchOn(),
    ...extra,
  };
  if (!extra.regenerate && !extra.editMessageId) {
    composerInput.value = "";
    S.attachments = [];
    renderAttachments();
    autosize();
  }
  const ctrl = new AbortController();
  S.sending = { ctrl };
  updateSendButton();
  let assistantId = null;
  try {
    await streamChat(
      body,
      (evt) => {
        if (evt.type === "start") {
          assistantId = evt.assistantMessage.id;
          onStart(evt, extra);
        } else handleStream(S.current?.id, assistantId, evt);
      },
      ctrl.signal,
    );
  } catch (e) {
    if (e.name !== "AbortError") toast(e.message, "err");
  } finally {
    S.sending = null;
    updateSendButton();
    if (S.delegate) {
      S.delegate = false;
      renderComposerBar();
    }
  }
}

function onStart(evt, hint = {}) {
  const conv = evt.conversation;
  if (!S.current || S.current.id !== conv.id) {
    S.current = { ...conv, messages: [] };
    S.currentId = conv.id;
    S.home = null;
    if (!conv.temporary) history.replaceState(null, "", `#/c/${conv.id}`);
  }
  S.current.temporary = conv.temporary;
  // Mirror what the server did: regenerate keeps history up to the prompt,
  // edit replaces the edited message and drops everything after it.
  const msgs = S.current.messages;
  const idx = msgs.findIndex((m) => m.id === evt.userMessage.id);
  if (idx >= 0) S.current.messages = msgs.slice(0, idx + 1);
  else {
    const e = hint.editMessageId ? msgs.findIndex((m) => m.id === hint.editMessageId) : -1;
    if (e >= 0) S.current.messages = msgs.slice(0, e);
    S.current.messages.push(evt.userMessage);
  }
  upsertConv(conv);
  startLive(conv.id, evt.assistantMessage);
  renderThread();
  renderTopbar();
  scrollToBottom(true);
}

function startLive(convId, msg) {
  const el = h("div", { class: "msg assistant last", "data-id": msg.id });
  const live = { convId, msg: { ...msg, content: "", reasoning: "" }, el, pending: false };
  S.live.set(msg.id, live);
  fillAssistant(el, live.msg, true);
  if (threadEl && S.current?.id === convId) {
    threadEl.querySelectorAll(".msg.last").forEach((x) => x.classList.remove("last"));
    threadEl.append(el);
  }
  return live;
}

function handleStream(convId, messageId, evt) {
  let live = S.live.get(messageId);
  if (!live) {
    if (evt.type !== "start") return;
    live = startLive(convId, evt.assistantMessage);
  }
  switch (evt.type) {
    case "text":
      live.msg.content += evt.text;
      break;
    case "reasoning":
      live.msg.reasoning += evt.text;
      break;
    case "notice":
      toast(evt.text);
      break;
    case "searching":
      (live.msg.events ||= []).push({ type: "searching", query: evt.query });
      break;
    case "sources":
      live.msg.sources = [...(live.msg.sources || []), ...evt.sources];
      break;
    case "fetch":
      (live.msg.events ||= []).push({ type: "fetched", resource: evt.action.resource, detail: evt.action.session_id || evt.action.path || evt.action.query || "" });
      break;
    case "task":
      S.tasks.set(evt.task.id, evt.task);
      (live.msg.tasks ||= []).push(evt.task.id);
      renderPanel();
      break;
    case "events":
      live.msg.events = evt.events;
      break;
    case "widgets":
      live.msg.widgets = evt.widgets;
      break;
    case "error":
      live.msg.error = evt.error;
      if (evt.hint) live.msg.errorHint = evt.hint;
      break;
    case "done": {
      S.live.delete(messageId);
      const final = evt.message;
      if (S.current?.id === live.convId) {
        S.current.messages = S.current.messages.filter((m) => m.id !== final.id);
        S.current.messages.push(final);
        const el = h("div", { class: "msg assistant last", "data-id": final.id });
        fillAssistant(el, final);
        if (live.el.isConnected) live.el.replaceWith(el);
        else renderThread();
      }
      if (evt.conversation) upsertConv(evt.conversation);
      scrollToBottom();
      return;
    }
  }
  if (!live.pending) {
    live.pending = true;
    requestAnimationFrame(() => {
      live.pending = false;
      if (S.live.has(messageId)) {
        fillAssistant(live.el, live.msg, true);
        scrollToBottom();
      }
    });
  }
}

async function stopGenerating() {
  if (S.current) await post("/api/chat/stop", { conversationId: S.current.id }).catch(() => {});
  S.sending?.ctrl.abort();
}

// ---------------------------------------------------------------- task cards
function taskCardFor(id, compact = false) {
  const t = S.tasks.get(id);
  if (!t) {
    const ph = h("div", { class: "task-card", "data-task-id": id, "data-compact": compact ? "1" : "0" }, h("div", { class: "t-body" }, h("span", { class: "t-meta" }, `task ${id}…`)));
    get(`/api/tasks/${id}`)
      .then((task) => {
        S.tasks.set(id, task);
        updateTaskCards(task);
      })
      .catch(() => {});
    return ph;
  }
  return simple() && !compact ? renderTaskLine(t) : renderTaskCard(t, { compact });
}

// ---------------------------------------------------------------- simple task line & widgets
const expanded = new Set(); // task ids whose details are open in simple mode

function permWords(p) {
  const what = p.metadata?.command || p.metadata?.filepath || p.metadata?.url || (p.patterns || []).join(", ");
  switch (p.permission) {
    case "bash":
      return ["run something on your computer:", what];
    case "edit":
    case "write":
      return ["change files:", what];
    case "read":
      return ["read files:", what];
    case "webfetch":
      return ["visit a website:", what];
    case "external_directory":
      return ["work outside your project folder:", what];
    default:
      return [`use “${p.permission}”${what ? ":" : ""}`, what];
  }
}

function renderTaskLine(t) {
  const act = (path, body) => post(path, body).catch((e) => toast(e.message, "err"));
  const detailsBtn = h(
    "button",
    {
      class: "btn ghost sm",
      onclick: () => {
        if (expanded.has(t.id)) expanded.delete(t.id);
        else expanded.add(t.id);
        updateTaskCards(S.tasks.get(t.id) || t);
      },
    },
    expanded.has(t.id) ? "Hide details" : "Details",
  );
  const rows = [];
  let lead;
  if (t.status === "awaiting_confirmation") {
    lead = [icon("sparkle"), h("span", {}, "Ready to ask your coding helper: ", h("b", {}, t.title))];
    rows.push(
      h(
        "div",
        { class: "t-actions" },
        h("button", { class: "btn sm primary", onclick: (e) => ((e.target.disabled = true), act(`/api/tasks/${t.id}/start`)) }, "Go ahead"),
        h("button", { class: "btn sm", onclick: () => act(`/api/tasks/${t.id}/cancel`) }, "Not now"),
        h(
          "button",
          {
            class: "btn sm ghost",
            onclick: () => {
              expanded.add(t.id);
              updateTaskCards(t);
            },
          },
          "See what I'll send",
        ),
      ),
    );
  } else if (t.status === "running" || t.status === "starting") {
    lead = [h("span", { class: "spinner", "aria-hidden": "true" }), h("span", {}, "Your coding helper is working on ", h("b", {}, t.title), "…")];
    rows.push(h("div", { class: "t-actions" }, h("button", { class: "btn sm ghost", onclick: () => act(`/api/tasks/${t.id}/cancel`) }, "Stop"), detailsBtn));
  } else if (t.status === "waiting_input") {
    lead = [h("span", { class: "dot busy" }), h("span", {}, "Your coding helper needs you for ", h("b", {}, t.title))];
    for (const p of t.pendingPermissions || []) {
      const [verb, what] = permWords(p);
      const reply = (r) => act(`/api/tasks/${t.id}/permission`, { requestId: p.id, reply: r });
      rows.push(
        h(
          "div",
          { class: "t-perm" },
          h("div", {}, `It wants to ${verb}`),
          what ? h("code", { class: "mono", style: { fontSize: "12px", whiteSpace: "pre-wrap" } }, what) : null,
          h("div", {}, "Is that okay?"),
          h("div", { class: "t-actions" }, h("button", { class: "btn sm primary", onclick: () => reply("once") }, "Yes, allow"), h("button", { class: "btn sm", onclick: () => reply("always") }, "Always allow this"), h("button", { class: "btn sm danger", onclick: () => reply("reject") }, "No")),
        ),
      );
    }
    for (const q of t.pendingQuestions || []) rows.push(nativeQuestionBlock(t, q));
  } else if (t.status === "completed") {
    lead = [h("span", { class: "ok-mark" }, "✓"), h("span", {}, "Done: ", h("b", {}, t.title))];
    rows.push(h("div", { class: "t-actions" }, detailsBtn));
  } else if (t.status === "failed") {
    lead = [h("span", { class: "err-mark" }, "✗"), h("span", {}, "Couldn't finish ", h("b", {}, t.title))];
    rows.push(h("div", { class: "t-actions" }, h("button", { class: "btn sm", onclick: () => act(`/api/tasks/${t.id}/start`) }, "Try again"), detailsBtn));
  } else {
    lead = [h("span", {}, "Stopped: ", h("b", {}, t.title))];
    rows.push(h("div", { class: "t-actions" }, detailsBtn));
  }
  return h(
    "div",
    { class: `task-line ${t.status}`, "data-task-id": t.id, "data-line": "1" },
    h("div", { class: "tl-head" }, lead),
    rows,
    expanded.has(t.id) ? renderTaskCard(t, {}) : null,
  );
}

function renderWidget(w) {
  const card = (title, ...body) => h("div", { class: "widget" }, h("div", { class: "w-head" }, title), h("div", { class: "w-body" }, body));
  if (!w) return null;
  if (w.type === "task") {
    const t = S.tasks.get(w.taskId);
    return h("div", { class: "widget plain" }, t ? renderTaskCard(t, {}) : taskCardFor(w.taskId, true));
  }
  if (w.type === "changes") {
    const t = S.tasks.get(w.taskId);
    const files = t?.result?.files || [];
    return card(
      `What changed${t ? `: ${t.title}` : ""}`,
      files.length
        ? h("div", { class: "t-files" }, files.map((f) => h("div", {}, `${f.status === "added" ? "New" : f.status === "deleted" ? "Removed" : "Changed"}  ${f.file} `, h("span", { class: "add" }, `+${f.additions}`), " ", h("span", { class: "del" }, `-${f.deletions}`))))
        : h("div", { class: "empty-note" }, t?.status === "running" ? "Still working; nothing to show yet." : "No files were changed."),
    );
  }
  if (w.type === "tasks") {
    const list = (w.taskIds || []).map((id) => S.tasks.get(id)).filter(Boolean);
    return card("Recent jobs", list.length ? list.map((t) => renderTaskLine(t)) : h("div", { class: "empty-note" }, "No jobs yet."));
  }
  if (w.type === "memories") {
    return card("What I remember about you", w.items?.length ? h("ul", { class: "w-list" }, w.items.map((m) => h("li", {}, m.text))) : h("div", { class: "empty-note" }, "Nothing yet."), h("button", { class: "btn sm ghost", onclick: () => showSettings("memory") }, "Manage memories"));
  }
  if (w.type === "status") {
    return card(
      "Coding helper",
      h("div", { class: "row-flex" }, h("span", { class: `dot ${w.connected ? "ok" : "bad"}` }), h("b", {}, w.connected ? "Ready" : "Not running")),
      !w.connected ? h("button", { class: "btn sm primary", onclick: () => post("/api/opencode/start").then(() => (toast("Started", "ok"), refreshOcStatus())).catch((e) => toast(e.message, "err", 7000)) }, "Start it") : null,
    );
  }
  return card("Note", h("div", {}, w.text || ""));
}

const STATUS_LABEL = {
  awaiting_confirmation: "needs your OK",
  starting: "starting",
  running: "running",
  waiting_input: "needs input",
  completed: "done",
  failed: "failed",
  cancelled: "cancelled",
};

function renderTaskCard(t, { compact = false, inPanel = false } = {}) {
  const body = [];
  const meta = [t.directory ? `📁 ${t.directory}` : "📁 OpenCode's folder", t.sessionId ? `session ${t.sessionId.slice(0, 14)}…` : null, timeAgo(t.createdAt)].filter(Boolean);
  body.push(h("div", { class: "t-meta" }, meta.map((x) => h("span", {}, x))));

  if (t.status === "awaiting_confirmation" && !compact) {
    const ta = h("textarea", { class: "t-prompt", "aria-label": "Prompt for OpenCode" }, t.prompt);
    const dir = h("input", { class: "input", value: t.directory || "", placeholder: S.settings.agents.opencode.directory || "Project folder (empty = OpenCode's current folder)" });
    body.push(h("div", { class: "t-meta" }, "Review the prompt OpenChat wrote for OpenCode. You can edit it before sending."));
    body.push(ta, h("div", { class: "field" }, h("label", {}, "Project folder"), dir));
    body.push(
      h(
        "div",
        { class: "t-actions" },
        h(
          "button",
          {
            class: "btn primary",
            onclick: async (e) => {
              e.target.disabled = true;
              try {
                await patch(`/api/tasks/${t.id}`, { prompt: ta.value, directory: dir.value.trim() });
                await post(`/api/tasks/${t.id}/start`);
              } catch (err) {
                toast(err.message, "err");
                e.target.disabled = false;
              }
            },
          },
          icon("play"),
          "Send to OpenCode",
        ),
        h("button", { class: "btn", onclick: () => post(`/api/tasks/${t.id}/cancel`).catch((e) => toast(e.message, "err")) }, "Cancel"),
      ),
    );
  } else if (!compact || inPanel) {
    if (t.progress?.length) {
      body.push(
        h(
          "div",
          { class: "t-progress" },
          t.progress.slice(-8).map((p) => {
            const cls = p.status === "completed" ? "ok" : p.status === "error" ? "err" : "run";
            const mark = p.status === "completed" ? "✓" : p.status === "error" ? "✗" : "•";
            return h("div", { class: "row" }, h("span", { class: `st ${cls}` }, mark), h("span", {}, `${p.tool}${p.title ? ` ${p.title}` : ""}`));
          }),
        ),
      );
    }
    if (t.liveText && ["running", "waiting_input"].includes(t.status)) body.push(h("div", { class: "t-meta" }, t.liveText.slice(-280)));
    if (t.lastRetry && t.status === "running") body.push(h("div", { class: "warn-note" }, `Retrying: ${t.lastRetry}`));
    for (const p of t.pendingPermissions || []) body.push(permissionBlock(t, p));
    for (const q of t.pendingQuestions || []) body.push(nativeQuestionBlock(t, q));
    if (t.error) body.push(h("div", { class: "error-box" }, h("span", { class: "grow" }, t.error)));
    if (t.report) body.push(h("div", { class: "t-report" }, h("div", { class: "t-meta" }, `reported by OpenCode · ${t.report.status}`), h("div", { class: "md", html: renderMarkdown(t.report.summary + (t.report.details ? `\n\n${t.report.details}` : "")) })));
    if (t.result) {
      if (t.result.files?.length)
        body.push(
          h(
            "div",
            { class: "t-files" },
            t.result.files.map((f) => h("div", {}, `${f.status === "added" ? "A" : f.status === "deleted" ? "D" : "M"} ${f.file} `, h("span", { class: "add" }, `+${f.additions}`), " ", h("span", { class: "del" }, `-${f.deletions}`))),
          ),
        );
      if (t.result.text && !compact) body.push(h("div", { class: "t-result clamp md", html: renderMarkdown(t.result.text) }));
    }
    if (!compact) body.push(h("details", {}, h("summary", { class: "t-meta", style: { cursor: "pointer" } }, "prompt sent to OpenCode"), h("div", { class: "t-prompt" }, t.prompt)));
    const actions = [];
    if (["running", "starting", "waiting_input"].includes(t.status)) actions.push(h("button", { class: "btn sm danger", onclick: () => post(`/api/tasks/${t.id}/cancel`).catch((e) => toast(e.message, "err")) }, icon("stop"), "Stop"));
    if (t.status === "failed") actions.push(h("button", { class: "btn sm", onclick: () => post(`/api/tasks/${t.id}/start`).catch((e) => toast(e.message, "err")) }, icon("refresh"), "Retry"));
    if (inPanel && t.conversationId) actions.push(h("button", { class: "btn sm ghost", onclick: () => (location.hash = `#/c/${t.conversationId}`) }, "Open chat"));
    if (actions.length) body.push(h("div", { class: "t-actions" }, actions));
    if (["completed", "failed", "cancelled"].includes(t.status) && t.sessionId && !compact) {
      const inp = h("input", { class: "input", placeholder: "Follow up in the same OpenCode session…" });
      const go = async () => {
        if (!inp.value.trim()) return;
        try {
          const nt = await post(`/api/tasks/${t.id}/follow-up`, { text: inp.value.trim() });
          S.tasks.set(nt.id, nt);
          inp.value = "";
          toast("Follow-up sent to OpenCode", "ok");
          renderPanel();
        } catch (e) {
          toast(e.message, "err");
        }
      };
      inp.addEventListener("keydown", (e) => e.key === "Enter" && go());
      body.push(h("div", { class: "followup" }, inp, h("button", { class: "btn sm", onclick: go }, "Send")));
    }
  }
  return h(
    "div",
    { class: "task-card", "data-task-id": t.id, "data-compact": compact ? "1" : "0", "data-panel": inPanel ? "1" : "0" },
    h("div", { class: "t-head" }, h("span", { class: "t-agent" }, t.agentId), h("span", { class: "t-title", title: t.title }, t.title), h("span", { class: `status ${t.status}` }, STATUS_LABEL[t.status] || t.status)),
    h("div", { class: "t-body" }, body),
  );
}

function permissionBlock(t, p) {
  const detail = p.metadata?.command || p.metadata?.filepath || p.metadata?.path || (p.patterns || []).join(", ");
  const reply = (r) => post(`/api/tasks/${t.id}/permission`, { requestId: p.id, reply: r }).catch((e) => toast(e.message, "err"));
  return h(
    "div",
    { class: "t-perm" },
    h("div", {}, h("b", {}, "OpenCode asks permission: "), p.title || p.permission),
    detail ? h("code", { class: "mono", style: { fontSize: "12px", whiteSpace: "pre-wrap" } }, detail) : null,
    h("div", { class: "t-actions" }, h("button", { class: "btn sm primary", onclick: () => reply("once") }, "Allow once"), h("button", { class: "btn sm", onclick: () => reply("always") }, "Always allow"), h("button", { class: "btn sm danger", onclick: () => reply("reject") }, "Reject")),
  );
}

function nativeQuestionBlock(t, q) {
  const selections = q.questions.map(() => new Set());
  const customs = q.questions.map(() => h("input", { class: "input", placeholder: "Or type an answer…" }));
  const blocks = q.questions.map((qq, i) =>
    h(
      "div",
      { style: { display: "grid", gap: "6px" } },
      h("div", {}, h("b", {}, qq.header ? `${qq.header}: ` : ""), qq.question),
      h(
        "div",
        { class: "t-actions" },
        (qq.options || []).map((o) => {
          const b = h(
            "button",
            {
              class: "btn sm",
              title: o.description || "",
              onclick: () => {
                if (!qq.multiple) {
                  selections[i].clear();
                  b.parentElement.querySelectorAll("button").forEach((x) => x.classList.remove("primary"));
                }
                if (selections[i].has(o.label)) selections[i].delete(o.label);
                else selections[i].add(o.label);
                b.classList.toggle("primary", selections[i].has(o.label));
              },
            },
            o.label,
          );
          return b;
        }),
      ),
      qq.custom !== false ? customs[i] : null,
    ),
  );
  return h(
    "div",
    { class: "t-perm" },
    h("div", { class: "t-meta" }, "OpenCode has a question"),
    blocks,
    h(
      "div",
      { class: "t-actions" },
      h(
        "button",
        {
          class: "btn sm primary",
          onclick: () => {
            const answers = q.questions.map((_, i) => (customs[i].value.trim() ? [...selections[i], customs[i].value.trim()] : [...selections[i]]));
            post(`/api/tasks/${t.id}/question`, { requestId: q.id, answers }).catch((e) => toast(e.message, "err"));
          },
        },
        "Answer",
      ),
      h("button", { class: "btn sm", onclick: () => post(`/api/tasks/${t.id}/question`, { requestId: q.id, answers: null }).catch((e) => toast(e.message, "err")) }, "Dismiss"),
    ),
  );
}

function updateTaskCards(task) {
  document.querySelectorAll(`[data-task-id="${task.id}"]`).forEach((el) => {
    if (el.parentElement?.closest(`[data-task-id="${task.id}"]`)) return; // nested inside a line we re-render anyway
    if (el.contains(document.activeElement) && el.querySelector("textarea, input") && task.status === "awaiting_confirmation") return;
    el.replaceWith(el.dataset.line === "1" ? renderTaskLine(task) : renderTaskCard(task, { compact: el.dataset.compact === "1", inPanel: el.dataset.panel === "1" }));
  });
  window.dispatchEvent(new CustomEvent("openchat:task", { detail: task }));
}

// ---------------------------------------------------------------- composer
let composerInput, composerEl, composerBar, attachEl, questionsEl, fileInput, slashEl, disclaimerEl;
const SLASH = [
  ["/opencode", "Send the text straight to OpenCode as a task (no rewriting)"],
  ["/delegate", "Ask OpenChat to write a detailed prompt and send it to OpenCode"],
  ["/sessions", "Show OpenCode sessions"],
  ["/memory", "Save a memory: /memory I prefer pnpm"],
  ["/new", "Start a new chat"],
  ["/temp", "Toggle temporary chat"],
  ["/settings", "Open settings"],
];

function buildComposer() {
  composerInput = h("textarea", { rows: 1, placeholder: "Message OpenChat…  (/ for commands)", "aria-label": "Message" });
  composerInput.addEventListener("input", () => {
    autosize();
    renderSlash();
    updateSendButton();
  });
  composerInput.addEventListener("keydown", onComposerKey);
  composerInput.addEventListener("paste", (e) => {
    const files = [...(e.clipboardData?.files || [])];
    if (files.length) {
      e.preventDefault();
      addFiles(files);
    }
  });
  fileInput = h("input", { type: "file", multiple: true, hidden: true, onchange: () => (addFiles([...fileInput.files]), (fileInput.value = "")) });
  attachEl = h("div", { class: "attach-list" });
  questionsEl = h("div", { class: "questions" });
  composerBar = h("div", { class: "bar" });
  slashEl = h("div", { class: "slash-menu" });
  composerEl = h("div", { class: "composer" }, composerInput, composerBar);
  composerEl.addEventListener("dragover", (e) => e.preventDefault());
  composerEl.addEventListener("drop", (e) => {
    e.preventDefault();
    addFiles([...(e.dataTransfer?.files || [])]);
  });
  fill($("composer-wrap"), 
    h(
      "div",
      { class: "composer-inner" },
      questionsEl,
      attachEl,
      h("div", { class: "composer-rel" }, slashEl, composerEl),
      fileInput,
      (disclaimerEl = h("div", { class: "disclaimer" })),
    ),
  );
  renderComposerBar();
}

let sendBtn, recognition = null;
function renderComposerBar() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  sendBtn = h("button", { class: "send-btn", "aria-label": "Send", onclick: () => (S.sending ? stopGenerating() : onSubmit()) });
  fill(composerBar, 
    h("button", { class: "icon-btn", title: "Attach files or images", "aria-label": "Attach", onclick: () => fileInput.click() }, icon("paperclip")),
    SR ? h("button", { class: `icon-btn ${recognition ? "active" : ""}`, title: "Type with your voice", "aria-label": "Dictate", onclick: toggleDictation }, icon("mic")) : null,
    h(
      "button",
      {
        class: `pill-toggle ${webSearchOn() ? "on" : ""}`,
        title: "Search the web for up-to-date answers",
        "aria-pressed": String(webSearchOn()),
        onclick: () => {
          S.webSearch = !webSearchOn();
          renderComposerBar();
          composerInput.focus();
        },
      },
      icon("globe"),
      h("span", {}, "Search"),
    ),
    simple()
      ? null
      : h(
      "button",
      {
        class: `delegate-toggle ${S.delegate ? "on" : ""}`,
        title: "OpenChat writes a detailed prompt and sends it to OpenCode",
        "aria-pressed": String(S.delegate),
        onclick: () => {
          S.delegate = !S.delegate;
          renderComposerBar();
          composerInput.focus();
        },
      },
      icon("arrowRight"),
      "opencode",
    ),
    h("span", { class: "spacer" }),
    simple() ? null : h("span", { class: "hint" }, S.settings.general.sendOnEnter ? "⏎ send · ⇧⏎ newline" : `${isMac() ? "⌘" : "Ctrl"}⏎ send`),
    aiConnected() ? modelChip() : null,
    h("button", { class: "icon-btn talk-mini", title: "Talk live", "aria-label": "Start live voice chat", onclick: openVoice }, icon("waves")),
    sendBtn,
  );
  composerEl.classList.toggle("delegate", S.delegate);
  updatePlaceholder();
  disclaimerEl.textContent = simple() ? "OpenChat can make mistakes. Check important things." : "OpenChat can make mistakes. OpenCode edits files on your machine: review what it does.";
  updateSendButton();
}

function modelChip() {
  const lbl = modelLabel(currentModelId());
  const btn = h("button", { class: "model-chip", title: `${lbl.name}${lbl.src ? ` · ${lbl.src}` : ""}`, "aria-haspopup": "menu", "aria-label": `Model: ${lbl.name}. Change model`, onclick: () => modelMenu(btn) }, h("span", { class: "name" }, lbl.name), icon("chevron"));
  return btn;
}

function updatePlaceholder() {
  if (!composerInput) return;
  composerInput.placeholder = S.delegate
    ? "Describe what OpenCode should do. OpenChat will write the detailed prompt…"
    : S.home && !S.current
      ? `New chat in ${S.home.name}…`
      : simple()
        ? "Ask me anything…"
        : "Message OpenChat…  (/ for commands)";
}

function updateSendButton() {
  if (!sendBtn) return;
  fill(sendBtn, icon(S.sending ? "stop" : "send"));
  sendBtn.disabled = !S.sending && !composerInput.value.trim() && !S.attachments.length;
  sendBtn.setAttribute("aria-label", S.sending ? "Stop generating" : "Send");
}

function autosize() {
  composerInput.style.height = "auto";
  composerInput.style.height = Math.min(composerInput.scrollHeight, innerHeight * 0.4) + "px";
}

function onComposerKey(e) {
  if (slashEl.childElementCount && (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && composerInput.value.trim().split(/\s/).length === 1 && composerInput.value.startsWith("/")))) {
    const first = slashEl.querySelector(".menu-item");
    if (first && !SLASH.some(([c]) => c === composerInput.value.trim())) {
      e.preventDefault();
      first.click();
      return;
    }
  }
  const mod = e.metaKey || e.ctrlKey;
  if (e.key === "Enter" && !e.isComposing) {
    if ((S.settings.general.sendOnEnter && !e.shiftKey && !mod) || (!S.settings.general.sendOnEnter && mod)) {
      e.preventDefault();
      if (!S.sending) onSubmit();
    }
  }
  if (e.key === "ArrowUp" && !composerInput.value && S.current) {
    const lastUser = [...S.current.messages].reverse().find((m) => m.role === "user" && !m.direct);
    if (lastUser) {
      e.preventDefault();
      const el = threadEl?.querySelector(`[data-id="${lastUser.id}"]`);
      if (el) editMessage(lastUser, el);
    }
  }
}

function renderSlash() {
  const v = composerInput.value;
  if (!v.startsWith("/") || v.includes("\n") || v.includes(" ")) return fill(slashEl);
  const items = SLASH.filter(([c]) => c.startsWith(v));
  fill(slashEl, 
    items.length
      ? h(
          "div",
          { class: "popover", style: { position: "static", maxHeight: "260px" } },
          items.map(([c, d]) =>
            h(
              "button",
              {
                class: "menu-item",
                onclick: () => {
                  composerInput.value = c + " ";
                  fill(slashEl);
                  composerInput.focus();
                  updateSendButton();
                },
              },
              h("span", { class: "mono" }, c),
              h("span", { class: "meta" }, d),
            ),
          ),
        )
      : "",
  );
}

async function onSubmit() {
  const v = composerInput.value.trim();
  fill(slashEl);
  if (v.startsWith("/")) {
    const [cmd, ...restParts] = v.split(" ");
    const rest = restParts.join(" ").trim();
    const clear = () => {
      composerInput.value = "";
      autosize();
      updateSendButton();
    };
    switch (cmd) {
      case "/opencode":
        if (!rest) return toast("Usage: /opencode <what OpenCode should do>");
        clear();
        return directTask(rest);
      case "/delegate":
        if (!rest) return toast("Usage: /delegate <what you want done>");
        S.delegate = true;
        composerInput.value = rest;
        renderComposerBar();
        return send();
      case "/sessions":
        clear();
        S.panelTab = "sessions";
        return togglePanel(true);
      case "/memory":
        if (!rest) return showSettings("memory");
        clear();
        await post("/api/memory", { text: rest });
        return toast("Memory saved", "ok");
      case "/new":
        clear();
        return newChat();
      case "/temp":
        clear();
        newChat();
        return toggleTemporary();
      case "/settings":
        clear();
        return showSettings();
    }
  }
  send();
}

async function directTask(prompt) {
  try {
    const r = await post("/api/tasks/direct", { prompt, conversationId: S.current?.id, temporary: !S.current && !S.home && S.temporary, projectId: !S.current && S.home ? S.home.id : undefined });
    S.tasks.set(r.task.id, r.task);
    if (!S.current || S.current.id !== r.conversation.id) {
      history.replaceState(null, "", `#/c/${r.conversation.id}`);
    }
    await openConversation(r.conversation.id);
    renderPanel();
  } catch (e) {
    toast(e.message, "err");
  }
}

async function addFiles(files) {
  for (const f of files) {
    if (f.type.startsWith("image/")) {
      if (f.size > 8 * 1024 * 1024) {
        toast(`${f.name} is larger than 8 MB`, "err");
        continue;
      }
      const dataUrl = await new Promise((r) => {
        const fr = new FileReader();
        fr.onload = () => r(fr.result);
        fr.readAsDataURL(f);
      });
      S.attachments.push({ kind: "image", name: f.name, mime: f.type, dataUrl, size: f.size });
    } else {
      if (f.size > 512 * 1024) {
        toast(`${f.name}: only text files up to 512 KB can be attached`, "err");
        continue;
      }
      const text = await f.text();
      if (/\u0000/.test(text.slice(0, 2000))) {
        toast(`${f.name} looks binary; attach text files or images`, "err");
        continue;
      }
      S.attachments.push({ kind: "text", name: f.name, text, size: f.size });
    }
  }
  renderAttachments();
  updateSendButton();
}

function renderAttachments() {
  fill(attachEl, 
    ...S.attachments.map((a, i) =>
      h(
        "span",
        { class: "chip" },
        a.kind === "image" ? "🖼 " : "📄 ",
        a.name,
        h(
          "button",
          {
            "aria-label": `Remove ${a.name}`,
            onclick: () => {
              S.attachments.splice(i, 1);
              renderAttachments();
              updateSendButton();
            },
          },
          "×",
        ),
      ),
    ),
  );
}

function toggleDictation() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (recognition) {
    recognition.stop();
    recognition = null;
    return renderComposerBar();
  }
  recognition = new SR();
  recognition.continuous = true;
  recognition.interimResults = false;
  if (S.settings.general.dictationLanguage) recognition.lang = S.settings.general.dictationLanguage;
  recognition.onresult = (e) => {
    for (let i = e.resultIndex; i < e.results.length; i++) if (e.results[i].isFinal) composerInput.value += (composerInput.value ? " " : "") + e.results[i][0].transcript.trim();
    autosize();
    updateSendButton();
  };
  recognition.onerror = (e) => toast(`Dictation: ${e.error}`, "err");
  recognition.onend = () => {
    recognition = null;
    renderComposerBar();
  };
  recognition.start();
  renderComposerBar();
}

// questions OpenCode asks through MCP (openchat_ask_user)
function renderQuestions() {
  if (!questionsEl) return;
  fill(questionsEl, 
    ...S.questions.map((q) => {
      const inp = h("input", { class: "input", placeholder: "Type your answer…" });
      const answer = (a) => post(`/api/questions/${q.id}/answer`, { answer: a }).catch((e) => toast(e.message, "err"));
      inp.addEventListener("keydown", (e) => e.key === "Enter" && inp.value.trim() && answer(inp.value.trim()));
      return h(
        "div",
        { class: "question-card" },
        h("div", { class: "q" }, h("b", {}, `${q.from} asks`), q.question),
        q.options.length ? h("div", { class: "row" }, q.options.map((o) => h("button", { class: "btn sm", onclick: () => answer(o) }, o))) : null,
        h("div", { class: "row" }, inp, h("button", { class: "btn sm primary", onclick: () => inp.value.trim() && answer(inp.value.trim()) }, "Answer"), h("button", { class: "btn sm ghost", onclick: () => answer(null) }, "Dismiss")),
      );
    }),
  );
}

// ---------------------------------------------------------------- OpenCode panel
let panelStatusEl, panelBodyEl;
function renderPanel() {
  const panel = $("panel");
  if (!S.panelOpen) {
    fill(panel);
    panelStatusEl = panelBodyEl = null;
    return;
  }
  const tasks = [...S.tasks.values()].sort((a, b) => b.createdAt - a.createdAt);
  const activeCount = tasks.filter((t) => ["running", "starting", "waiting_input", "awaiting_confirmation"].includes(t.status)).length;
  panelStatusEl = h("div", { class: "panel-status" });
  panelBodyEl = h("div", { class: "panel-body" });
  const tab = (id, label, count) => h("button", { class: `tab ${S.panelTab === id ? "active" : ""}`, onclick: () => ((S.panelTab = id), (S.panelSession = null), renderPanel()) }, label, count ? h("span", { class: "count" }, count) : null);
  fill(panel, 
    h("div", { class: "panel-head" }, icon("terminal"), h("span", { class: "name" }, simple() ? "coding helper" : "opencode"), h("span", { class: "spacer" }), h("button", { class: "icon-btn", "aria-label": "Close panel", onclick: () => togglePanel(false) }, icon("x"))),
    panelStatusEl,
    h("div", { class: "tabs" }, tab("tasks", simple() ? "jobs" : "tasks", activeCount), simple() && !S.settings.general.showAdvanced ? null : tab("sessions", "sessions"), tab("new", simple() ? "+ new job" : "+ new task")),
    panelBodyEl,
  );
  renderPanelStatus();
  if (S.panelTab === "tasks") {
    const empty = simple() ? "Nothing yet. Ask me to build or fix something and your coding helper will show up here." : "No tasks yet. Ask OpenChat to send work to OpenCode, or use “+ new task”.";
    fill(panelBodyEl, ...(tasks.length ? tasks.slice(0, 60).map((t) => (simple() ? renderTaskLine(t) : renderTaskCard(t, { compact: true, inPanel: true }))) : [h("div", { class: "empty-note" }, empty)]));
  } else if (S.panelTab === "sessions") renderSessions();
  else renderNewTask();
}

function renderPanelStatus() {
  if (!panelStatusEl) return;
  const oc = S.oc;
  fill(panelStatusEl, 
    h("div", { class: "row" }, h("span", { class: `dot ${oc.connected ? "ok" : "bad"}` }), h("b", {}, oc.connected ? `connected${oc.version ? ` · v${oc.version}` : ""}` : "not connected"), h("span", { style: { flex: 1 } }), h("button", { class: "icon-btn", title: "Refresh", "aria-label": "Refresh", onclick: () => (refreshOcStatus(), loadModels(true), renderPanel()) }, icon("refresh"))),
    h("div", { class: "mono" }, `${oc.baseUrl || S.settings.agents.opencode.baseUrl}${oc.connected ? ` · live events ${oc.events ? "on" : "off (polling)"}` : ""}`),
    !oc.connected ? h("div", { class: "mono", style: { whiteSpace: "normal" } }, oc.error || "OpenCode isn't running.") : null,
    !oc.connected
      ? h(
          "div",
          { class: "t-actions" },
          h(
            "button",
            {
              class: "btn sm primary",
              onclick: async (e) => {
                e.target.disabled = true;
                try {
                  await post("/api/opencode/start");
                  toast("OpenCode server started", "ok");
                } catch (err) {
                  toast(err.message, "err", 7000);
                }
                e.target.disabled = false;
                refreshOcStatus();
                loadModels(true);
              },
            },
            "Start OpenCode server",
          ),
          h("button", { class: "btn sm", onclick: () => showSettings("agents") }, "Connection settings"),
        )
      : null,
  );
}

async function renderSessions() {
  if (S.panelSession) return renderSessionView();
  const dirSel = h("select", { class: "select", "aria-label": "Project" });
  fill(panelBodyEl, h("div", { class: "field", style: { marginBottom: "10px" } }, h("label", {}, "Project"), dirSel), h("div", { class: "empty-note" }, "Loading…"));
  let projects = [];
  try {
    projects = (await get("/api/opencode/projects")) || [];
  } catch {}
  // Older OpenChat versions chatted inside ~/.openchat/chat-workspace: not a real project.
  const dirs = [...new Set([S.panelDir, S.settings.agents.opencode.directory, ...projects.map((p) => p.worktree)].filter((d) => d && d !== "/" && !/[\\/]\.openchat[\\/]chat-workspace/.test(d)))];
  if (S.panelDir === null) S.panelDir = S.settings.agents.opencode.directory || "";
  fill(dirSel, h("option", { value: "" }, "OpenCode's current folder"), ...dirs.map((d) => h("option", { value: d, selected: d === S.panelDir }, d)));
  dirSel.onchange = () => {
    S.panelDir = dirSel.value;
    renderSessions();
  };
  try {
    const r = await get(`/api/opencode/sessions${S.panelDir ? `?directory=${encodeURIComponent(S.panelDir)}` : ""}`);
    const items = r.items.map((s) =>
      h(
        "div",
        { class: "session-item", onclick: () => ((S.panelSession = s), renderSessionView()) },
        h("div", { class: "s-title" }, h("span", {}, s.title || s.id), h("span", { class: `dot ${s.status === "busy" ? "busy" : ""}` })),
        h("div", { class: "s-meta" }, `${timeAgo(s.time?.updated || 0)}${s.summary ? ` · +${s.summary.additions}/-${s.summary.deletions} in ${s.summary.files} files` : ""}`),
      ),
    );
    panelBodyEl.lastChild.replaceWith(h("div", {}, items.length ? items : h("div", { class: "empty-note" }, "No sessions in this project.")));
  } catch (e) {
    panelBodyEl.lastChild.replaceWith(h("div", { class: "empty-note" }, e.message));
  }
}

async function renderSessionView() {
  const s = S.panelSession;
  const log = h("div", { class: "log" }, "Loading…");
  const inp = h("textarea", { class: "textarea", rows: 3, placeholder: "Send a message into this OpenCode session…", style: { minHeight: "70px" } });
  const dir = s.directory || S.panelDir || "";
  const q = dir ? `?directory=${encodeURIComponent(dir)}` : "";
  const load = async () => {
    try {
      const r = await get(`/api/opencode/sessions/${s.id}/messages${q}`);
      log.textContent = r.text || "(empty session)";
      log.scrollTop = log.scrollHeight;
    } catch (e) {
      log.textContent = e.message;
    }
  };
  const diffEl = h("div", { class: "t-files" });
  fill(panelBodyEl, 
    h(
      "div",
      { class: "session-view" },
      h("div", { class: "t-actions" }, h("button", { class: "btn sm ghost", onclick: () => ((S.panelSession = null), renderSessions()) }, "← sessions"), h("span", { style: { flex: 1 } }), h("button", { class: "btn sm", onclick: load }, icon("refresh"))),
      h("div", { class: "s-title", style: { fontWeight: 600, marginTop: "8px" } }, s.title),
      h("div", { class: "s-meta mono", style: { fontSize: "11px", color: "var(--muted)" } }, `${s.id} · ${dir}`),
      log,
      inp,
      h(
        "div",
        { class: "t-actions", style: { marginTop: "6px" } },
        h(
          "button",
          {
            class: "btn sm primary",
            onclick: async () => {
              if (!inp.value.trim()) return;
              try {
                await post(`/api/opencode/sessions/${s.id}/prompt`, { text: inp.value.trim(), directory: dir });
                inp.value = "";
                toast("Sent to OpenCode", "ok");
                setTimeout(load, 1500);
              } catch (e) {
                toast(e.message, "err");
              }
            },
          },
          "Send",
        ),
        h("button", { class: "btn sm danger", onclick: () => post(`/api/opencode/sessions/${s.id}/abort`, { directory: dir }).then(() => toast("Abort sent")).catch((e) => toast(e.message, "err")) }, "Abort"),
        h(
          "button",
          {
            class: "btn sm",
            onclick: async () => {
              try {
                const r = await get(`/api/opencode/sessions/${s.id}/diff${q}`);
                fill(diffEl, ...(r.items?.length ? r.items.map((f) => h("div", {}, `${f.file} `, h("span", { class: "add" }, `+${f.additions}`), " ", h("span", { class: "del" }, `-${f.deletions}`))) : [h("div", {}, "No file changes.")]));
              } catch (e) {
                toast(e.message, "err");
              }
            },
          },
          "Diff",
        ),
        h(
          "button",
          {
            class: "btn sm",
            onclick: () => {
              composerInput.value = `Look at OpenCode session ${s.id} ("${s.title}") and summarize what was done.`;
              autosize();
              updateSendButton();
              composerInput.focus();
            },
          },
          "Ask OpenChat about it",
        ),
      ),
      h("div", { class: "task-card", style: { padding: "8px 10px" } }, diffEl),
    ),
  );
  load();
}

function renderNewTask() {
  const ta = h("textarea", { class: "textarea", placeholder: "What should OpenCode do? This is sent as-is.", style: { minHeight: "140px" } });
  const dir = h("input", { class: "input", value: S.settings.agents.opencode.directory || "", placeholder: "Project folder (empty = OpenCode's current folder)" });
  fill(panelBodyEl, 
    h(
      "div",
      { style: { display: "grid", gap: "10px" } },
      h("div", { class: "t-meta mono", style: { fontSize: "12px", color: "var(--muted)" } }, "Send a task straight to OpenCode. To have OpenChat write a detailed prompt for you, use the “→ opencode” toggle in the composer instead."),
      ta,
      h("div", { class: "field" }, h("label", {}, "Project folder"), dir),
      h(
        "button",
        {
          class: "btn primary",
          onclick: async () => {
            if (!ta.value.trim()) return;
            try {
              const t = await post("/api/tasks", { prompt: ta.value.trim(), directory: dir.value.trim(), confirm: false });
              S.tasks.set(t.id, t);
              S.panelTab = "tasks";
              renderPanel();
            } catch (e) {
              toast(e.message, "err");
            }
          },
        },
        icon("play"),
        "Send to OpenCode",
      ),
    ),
  );
}

// ---------------------------------------------------------------- server events
const prevStatus = new Map();
function onServerEvent({ type, data }) {
  switch (type) {
    case "conversation.updated":
      upsertConv(data);
      if (S.home && data.projectId === S.home.id) refreshHomeChats();
      if (data.id === S.currentId && !S.sending && ![...S.live.values()].some((l) => l.convId === data.id)) refreshCurrent();
      break;
    case "conversation.deleted":
      loadConversations();
      if (data.all || data.id === S.currentId) newChat();
      break;
    case "chat.stream":
      if (data.type === "start" || S.live.has(data.messageId)) {
        if (data.type === "start" && data.conversationId === S.currentId) refreshCurrent().then(() => handleStream(data.conversationId, data.messageId, data));
        else if (data.type !== "start") handleStream(data.conversationId, data.messageId, data);
      }
      break;
    case "task.updated":
    case "task.reported": {
      const before = prevStatus.get(data.id) ?? S.tasks.get(data.id)?.status;
      S.tasks.set(data.id, data);
      prevStatus.set(data.id, data.status);
      updateTaskCards(data);
      if (before && before !== data.status) onTaskTransition(data, before);
      renderSideFooter();
      renderTopbar();
      if (S.panelOpen && S.panelTab === "tasks" && !document.querySelector(`.panel [data-task-id="${data.id}"]`)) renderPanel();
      break;
    }
    case "models.checked":
      loadModels(true);
      break;
    case "project.updated":
    case "project.deleted":
      loadProjects();
      if (S.home && data.id === S.home.id && type === "project.updated" && !document.querySelector(".modal-backdrop")) openProject(S.home.id, { quiet: true });
      break;
    case "question.asked":
      S.questions.push(data);
      renderQuestions();
      notify("OpenCode has a question", data.question);
      break;
    case "question.answered":
      S.questions = S.questions.filter((q) => q.id !== data.id);
      renderQuestions();
      break;
    case "settings.updated":
      S.settings = data;
      applyAppearance(S.settings.appearance);
      renderComposerBar();
      renderSideFooter();
      loadModels().then(() => !S.current && renderThread());
      break;
    case "update.applied":
      if (data.restarting) {
        toast("OpenChat was updated. Reloading in a moment…", "ok", 8000);
        waitForRestart();
      }
      break;
    case "update.status":
      if (data.behind > 0 && !S.settings.updates.auto && !S.updateNotified) {
        S.updateNotified = true;
        toast("A new version of OpenChat is ready. Open Settings → Updates to install it.", "", 8000);
      }
      break;
    case "opencode.stream":
    case "opencode.event":
      if (type === "opencode.stream") refreshOcStatus();
      if (S.panelOpen && S.panelTab === "sessions" && !S.panelSession && data.type?.startsWith?.("session.")) renderSessions();
      break;
  }
}

async function waitForRestart() {
  await new Promise((r) => setTimeout(r, 1500));
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch("/api/health", { cache: "no-store" })).ok) return location.reload();
    } catch {}
    await new Promise((r) => setTimeout(r, 1000));
  }
}

async function refreshCurrent() {
  if (!S.currentId) return;
  try {
    const conv = await get(`/api/conversations/${S.currentId}`);
    const stick = nearBottom();
    S.current = conv;
    renderThread();
    if (stick) scrollToBottom(true);
  } catch {}
}

function onTaskTransition(t, before) {
  const d = S.settings.delegation;
  if (t.status === "waiting_input") notify(simple() ? "Your coding helper needs you" : "OpenCode needs your input", t.title);
  if (["completed", "failed"].includes(t.status) && d.notifyOnComplete) {
    const who = simple() ? "Your coding helper" : "OpenCode";
    const verb = t.status === "completed" ? "finished" : simple() ? "couldn't finish" : "failed";
    toast(`${who} ${verb}: ${t.title}`, t.status === "completed" ? "ok" : "err", 5000);
    notify(`${who} ${verb}`, t.title);
  }
}

function notify(title, body) {
  const g = S.settings.general;
  if (g.sound) beep();
  if (g.notifications && document.hidden && "Notification" in window && Notification.permission === "granted") {
    try {
      new Notification(title, { body, icon: "/favicon.svg" });
    } catch {}
  }
}

let audioCtx;
function beep() {
  try {
    audioCtx ||= new AudioContext();
    const o = audioCtx.createOscillator();
    const g = audioCtx.createGain();
    o.frequency.value = 880;
    g.gain.setValueAtTime(0.08, audioCtx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + 0.25);
    o.connect(g).connect(audioCtx.destination);
    o.start();
    o.stop(audioCtx.currentTime + 0.25);
  } catch {}
}

// ---------------------------------------------------------------- settings glue
async function saveSettings(p) {
  S.settings = await patch("/api/settings", p);
  applyAppearance(S.settings.appearance);
  return S.settings;
}

function showSettings(section) {
  openSettings(section, {
    getState: () => S,
    saveSettings,
    reloadModels: () => loadModels(true),
    reloadConversations: loadConversations,
    refreshOcStatus,
    onChange: () => {
      renderComposerBar();
      renderSideFooter();
      renderTopbar();
      renderThread();
    },
    download,
  });
}

function download(name, content, type = "application/json") {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const a = h("a", { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ---------------------------------------------------------------- keyboard & misc
function isMac() {
  return /Mac|iPhone|iPad/.test(navigator.platform);
}

document.addEventListener("keydown", (e) => {
  const mod = e.metaKey || e.ctrlKey;
  const k = e.key.toLowerCase();
  if (mod && e.shiftKey && k === "o") {
    e.preventDefault();
    newChat();
  } else if (mod && k === "k") {
    e.preventDefault();
    if (S.sidebarCollapsed) toggleSidebar();
    searchInput.focus();
  } else if (mod && e.key === ",") {
    e.preventDefault();
    showSettings();
  } else if (mod && e.key === ".") {
    e.preventDefault();
    togglePanel();
  } else if (mod && e.shiftKey && k === "s") {
    e.preventDefault();
    toggleSidebar();
  } else if (mod && e.shiftKey && k === "c") {
    const last = [...(S.current?.messages || [])].reverse().find((m) => m.role === "assistant");
    if (last) {
      e.preventDefault();
      copyText(visibleText(last.content));
    }
  } else if (mod && e.shiftKey && k === "d") {
    e.preventDefault();
    S.delegate = !S.delegate;
    renderComposerBar();
    composerInput.focus();
  } else if (e.key === "Escape" && S.sending && !document.querySelector(".modal-backdrop")) {
    stopGenerating();
  } else if (e.shiftKey && e.key === "Escape") {
    composerInput.focus();
  }
});

messagesEl.addEventListener("click", (e) => {
  const btn = e.target.closest(".copy-code");
  if (btn) copyText(btn.closest(".codeblock").querySelector("code").textContent);
});

init().catch((e) => {
  fill(document.body, h("div", { style: { padding: "40px", fontFamily: "var(--font-mono)" } }, `OpenChat failed to start: ${e.message}`));
});
