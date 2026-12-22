/**
 * Pure zero-dependency RSS 2.0 / Atom XML parser, URL extractor & HTML cleaner
 * for the `feed-catcher` layered extension package.
 */
import { createHash } from "node:crypto";

const URL_MATCH_RE = /https?:\/\/[^\s<>"'`]+/gi;
const TRAILING_PUNCT_RE = /[.,;:!?)}\]>，。；：！？】）」》”’]+$/;

const NAMED_ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  mdash: "—",
  ndash: "–",
  hellip: "…",
};

export function decodeHtmlEntities(raw) {
  return String(raw || "").replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi, (m, dec, hex, name) => {
    if (dec) {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    if (hex) {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    const mapped = NAMED_ENTITIES[String(name || "").toLowerCase()];
    return mapped !== undefined ? mapped : m;
  });
}

function unwrapCdata(raw) {
  const s = String(raw || "").trim();
  return s.replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/i, "$1");
}

/** Normalizes a URL for consistent cross-platform caching (strips fragment). */
export function normalizeUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || "").trim());
    u.hash = "";
    return u.toString();
  } catch {
    return String(rawUrl || "").trim();
  }
}

/** Deterministic SHA-256 short hash used as cross-platform global KV cache key. */
export function hashUrl(rawUrl) {
  return createHash("sha256").update(normalizeUrl(rawUrl)).digest("hex").slice(0, 16);
}

export function formatDateStr(tsMs) {
  const d = new Date(Number.isFinite(tsMs) ? tsMs : Date.now());
  return d.toISOString().slice(0, 10);
}

/** Extracts deduplicated HTTP(S) URLs from chat text, stripping trailing punctuation. */
export function extractUrls(text) {
  const raw = String(text || "");
  const matches = raw.match(URL_MATCH_RE);
  if (!matches) return [];
  const seen = new Set();
  const out = [];
  for (const item of matches) {
    const cleaned = item.replace(TRAILING_PUNCT_RE, "");
    try {
      const u = new URL(cleaned);
      if (u.protocol !== "http:" && u.protocol !== "https:") continue;
      const normalized = normalizeUrl(u.toString());
      if (!seen.has(normalized)) {
        seen.add(normalized);
        out.push(normalized);
      }
    } catch {
      // ignore malformed URL
    }
  }
  return out;
}

/** Checks whether a URL matches the configured `allowedDomains` keyword list (empty = allow all). */
export function matchesAllowedDomains(rawUrl, allowedDomains) {
  if (!Array.isArray(allowedDomains)) return true;
  const keywords = allowedDomains.map((k) => String(k || "").trim().toLowerCase()).filter(Boolean);
  if (keywords.length === 0) return true;
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    const hostAndPath = `${host}${u.pathname.toLowerCase()}`;
    return keywords.some((kw) => host.includes(kw) || hostAndPath.includes(kw));
  } catch {
    return false;
  }
}

/** Extracts `<title>` from raw HTML document text. */
export function extractHtmlTitle(html) {
  const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(String(html || ""));
  if (!match) return "";
  return decodeHtmlEntities(match[1]).replace(/\s+/g, " ").trim();
}

/** Strips HTML scripts/styles/markup into clean plain text capped at `maxChars`. */
export function stripHtmlToText(html, maxChars = 4000) {
  const cleaned = String(html || "")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg|iframe|head)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<(?:br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/article|\/section)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  const decoded = decodeHtmlEntities(cleaned)
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (decoded.length <= maxChars) return decoded;
  return `${decoded.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function readTagText(block, tagNames) {
  for (const tag of tagNames) {
    const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}>`, "i");
    const match = re.exec(block);
    if (match) {
      const inner = unwrapCdata(match[1]);
      return decodeHtmlEntities(inner).trim();
    }
  }
  return "";
}

function readAtomLink(block) {
  const linkTags = block.match(/<link\b[^>]*>/gi) || [];
  let fallback = "";
  for (const tag of linkTags) {
    const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
    const href = hrefMatch ? decodeHtmlEntities(hrefMatch[1] || hrefMatch[2] || "").trim() : "";
    if (!href) continue;
    const relMatch = /\brel\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
    const rel = relMatch ? String(relMatch[1] || relMatch[2] || "").toLowerCase() : "alternate";
    if (rel === "alternate" || !rel) return href;
    if (!fallback) fallback = href;
  }
  return fallback;
}

/**
 * Pure zero-dependency RSS 2.0 & Atom 1.0 XML parser.
 * Returns `{ format, feedTitle, items: [{ id, title, link, summary, publishedAt }] }`.
 */
export function parseFeedXml(xml) {
  const src = String(xml || "").trim();
  if (!src) return { format: "unknown", feedTitle: "", items: [] };

  const isAtom = /<feed(?:\s[^>]*)?>/i.test(src) && /<entry(?:\s[^>]*)?>/i.test(src);
  if (isAtom) {
    const header = src.split(/<entry(?:\s[^>]*)?>/i)[0] || "";
    const feedTitle = stripHtmlToText(readTagText(header, ["title"]), 200);
    const entries = [...src.matchAll(/<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/gi)];
    const items = entries.map((m, idx) => {
      const block = m[1] || "";
      const title = stripHtmlToText(readTagText(block, ["title"]), 240) || `条目 ${idx + 1}`;
      const link = readAtomLink(block) || readTagText(block, ["link"]);
      const rawId = readTagText(block, ["id"]) || link || `${title}#${idx}`;
      const rawBody = readTagText(block, ["summary", "content"]);
      const summary = stripHtmlToText(rawBody, 1600);
      const publishedAt = readTagText(block, ["published", "updated"]);
      return { id: rawId.trim(), title, link: link.trim(), summary, publishedAt };
    });
    return { format: "atom", feedTitle, items };
  }

  const header = src.split(/<item(?:\s[^>]*)?>/i)[0] || "";
  const feedTitle = stripHtmlToText(readTagText(header, ["title"]), 200);
  const rawItems = [...src.matchAll(/<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gi)];
  const items = rawItems.map((m, idx) => {
    const block = m[1] || "";
    const title = stripHtmlToText(readTagText(block, ["title"]), 240) || `条目 ${idx + 1}`;
    const link = readTagText(block, ["link"]);
    const rawId = readTagText(block, ["guid"]) || link || `${title}#${idx}`;
    const rawBody = readTagText(block, ["description", "content:encoded", "summary"]);
    const summary = stripHtmlToText(rawBody, 1600);
    const publishedAt = readTagText(block, ["pubDate", "dc:date", "updated"]);
    return { id: rawId.trim(), title, link: link.trim(), summary, publishedAt };
  });
  return { format: items.length > 0 ? "rss" : "unknown", feedTitle, items };
}

/** Formats a captured clip entry as a Markdown section for `clips/YYYY-MM-DD.md`. */
export function formatClipMarkdown(entry) {
  const lines = [
    `## ${entry.title || entry.url}`,
    "",
    `- **链接**：${entry.url}`,
    `- **来源**：${entry.feedTitle ? `${entry.feedTitle}（RSS/Atom）` : entry.sourceScope || "群聊分享"}`,
    `- **捕获时间**：${entry.capturedAt}`,
    "",
    entry.summary,
    "",
    "---",
    "",
  ];
  return lines.join("\n");
}
