// Web search for providers without a built-in search tool: OpenChat runs the
// search itself (DuckDuckGo's HTML page, no key needed) and hands the results
// to the model with the user's message.
const ENDPOINT = () => process.env.OPENCHAT_SEARCH_URL || "https://html.duckduckgo.com/html/";

const decode = (s) =>
  s
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();

export async function searchWeb(query, { limit = 6, signal } = {}) {
  const q = String(query || "").trim().slice(0, 300);
  if (!q) return [];
  const res = await fetch(ENDPOINT(), {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "user-agent": "Mozilla/5.0 (compatible; OpenChat)" },
    body: new URLSearchParams({ q }).toString(),
    signal: signal || AbortSignal.timeout(12000),
  });
  if (!res.ok) throw new Error(`web search failed (${res.status})`);
  const html = await res.text();
  const out = [];
  // One block per result: the title link, then (maybe) a snippet before the next result.
  const blocks = html.split(/(?=<a[^>]+class="result__a")/).slice(1);
  for (const block of blocks) {
    if (out.length >= limit) break;
    const a = /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/.exec(block);
    if (!a) continue;
    const snip = /class="result__snippet"[^>]*>([\s\S]*?)<\/(?:a|div|td)>/.exec(block);
    let url = a[1].replace(/&amp;/g, "&");
    const uddg = /[?&]uddg=([^&]+)/.exec(url);
    if (uddg) url = decodeURIComponent(uddg[1]);
    if (url.startsWith("//")) url = "https:" + url;
    if (!/^https?:/.test(url) || /duckduckgo\.com\/y\.js/.test(url)) continue;
    out.push({ title: decode(a[2]), url, snippet: decode(snip?.[1] || "") });
  }
  return out;
}

export function formatResults(query, results) {
  if (!results.length) return `[OpenChat web search for "${query}" found nothing. Answer from what you know and say that the search came up empty.]`;
  const lines = [`[OpenChat searched the web for "${query}". Use these results when they help, and cite the links you rely on as markdown links.]`];
  results.forEach((r, i) => lines.push(`${i + 1}. ${r.title} — ${r.url}${r.snippet ? `\n   ${r.snippet}` : ""}`));
  return lines.join("\n");
}
