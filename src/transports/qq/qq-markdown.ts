/**
 * QQ Open Platform native Markdown normalization and safe message chunking.
 *
 * Converts unsupported GFM pipe tables into readable bullet rows, normalizes
 * horizontal rules, balances fenced code blocks, and splits long replies cleanly
 * under Tencent's single-message size limit.
 */

export const QQ_MAX_CHUNK_CHARS = 1600;

function isTableSeparator(line: string): boolean {
  return /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);
}

function splitTableCells(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((c) => c.trim());
}

function formatTableRowAsBullet(headers: readonly string[], cells: readonly string[]): string | null {
  const pairs: string[] = [];
  const count = Math.max(headers.length, cells.length);
  for (let c = 0; c < count; c++) {
    const h = headers[c] ?? "";
    const v = cells[c] ?? "";
    if (!h && !v) continue;
    pairs.push(h ? `**${h}**：${v || "—"}` : v);
  }
  return pairs.length > 0 ? `- ${pairs.join(" · ")}` : null;
}

function consumeMarkdownTable(
  lines: readonly string[],
  startIndex: number,
  out: string[],
): number {
  const headers = splitTableCells(lines[startIndex]!);
  let i = startIndex + 2;
  while (i < lines.length && lines[i]!.includes("|") && lines[i]!.trim() !== "") {
    const bullet = formatTableRowAsBullet(headers, splitTableCells(lines[i]!));
    if (bullet) out.push(bullet);
    i += 1;
  }
  return i;
}

/**
 * Normalizes Markdown for QQ native `msg_type: 2` rendering without stripping
 * constructs QQ actually renders cleanly (headings, bold, lists, inline code, links):
 * - Converts GFM Markdown pipe tables into readable bullet lines;
 * - Normalizes `---` / `___` horizontal rules into QQ's documented `***`;
 * - Auto-closes any dangling unclosed triple-backtick code fence.
 */
export function normalizeQQNativeMarkdown(raw: string): string {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let inFence = false;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      out.push(line);
      i += 1;
      continue;
    }

    if (!inFence && line.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1]!)) {
      i = consumeMarkdownTable(lines, i, out);
      continue;
    }

    if (!inFence && /^\s*([-_])\1{2,}\s*$/.test(line)) {
      out.push("***");
      i += 1;
      continue;
    }

    out.push(line);
    i += 1;
  }

  if (inFence) {
    out.push("```");
  }

  return out.join("\n");
}

function findLineCutOffset(text: string, sliceLimit: number): number {
  let cut = text.lastIndexOf(" ", sliceLimit);
  if (cut < Math.floor(sliceLimit * 0.5)) {
    const zhCut = text.lastIndexOf("。", sliceLimit);
    cut = zhCut >= Math.floor(sliceLimit * 0.4) ? zhCut + 1 : -1;
  }
  return cut < Math.floor(sliceLimit * 0.4) ? sliceLimit : cut;
}

/**
 * Splits long QQ messages safely under Tencent's single-message limit while preserving
 * paragraph, line, and fenced code-block boundaries. Each chunk stays balanced so
 * sequential sends with incrementing `msg_seq` render cleanly in QQ.
 */
export function splitQQMessageChunks(text: string, maxChars = QQ_MAX_CHUNK_CHARS): string[] {
  const limit = Math.max(120, Math.floor(maxChars));
  const normalized = text.replace(/\r\n/g, "\n").trim();
  if (!normalized) return [];
  if (normalized.length <= limit) return [normalized];

  const lines = normalized.split("\n");
  const chunks: string[] = [];
  let bufLines: string[] = [];
  let bufLen = 0;
  let openFenceHeader: string | null = null;

  const flush = (carryFence: boolean) => {
    if (bufLines.length === 0) return;
    const toEmit = [...bufLines];
    if (carryFence && openFenceHeader) toEmit.push("```");
    const piece = toEmit.join("\n").trim();
    if (piece) chunks.push(piece);
    bufLines = [];
    bufLen = 0;
    if (carryFence && openFenceHeader) {
      bufLines.push(openFenceHeader);
      bufLen = openFenceHeader.length + 1;
    }
  };

  const pushOversizedLine = (line: string, reserve: number) => {
    flush(Boolean(openFenceHeader));
    const sliceLimit = limit - reserve;
    let rest = line;
    while (rest.length > sliceLimit) {
      const cut = findLineCutOffset(rest, sliceLimit);
      bufLines.push(rest.slice(0, cut));
      bufLen += cut + 1;
      flush(Boolean(openFenceHeader));
      rest = rest.slice(cut).trimStart();
    }
    if (rest) {
      bufLines.push(rest);
      bufLen += rest.length + 1;
    }
  };

  for (const line of lines) {
    const fenceMatch = /^(\s*```.*)$/.exec(line);
    const reserve = openFenceHeader ? 5 : 0;

    if (line.length + reserve > limit) {
      pushOversizedLine(line, reserve);
    } else {
      if (bufLen > 0 && bufLen + line.length + 1 + reserve > limit) {
        flush(Boolean(openFenceHeader));
      }
      bufLines.push(line);
      bufLen += line.length + 1;
    }

    if (fenceMatch) {
      openFenceHeader = openFenceHeader ? null : fenceMatch[1]!.trim();
    }
  }

  flush(false);
  return chunks;
}
