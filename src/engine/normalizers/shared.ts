/**
 * Shared Pure Frame Normalizer Types, ID/Scope Utilities, Attachment Helpers & Text Chunkers.
 *
 * Leaf module under `src/engine/normalizers/` with zero dependencies on sibling engine modules.
 */
import { createHash } from "node:crypto";
import path from "node:path";
import {
  parseGitHubScopePath,
  type WorldChatKind,
  type WorldGitHubResourceKind,
  type WorldHistoryAttachment,
  type WorldMessagePart,
  type WorldPlatform,
  type WorldQuotedMessage,
} from "../../shared/vocabulary.js";

// ---- Shared Pure Constants ----

export const UNAVAILABLE_SENTINEL = "内容不可用，请勿猜测";
export const SAFE_OPAQUE_ID_RE = /^[A-Za-z0-9_.:/@-]{1,160}$/;
export const MAX_INBOUND_VISION_IMAGE_BYTES = 10 * 1024 * 1024; // 10MB
export const MAX_INBOUND_TEXT_PREVIEW_BYTES = 16 * 1024; // 16KB
export const MESSAGING_TEXT_CHUNK_CHARS = 4000;
export const MESSAGING_MAX_LINE_MESSAGES = 20;

export const PLATFORM_LABELS: Readonly<Record<WorldPlatform, string>> = {
  qq: "QQ",
  feishu: "飞书",
  telegram: "Telegram",
  discord: "Discord",
  wechat: "微信",
  github: "GitHub",
};

// ---- Pure Frame & Scope Types ----

export interface WorldIngestRequest {
  platform: WorldPlatform;
  botId?: string;
  scopeKey?: string;
  frame: Record<string, unknown>;
  waitForReplyMs?: number;
  authorizedReopen?: boolean;
  /** Optional explicit interaction id for idempotency testing or structured callbacks. */
  interactionId?: string;
  /** Optional override for original-event reply TTL in ms (for deterministic deferred/expiry verification). */
  replyTtlMs?: number;
  /** Deterministic pre-send check simulation: target account or scope drift. */
  simulateTargetDrift?: "account" | "scope";
  /** Deterministic pre-send check simulation: ambiguous transport timeout -> `uncertain` (no auto-retry). */
  simulateUncertainError?: boolean;
  /** Optional artificial delay (ms) before running `sendChecked` delivery. */
  simulateDelayMs?: number;
  /** Controlled local staged inbound attachments downloaded by a live transport. */
  stagedAttachments?: WorldHistoryAttachment[];
  /** Optional human-readable chat label forwarded from platform transport metadata. */
  chatLabel?: string;
  /** Optional reply-quote context forwarded from platform transport (Telegram / Discord). */
  quotedMessage?: WorldQuotedMessage;
  /** Optional platform-specific inbound metadata (e.g. GitHub PR inline reviewCommentId). */
  metadata?: Record<string, unknown>;
  /** WeChat iLink per-peer context token for reply window tracking. */
  contextToken?: string;
}

export interface EnvelopeAttachment {
  kind: "voice" | "image" | "file" | "unsupported";
  content: string;
  transcript?: "platform_asr" | "unavailable";
  name?: string;
}

export interface NormalizedFrame {
  platform: WorldPlatform;
  botId: string;
  chatKind: WorldChatKind;
  chatId: string;
  threadId?: string;
  chatLabel: string;
  topicLabel?: string;
  eventId: string;
  senderId: string;
  senderLabel?: string;
  /** Set once on the turn where an existing `senderId` changed its display name. */
  previousSenderLabel?: string;
  mentioned: boolean;
  text: string;
  quotedMessage?: WorldQuotedMessage;
  replyToMessageId?: string;
  metadata?: Record<string, unknown>;
  githubResourceKind?: WorldGitHubResourceKind;
  parts?: WorldMessagePart[];
  attachments: EnvelopeAttachment[];
  historyAttachments: WorldHistoryAttachment[];
  timestampMs: number;
  feishuMeta?: {
    appId: string;
    tenantKey: string;
    messageType: string;
    rawContent: string;
    rootId?: string;
    parentId?: string;
    mentions: Array<{ openId?: string; key?: string }>;
  };
  rawFrame: Record<string, unknown>;
}

