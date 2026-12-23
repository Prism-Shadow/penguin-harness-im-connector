/**
 * Feishu REST API helpers: Markdown/Interactive card builders, media upload,
 * outbound message/attachment sending, remote history fetching, and platform actions.
 */

import fs from "node:fs/promises";
import path from "node:path";
import type {
  WorldChatKind,
  WorldHistoryAttachment,
  WorldHistoryMessage,
  WorldOutboundButton,
} from "../../shared/vocabulary.js";
import {
  guessMimeType,
  isAbortError,
  isRecord,
  redactSecrets,
  sanitizeErrorText,
  sanitizeFileName,
  type WorldTransportActionResult,
  type WorldTransportHistoryResult,
  type WorldTransportMediaStager,
  type WorldTransportOutboundRequest,
  type WorldTransportOutboundResult,
} from "../types.js";

type FeishuOutboundAttachment = NonNullable<WorldTransportOutboundRequest["attachments"]>[number];

const TRANSFER_TIMEOUT_MS = 60_000;
const APPROVAL_CB_RE = /^(?:world_appr:)?(approve|reject|confirm):([A-Za-z0-9_-]+)(?::v(\d+))?$/i;
const QUESTION_CB_RE = /^wask:([A-Za-z0-9_-]+):([A-Za-z0-9_-]+)$/;
const ASCII_EMOJI_TYPE_RE = /^[A-Za-z0-9_]{1,40}$/;

const FEISHU_FILE_TYPE_BY_EXT: Readonly<Record<string, string>> = {
  opus: "opus",
  mp4: "mp4",
  pdf: "pdf",
  doc: "doc",
  docx: "doc",
  xls: "xls",
  xlsx: "xls",
  ppt: "ppt",
  pptx: "ppt",
};

const FEISHU_EMOJI_MAP: Readonly<Record<string, string>> = {
  "👀": "OnIt",
  "👁": "OnIt",
  "👁️": "OnIt",
  "⏳": "OnIt",
  "✅": "DONE",
  "✔": "DONE",
  "✔️": "DONE",
  "☑️": "DONE",
  "👌": "OK",
  "👍": "THUMBSUP",
  "👎": "THUMBSDOWN",
  "🔥": "FIRE",
  "🎉": "PARTY",
  "❤️": "HEART",
  "❤": "HEART",
  "😂": "LAUGH",
  "🤔": "THINKING",
  "🙏": "THANKS",
  "👏": "APPLAUSE",
  "🚀": "JIAYI",
  "❌": "CROSSMARK",
};

export interface FeishuApiJsonResponse<T = Record<string, unknown>> {
  ok: boolean;
  status: number;
  code?: number;
  msg?: string;
  data?: T;
  raw?: Record<string, unknown>;
}

export interface FeishuApiHost {
  readonly apiBaseUrl: string;
  readonly secrets: readonly string[];
  getBotOpenId(): string | null;
  getTenantAccessToken(forceRefresh?: boolean): Promise<string>;
  apiJson<T = Record<string, unknown>>(
    method: "GET" | "POST" | "PATCH" | "DELETE",
    pathStr: string,
    body?: Record<string, unknown>,
  ): Promise<FeishuApiJsonResponse<T>>;
}

/** Maps a filename extension to the Feishu Open API `file_type` enum. */
export function feishuFileTypeOf(fileName: string): string {
  const dot = fileName.lastIndexOf(".");
  if (dot < 0) return "stream";
  return FEISHU_FILE_TYPE_BY_EXT[fileName.slice(dot + 1).toLowerCase()] ?? "stream";
}

/** Maps Unicode emojis (e.g. `👀`, `✅`, `👍`) or enum strings to valid Feishu `emoji_type` values. */
export function mapFeishuEmojiType(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "THUMBSUP";
  const mapped = FEISHU_EMOJI_MAP[trimmed];
  if (mapped) return mapped;
  if (ASCII_EMOJI_TYPE_RE.test(trimmed)) return trimmed;
  return "THUMBSUP";
}

