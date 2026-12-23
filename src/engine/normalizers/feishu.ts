/**
 * Feishu / Lark authentic inbound event & interactive card action normalizer.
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
  normalizeQuotedMessage,
  omitUndefined,
  parseScopeKey,
  UNAVAILABLE_SENTINEL,
  type KnownBotSelfIdentity,
  type NormalizedFrame,
  type WorldIngestRequest,
} from "./shared.js";

function hasAttachmentKey(list: unknown[], key: string): boolean {
  return list.some(
    (item) =>
      isRecord(item) && (item.content === key || item.mediaId === key || item.image_key === key),
  );
}

function extractPostNode(node: unknown, extraAttachments: unknown[]): string {
  if (!isRecord(node)) return "";
  if (typeof node.text === "string") return node.text;
  if (node.tag === "at" && typeof node.user_name === "string") return `@${node.user_name}`;
  if (node.tag === "img" && typeof node.image_key === "string" && !hasAttachmentKey(extraAttachments, node.image_key)) {
    extraAttachments.push({ kind: "image", content: node.image_key });
  }
  return "";
}

function extractPostContent(
  parsed: Record<string, unknown>,
  extraAttachments: unknown[],
): string {
  const localized = isRecord(parsed.zh_cn)
    ? parsed.zh_cn
    : isRecord(parsed.en_us)
      ? parsed.en_us
      : parsed;
  const title = asNonEmptyString(localized.title);
  const rows = Array.isArray(localized.content) ? localized.content : [];
  const lines: string[] = [];
  if (title) lines.push(title);

  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    const line = row.map((node) => extractPostNode(node, extraAttachments)).join("").trim();
    if (line) lines.push(line);
  }
  return lines.join("\n");
}

function parseFeishuMessageContent(
  rawContent: string,
  messageType: string,
  existingAttachments: unknown,
  mergeForwardText?: string,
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
  if (messageType === "post") {
    return { text: extractPostContent(parsedContent, extraAttachments), extraAttachments };
  }
  if (messageType === "merge_forward") {
    return { text: mergeForwardText ?? "[合并转发消息]", extraAttachments };
  }
  if (messageType === "audio") {
    if (!extraAttachments.some((item) => isRecord(item) && item.kind === "voice")) {
      extraAttachments.push({
        kind: "voice",
        content: parsedContent.asr_text ?? parsedContent.text,
        transcript: parsedContent.asr_text || parsedContent.text ? "platform_asr" : "unavailable",
      });
    }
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

function isMentionTargetingBot(
  mention: { openId?: string; key?: string; name?: string },
  knownBotSelf?: KnownBotSelfIdentity,
): boolean {
  if (!mention.key) return false;
  const botOpenId = knownBotSelf?.selfOpenId;
  const botName = knownBotSelf?.selfUsername?.trim().toLowerCase();
  if (botOpenId) {
    if (mention.openId) return mention.openId === botOpenId;
    return !botName || !mention.name || mention.name.trim().toLowerCase() === botName;
  }
  if (botName && mention.name) {
    return mention.name.trim().toLowerCase() === botName;
  }
  return true;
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
  const detailed = rawMentions.filter(isRecord).map((m) => ({
    openId: isRecord(m.id) ? asNonEmptyString(m.id.open_id) : asNonEmptyString(m.openId),
    key: asNonEmptyString(m.key),
    name: asNonEmptyString(m.name),
  }));
  const myMentions = detailed.filter((m) => isMentionTargetingBot(m, knownBotSelf));
  const mentioned = myMentions.some((m) => m.key && text.includes(m.key));
  let cleanText = text.trim();
  for (const m of myMentions) {
    if (m.key && cleanText.includes(m.key)) {
      cleanText = cleanText.split(m.key).join(" ").replace(/\s{2,}/g, " ").trim();
    }
  }
  const mentions = detailed.map((m) => omitUndefined({ openId: m.openId, key: m.key }));
  return { mentions, mentioned, cleanText };
}

function normalizeFeishuCardAction(
  req: WorldIngestRequest,
  header: Record<string, unknown>,
  event: Record<string, unknown>,
  nowMs: number,
): NormalizedFrame {
  const fallbackBotId = req.botId?.trim() || "default";
  const appId = asNonEmptyString(header.app_id) ?? fallbackBotId;
  const context = asRecord(event.context);
  const operator = asRecord(event.operator);
  const action = asRecord(event.action);
  const value = asRecord(action.value);

  const resolvedScopeKey = firstString(req.scopeKey, value.scopeKey);
  const parsedScope = resolvedScopeKey
    ? parseScopeKey(resolvedScopeKey, "feishu", req.botId?.trim() || appId)
    : null;
  const chatKind: WorldChatKind =
    value.chatKind === "private"
      ? "private"
      : value.chatKind === "group"
        ? "group"
        : (parsedScope?.chatKind ?? "group");
  const chatId =
    firstString(context.open_chat_id, event.open_chat_id, value.chatId, parsedScope?.chatId) ?? "fs_chat";
  const threadId = firstString(value.threadId, parsedScope?.threadId);
  const openMessageId = firstString(context.open_message_id, event.open_message_id, value.messageId);
  const senderId = firstString(operator.open_id, operator.user_id, event.open_id) ?? "fs_user";
  const chatLabel =
    firstString(req.chatLabel, value.chatName, event.chat_name) ??
    (chatKind === "private" ? "飞书私聊" : `飞书群 ${chatId.slice(-6)}`);
  const callbackData = firstString(value.callbackData, value.data);
  const text = firstString(callbackData, value.optionId, value.decision, action.tag) ?? "";

  return omitUndefined<NormalizedFrame>({
    platform: "feishu",
    botId: req.botId?.trim() || appId,
    chatKind,
    chatId,
    threadId,
    chatLabel,
    eventId:
      firstString(header.event_id, event.token, req.interactionId, openMessageId) ??
      `fs_card_${nowMs}_${randomUUID().slice(0, 8)}`,
    senderId,
    senderLabel: firstString(operator.name, operator.open_id, operator.user_id),
    mentioned: true,
    text,
    attachments: [],
    historyAttachments: [],
    timestampMs: nowMs,
    metadata: omitUndefined({
      eventType: "card.action.trigger",
      openMessageId,
      scopeKey: resolvedScopeKey,
      callbackData,
      cardActionValue: value,
    }),
    rawFrame: req.frame,
  });
}

/** Normalizes Feishu v2 message and `card.action.trigger` events into canonical `NormalizedFrame` records. */
export function normalizeFeishuFrame(
  req: WorldIngestRequest,
  nowMs: number,
  knownBotSelf?: KnownBotSelfIdentity,
): NormalizedFrame | null {
  const { frame } = req;
  const fallbackBotId = req.botId?.trim() || "default";
  const header = asRecord(frame.header);
  const event = isRecord(frame.event) ? frame.event : frame;

  const eventType = firstString(header.event_type, frame.event_type);
  if (eventType === "card.action.trigger" && !isRecord(event.message)) {
    return normalizeFeishuCardAction(req, header, event, nowMs);
  }

  const sender = asRecord(event.sender);
  if ((asNonEmptyString(sender.sender_type) ?? "user") !== "user") return null;

  const senderIdObj = asRecord(sender.sender_id);
  const senderId = firstString(senderIdObj.open_id, senderIdObj.user_id, senderIdObj.union_id) ?? "fs_user";
  const message = asRecord(event.message);
  const chatKind: WorldChatKind = (asNonEmptyString(message.chat_type) ?? "group") === "p2p" ? "private" : "group";
  const chatId = asNonEmptyString(message.chat_id) ?? "fs_chat";
  const rootId = asNonEmptyString(message.root_id);
  const threadId =
    chatKind === "group" ? (asNonEmptyString(message.thread_id) ?? rootId) : undefined;
  const appId = asNonEmptyString(header.app_id) ?? fallbackBotId;
  const tenantKey = asNonEmptyString(header.tenant_key) ?? "tenant_default";
  const messageType = asNonEmptyString(message.message_type) ?? "text";
  const rawContent = typeof message.content === "string" ? message.content : JSON.stringify({ text: "" });

  const mergeForwardText = asNonEmptyString(message._world_merge_forward_text);
  const { text, extraAttachments } = parseFeishuMessageContent(
    rawContent,
    messageType,
    message.attachments,
    mergeForwardText,
  );
  const { mentions, mentioned, cleanText } = resolveFeishuMentions(message, text, knownBotSelf);
  const att = normalizeAttachments(extraAttachments);
  const quotedMessage = normalizeQuotedMessage(
    req.quotedMessage ?? message._world_quoted_message ?? frame.quotedMessage,
  );
  const explicitTopicLabel = asNonEmptyString(message._world_topic_label);
  const feishuMeta = omitUndefined({
    appId,
    tenantKey,
    messageType,
    rawContent,
    rootId,
    parentId: asNonEmptyString(message.parent_id),
    mentions,
  });

  const resolvedChatLabel =
    firstString(req.chatLabel, message.chat_name, event.chat_name, frame.chat_name, frame.chatLabel) ??
    (chatKind === "private" ? "飞书私聊" : `飞书群 ${chatId.slice(-6)}`);

  return omitUndefined<NormalizedFrame>({
    platform: "feishu",
    botId: req.botId?.trim() || appId,
    chatKind,
    chatId,
    threadId,
    chatLabel: resolvedChatLabel,
    topicLabel: threadId ? (explicitTopicLabel ?? `话题 ${threadId.slice(-6)}`) : explicitTopicLabel,
    eventId: asNonEmptyString(message.message_id) ?? `fs_${nowMs}_${randomUUID().slice(0, 8)}`,
    senderId,
    senderLabel: asNonEmptyString(sender.name),
    mentioned,
    text: cleanText,
    quotedMessage,
    parts: normalizeMessageParts(message.parts ?? frame.parts),
    attachments: att.envelope,
    historyAttachments: att.history,
    timestampMs: nowMs,
    feishuMeta,
    rawFrame: frame,
  });
}
