/**
 * Feishu / Lark authentic inbound event normalizer.
 */
import { randomUUID } from "node:crypto";
import type { WorldChatKind } from "../../shared/vocabulary.js";
import {
  asNonEmptyString,
  asRecord,
  firstString,
  isRecord,
  normalizeAttachments,
  normalizeMessageParts,
  omitUndefined,
  UNAVAILABLE_SENTINEL,
  type KnownBotSelfIdentity,
  type NormalizedFrame,
  type WorldIngestRequest,
} from "./shared.js";

function parseFeishuMessageContent(
  rawContent: string,
  messageType: string,
  existingAttachments: unknown,
): { text: string; extraAttachments: unknown[] } {
  let parsedContent: Record<string, unknown> = {};
  try {
    const p: unknown = JSON.parse(rawContent);
    if (isRecord(p)) parsedContent = p;
  } catch {
    parsedContent = { text: rawContent };
  }

  const extraAttachments: unknown[] = Array.isArray(existingAttachments) ? [...existingAttachments] : [];
  if (messageType === "text") {
    return { text: typeof parsedContent.text === "string" ? parsedContent.text : "", extraAttachments };
  }
  if (messageType === "audio") {
    extraAttachments.push({
      kind: "voice",
      content: parsedContent.asr_text ?? parsedContent.text,
      transcript: parsedContent.asr_text || parsedContent.text ? "platform_asr" : "unavailable",
    });
  } else if (messageType === "image") {
    extraAttachments.push({ kind: "image", content: parsedContent.image_key ?? UNAVAILABLE_SENTINEL });
  } else if (messageType === "file") {
    extraAttachments.push({
      kind: "file",
      name: parsedContent.file_name,
      content: parsedContent.text ?? UNAVAILABLE_SENTINEL,
    });
  } else {
    extraAttachments.push({ kind: "unsupported", content: UNAVAILABLE_SENTINEL });
  }
  return { text: "", extraAttachments };
}

function resolveFeishuMentions(
  message: Record<string, unknown>,
  text: string,
  knownBotSelf?: KnownBotSelfIdentity,
): {
  mentions: Array<{ openId?: string; key?: string }>;
  mentioned: boolean;
  cleanText: string;
} {
  const rawMentions = Array.isArray(message.mentions) ? message.mentions : [];
  const mentions = rawMentions.filter(isRecord).map((m) => ({
    openId: isRecord(m.id) ? asNonEmptyString(m.id.open_id) : asNonEmptyString(m.openId),
    key: asNonEmptyString(m.key),
  }));
  const botOpenId = knownBotSelf?.selfOpenId;
  const myMentions = mentions.filter(
    (m) => m.key && (!botOpenId || !m.openId || m.openId === botOpenId),
  );
  const mentioned = myMentions.some((m) => m.key && text.includes(m.key));
  let cleanText = text.trim();
  for (const m of myMentions) {
    if (m.key && cleanText.startsWith(m.key)) {
      cleanText = cleanText.slice(m.key.length).trim();
    }
  }
  return { mentions, mentioned, cleanText };
}

/** Normalizes Feishu v2 message events into canonical `NormalizedFrame` records. */
export function normalizeFeishuFrame(
  req: WorldIngestRequest,
  nowMs: number,
  knownBotSelf?: KnownBotSelfIdentity,
): NormalizedFrame | null {
  const { frame } = req;
  const fallbackBotId = req.botId?.trim() || "default";
  const header = asRecord(frame.header);
  const event = isRecord(frame.event) ? frame.event : frame;
  const sender = asRecord(event.sender);
  if ((asNonEmptyString(sender.sender_type) ?? "user") !== "user") return null;

  const senderIdObj = asRecord(sender.sender_id);
  const senderId = firstString(senderIdObj.open_id, senderIdObj.user_id, senderIdObj.union_id) ?? "fs_user";
  const message = asRecord(event.message);
  const chatKind: WorldChatKind = (asNonEmptyString(message.chat_type) ?? "group") === "p2p" ? "private" : "group";
  const chatId = asNonEmptyString(message.chat_id) ?? "fs_chat";
  const threadId = asNonEmptyString(message.thread_id);
  const appId = asNonEmptyString(header.app_id) ?? fallbackBotId;
  const tenantKey = asNonEmptyString(header.tenant_key) ?? "tenant_default";
  const messageType = asNonEmptyString(message.message_type) ?? "text";
  const rawContent = typeof message.content === "string" ? message.content : JSON.stringify({ text: "" });

  const { text, extraAttachments } = parseFeishuMessageContent(rawContent, messageType, message.attachments);
  const { mentions, mentioned, cleanText } = resolveFeishuMentions(message, text, knownBotSelf);
  const att = normalizeAttachments(extraAttachments);
  const feishuMeta = omitUndefined({
    appId,
    tenantKey,
    messageType,
    rawContent,
    rootId: asNonEmptyString(message.root_id),
    parentId: asNonEmptyString(message.parent_id),
    mentions,
  });

  return omitUndefined<NormalizedFrame>({
    platform: "feishu",
    botId: req.botId?.trim() || appId,
    chatKind,
    chatId,
    threadId,
    chatLabel:
      asNonEmptyString(message.chat_name) ??
      (chatKind === "private" ? "飞书私聊" : `飞书群 ${chatId.slice(-6)}`),
    topicLabel: threadId ? `话题 ${threadId.slice(-6)}` : undefined,
    eventId: asNonEmptyString(message.message_id) ?? `fs_${nowMs}_${randomUUID().slice(0, 8)}`,
    senderId,
    senderLabel: asNonEmptyString(sender.name),
    mentioned,
    text: cleanText,
    parts: normalizeMessageParts(message.parts ?? frame.parts),
    attachments: att.envelope,
    historyAttachments: att.history,
    timestampMs: nowMs,
    feishuMeta,
    rawFrame: frame,
  });
}