/** Builds a Feishu Schema 2.0 wide-screen Markdown card payload. */
export function buildFeishuMarkdownCard(markdownText: string): Record<string, unknown> {
  return {
    schema: "2.0",
    config: { wide_screen_mode: true },
    body: {
      elements: [{ tag: "markdown", content: markdownText }],
    },
  };
}

function mapFeishuButtonType(style?: WorldOutboundButton["style"]): "primary" | "danger" | "default" {
  if (style === "danger") return "danger";
  if (style === "primary" || style === "success") return "primary";
  return "default";
}

/** Encodes a `WorldOutboundButton` callback payload into a Feishu card button `value` JSON object. */
export function buildFeishuButtonValue(
  btn: WorldOutboundButton,
  meta?: { scopeKey?: string; chatKind?: WorldChatKind },
): Record<string, unknown> {
  const cb = btn.callbackData.trim();
  const base: Record<string, unknown> = {
    callbackData: cb,
    ...(meta?.scopeKey ? { scopeKey: meta.scopeKey } : {}),
    ...(meta?.chatKind ? { chatKind: meta.chatKind } : {}),
  };

  const appr = APPROVAL_CB_RE.exec(cb);
  if (appr) {
    const rawDecision = appr[1]!.toLowerCase();
    return {
      ...base,
      kind: "approval",
      approvalId: appr[2]!,
      decision: rawDecision === "reject" ? "reject" : "approve",
      ...(appr[3] ? { viewVersion: Number(appr[3]) } : {}),
    };
  }

  const ask = QUESTION_CB_RE.exec(cb);
  if (ask) {
    return {
      ...base,
      kind: "question",
      questionId: ask[1]!,
      optionId: ask[2]!,
    };
  }

  if (cb.startsWith("wstop:")) {
    return { ...base, kind: "stop" };
  }
  return base;
}

/** Builds a Feishu interactive card with Markdown body and native clickable `action` button rows. */
export function buildFeishuInteractiveCard(
  markdownText: string,
  buttons: readonly (readonly WorldOutboundButton[])[],
  meta?: { scopeKey?: string; chatKind?: WorldChatKind },
): Record<string, unknown> {
  const elements: Array<Record<string, unknown>> = [{ tag: "markdown", content: markdownText }];
  for (const row of buttons) {
    if (!Array.isArray(row) || row.length === 0) continue;
    elements.push({
      tag: "action",
      actions: row.map((btn) => ({
        tag: "button",
        text: { tag: "plain_text", content: btn.label },
        type: mapFeishuButtonType(btn.style),
        value: buildFeishuButtonValue(btn, meta),
      })),
    });
  }
  return {
    config: { wide_screen_mode: true },
    elements,
  };
}

async function uploadFeishuImage(
  host: FeishuApiHost,
  bytes: Buffer,
  fileName: string,
  mimeType: string,
): Promise<string> {
  const token = await host.getTenantAccessToken();
  const form = new FormData();
  form.append("image_type", "message");
  form.append("image", new Blob([new Uint8Array(bytes)], { type: mimeType }), fileName);
  const res = await fetch(`${host.apiBaseUrl}/open-apis/im/v1/images`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: form,
    signal: AbortSignal.timeout(TRANSFER_TIMEOUT_MS),
  });
  const parsed = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  const code = typeof parsed?.code === "number" ? parsed.code : 0;
  const data = isRecord(parsed?.data) ? parsed.data : {};
  const imageKey = typeof data.image_key === "string" ? data.image_key : "";
  if (!res.ok || code !== 0 || !imageKey) {
    const msg = typeof parsed?.msg === "string" ? redactSecrets(parsed.msg, host.secrets) : `HTTP ${res.status}`;
    throw new Error(`飞书图片上传失败 (${msg})`);
  }
  return imageKey;
}

