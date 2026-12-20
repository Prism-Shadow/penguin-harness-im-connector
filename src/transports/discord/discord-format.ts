/**
 * Pure zero-IO Discord formatting, chunking, emoji normalization & permission bitfield helpers.
 *
 * Shared leaf module for `./discord-gateway.ts`, `./discord-actions.ts`, and `./discord-transport.ts`.
 */
import type { WorldQuotedMessage } from "../../shared/vocabulary.js";
import { isRecord } from "../types.js";

export const DISCORD_MAX_MESSAGE_CHARS = 2_000;
export const DISCORD_DEFAULT_CHUNK_LIMIT = 1_950;
const MAX_QUOTED_TEXT_CHARS = 400;

// Discord Thread channel types (Announcement Thread, Public Thread, Private Thread)
export const DISCORD_THREAD_TYPES = new Set([10, 11, 12]);

export interface DiscordPermissionOverwrite {
  id: string;
  type: number;
  allow: string;
  deny: string;
}

export interface DiscordChannelMeta {
  id: string;
  name?: string;
  type?: number;
  parentId?: string;
  guildId?: string;
  permissionOverwrites?: DiscordPermissionOverwrite[];
}

export function parsePermissionBits(raw: unknown): bigint {
  if (typeof raw === "bigint") return raw;
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
    return BigInt(Math.floor(raw));
  }
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
    try {
      return BigInt(raw.trim());
    } catch {
      return 0n;
    }
  }
  return 0n;
}

export function parsePermissionOverwrites(raw: unknown): DiscordPermissionOverwrite[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: DiscordPermissionOverwrite[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const id = item.id !== undefined && item.id !== null ? String(item.id).trim() : "";
    if (!id) continue;
    const type = typeof item.type === "number" ? item.type : 0;
    const allow = item.allow !== undefined && item.allow !== null ? String(item.allow) : "0";
    const deny = item.deny !== undefined && item.deny !== null ? String(item.deny) : "0";
    out.push({ id, type, allow, deny });
  }
  return out;
}

export function extractDiscordQuotedMessage(
  d: Record<string, unknown>,
): WorldQuotedMessage | undefined {
  const ref = isRecord(d.referenced_message) ? d.referenced_message : null;
  if (!ref) return undefined;
  const rawContent = typeof ref.content === "string" ? ref.content.trim() : "";
  const hasAttachments = Array.isArray(ref.attachments) && ref.attachments.length > 0;
  const hasEmbeds = Array.isArray(ref.embeds) && ref.embeds.length > 0;
  const resolvedText = rawContent || (hasAttachments ? "[附件]" : hasEmbeds ? "[嵌入卡片]" : "");
  if (!resolvedText) return undefined;
  const id = ref.id !== undefined && ref.id !== null ? String(ref.id) : undefined;
  const author = isRecord(ref.author) ? ref.author : null;
  const senderName =
    (typeof author?.global_name === "string" && author.global_name.trim()) ||
    (typeof author?.username === "string" && author.username.trim()) ||
    undefined;
  const clipped =
    resolvedText.length > MAX_QUOTED_TEXT_CHARS
      ? `${resolvedText.slice(0, MAX_QUOTED_TEXT_CHARS)}…`
      : resolvedText;
  return {
    ...(id ? { id } : {}),
    ...(senderName ? { senderName } : {}),
    text: clipped,
  };
}

/**
 * Normalizes a Discord emoji identifier for REST reaction endpoints:
 * - Standard Unicode emoji (`👍`, `🎉`) -> `encodeURIComponent(emoji)`
 * - Custom Discord emoji (`<:name:123>` / `<a:name:123>` / `name:123`) -> `encodeURIComponent("name:123")`
 */
export function normalizeDiscordEmojiForUrl(rawEmoji: string): string {
  const trimmed = rawEmoji.trim();
  if (!trimmed) return encodeURIComponent("👍");
  const customMatch = /^<a?:([^:>\s]+:\d+)>$/.exec(trimmed);
  if (customMatch?.[1]) {
    return encodeURIComponent(customMatch[1]);
  }
  return encodeURIComponent(trimmed);
}

/**
 * Splits a Discord outbound message safely under Discord's hard 2000-char limit,
 * preserving paragraph/line breaks and properly closing/reopening fenced code blocks
 * across chunk boundaries.
 */
export function splitDiscordMessage(
  rawText: string,
  maxChunkLen = DISCORD_DEFAULT_CHUNK_LIMIT,
): string[] {
  const text = rawText.replace(/\r\n/g, "\n");
  const limit = Math.max(200, Math.min(DISCORD_MAX_MESSAGE_CHARS, Math.floor(maxChunkLen)));
  if (text.length <= limit) return [text];

  const chunks: string[] = [];
  let remaining = text;
  let openFenceLang: string | null = null;

  const updateFenceState = (segment: string, initialLang: string | null): string | null => {
    let lang = initialLang;
    for (const line of segment.split("\n")) {
      const m = /^\s*```([a-zA-Z0-9_+-]*)\s*$/.exec(line);
      if (m) lang = lang === null ? (m[1] ?? "") : null;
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
