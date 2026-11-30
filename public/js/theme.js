// Applies an OpenCode theme palette plus appearance settings to the document.
import { THEMES, DEFAULT_THEME } from "./themes.js";

function luminance(hex) {
  const m = /^#?([0-9a-f]{6})/i.exec(hex || "");
  if (!m) return 0;
  const n = parseInt(m[1], 16);
  const ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
    v /= 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
}

const media = window.matchMedia("(prefers-color-scheme: dark)");
let current = null;

export function resolveMode(mode) {
  if (mode === "system") return media.matches ? "dark" : "light";
  return mode === "light" ? "light" : "dark";
}

export function applyAppearance(appearance) {
  current = appearance;
  const theme = THEMES[appearance.theme] || THEMES[DEFAULT_THEME];
  let mode = resolveMode(appearance.mode);
  if (!theme[mode]) mode = theme.dark ? "dark" : "light";
  const p = theme[mode];
  const root = document.documentElement;
  const set = (k, v) => v && root.style.setProperty(k, v);
  set("--bg", p.neutral);
  set("--fg", p.ink);
  set("--primary", p.primary);
  set("--accent", p.accent);
  set("--success", p.success);
  set("--warning", p.warning);
  set("--error", p.error);
  set("--info", p.info);
  set("--weak", p.weak || null);
  root.style.setProperty("--on-primary", luminance(p.primary) > 0.4 ? "#141414" : "#ffffff");
  // Some palettes (e.g. OC-2 light) have a pale primary that is unreadable as
  // text on the background; blend it toward the ink colour until it reads.
  const contrast = (a, b) => (Math.max(luminance(a), luminance(b)) + 0.05) / (Math.min(luminance(a), luminance(b)) + 0.05);
  root.style.setProperty("--primary-ink", contrast(p.primary, p.neutral) >= 3 ? p.primary : `color-mix(in srgb, ${p.primary} 45%, ${p.ink})`);
  root.style.setProperty("--fs", `${appearance.fontSize || 14}px`);
  root.dataset.mode = mode;
  root.dataset.density = appearance.density || "comfortable";
  root.dataset.width = appearance.chatWidth || "normal";
  root.dataset.codewrap = appearance.codeWrap ? "1" : "0";
  root.style.colorScheme = mode;
  document.querySelector('meta[name="color-scheme"]')?.setAttribute("content", mode);
}

media.addEventListener("change", () => current?.mode === "system" && applyAppearance(current));

export { THEMES };