async function uploadFeishuFile(
  host: FeishuApiHost,
  bytes: Buffer,
  fileName: string,
  mimeType: string,
): Promise<string> {
  const token = await host.getTenantAccessToken();
  const form = new FormData();
  form.append("file_type", feishuFileTypeOf(fileName));
  form.append("file_name", fileName);
  form.append("file", new Blob([new Uint8Array(bytes)], { type: mimeType }), fileName);
  const res = await fetch(`${host.apiBaseUrl}/open-apis/im/v1/files`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: form,
    signal: AbortSignal.timeout(TRANSFER_TIMEOUT_MS),
  });
  const parsed = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  const code = typeof parsed?.code === "number" ? parsed.code : 0;
  const data = isRecord(parsed?.data) ? parsed.data : {};
  const fileKey = typeof data.file_key === "string" ? data.file_key : "";
  if (!res.ok || code !== 0 || !fileKey) {
    const msg = typeof parsed?.msg === "string" ? redactSecrets(parsed.msg, host.secrets) : `HTTP ${res.status}`;
    throw new Error(`飞书文件上传失败 (${msg})`);
  }
  return fileKey;
}

async function sendFeishuPayload(
  host: FeishuApiHost,
  req: WorldTransportOutboundRequest,
  msgType: "text" | "interactive" | "image" | "file",
  content: Record<string, unknown>,
): Promise<{ ok: boolean; status: number; messageId?: string; errorMessage?: string }> {
  const replyTargetId =
    req.mode === "reply" &&
    req.replyToMessageId &&
    !req.replyToMessageId.startsWith("offline_digest_")
      ? req.replyToMessageId
      : req.threadId && req.threadId.startsWith("om_")
        ? req.threadId
        : undefined;
  const receiveIdType =
    req.chatKind === "private" && req.chatId.startsWith("ou_") ? "open_id" : "chat_id";
  const res = replyTargetId
    ? await host.apiJson<{ message_id?: string }>(
        "POST",
        `/open-apis/im/v1/messages/${encodeURIComponent(replyTargetId)}/reply`,
        {
          msg_type: msgType,
          content: JSON.stringify(content),
          ...(req.threadId ? { reply_in_thread: true } : {}),
        },
      )
    : await host.apiJson<{ message_id?: string }>(
        "POST",
        `/open-apis/im/v1/messages?receive_id_type=${receiveIdType}`,
        {
          receive_id: req.chatId,
          msg_type: msgType,
          content: JSON.stringify(content),
        },
      );
  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      errorMessage: redactSecrets(res.msg ?? `飞书消息发送失败 (HTTP ${res.status})`, host.secrets),
    };
  }
  return {
    ok: true,
    status: res.status,
    ...(typeof res.data?.message_id === "string" ? { messageId: res.data.message_id } : {}),
  };
}

async function sendSingleFeishuAttachment(
  host: FeishuApiHost,
  req: WorldTransportOutboundRequest,
  att: FeishuOutboundAttachment,
): Promise<
  | { ok: true; messageId?: string; attachment: WorldHistoryAttachment }
  | { ok: false; status: number; errorMessage?: string }
> {
  const bytes = await fs.readFile(att.filePath);
  const fileName = sanitizeFileName(att.fileName ?? path.basename(att.filePath), "upload.bin");
  const mimeType = att.mimeType ?? guessMimeType(fileName, att.kind);
  const isImage = att.kind === "image";
  const mediaKey = isImage
    ? await uploadFeishuImage(host, bytes, fileName, mimeType)
    : await uploadFeishuFile(host, bytes, fileName, mimeType);
  const sent = await sendFeishuPayload(
    host,
    req,
    isImage ? "image" : "file",
    isImage ? { image_key: mediaKey } : { file_key: mediaKey },
  );
  if (!sent.ok) {
    return { ok: false, status: sent.status, errorMessage: sent.errorMessage };
  }
  return {
    ok: true,
    ...(sent.messageId ? { messageId: sent.messageId } : {}),
    attachment: {
      kind: isImage ? "image" : att.kind,
      label: fileName,
      fileName,
      mimeType,
      sizeBytes: bytes.length,
      mediaId: mediaKey,
    },
  };
}

