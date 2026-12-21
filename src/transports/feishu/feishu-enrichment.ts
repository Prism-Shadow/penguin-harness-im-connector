/**
 * Feishu inbound enrichment helpers with bounded LRU caches and graceful silent fallback:
 * - Quoted parent message resolution (`_world_quoted_message`)
 * - Group member name resolution (`sender.name`) with 10-min TTL & in-flight deduplication
 * - Topic root title resolution (`_world_topic_label`) sharing the message LRU cache
 * - Merge-forward child message expansion (`_world_merge_forward_text`) with 3000-char budget
 * - Multi-attachment inbound media staging (`image`, `file`, `audio`, and `post` multi-image)
 */

import type { WorldHistoryAttachment, WorldQuotedMessage } from "../../shared/vocabulary.js";
import { isRecord, type WorldTransportMediaStager } from "../types.js";
import {
  downloadFeishuAttachment,
  extractFeishuHistoryText,
  type FeishuApiHost,
} from "./feishu-api.js";

const MAX_CHAT_NAME_CACHE = 2_000;
const MAX_MESSAGE_CACHE = 500;
const MAX_MEMBER_CACHE = 500;
const MEMBER_CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_QUOTED_TEXT_CHARS = 400;
const MAX_TOPIC_TITLE_CHARS = 28;
const MAX_MERGE_FORWARD_CHARS = 3_000;
const MAX_POST_IMAGES = 6;
const MENTION_PLACEHOLDER_RE = /@_user_\d+\s*/g;

interface MemberCacheEntry {
  fetchedAtMs: number;
  members: Map<string, string>;
}