export interface ParsedScopeKey {
  platform: WorldPlatform;
  botId: string;
  chatKind: WorldChatKind;
  chatId: string;
  threadId?: string;
  githubResourceKind?: WorldGitHubResourceKind;
}

export interface KnownBotSelfIdentity {
  selfOpenId?: string;
  selfId?: string;
  selfUsername?: string;
}

export type PlatformFrameNormalizer = (
  req: WorldIngestRequest,
  nowMs: number,
  knownBotSelf?: KnownBotSelfIdentity,
) => NormalizedFrame | null;

// ---- Core Utility Helpers ----

export function sha256Hex(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function toSafeOpaqueId(raw: string): string {
  const trimmed = raw.trim();
  if (SAFE_OPAQUE_ID_RE.test(trimmed)) return trimmed;
  return sha256Hex(trimmed);
}

export function toWorldId(raw: string, prefix = "id"): string {
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 96);
  if (cleaned && /^[A-Za-z0-9_-]{1,128}$/.test(cleaned)) return cleaned;
  return `${prefix}_${sha256Hex(raw).slice(0, 16)}`;
}

export function toNumericId(raw: string, allowNegative: boolean): string {
  const trimmed = raw.trim();
  if (allowNegative ? /^-?[1-9][0-9]{0,19}$/.test(trimmed) : /^[1-9][0-9]{0,19}$/.test(trimmed)) {
    return trimmed;
  }
  const hex = sha256Hex(trimmed).slice(0, 12);
  const num = (BigInt("0x" + hex) % 900_000_000_000n) + 100_000_000_000n;
  return allowNegative ? `-${num.toString()}` : num.toString();
}

export function toSnowflake(raw: string): string {
  const trimmed = raw.trim();
  if (/^[1-9][0-9]{0,19}$/.test(trimmed)) return trimmed;
  const hex = sha256Hex(trimmed).slice(0, 14);
  const num = (BigInt("0x" + hex) % 8_000_000_000_000_000n) + 1_000_000_000_000_000n;
  return num.toString();
}

export function sanitizeSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return cleaned || `world-${Date.now().toString(36)}`;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

export function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/** Returns the first non-empty trimmed string across candidate values. */
export function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    const str = asNonEmptyString(value);
    if (str !== undefined) return str;
  }
  return undefined;
}

/** Converts a non-nullish value to a non-empty string without trimming. */
export function asStringId(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  const str = String(value);
  return str !== "" ? str : undefined;
}

/** Converts a non-nullish value to a non-empty trimmed string. */
export function asTrimmedId(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  const str = String(value).trim();
  return str !== "" ? str : undefined;
}

/** Returns the first non-empty trimmed stringified ID across candidate values. */
export function firstTrimmedId(...values: unknown[]): string | undefined {
  for (const value of values) {
    const id = asTrimmedId(value);
    if (id !== undefined) return id;
  }
  return undefined;
}

/** Extracts `botId` from request metadata or `scopeKey`, defaulting to `"default"`. */
export function extractBotId(req: Pick<WorldIngestRequest, "botId" | "scopeKey">): string {
  return req.botId?.trim() || (req.scopeKey ? req.scopeKey.split("/")[1] : undefined) || "default";
}

/** Builds a Telegram (`topic`) or Discord (`thread`) scope key when `chatId` is known. */
export function buildPlatformSubScopeKey(
  platform: "telegram" | "discord",
  botId: string,
  chatKind: WorldChatKind,
  chatId?: string,
  threadId?: string,
): string | undefined {
  if (!chatId) return undefined;
  const sub = platform === "telegram" ? "topic" : "thread";
  return threadId
    ? `${platform}/${botId}/${chatKind}/${chatId}/${sub}/${threadId}`
    : `${platform}/${botId}/${chatKind}/${chatId}`;
}