/** Sends attachments and text/Markdown/interactive-button card payloads over Feishu IM REST API. */
export async function sendFeishuMessage(
  host: FeishuApiHost,
  req: WorldTransportOutboundRequest,
): Promise<WorldTransportOutboundResult> {
  const sentAttachments: WorldHistoryAttachment[] = [];
  let lastMessageId: string | undefined;

  try {
    for (const att of req.attachments ?? []) {
      const res = await sendSingleFeishuAttachment(host, req, att);
      if (!res.ok) {
        return { ok: false, errorCode: `feishu_send_${res.status}`, errorMessage: res.errorMessage };
      }
      if (res.messageId) lastMessageId = res.messageId;
      sentAttachments.push(res.attachment);
    }

    const hasButtons = Array.isArray(req.buttons) && req.buttons.some((row) => row.length > 0);
    if (req.text.trim() !== "" || hasButtons) {
      const msgType = hasButtons || req.markdown === true ? "interactive" : "text";
      const payload = hasButtons
        ? buildFeishuInteractiveCard(req.text || "请选择", req.buttons!, {
            scopeKey: req.scopeKey,
            chatKind: req.chatKind,
          })
        : req.markdown === true
          ? buildFeishuMarkdownCard(req.text)
          : { text: req.text };
      const sent = await sendFeishuPayload(host, req, msgType, payload);
      if (!sent.ok) {
        return {
          ok: false,
          errorCode: `feishu_send_${sent.status}`,
          errorMessage: sent.errorMessage,
        };
      }
      if (sent.messageId) lastMessageId = sent.messageId;
    }

    return {
      ok: true,
      ...(lastMessageId ? { remoteMessageId: lastMessageId } : {}),
      ...(sentAttachments.length > 0 ? { attachments: sentAttachments } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      errorCode: isAbortError(err) ? "transport_timeout" : "transport_error",
      errorMessage: sanitizeErrorText(err, host.secrets),
      uncertain: isAbortError(err),
    };
  }
}

function extractPostNodeText(node: unknown): string {
  if (!isRecord(node)) return "";
  if (typeof node.text === "string") return node.text;
  if (node.tag === "at" && typeof node.user_name === "string") return `@${node.user_name}`;
  if (node.tag === "img") return "[图片]";
  return "";
}

function extractPostParagraphs(paragraphs: unknown): string {
  if (!Array.isArray(paragraphs)) return "";
  const lines: string[] = [];
  for (const row of paragraphs) {
    if (!Array.isArray(row)) continue;
    const line = row.map(extractPostNodeText).join("").trim();
    if (line) lines.push(line);
  }
  return lines.join("\n");
}

function extractFeishuPostText(parsed: Record<string, unknown>): string | null {
  const localized = isRecord(parsed.zh_cn)
    ? parsed.zh_cn
    : isRecord(parsed.en_us)
      ? parsed.en_us
      : parsed;
  if (!Array.isArray(localized.content)) return null;
  const title = typeof localized.title === "string" ? localized.title.trim() : "";
  const body = extractPostParagraphs(localized.content);
  if (!title && !body) return null;
  return title && body ? `${title}\n${body}` : title || body;
}

function extractCardRowText(row: unknown[]): string {
  const parts: string[] = [];
  for (const node of row) {
    if (!isRecord(node)) continue;
    if (typeof node.text === "string" && node.text.trim()) {
      parts.push(node.text.trim());
    } else if (typeof node.content === "string" && node.content.trim()) {
      parts.push(node.content.trim());
    } else if (isRecord(node.text) && typeof node.text.content === "string" && node.text.content.trim()) {
      parts.push(node.text.content.trim());
    }
  }
  return parts.join(" ").trim();
}

function extractCardElementsText(elements: unknown): string[] {
  if (!Array.isArray(elements)) return [];
  const lines: string[] = [];
  for (const el of elements) {
    if (Array.isArray(el)) {
      const rowText = extractCardRowText(el);
      if (rowText) lines.push(rowText);
      continue;
    }
    if (!isRecord(el)) continue;
    if (typeof el.content === "string" && el.content.trim()) {
      lines.push(el.content.trim());
    } else if (typeof el.text === "string" && el.text.trim()) {
      lines.push(el.text.trim());
    } else if (isRecord(el.text) && typeof el.text.content === "string" && el.text.content.trim()) {
      lines.push(el.text.content.trim());
    }
  }
  return lines;
}

function extractFeishuCardText(parsed: Record<string, unknown>): string | null {
  const lines: string[] = [];
  if (typeof parsed.title === "string" && parsed.title.trim()) {
    lines.push(parsed.title.trim());
  } else if (isRecord(parsed.header) && isRecord(parsed.header.title) && typeof parsed.header.title.content === "string") {
    const title = parsed.header.title.content.trim();
    if (title) lines.push(title);
  }
  const elements = isRecord(parsed.body) && Array.isArray(parsed.body.elements)
    ? parsed.body.elements
    : parsed.elements;
  lines.push(...extractCardElementsText(elements));
  return lines.length > 0 ? lines.join("\n") : null;
}

/** Extracts human-readable text from a raw Feishu message JSON payload across message types. */
export function extractFeishuHistoryText(rawContent: string, msgType?: string): string {
  if (msgType === "merge_forward") return "[合并转发消息]";
  if (!rawContent) return "";
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawContent);
  } catch {
    return rawContent;
  }
  if (!isRecord(parsed)) return rawContent;
  if (typeof parsed.text === "string") return parsed.text;
  if (msgType === "post" || Array.isArray(parsed.content) || isRecord(parsed.zh_cn) || isRecord(parsed.en_us)) {
    const postText = extractFeishuPostText(parsed);
    if (postText !== null) return postText;
  }
  if (msgType === "interactive" || Array.isArray(parsed.elements) || isRecord(parsed.body)) {
    const cardText = extractFeishuCardText(parsed);
    if (cardText !== null) return cardText;
  }
  if (msgType === "image" || typeof parsed.image_key === "string") return "[图片]";
  if (msgType === "audio") return "[语音]";
  if (msgType === "file" || typeof parsed.file_key === "string") {
    const name = typeof parsed.file_name === "string" ? parsed.file_name : String(parsed.file_key ?? "");
    return name ? `[文件: ${name}]` : "[文件]";
  }
  return rawContent;
}

