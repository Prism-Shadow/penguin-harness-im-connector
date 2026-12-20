/**
 * Telegram Bot API authentic inbound message normalizer.
 */
import { randomUUID } from "node:crypto";
import type { WorldChatKind, WorldQuotedMessage } from "../../shared/vocabulary.js";
import {
  asNonEmptyString,
  asRecord,
  asStringId,
  firstString,
  isRecord,
  normalizeAttachments,
  normalizeMessageParts,
  normalizeQuotedMessage,
  omitUndefined,
  UNAVAILABLE_SENTINEL,
  type KnownBotSelfIdentity,
  type NormalizedFrame,
  type WorldIngestRequest,
} from "./shared.js";

function matchTelegramEntityMention(
  entity: unknown,
  rawText: string,
  selfUser: string | undefined,
): { matched: boolean; strippedText?: string } {
  if (!isRecord(entity)) return { matched: false };
  const eType = asNonEmptyString(entity.type);
  const offset = typeof entity.offset === "number" ? entity.offset : -1;
  const length = typeof entity.length === "number" ? entity.length : 0;
  if (offset < 0 || length <= 0 || offset + length > rawText.length) return { matched: false };

  const span = rawText.slice(offset, offset + length);
  const isMentionMatch =
    (eType === "mention" && (!selfUser || span.toLowerCase() === selfUser)) ||
    eType === "text_mention" ||
    (eType === "bot_command" && span.includes("@"));
  if (!isMentionMatch) return { matched: false };

  if (offset === 0 && eType === "mention") {
    return { matched: true, strippedText: rawText.slice(length).trim() };
  }
  if (offset === 0 && eType === "bot_command" && span.includes("@")) {
    return { matched: true, strippedText: `${span.slice(0, span.indexOf("@"))}${rawText.slice(length)}`.trim() };
  }
  return { matched: true };
}

function extractTelegramMentions(
  msg: Record<string, unknown>,
  rawText: string,
  replyMsg: Record<string, unknown> | null,
  knownBotSelf?: KnownBotSelfIdentity,
): { mentioned: boolean; cleanText: string } {
  const entities = Array.isArray(msg.entities)
    ? msg.entities
    : Array.isArray(msg.caption_entities)
      ? msg.caption_entities
      : [];
  const selfUser = knownBotSelf?.selfUsername
    ? `@${knownBotSelf.selfUsername.toLowerCase()}`
    : undefined;

  let mentioned = false;
  let cleanText = rawText.trim();
  for (const entity of entities) {
    const res = matchTelegramEntityMention(entity, rawText, selfUser);
    if (!res.matched) continue;
    mentioned = true;
    if (res.strippedText !== undefined) cleanText = res.strippedText;
  }
  if (selfUser) {
    const selfUserRe = new RegExp(
      `${selfUser.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=\\s|$|[，。！？,.!?])`,
      "gi",
    );
    if (selfUserRe.test(rawText)) {
      mentioned = true;
      cleanText = cleanText.replace(selfUserRe, " ").replace(/\s{2,}/g, " ").trim();
    }
  }
  if (replyMsg && !replyMsg.forum_topic_created) {
    const replyFrom = asRecord(replyMsg.from);
    if (
      replyFrom.is_bot === true ||
      (knownBotSelf?.selfId && String(replyFrom.id) === knownBotSelf.selfId)
    ) {
      mentioned = true;
    }
  }
  return { mentioned, cleanText };
}

function extractTelegramAttachments(msg: Record<string, unknown>): unknown[] {
  const extra: unknown[] = Array.isArray(msg.attachments) ? [...msg.attachments] : [];
  if (isRecord(msg.voice)) {
    extra.push({
      kind: "voice",
      content: msg.voice.transcript_text ?? msg.voice.text,
      transcript: msg.voice.transcript_text || msg.voice.text ? "platform_asr" : "unavailable",
    });
  }
  if (isRecord(msg.document)) {
    extra.push({
      kind: "file",
      name: msg.document.file_name,
      content: msg.document.content ?? UNAVAILABLE_SENTINEL,
    });
  }
  if (Array.isArray(msg.photo) && msg.photo.length > 0) {
    extra.push({ kind: "image", content: "telegram_photo" });
  }
  return extra;
}