/** Returns a shallow copy omitting keys whose value is `undefined`. */
export function omitUndefined<T extends object>(obj: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out as T;
}

export function isWorldPlatform(v: unknown): v is WorldPlatform {
  return (
    v === "qq" ||
    v === "feishu" ||
    v === "telegram" ||
    v === "discord" ||
    v === "wechat" ||
    v === "github"
  );
}

const GITHUB_THREAD_SEGMENTS = new Set(["issue", "pr", "discussion", "thread", "topic"]);
const GITHUB_RESOURCE_KINDS = new Set<string>(["issue", "pr", "discussion"]);
const GITHUB_CHAT_SEGMENTS = new Set(["group", "private", "dm"]);

function asGitHubResourceKind(seg: string | undefined): WorldGitHubResourceKind | undefined {
  return seg && GITHUB_RESOURCE_KINDS.has(seg) ? (seg as WorldGitHubResourceKind) : undefined;
}

function parseGitHubScopeSegments(parts: string[], scopeKey: string, botId: string): ParsedScopeKey | null {
  const ghParsed = parseGitHubScopePath(scopeKey);
  if (ghParsed) {
    return {
      platform: "github",
      botId: ghParsed.botId,
      chatKind: "group",
      chatId: `${ghParsed.owner}/${ghParsed.repo}`,
      threadId: String(ghParsed.number),
      githubResourceKind: ghParsed.resourceKind,
    };
  }
  const kindSeg = parts[2];
  const owner = parts[3];
  const repo = parts[4];
  if (!kindSeg || !owner || !repo) return null;

  const subSeg = parts[5];
  const threadSeg = parts[6];
  const hasThread = Boolean(subSeg && GITHUB_THREAD_SEGMENTS.has(subSeg) && threadSeg);
  const githubResourceKind = asGitHubResourceKind(subSeg);

  if (kindSeg === "repo") {
    return omitUndefined<ParsedScopeKey>({
      platform: "github",
      botId,
      chatKind: "group",
      chatId: `${owner}/${repo}`,
      threadId: hasThread ? threadSeg : undefined,
      githubResourceKind,
    });
  }
  if (GITHUB_CHAT_SEGMENTS.has(kindSeg) && hasThread) {
    return omitUndefined<ParsedScopeKey>({
      platform: "github",
      botId,
      chatKind: kindSeg === "private" || kindSeg === "dm" ? "private" : "group",
      chatId: `${owner}/${repo}`,
      threadId: threadSeg,
      githubResourceKind,
    });
  }
  if (kindSeg === "group" && !subSeg) {
    return { platform: "github", botId, chatKind: "group", chatId: `${owner}/${repo}` };
  }
  return null;
}

/** Parses a canonical World scopeKey into platform, botId, chatKind, chatId, and optional thread/resource metadata. */
export function parseScopeKey(
  scopeKey: string,
  fallbackPlatform: WorldPlatform,
  fallbackBotId = "default",
  fallbackChatKind: WorldChatKind = "group",
): ParsedScopeKey {
  const parts = scopeKey.split("/");
  const platform = isWorldPlatform(parts[0]) ? parts[0] : fallbackPlatform;
  const botId = parts[1] || fallbackBotId;
  if (platform === "github") {
    const parsedGh = parseGitHubScopeSegments(parts, scopeKey, botId);
    if (parsedGh) return parsedGh;
  }
  const chatKind: WorldChatKind =
    parts[2] === "private" || parts[2] === "dm"
      ? "private"
      : parts[2] === "group"
        ? "group"
        : fallbackChatKind;
  const chatId = parts[3] || "default";
  const threadId =
    (parts[4] === "topic" || parts[4] === "thread") && parts[5] ? parts[5] : undefined;
  return { platform, botId, chatKind, chatId, ...(threadId ? { threadId } : {}) };
}