function mapFeishuHistoryItem(
  item: Record<string, unknown>,
  scopeKey: string,
  seqId: number,
  botOpenId: string | null,
): WorldHistoryMessage {
  const messageId = typeof item.message_id === "string" ? item.message_id : `fs_hist_${seqId}`;
  const sender = isRecord(item.sender) ? item.sender : {};
  const senderId = typeof sender.id === "string" ? sender.id : "fs_user";
  const senderType = typeof sender.sender_type === "string" ? sender.sender_type : "user";
  const bodyObj = isRecord(item.body) ? item.body : {};
  const rawContent = typeof bodyObj.content === "string" ? bodyObj.content : "";
  const msgType = typeof item.msg_type === "string" ? item.msg_type : undefined;
  const text = extractFeishuHistoryText(rawContent, msgType);
  const createTimeMs = Number(item.create_time);
  return {
    id: seqId,
    scopeKey,
    eventId: messageId,
    platform: "feishu",
    senderId,
    direction:
      senderType === "app" || (botOpenId !== null && senderId === botOpenId)
        ? "outbound"
        : "inbound",
    body: text,
    createdAtMs: Number.isFinite(createTimeMs) && createTimeMs > 0 ? createTimeMs : Date.now(),
  };
}

/** Fetches remote chat or thread history messages from Feishu IM API with optional `afterMessageId` filter. */
export async function fetchFeishuHistory(
  host: FeishuApiHost,
  req: {
    scopeKey: string;
    chatId: string;
    chatKind: WorldChatKind;
    threadId?: string;
    limit: number;
    afterMessageId?: string;
  },
): Promise<WorldTransportHistoryResult> {
  const pageSize = Math.max(1, Math.min(50, Math.floor(req.limit || 20)));
  const containerType = req.threadId ? "thread" : "chat";
  const containerId = req.threadId ?? req.chatId;
  try {
    const res = await host.apiJson<{ items?: unknown[] }>(
      "GET",
      `/open-apis/im/v1/messages?container_id_type=${containerType}&container_id=${encodeURIComponent(containerId)}&sort_type=ByCreateTimeDesc&page_size=${pageSize}`,
    );
    if (!res.ok) {
      return {
        ok: false,
        supported: true,
        source: "none",
        messages: [],
        errorCode: `feishu_history_${res.code ?? res.status}`,
        notice: redactSecrets(res.msg ?? `拉取飞书远端历史失败 (HTTP ${res.status})`, host.secrets),
      };
    }
    const rawItems = Array.isArray(res.data?.items) ? res.data.items : [];
    const botOpenId = host.getBotOpenId();
    const mapped: WorldHistoryMessage[] = [];
    let seqId = 1;
    for (const item of rawItems) {
      if (!isRecord(item)) continue;
      mapped.push(mapFeishuHistoryItem(item, req.scopeKey, seqId++, botOpenId));
    }
    mapped.sort((a, b) => a.createdAtMs - b.createdAtMs);
    const afterId = req.afterMessageId?.trim();
    const filtered =
      afterId && mapped.some((m) => m.eventId === afterId)
        ? mapped.slice(mapped.findIndex((m) => m.eventId === afterId) + 1)
        : mapped;
    return { ok: true, supported: true, source: "remote", messages: filtered };
  } catch (err) {
    return {
      ok: false,
      supported: true,
      source: "none",
      messages: [],
      errorCode: "transport_error",
      notice: sanitizeErrorText(err, host.secrets),
    };
  }
}

