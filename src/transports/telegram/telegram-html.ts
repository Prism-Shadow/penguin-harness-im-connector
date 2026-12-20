/**
 * Pure zero-dependency Markdown -> Telegram HTML converter & 4096-char safe message chunker.
 *
 * Telegram Bot API HTML supports a closed tag set (`b`, `i`, `u`, `s`, `a`, `code`, `pre`, `blockquote`)
 * and requires escaping literal `&`, `<`, `>`. Any unsupported syntax degrades cleanly to escaped text.
 */

export const TELEGRAM_MAX_TEXT_CHARS = 4_096;
export const TELEGRAM_DEFAULT_CHUNK_LIMIT = 3_800;

const SAFE_URL_RE = /^(?:https?:\/\/|mailto:|tg:\/\/)/i;

function escHtml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function escAttr(text: string): string {
  return escHtml(text).replaceAll('"', "&quot;");
}

function isSafeUrl(url: string): boolean {
  return SAFE_URL_RE.test(url.trim());
}

function languageClass(lang: string | undefined): string {
  if (!lang || !/^[A-Za-z0-9+#._-]{1,20}$/.test(lang)) return "";
  return ` class="language-${lang}"`;
}

function renderInlineMarkdown(raw: string): string {
  // 1. Extract inline code spans into placeholders so formatting inside code is untouched.
  const codeTokens: string[] = [];
  const withPlaceholders = raw.replace(/`([^`\n]+)`/g, (_m, code: string) => {
    const idx = codeTokens.length;
    codeTokens.push(`<code>${escHtml(code)}</code>`);
    return `\u0000CODE_${idx}\u0000`;
  });

  // 2. Escape HTML entities on remaining prose.
  let out = escHtml(withPlaceholders);

  // 3. Images `![alt](url)` -> link or alt text (before links).
  out = out.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_m, alt: string, url: string) => {
    const rawUrl = url.replaceAll("&amp;", "&");
    const label = alt.trim() || escHtml(rawUrl);
    return isSafeUrl(rawUrl) ? `<a href="${escAttr(rawUrl)}">${label}</a>` : label;
  });

  // 4. Links `[label](url)`.
  out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label: string, url: string) => {
    const rawUrl = url.replaceAll("&amp;", "&");
    return isSafeUrl(rawUrl) ? `<a href="${escAttr(rawUrl)}">${label}</a>` : label;
  });

  // 5. Bold (`**text**` or `__text__`).
  out = out.replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>");
  out = out.replace(/(^|[\s(])__([^_\n]+)__(?=[\s).,!?:;]|$)/g, "$1<b>$2</b>");

  // 6. Strikethrough (`~~text~~`).
  out = out.replace(/~~([^~\n]+)~~/g, "<s>$1</s>");

  // 7. Italic (`*text*` or `_text_`).
  out = out.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?:;]|$)/g, "$1<i>$2</i>");
  out = out.replace(/(^|[\s(])_([^_\n]+)_(?=[\s).,!?:;]|$)/g, "$1<i>$2</i>");

  // 8. Restore inline code placeholders.
  out = out.replace(/\u0000CODE_(\d+)\u0000/g, (_m, idxStr: string) => codeTokens[Number(idxStr)] ?? "");
  return out;
}

function formatMarkdownListLine(rawLine: string): string | null {
  const indentLen = rawLine.length - rawLine.trimStart().length;
  const indent = "  ".repeat(Math.floor(indentLen / 2));
  const unordered = /^\s*[-*+]\s+(.*)$/.exec(rawLine);
  if (unordered) {
    let rest = unordered[1]!;
    let box = "";
    if (/^\[x\]\s+/i.test(rest)) {
      box = "☑ ";
      rest = rest.replace(/^\[x\]\s+/i, "");
    } else if (/^\[\s\]\s+/.test(rest)) {
      box = "☐ ";
      rest = rest.replace(/^\[\s\]\s+/, "");
    }
    return `${indent}• ${box}${renderInlineMarkdown(rest)}`;
  }
  const ordered = /^\s*(\d+\.)\s+(.*)$/.exec(rawLine);
  return ordered ? `${indent}${ordered[1]!} ${renderInlineMarkdown(ordered[2]!)}` : null;
}

function consumeFencedCodeBlock(
  lines: readonly string[],
  startIndex: number,
  lang: string | undefined,
): { html: string; nextIndex: number } {
  const codeLines: string[] = [];
  let i = startIndex + 1;
  while (i < lines.length && !/^\s*```\s*$/.test(lines[i]!)) {
    codeLines.push(lines[i]!);
    i++;
  }
  if (i < lines.length) i++;
  const cls = languageClass(lang);
  const body = escHtml(codeLines.join("\n"));
  const html = cls ? `<pre><code${cls}>${body}</code></pre>` : `<pre>${body}</pre>`;
  return { html, nextIndex: i };
}

function consumeListBlock(
  lines: readonly string[],
  startIndex: number,
): { html: string; nextIndex: number } {
  const listLines: string[] = [];
  let i = startIndex;
  while (i < lines.length && /^\s*(?:[-*+]|\d+\.)\s+/.test(lines[i]!)) {
    const formatted = formatMarkdownListLine(lines[i]!);
    if (formatted) listLines.push(formatted);
    i++;
  }
  return { html: listLines.join("\n"), nextIndex: i };
}