export function stripLeadingMention(text: string, pattern: RegExp): string {
  return text.replace(pattern, "").trim();
}

// ---- Attachment & Multimodal Helpers ----

function inferAttachmentKind(
  explicitKind: string | undefined,
  mime: string,
  fileName: string | undefined,
): EnvelopeAttachment["kind"] {
  if (
    explicitKind === "voice" ||
    explicitKind === "image" ||
    explicitKind === "file" ||
    explicitKind === "unsupported"
  ) {
    return explicitKind;
  }
  if (mime === "voice" || mime.startsWith("audio/")) return "voice";
  if (mime === "image" || mime.startsWith("image/")) return "image";
  if (mime || fileName) return "file";
  return "unsupported";
}

function normalizeSingleAttachment(item: Record<string, unknown>): {
  envelope: EnvelopeAttachment;
  history: WorldHistoryAttachment;
} {
  const explicitKind = asNonEmptyString(item.kind);
  const mime = String(item.content_type ?? item.mime ?? "").toLowerCase();
  const fileName = asNonEmptyString(item.name ?? item.filename);
  const kind = inferAttachmentKind(explicitKind, mime, fileName);

  if (kind === "voice") {
    const asrText = asNonEmptyString(
      item.content ?? item.asr_refer_text ?? item.asr_text ?? item.text,
    );
    const available =
      Boolean(asrText) && asrText !== UNAVAILABLE_SENTINEL && item.transcript !== "unavailable";
    return {
      envelope: {
        kind: "voice",
        transcript: available ? "platform_asr" : "unavailable",
        content: available ? asrText!.slice(0, 32_000) : UNAVAILABLE_SENTINEL,
      },
      history: {
        kind: "voice",
        label: available ? "语音转写" : "语音（未转写）",
        ...(available ? { text: asrText!.slice(0, 4_000) } : {}),
      },
    };
  }
  if (kind === "image") {
    const content = asNonEmptyString(item.content ?? item.url) ?? UNAVAILABLE_SENTINEL;
    return {
      envelope: { kind: "image", content: content.slice(0, 32_000) },
      history: { kind: "image", label: fileName ? `图片 · ${fileName}` : "图片" },
    };
  }
  if (kind === "file") {
    const content = asNonEmptyString(item.content ?? item.text) ?? UNAVAILABLE_SENTINEL;
    return {
      envelope: {
        kind: "file",
        ...(fileName ? { name: fileName.slice(0, 120) } : {}),
        content: content.slice(0, 32_000),
      },
      history: {
        kind: "file",
        label: fileName ? `文件 · ${fileName}` : "文件",
        ...(content !== UNAVAILABLE_SENTINEL ? { text: content.slice(0, 4_000) } : {}),
      },
    };
  }
  return {
    envelope: { kind: "unsupported", content: UNAVAILABLE_SENTINEL },
    history: { kind: "unsupported", label: "暂不支持的附件" },
  };
}

/** Normalizes up to 4 raw platform attachments into bounded envelope and history records. */
export function normalizeAttachments(
  rawList: unknown,
): { envelope: EnvelopeAttachment[]; history: WorldHistoryAttachment[] } {
  if (!Array.isArray(rawList) || rawList.length === 0) {
    return { envelope: [], history: [] };
  }
  const envelope: EnvelopeAttachment[] = [];
  const history: WorldHistoryAttachment[] = [];
  for (const item of rawList.slice(0, 4)) {
    if (!isRecord(item)) continue;
    const normalized = normalizeSingleAttachment(item);
    envelope.push(normalized.envelope);
    history.push(normalized.history);
  }
  return { envelope, history };
}