async function execFeishuCardUpdate(
  host: FeishuApiHost,
  req: {
    scopeKey: string;
    chatKind: WorldChatKind;
    action: string;
    args?: Record<string, unknown>;
    eventId?: string;
  },
): Promise<WorldTransportActionResult> {
  const messageId = String(req.args?.messageId ?? req.eventId ?? "").trim();
  if (!messageId) {
    return {
      ok: false,
      action: req.action,
      errorCode: "missing_message_id",
      errorMessage: "缺少待更新的飞书卡片消息 ID。",
    };
  }
  const rawMarkdown = typeof req.args?.markdown === "string" ? req.args.markdown : undefined;
  const rawText =
    typeof req.args?.text === "string"
      ? req.args.text
      : typeof req.args?.content === "string"
        ? req.args.content
        : undefined;
  const textBody = rawMarkdown ?? rawText ?? "已更新";
  const rawButtons = req.args?.buttons;
  const keepButtons =
    req.args?.clearButtons !== true &&
    Array.isArray(rawButtons) &&
    rawButtons.some((row) => Array.isArray(row) && row.length > 0);
  const card = isRecord(req.args?.card)
    ? req.args.card
    : keepButtons
      ? buildFeishuInteractiveCard(textBody, rawButtons as WorldOutboundButton[][], {
          scopeKey: req.scopeKey,
          chatKind: req.chatKind,
        })
      : buildFeishuMarkdownCard(textBody);
  const res = await host.apiJson<Record<string, unknown>>(
    "PATCH",
    `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`,
    { content: JSON.stringify(card) },
  );
  if (!res.ok) {
    return {
      ok: false,
      action: req.action,
      errorCode: `feishu_card_${res.code ?? res.status}`,
      errorMessage: redactSecrets(res.msg ?? `飞书卡片更新失败 (HTTP ${res.status})`, host.secrets),
    };
  }
  return { ok: true, action: req.action, result: { messageId, ...(res.data ?? {}) } };
}

