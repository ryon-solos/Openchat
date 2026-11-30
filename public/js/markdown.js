// A small, safe Markdown renderer. All text is HTML-escaped before any markup
// is added, links are limited to http(s)/mailto/relative URLs, and
// `openchat-action` blocks are hidden (the app shows cards for them instead).
const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ESC[c]);

const SAFE_URL = /^(https?:\/\/|mailto:|#|\/(?!\/))/i;

function inline(src) {
  const stash = [];
  const keep = (html) => `\u0000${stash.push(html) - 1}\u0000`;
  let t = src.replace(/`([^`\n]+)`/g, (_, c) => keep(`<code>${esc(c)}</code>`));
  t = t.replace(/!?\[([^\]\n]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (m, label, url) =>
    SAFE_URL.test(url) ? keep(`<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(label)}</a>`) : esc(label),
  );
  t = t.replace(/(^|[\s(])(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])/g, (m, pre, url) => pre + keep(`<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(url)}</a>`));
  t = esc(t);
  t = t
    .replace(/\*\*\*(?=\S)([^*]+?)\*\*\*/g, "<strong><em>$1</em></strong>")
    .replace(/\*\*(?=\S)(.+?)\*\*/g, "<strong>$1</strong>")
    .replace(/__(?=\S)(.+?)__/g, "<strong>$1</strong>")
    .replace(/(^|[^*\w])\*(?=\S)([^*\n]+?)\*(?!\*)/g, "$1<em>$2</em>")
    .replace(/(^|[^_\w])_(?=\S)([^_\n]+?)_(?![_\w])/g, "$1<em>$2</em>")
    .replace(/~~(?=\S)(.+?)~~/g, "<del>$1</del>");
  return t.replace(/\u0000(\d+)\u0000/g, (_, i) => stash[Number(i)]);
}

const FENCE = /^(\s*)(`{3,}|~{3,})\s*([^\s`]*)[^`]*$/;
const LIST = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const HR = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const indentOf = (l) => l.match(/^\s*/)[0].replace(/\t/g, "  ").length;

function codeBlock(lang, code) {
  const label = lang ? esc(lang) : "text";
  return `<div class="codeblock"><div class="code-head"><span>${label}</span><span class="spacer"></span><button class="btn ghost sm copy-code" type="button">Copy</button></div><pre><code>${esc(code)}</code></pre></div>`;
}

function splitRow(line) {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  return s.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
}

function isBlockStart(line, next) {
  return FENCE.test(line) || /^\s{0,3}#{1,6}\s/.test(line) || HR.test(line) || /^\s{0,3}>/.test(line) || LIST.test(line) || (line.includes("|") && next !== undefined && TABLE_SEP.test(next));
}

function renderBlocks(lines, opts) {
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence) {
      const marker = fence[2];
      const lang = fence[3] || "";
      const body = [];
      i++;
      let closed = false;
      while (i < lines.length) {
        if (lines[i].trim().startsWith(marker[0].repeat(marker.length)) && /^\s*[`~]+\s*$/.test(lines[i])) {
          closed = true;
          i++;
          break;
        }
        body.push(lines[i]);
        i++;
      }
      if (lang === "openchat-action") {
        if (!closed && opts.streaming) out.push(`<div class="action-pending">▸ preparing action…</div>`);
      } else out.push(codeBlock(lang, body.join("\n")));
      continue;
    }
    const hm = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (hm) {
      out.push(`<h${hm[1].length}>${inline(hm[2])}</h${hm[1].length}>`);
      i++;
      continue;
    }
    if (HR.test(line)) {
      out.push("<hr>");
      i++;
      continue;
    }
    if (/^\s{0,3}>/.test(line)) {
      const body = [];
      while (i < lines.length && lines[i].trim() && /^\s{0,3}>/.test(lines[i])) body.push(lines[i++].replace(/^\s{0,3}>\s?/, ""));
      out.push(`<blockquote>${renderBlocks(body, opts)}</blockquote>`);
      continue;
    }
    if (line.includes("|") && lines[i + 1] !== undefined && TABLE_SEP.test(lines[i + 1])) {
      const head = splitRow(line);
      const aligns = splitRow(lines[i + 1]).map((c) => (c.startsWith(":") && c.endsWith(":") ? "center" : c.endsWith(":") ? "right" : ""));
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) rows.push(splitRow(lines[i++]));
      const cell = (tag, c, j) => `<${tag}${aligns[j] ? ` style="text-align:${aligns[j]}"` : ""}>${inline(c)}</${tag}>`;
      out.push(
        `<table><thead><tr>${head.map((c, j) => cell("th", c, j)).join("")}</tr></thead><tbody>${rows
          .map((r) => `<tr>${head.map((_, j) => cell("td", r[j] ?? "", j)).join("")}</tr>`)
          .join("")}</tbody></table>`,
      );
      continue;
    }
    if (LIST.test(line)) {
      const [html, next] = renderList(lines, i, opts);
      out.push(html);
      i = next;
      continue;
    }
    const para = [];
    while (i < lines.length && lines[i].trim() && !(para.length && isBlockStart(lines[i], lines[i + 1]))) para.push(lines[i++].trim());
    out.push(`<p>${para.map(inline).join("<br>")}</p>`);
  }
  return out.join("");
}

function renderList(lines, i, opts) {
  const first = LIST.exec(lines[i]);
  const base = indentOf(lines[i]);
  const ordered = /\d/.test(first[2]);
  const startNum = ordered ? parseInt(first[2], 10) : 1;
  const items = [];
  while (i < lines.length) {
    const l = lines[i];
    const m = LIST.exec(l);
    if (m && indentOf(l) === base && /\d/.test(m[2]) === ordered) {
      items.push([m[3]]);
      i++;
      continue;
    }
    if (!l.trim()) {
      const nxt = lines[i + 1];
      if (nxt !== undefined && nxt.trim() && indentOf(nxt) > base) {
        items[items.length - 1].push("");
        i++;
        continue;
      }
      if (nxt !== undefined && LIST.test(nxt) && indentOf(nxt) === base) {
        i++;
        continue;
      }
      break;
    }
    if (indentOf(l) > base && items.length) {
      items[items.length - 1].push(l.replace(new RegExp(`^\\s{0,${base + 3}}`), ""));
      i++;
      continue;
    }
    break;
  }
  const lis = items.map((parts) => {
    let [firstLine, ...rest] = parts;
    let box = "";
    const tm = /^\[([ xX])\]\s+(.*)$/.exec(firstLine);
    if (tm) {
      box = `<span class="task-box">${tm[1] === " " ? "☐" : "☑"}</span>`;
      firstLine = tm[2];
    }
    if (!rest.some((r) => r.trim())) return `<li>${box}${inline(firstLine)}</li>`;
    return `<li>${box}${inline(firstLine)}${renderBlocks(rest, opts)}</li>`;
  });
  const tag = ordered ? "ol" : "ul";
  const start = ordered && startNum !== 1 ? ` start="${startNum}"` : "";
  return [`<${tag}${start}>${lis.join("")}</${tag}>`, i];
}

export function renderMarkdown(text, opts = {}) {
  if (!text) return "";
  return renderBlocks(String(text).replace(/\r\n?/g, "\n").split("\n"), opts);
}

// Strip action blocks (complete or still streaming) to get plain visible text.
export function visibleText(text) {
  return String(text || "")
    .replace(/```openchat-action[\s\S]*?(```|$)/g, "")
    .trim();
}