export function normalizeMessageParts(raw: unknown): WorldMessagePart[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: WorldMessagePart[] = [];
  for (const item of raw.slice(0, 64)) {
    if (!isRecord(item)) continue;
    const type = asNonEmptyString(item.type);
    if (!type || type.length > 64) continue;
    const part: WorldMessagePart = { ...item, type };
    if (typeof item.text === "string") part.text = item.text.slice(0, 4_000);
    if (typeof item.target === "string") part.target = item.target.slice(0, 160);
    out.push(part);
  }
  return out.length > 0 ? out : undefined;
}

export function normalizeQuotedMessage(raw: unknown): WorldQuotedMessage | undefined {
  if (!isRecord(raw)) return undefined;
  const text = typeof raw.text === "string" ? raw.text.trim() : "";
  const id = raw.id !== undefined && raw.id !== null ? String(raw.id).trim() : "";
  const msgIdx = asNonEmptyString(raw.msgIdx);
  const senderName = asNonEmptyString(raw.senderName);
  const attachments = Array.isArray(raw.attachments)
    ? raw.attachments
        .map((item) => (typeof item === "string" ? item.trim() : ""))
        .filter((item) => item !== "")
        .slice(0, 8)
        .map((item) => item.slice(0, 160))
    : [];
  if (!text && !id && !msgIdx && attachments.length === 0) return undefined;
  return {
    ...(id ? { id } : {}),
    ...(msgIdx ? { msgIdx } : {}),
    ...(senderName ? { senderName: senderName.slice(0, 80) } : {}),
    text: text.length > 400 ? `${text.slice(0, 400)}…` : text,
    ...(attachments.length > 0 ? { attachments } : {}),
  };
}

export function inferInboundMimeType(filePath: string, explicitMime?: string): string {
  const clean = explicitMime?.split(";")[0]?.trim().toLowerCase();
  if (clean && clean !== "application/octet-stream") return clean;
  const ext = path.extname(filePath).toLowerCase();
  const map: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".bmp": "image/bmp",
  };
  return map[ext] ?? "image/png";
}

const READABLE_TEXT_EXTS = new Set([
  ".txt", ".md", ".markdown", ".json", ".jsonl", ".yaml", ".yml", ".toml",
  ".ini", ".cfg", ".conf", ".env", ".csv", ".tsv", ".xml", ".html", ".htm",
  ".css", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".py", ".rb", ".go",
  ".rs", ".java", ".kt", ".c", ".h", ".cpp", ".hpp", ".cs", ".sh", ".bash",
  ".ps1", ".sql", ".log",
]);

export function isReadableTextFile(filePath: string, mimeType?: string): boolean {
  const mime = mimeType?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (
    mime.startsWith("text/") ||
    mime === "application/json" ||
    mime === "application/xml" ||
    mime === "application/javascript" ||
    mime === "application/typescript" ||
    mime === "application/x-yaml" ||
    mime === "application/yaml"
  ) {
    return true;
  }
  return READABLE_TEXT_EXTS.has(path.extname(filePath).toLowerCase());
}

export function mergeStagedAttachments(
  normalized: NormalizedFrame,
  staged: readonly WorldHistoryAttachment[] | undefined,
): NormalizedFrame {
  if (!staged || staged.length === 0) return normalized;
  const bounded = staged.slice(0, 4);
  const envelope: EnvelopeAttachment[] = bounded.map((att) => {
    if (att.kind === "voice") {
      const hasText = Boolean(att.text && att.text.trim() !== "");
      return {
        kind: "voice",
        transcript: hasText ? "platform_asr" : "unavailable",
        content: hasText ? att.text!.slice(0, 32_000) : att.localPath || UNAVAILABLE_SENTINEL,
      };
    }
    if (att.kind === "image") {
      return {
        kind: "image",
        ...(att.fileName ? { name: att.fileName.slice(0, 120) } : {}),
        content: (att.localPath || att.mediaId || att.label || UNAVAILABLE_SENTINEL).slice(0, 32_000),
      };
    }
    if (att.kind === "file") {
      return {
        kind: "file",
        ...(att.fileName ? { name: att.fileName.slice(0, 120) } : {}),
        content: (att.text || att.localPath || att.mediaId || UNAVAILABLE_SENTINEL).slice(0, 32_000),
      };
    }
    return { kind: "unsupported", content: UNAVAILABLE_SENTINEL };
  });
  return {
    ...normalized,
    attachments: envelope,
    historyAttachments: bounded.map((a) => ({ ...a })),
  };
}