async function execFeishuReactionAdd(
  host: FeishuApiHost,
  req: { action: string; args?: Record<string, unknown>; eventId?: string },
): Promise<WorldTransportActionResult> {
  const messageId = String(req.args?.messageId ?? req.eventId ?? "").trim();
  const rawEmoji = String(req.args?.emojiType ?? req.args?.emoji ?? req.args?.content ?? "THUMBSUP");
  const emojiType = mapFeishuEmojiType(rawEmoji);
  if (!messageId) {
    return {
      ok: false,
      action: req.action,
      errorCode: "missing_message_id",
      errorMessage: "缺少目标消息 ID，无法添加飞书表情回应。",
    };
  }
  const res = await host.apiJson<Record<string, unknown>>(
    "POST",
    `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions`,
    { reaction_type: { emoji_type: emojiType } },
  );
  if (!res.ok) {
    return {
      ok: false,
      action: req.action,
      errorCode: `feishu_reaction_${res.code ?? res.status}`,
      errorMessage: redactSecrets(res.msg ?? `飞书表情回应失败 (HTTP ${res.status})`, host.secrets),
    };
  }
  return { ok: true, action: req.action, result: { messageId, emojiType, ...(res.data ?? {}) } };
}

async function execFeishuMessageDelete(
  host: FeishuApiHost,
  req: { action: string; args?: Record<string, unknown>; eventId?: string },
): Promise<WorldTransportActionResult> {
  const messageId = String(req.args?.messageId ?? req.eventId ?? "").trim();
  if (!messageId) {
    return {
      ok: false,
      action: req.action,
      errorCode: "missing_message_id",
      errorMessage: "缺少待撤回的飞书消息 ID。",
    };
  }
  const res = await host.apiJson<Record<string, unknown>>(
    "DELETE",
    `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`,
  );
  if (!res.ok) {
    return {
      ok: false,
      action: req.action,
      errorCode: `feishu_delete_${res.code ?? res.status}`,
      errorMessage: redactSecrets(res.msg ?? `飞书消息撤回失败 (HTTP ${res.status})`, host.secrets),
    };
  }
  return {
    ok: true,
    action: req.action,
    result: { messageId, deleted: true, ...(res.data ?? {}) },
  };
}

async function execFeishuChatMembers(
  host: FeishuApiHost,
  req: { chatId: string; action: string; args?: Record<string, unknown> },
): Promise<WorldTransportActionResult> {
  const chatId = String(req.args?.chatId ?? req.chatId ?? "").trim();
  if (!chatId) {
    return {
      ok: false,
      action: req.action,
      errorCode: "missing_chat_id",
      errorMessage: "缺少飞书群聊 ID，无法获取群成员列表。",
    };
  }
  const rawSize = Number(req.args?.pageSize ?? req.args?.limit ?? 50);
  const pageSize = Number.isFinite(rawSize) ? Math.max(1, Math.min(100, Math.floor(rawSize))) : 50;
  const res = await host.apiJson<{ items?: unknown[]; has_more?: boolean }>(
    "GET",
    `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}/members?member_id_type=open_id&page_size=${pageSize}`,
  );
  if (!res.ok) {
    return {
      ok: false,
      action: req.action,
      errorCode: `feishu_members_${res.code ?? res.status}`,
      errorMessage: redactSecrets(
        res.msg ?? `拉取飞书群成员列表失败 (HTTP ${res.status})`,
        host.secrets,
      ),
    };
  }
  const members: Array<{ openId: string; name: string }> = [];
  for (const item of Array.isArray(res.data?.items) ? res.data.items : []) {
    if (!isRecord(item)) continue;
    const openId =
      typeof item.member_id === "string"
        ? item.member_id.trim()
        : typeof item.open_id === "string"
          ? item.open_id.trim()
          : "";
    if (!openId) continue;
    const name = typeof item.name === "string" ? item.name.trim() : "";
    members.push({ openId, name });
  }
  return {
    ok: true,
    action: req.action,
    result: { chatId, members, hasMore: Boolean(res.data?.has_more) },
  };
}