function extractTelegramQuoted(
  req: WorldIngestRequest,
  frame: Record<string, unknown>,
  replyMsg: Record<string, unknown> | null,
): WorldQuotedMessage | undefined {
  const explicit = normalizeQuotedMessage(req.quotedMessage ?? frame.quotedMessage);
  if (explicit) return explicit;
  if (!replyMsg) return undefined;
  const rText =
    typeof replyMsg.text === "string" && replyMsg.text.trim() !== ""
      ? replyMsg.text.trim()
      : typeof replyMsg.caption === "string" && replyMsg.caption.trim() !== ""
        ? replyMsg.caption.trim()
        : "";
  if (replyMsg.forum_topic_created && !rText) return undefined;
  const rHasMedia = Boolean(
    (Array.isArray(replyMsg.photo) && replyMsg.photo.length > 0) ||
      isRecord(replyMsg.document) ||
      isRecord(replyMsg.voice) ||
      isRecord(replyMsg.audio),
  );
  const textVal = rText || (rHasMedia ? "[附件]" : "");
  if (!textVal) return undefined;
  const rFrom = isRecord(replyMsg.from) ? replyMsg.from : null;
  const rName = asNonEmptyString(rFrom?.first_name) ?? asNonEmptyString(rFrom?.username);
  const rId =
    replyMsg.message_id !== undefined && replyMsg.message_id !== null
      ? String(replyMsg.message_id)
      : undefined;
  return normalizeQuotedMessage({ id: rId, senderName: rName, text: textVal });
}

function resolveTelegramTopicName(
  msg: Record<string, unknown>,
  replyMsg: Record<string, unknown> | null,
): string | undefined {
  return firstString(
    msg._world_topic_name,
    asRecord(msg.forum_topic_edited).name,
    asRecord(msg.forum_topic_created).name,
    replyMsg ? asRecord(replyMsg.forum_topic_edited).name : undefined,
    replyMsg ? asRecord(replyMsg.forum_topic_created).name : undefined,
  );
}

/** Normalizes Telegram Bot API message updates into canonical `NormalizedFrame` records. */
export function normalizeTelegramFrame(
  req: WorldIngestRequest,
  nowMs: number,
  knownBotSelf?: KnownBotSelfIdentity,
): NormalizedFrame | null {
  const { frame } = req;
  const msg = isRecord(frame.message) ? frame.message : frame;
  const from = asRecord(msg.from);
  if (from.is_bot === true) return null;

  const chat = asRecord(msg.chat);
  const chatKind: WorldChatKind = (asNonEmptyString(chat.type) ?? "group") === "private" ? "private" : "group";
  const chatId = asStringId(chat.id) ?? "0";
  const threadId = asStringId(msg.message_thread_id ?? msg.messageThreadId);
  const rawText = typeof msg.text === "string" ? msg.text : typeof msg.caption === "string" ? msg.caption : "";
  const replyMsg = isRecord(msg.reply_to_message) ? msg.reply_to_message : null;
  const { mentioned, cleanText } = extractTelegramMentions(msg, rawText, replyMsg, knownBotSelf);
  const resolvedTopicName = resolveTelegramTopicName(msg, replyMsg);
  const att = normalizeAttachments(extractTelegramAttachments(msg));

  return omitUndefined<NormalizedFrame>({
    platform: "telegram",
    botId: req.botId?.trim() || "default",
    chatKind,
    chatId,
    threadId,
    chatLabel:
      asNonEmptyString(chat.title) ??
      (chatKind === "private" ? "Telegram 私聊" : `Telegram 群 ${chatId}`),
    topicLabel: threadId ? (resolvedTopicName ?? `话题 #${threadId}`) : undefined,
    eventId: asStringId(msg.message_id) ?? `tg_${nowMs}_${randomUUID().slice(0, 8)}`,
    senderId: asStringId(from.id) ?? "tg_user",
    senderLabel: firstString(from.first_name, from.username),
    mentioned,
    text: cleanText,
    quotedMessage: extractTelegramQuoted(req, frame, replyMsg),
    parts: normalizeMessageParts(msg.parts ?? frame.parts),
    attachments: att.envelope,
    historyAttachments: att.history,
    timestampMs: nowMs,
    rawFrame: frame,
  });
}