// ---- Outbound Text Chunking, Line Splitting & A2UI Fallback Markdown ----

export function chunkMessagingText(text: string, max = MESSAGING_TEXT_CHUNK_CHARS): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > max) {
    const window = rest.slice(0, max);
    const nl = window.lastIndexOf("\n");
    const cut = nl > max / 2 ? nl : max;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, "");
  }
  if (rest.length > 0) out.push(rest);
  return out;
}

export function splitReplyLines(
  text: string,
  max = MESSAGING_MAX_LINE_MESSAGES,
  chunk: (body: string) => string[] = chunkMessagingText,
): string[] {
  const lines = text
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line !== "");
  const out: string[] = [];
  let used = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const lineCost = chunk(line).length;
    const rest = lines.slice(i + 1);
    const restCost = rest.length === 0 ? 0 : chunk(rest.join("\n")).length;
    if (used + lineCost + restCost > max) {
      out.push(lines.slice(i).join("\n"));
      return out;
    }
    out.push(line);
    used += lineCost;
  }
  return out;
}

function formatA2uiOption(opt: unknown, idx: number): string | null {
  if (typeof opt === "string") return `${idx + 1}. ${opt}`;
  if (!isRecord(opt)) return null;
  const label = asNonEmptyString(opt.label) ?? asNonEmptyString(opt.value);
  return label ? `${idx + 1}. ${label}` : null;
}

function formatA2uiItem(item: unknown): string | null {
  if (typeof item === "string") return `- ${item}`;
  if (!isRecord(item)) return null;
  const label =
    asNonEmptyString(item.label) ??
    asNonEmptyString(item.title) ??
    asNonEmptyString(item.name);
  if (!label) return null;
  const value = item.value !== undefined ? String(item.value) : "";
  return value ? `- ${label}: ${value}` : `- ${label}`;
}

function renderA2uiBlockFallback(full: string, body: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.trim());
  } catch {
    return full;
  }
  if (!isRecord(parsed)) return full;
  const lines: string[] = [];
  const title = asNonEmptyString(parsed.title) ?? asNonEmptyString(parsed.label);
  const prompt =
    asNonEmptyString(parsed.prompt) ??
    asNonEmptyString(parsed.message) ??
    asNonEmptyString(parsed.body);
  if (title) lines.push(`**${title}**`);
  if (prompt) lines.push(prompt);
  if (Array.isArray(parsed.options)) {
    parsed.options.forEach((opt, idx) => {
      const formatted = formatA2uiOption(opt, idx);
      if (formatted) lines.push(formatted);
    });
  }
  if (Array.isArray(parsed.items)) {
    for (const item of parsed.items) {
      const formatted = formatA2uiItem(item);
      if (formatted) lines.push(formatted);
    }
  }
  return lines.length > 0 ? lines.join("\n") : full;
}

/**
 * Converts fenced `a2ui` JSON blocks in assistant markdown into readable plain-markdown
 * fallbacks for messaging surfaces that do not render interactive A2UI widgets.
 */
export function toFallbackMarkdown(markdown: string): string {
  if (!markdown || !markdown.includes("```a2ui")) return markdown;
  return markdown.replace(/```a2ui[ \t]*\r?\n([\s\S]*?)```/g, (full, body: string) =>
    renderA2uiBlockFallback(full, body),
  );
}