/** Executes Feishu actions (`message.edit`, `interaction.ack`, `feishu.card.update`, `feishu.message.delete`, `feishu.chat.members`, `reaction.add`). */
export async function callFeishuAction(
  host: FeishuApiHost,
  req: {
    scopeKey: string;
    chatId: string;
    chatKind: WorldChatKind;
    threadId?: string;
    action: string;
    args?: Record<string, unknown>;
    eventId?: string;
  },
): Promise<WorldTransportActionResult> {
  try {
    if (req.action === "message.edit" || req.action === "feishu.card.update") {
      return await execFeishuCardUpdate(host, req);
    }
    if (req.action === "interaction.ack") {
      return { ok: true, action: req.action, result: { acknowledged: true } };
    }
    if (req.action === "feishu.message.delete") {
      return await execFeishuMessageDelete(host, req);
    }
    if (req.action === "feishu.chat.members") {
      return await execFeishuChatMembers(host, req);
    }
    if (req.action === "reaction.add") {
      return await execFeishuReactionAdd(host, req);
    }
    return {
      ok: false,
      action: req.action,
      errorCode: "unsupported_action",
      errorMessage: `飞书平台暂不支持动作 ${req.action}`,
    };
  } catch (err) {
    return {
      ok: false,
      action: req.action,
      errorCode: "transport_error",
      errorMessage: sanitizeErrorText(err, host.secrets),
    };
  }
}

/** Downloads and optionally stages an inbound Feishu image or file resource. */
export async function downloadFeishuAttachment(
  host: FeishuApiHost,
  mediaStager: WorldTransportMediaStager | undefined,
  req: {
    scopeKey: string;
    mediaId?: string;
    url?: string;
    fileName?: string;
    kind: WorldHistoryAttachment["kind"];
    retain: boolean;
  },
): Promise<WorldHistoryAttachment | null> {
  const token = await host.getTenantAccessToken();
  let downloadUrl = req.url;
  let resourceKey = req.mediaId;
  if (!downloadUrl && req.mediaId && req.mediaId.includes(":")) {
    const [messageId, fileKey] = req.mediaId.split(":", 2);
    if (messageId && fileKey) {
      resourceKey = fileKey;
      const resourceType = req.kind === "image" ? "image" : "file";
      downloadUrl = `${host.apiBaseUrl}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(fileKey)}?type=${resourceType}`;
    }
  }
  if (!downloadUrl) return null;

  const res = await fetch(downloadUrl, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(TRANSFER_TIMEOUT_MS),
  });
  if (!res.ok) return null;
  const data = Buffer.from(await res.arrayBuffer());
  const mimeType =
    res.headers.get("content-type")?.split(";")[0]?.trim() ||
    guessMimeType(req.fileName, req.kind);
  const fileName = sanitizeFileName(
    req.fileName,
    req.kind === "image"
      ? "feishu_image.png"
      : req.kind === "voice"
        ? "feishu_audio.opus"
        : "feishu_file.bin",
  );
  if (mediaStager) {
    return mediaStager.stageInboundMedia({
      scopeKey: req.scopeKey,
      kind: req.kind,
      data,
      fileName,
      mimeType,
      mediaId: resourceKey,
      retain: req.retain,
    });
  }
  return {
    kind: req.kind,
    label: fileName,
    fileName,
    mimeType,
    sizeBytes: data.length,
    ...(resourceKey ? { mediaId: resourceKey } : {}),
  };
}