function isPlainParagraphLine(line: string): boolean {
  return (
    line.trim() !== "" &&
    !/^\s*```/.test(line) &&
    !/^\s*#{1,6}\s+/.test(line) &&
    !/^\s*>\s?/.test(line) &&
    !/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line) &&
    !/^\s*(?:[-*+]|\d+\.)\s+/.test(line)
  );
}

/**
 * Converts Markdown into Telegram Bot API `parse_mode: "HTML"`.
 * Pure & zero-dependency; falls back safely on edge-case inputs.
 */
export function telegramHtmlOf(markdown: string): string {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const blocks: string[] = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;

    const fenceMatch = /^\s*```([A-Za-z0-9+#._-]*)\s*$/.exec(line);
    if (fenceMatch) {
      const res = consumeFencedCodeBlock(lines, i, fenceMatch[1] || undefined);
      blocks.push(res.html);
      i = res.nextIndex;
      continue;
    }

    if (line.trim() === "") {
      i++;
      continue;
    }

    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
      blocks.push("———");
      i++;
      continue;
    }

    const headingMatch = /^\s*#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (headingMatch) {
      blocks.push(`<b>${renderInlineMarkdown(headingMatch[1]!)}</b>`);
      i++;
      continue;
    }

    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i]!)) {
        quoteLines.push(lines[i]!.replace(/^\s*>\s?/, ""));
        i++;
      }
      blocks.push(
        `<blockquote>${quoteLines.map((l) => renderInlineMarkdown(l)).join("\n")}</blockquote>`,
      );
      continue;
    }

    if (
      line.includes("|") &&
      i + 1 < lines.length &&
      /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1]!)
    ) {
      const tableLines: string[] = [];
      while (i < lines.length && lines[i]!.includes("|") && lines[i]!.trim() !== "") {
        tableLines.push(lines[i]!.trim());
        i++;
      }
      blocks.push(`<pre>${escHtml(tableLines.join("\n"))}</pre>`);
      continue;
    }

    if (/^\s*(?:[-*+]|\d+\.)\s+/.test(line)) {
      const res = consumeListBlock(lines, i);
      blocks.push(res.html);
      i = res.nextIndex;
      continue;
    }

    const paraLines: string[] = [];
    while (i < lines.length && isPlainParagraphLine(lines[i]!)) {
      paraLines.push(renderInlineMarkdown(lines[i]!));
      i++;
    }
    blocks.push(paraLines.join("\n"));
  }

  return blocks.filter((b) => b !== "").join("\n\n").trim();
}

/**
 * Splits a Telegram outbound message safely under Telegram's 4096-character limit
 * (leaving headroom for HTML entity expansion), preserving paragraph/line boundaries
 * and balanced fenced code blocks.
 */
export function splitTelegramMessage(
  rawText: string,
  maxChunkLen = TELEGRAM_DEFAULT_CHUNK_LIMIT,
): string[] {
  const text = rawText.replace(/\r\n/g, "\n");
  const limit = Math.max(200, Math.min(TELEGRAM_MAX_TEXT_CHARS, Math.floor(maxChunkLen)));
  if (text.length <= limit) return [text];

  const chunks: string[] = [];
  let remaining = text;
  let openFenceLang: string | null = null;

  const updateFenceState = (segment: string, initialLang: string | null): string | null => {
    let lang = initialLang;
    for (const line of segment.split("\n")) {
      const m = /^\s*```([a-zA-Z0-9_+-]*)\s*$/.exec(line);
      if (m) {
        lang = lang === null ? (m[1] ?? "") : null;
      }
    }
    return lang;
  };

  while (remaining.length > 0) {
    const prefix = openFenceLang !== null ? `\`\`\`${openFenceLang}\n` : "";
    const closeReserve = 6;
    if (prefix.length + remaining.length <= limit) {
      chunks.push(prefix + remaining);
      break;
    }

    const bodyBudget = Math.max(64, limit - prefix.length - closeReserve);
    const windowStr = remaining.slice(0, bodyBudget);
    let cut = -1;

    const paraIdx = windowStr.lastIndexOf("\n\n");
    if (paraIdx >= Math.floor(bodyBudget * 0.4)) cut = paraIdx;
    if (cut < 0) {
      const nlIdx = windowStr.lastIndexOf("\n");
      if (nlIdx >= Math.floor(bodyBudget * 0.3)) cut = nlIdx;
    }
    if (cut < 0) {
      const spIdx = windowStr.lastIndexOf(" ");
      if (spIdx >= Math.floor(bodyBudget * 0.5)) cut = spIdx;
    }
    if (cut <= 0) cut = bodyBudget;

    const slice = remaining.slice(0, cut).replace(/\s+$/, "");
    const effectiveSlice = slice.length > 0 ? slice : remaining.slice(0, cut);
    const nextFenceLang = updateFenceState(effectiveSlice, openFenceLang);
    const suffix = nextFenceLang !== null ? "\n```" : "";
    chunks.push(prefix + effectiveSlice + suffix);

    openFenceLang = nextFenceLang;
    remaining = remaining.slice(cut).replace(/^\n+/, "");
  }

  return chunks.length > 0 ? chunks : [""];
}