function firstNonEmpty(...values: unknown[]): string | undefined {
  for (const val of values) {
    if (typeof val === "string" && val.trim() !== "") return val.trim();
  }
  return undefined;
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(1, maxChars - 1))}…`;
}

function parseJsonRecord(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "string" || raw.trim() === "") return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** Simple bounded Map-backed LRU cache that refreshes recency on reads. */
export class BoundedLruCache<K, V> {
  private readonly store = new Map<K, V>();

  constructor(private readonly maxSize: number) {}

  get(key: K): V | undefined {
    const val = this.store.get(key);
    if (val === undefined) return undefined;
    this.store.delete(key);
    this.store.set(key, val);
    return val;
  }

  set(key: K, value: V): void {
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxSize) {
      const oldest = this.store.keys().next().value;
      if (oldest !== undefined) this.store.delete(oldest);
    }
    this.store.set(key, value);
  }

  clear(): void {
    this.store.clear();
  }
}

/** Parses Feishu `post` rich-text JSON and collects up to 6 unique embedded `img` `image_key`s. */
export function extractPostImageKeys(rawContent: string): string[] {
  const parsed = parseJsonRecord(rawContent);
  const localized = isRecord(parsed.zh_cn)
    ? parsed.zh_cn
    : isRecord(parsed.en_us)
      ? parsed.en_us
      : parsed;
  if (!Array.isArray(localized.content)) return [];
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const row of localized.content) {
    if (!Array.isArray(row)) continue;
    for (const node of row) {
      if (!isRecord(node) || node.tag !== "img" || typeof node.image_key !== "string") continue;
      const key = node.image_key.trim();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      keys.push(key);
      if (keys.length >= MAX_POST_IMAGES) return keys;
    }
  }
  return keys;
}

/** Enforces a character budget on expanded merge-forward lines while preserving head and tail context. */
export function fitMergeForwardBudget(
  lines: readonly string[],
  maxChars = MAX_MERGE_FORWARD_CHARS,
): string {
  const full = lines.join("\n");
  if (full.length <= maxChars) return full;
  if (lines.length === 1) return truncateText(lines[0]!, maxChars);

  const markerReserve = 28;
  const head: string[] = [];
  const tail: string[] = [];
  let headIdx = 0;
  let tailIdx = lines.length - 1;
  let usedChars = markerReserve;

  while (headIdx <= tailIdx) {
    const nextHead = lines[headIdx]!;
    const headCost = nextHead.length + (head.length > 0 ? 1 : 0);
    if (usedChars + headCost <= maxChars) {
      head.push(nextHead);
      usedChars += headCost;
      headIdx += 1;
    } else {
      break;
    }
    if (headIdx > tailIdx) break;
    const nextTail = lines[tailIdx]!;
    const tailCost = nextTail.length + (tail.length > 0 ? 1 : 0);
    if (usedChars + tailCost <= maxChars) {
      tail.unshift(nextTail);
      usedChars += tailCost;
      tailIdx -= 1;
    } else {
      break;
    }
  }

  const omitted = lines.length - head.length - tail.length;
  if (omitted <= 0) {
    return truncateText([...head, ...tail].join("\n"), maxChars);
  }
  const marker = `...已省略 ${omitted} 条消息...`;
  const parts = [...head, marker, ...tail];
  if (parts.length === 1) return truncateText(lines[0]!, maxChars);
  const assembled = parts.join("\n");
  return assembled.length <= maxChars ? assembled : truncateText(assembled, maxChars);
}

/** Downloads and stages all inbound Feishu media (`image`, `file`, `audio`, and `post` multi-image). */
export async function resolveInboundFeishuAttachments(
  host: FeishuApiHost,
  mediaStager: WorldTransportMediaStager | undefined,
  message: Record<string, unknown>,
  messageId: string,
  messageType: string,
  scopeKey: string,
): Promise<WorldHistoryAttachment[]> {
  if (!messageId) return [];
  const retain = mediaStager?.shouldRetainScopeMedia(scopeKey) ?? true;
  const rawContent = typeof message.content === "string" ? message.content : "";

  if (messageType === "post") {
    const keys = extractPostImageKeys(rawContent);
    if (keys.length === 0) return [];
    const results = await Promise.all(
      keys.map((key) =>
        downloadFeishuAttachment(host, mediaStager, {
          scopeKey,
          mediaId: `${messageId}:${key}`,
          fileName: `${key}.png`,
          kind: "image",
          retain,
        }).catch(() => null),
      ),
    );
    return results.filter((att): att is WorldHistoryAttachment => att !== null);
  }

  if (messageType !== "image" && messageType !== "file" && messageType !== "audio") {
    return [];
  }
  const parsed = parseJsonRecord(rawContent);
  const key =
    messageType === "image" ? firstNonEmpty(parsed.image_key) : firstNonEmpty(parsed.file_key);
  if (!key) return [];

  const kind: WorldHistoryAttachment["kind"] =
    messageType === "image" ? "image" : messageType === "audio" ? "voice" : "file";
  const defaultExt = messageType === "image" ? "png" : messageType === "audio" ? "opus" : "bin";
  const fileName = firstNonEmpty(parsed.file_name) ?? `${key}.${defaultExt}`;
  const staged = await downloadFeishuAttachment(host, mediaStager, {
    scopeKey,
    mediaId: `${messageId}:${key}`,
    fileName,
    kind,
    retain,
  }).catch(() => null);
  return staged ? [staged] : [];
}

function extractItemText(item: Record<string, unknown>): string {
  const bodyObj = isRecord(item.body) ? item.body : {};
  const rawContent = typeof bodyObj.content === "string" ? bodyObj.content : "";
  const msgType = typeof item.msg_type === "string" ? item.msg_type : undefined;
  return extractFeishuHistoryText(rawContent, msgType);
}

function extractSenderInfo(item: Record<string, unknown>): {
  openId?: string;
  directName?: string;
  senderType: string;
} {
  const sender = isRecord(item.sender) ? item.sender : {};
  const senderIdObj = isRecord(sender.sender_id) ? sender.sender_id : {};
  return {
    openId: firstNonEmpty(sender.id, senderIdObj.open_id),
    directName: firstNonEmpty(sender.name),
    senderType: typeof sender.sender_type === "string" ? sender.sender_type : "user",
  };
}

/** Stateful per-transport enricher with shared bounded LRU chat, message, and group-member caches. */
export class FeishuInboundEnricher {
  private readonly chatNameCache = new BoundedLruCache<string, string>(MAX_CHAT_NAME_CACHE);
  private readonly chatNameInFlight = new Map<string, Promise<string | null>>();
  private readonly messageCache = new BoundedLruCache<string, Record<string, unknown>[]>(
    MAX_MESSAGE_CACHE,
  );
  private readonly messageInFlight = new Map<string, Promise<Record<string, unknown>[] | null>>();
  private readonly memberCache = new BoundedLruCache<string, MemberCacheEntry>(MAX_MEMBER_CACHE);
  private readonly memberInFlight = new Map<string, Promise<Map<string, string> | null>>();

  constructor(private readonly host: FeishuApiHost) {}

  clear(): void {
    this.chatNameCache.clear();
    this.messageCache.clear();
    this.memberCache.clear();
  }

  cacheGroupName(chatId: string, name: string): void {
    if (chatId && name) this.chatNameCache.set(chatId, name);
  }

  async resolveGroupName(chatId: string): Promise<string | null> {
    if (!chatId) return null;
    const cached = this.chatNameCache.get(chatId);
    if (cached !== undefined) return cached;
    let inFlight = this.chatNameInFlight.get(chatId);
    if (!inFlight) {
      inFlight = (async () => {
        try {
          const res = await this.host.apiJson<{ name?: string }>(
            "GET",
            `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}`,
          );
          const name = typeof res.data?.name === "string" ? res.data.name.trim() : "";
          if (res.ok && name) {
            this.chatNameCache.set(chatId, name);
            return name;
          }
          return null;
        } catch {
          return null;
        }
      })().finally(() => {
        this.chatNameInFlight.delete(chatId);
      });
      this.chatNameInFlight.set(chatId, inFlight);
    }
    return inFlight;
  }

  private async fetchMessageItems(messageId: string): Promise<Record<string, unknown>[] | null> {
    if (!messageId) return null;
    const cached = this.messageCache.get(messageId);
    if (cached !== undefined) return cached;

    let inFlight = this.messageInFlight.get(messageId);
    if (!inFlight) {
      inFlight = (async () => {
        try {
          const res = await this.host.apiJson<{ items?: unknown[] }>(
            "GET",
            `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`,
          );
          if (!res.ok) return null;
          const items = (Array.isArray(res.data?.items) ? res.data.items : []).filter(isRecord);
          if (items.length === 0) return null;
          this.messageCache.set(messageId, items);
          return items;
        } catch {
          return null;
        }
      })().finally(() => {
        this.messageInFlight.delete(messageId);
      });
      this.messageInFlight.set(messageId, inFlight);
    }
    return inFlight;
  }

  private async fetchMemberMap(chatId: string): Promise<Map<string, string> | null> {
    if (!chatId) return null;
    const cached = this.memberCache.get(chatId);
    if (cached && Date.now() - cached.fetchedAtMs < MEMBER_CACHE_TTL_MS) {
      return cached.members;
    }

    let inFlight = this.memberInFlight.get(chatId);
    if (!inFlight) {
      inFlight = (async () => {
        try {
          const res = await this.host.apiJson<{ items?: unknown[] }>(
            "GET",
            `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}/members?member_id_type=open_id&page_size=100`,
          );
          if (!res.ok) return null;
          const members = new Map<string, string>();
          for (const item of Array.isArray(res.data?.items) ? res.data.items : []) {
            if (!isRecord(item)) continue;
            const openId = firstNonEmpty(item.member_id, item.open_id);
            const name = firstNonEmpty(item.name);
            if (openId && name) members.set(openId, name);
          }
          this.memberCache.set(chatId, { fetchedAtMs: Date.now(), members });
          return members;
        } catch {
          return null;
        }
      })().finally(() => {
        this.memberInFlight.delete(chatId);
      });
      this.memberInFlight.set(chatId, inFlight);
    }
    return inFlight;
  }

  /** Looks up a Feishu group member's display name by `open_id` using the 10-min TTL LRU cache. */
  async resolveMemberName(chatId: string, openId: string): Promise<string | null> {
    if (!chatId || !openId) return null;
    const members = await this.fetchMemberMap(chatId);
    return members?.get(openId) ?? null;
  }

  /** Resolves the quoted parent message snippet (truncated to 400 chars) with optional sender name. */
  async resolveQuotedMessage(parentId: string, chatId?: string): Promise<WorldQuotedMessage | null> {
    const items = await this.fetchMessageItems(parentId);
    const item = items?.[0];
    if (!item) return null;
    const rawText = extractItemText(item).trim();
    if (!rawText) return null;

    const sender = extractSenderInfo(item);
    let senderName = sender.directName;
    if (!senderName && chatId && sender.openId && sender.senderType !== "app") {
      senderName = (await this.resolveMemberName(chatId, sender.openId)) ?? undefined;
    }
    return {
      id: parentId,
      ...(senderName ? { senderName } : {}),
      text: truncateText(rawText, MAX_QUOTED_TEXT_CHARS),
    };
  }

  /** Extracts a concise topic label (<= 28 chars) from raw message content (used for new `omt_` topic root posts). */
  extractTopicTitleFromContent(rawContent: unknown, msgType?: string): string | null {
    if (typeof rawContent !== "string" || !rawContent.trim()) return null;
    const cleaned = extractFeishuHistoryText(rawContent, msgType).replace(MENTION_PLACEHOLDER_RE, "");
    const firstLine = cleaned
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line !== "");
    if (!firstLine) return null;
    return truncateText(firstLine, MAX_TOPIC_TITLE_CHARS);
  }

  /** Resolves a concise topic label (<= 28 chars) from the thread root message's first non-empty line. */
  async resolveTopicTitle(rootId: string): Promise<string | null> {
    const items = await this.fetchMessageItems(rootId);
    const item = items?.[0];
    if (!item) return null;
    const cleaned = extractItemText(item).replace(MENTION_PLACEHOLDER_RE, "");
    const firstLine = cleaned
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line !== "");
    if (!firstLine) return null;
    return truncateText(firstLine, MAX_TOPIC_TITLE_CHARS);
  }

  /** Expands a `merge_forward` message into chronologically sorted `[sender] text` lines within 3000 chars. */
  async expandMergeForwardMessage(messageId: string, chatId?: string): Promise<string | null> {
    const items = await this.fetchMessageItems(messageId);
    if (!items || items.length === 0) return null;
    const children = items.filter(
      (item) => !(item.message_id === messageId || (item.msg_type === "merge_forward" && !item.message_id)),
    );
    if (children.length === 0) return null;

    children.sort((a, b) => (Number(a.create_time) || 0) - (Number(b.create_time) || 0));
    const memberMap = chatId ? await this.fetchMemberMap(chatId) : null;
    const lines: string[] = [];

    for (const child of children) {
      const text = extractItemText(child).replace(/\s*\r?\n+\s*/g, " ").trim();
      if (!text) continue;
      const sender = extractSenderInfo(child);
      const label =
        sender.directName ??
        (sender.openId ? memberMap?.get(sender.openId) : undefined) ??
        (sender.senderType === "app" ? "机器人" : sender.openId ?? "用户");
      lines.push(`[${label}] ${text}`);
    }
    if (lines.length === 0) return null;
    return fitMergeForwardBudget(lines, MAX_MERGE_FORWARD_CHARS);
  }
}
