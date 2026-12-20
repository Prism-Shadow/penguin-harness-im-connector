/**
 * Feishu REST API helpers: Markdown card builder, media upload, outbound
 * message/attachment sending, remote history fetching, and platform actions.
 */

import fs from "node:fs/promises";
import path from "node:path";
import type {
  WorldChatKind,
  WorldHistoryAttachment,
  WorldHistoryMessage,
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
  type WorldTransportOutboundRequest,
  type WorldTransportOutboundResult,
} from "../types.js";

type FeishuOutboundAttachment = NonNullable<WorldTransportOutboundRequest["attachments"]>[number];

const TRANSFER_TIMEOUT_MS = 60_000;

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
    method: "GET" | "POST" | "PATCH",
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
  const data = isRecord(parsed?.data) ? parsed.data : {};
  const imageKey = typeof data.image_key === "string" ? data.image_key : "";
  if (!res.ok || !imageKey) {
    throw new Error(`飞书图片上传失败 (HTTP ${res.status})`);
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
  const data = isRecord(parsed?.data) ? parsed.data : {};
  const fileKey = typeof data.file_key === "string" ? data.file_key : "";
  if (!res.ok || !fileKey) {
    throw new Error(`飞书文件上传失败 (HTTP ${res.status})`);
  }
  return fileKey;
}

async function sendFeishuPayload(
  host: FeishuApiHost,
  req: WorldTransportOutboundRequest,
  msgType: "text" | "interactive" | "image" | "file",
  content: Record<string, unknown>,
): Promise<{ ok: boolean; status: number; messageId?: string; errorMessage?: string }> {
  const isReply = req.mode === "reply" && Boolean(req.replyToMessageId);
  const res = isReply
    ? await host.apiJson<{ message_id?: string }>(
        "POST",
        `/open-apis/im/v1/messages/${encodeURIComponent(req.replyToMessageId!)}/reply`,
        {
          msg_type: msgType,
          content: JSON.stringify(content),
          ...(req.threadId ? { reply_in_thread: true } : {}),
        },
      )
    : await host.apiJson<{ message_id?: string }>(
        "POST",
        "/open-apis/im/v1/messages?receive_id_type=chat_id",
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

/** Sends attachments and text/Markdown card payload over Feishu IM REST API. */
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

    if (req.text.trim() !== "") {
      const useCard = req.markdown === true;
      const sent = await sendFeishuPayload(
        host,
        req,
        useCard ? "interactive" : "text",
        useCard ? buildFeishuMarkdownCard(req.text) : { text: req.text },
      );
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
  let text = rawContent;
  try {
    const parsed: unknown = JSON.parse(rawContent);
    if (isRecord(parsed) && typeof parsed.text === "string") {
      text = parsed.text;
    }
  } catch {
    // keep raw text
  }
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

/** Fetches remote chat or thread history messages from Feishu IM API. */
export async function fetchFeishuHistory(
  host: FeishuApiHost,
  req: {
    scopeKey: string;
    chatId: string;
    chatKind: WorldChatKind;
    threadId?: string;
    limit: number;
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
    return { ok: true, supported: true, source: "remote", messages: mapped };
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

/** Executes Feishu platform-specific actions (`feishu.card.update`, `reaction.add`). */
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
    if (req.action === "feishu.card.update") {
      const messageId = String(req.args?.messageId ?? req.eventId ?? "").trim();
      if (!messageId) {
        return {
          ok: false,
          action: req.action,
          errorCode: "missing_message_id",
          errorMessage: "缺少待更新的飞书卡片消息 ID。",
        };
      }
      const card = isRecord(req.args?.card)
        ? req.args.card
        : buildFeishuMarkdownCard(String(req.args?.markdown ?? req.args?.text ?? "已更新"));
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

    if (req.action === "reaction.add") {
      const messageId = String(req.args?.messageId ?? req.eventId ?? "").trim();
      const emojiType = String(req.args?.emojiType ?? req.args?.emoji ?? "THUMBSUP").trim();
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
