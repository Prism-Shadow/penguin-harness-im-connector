/**
 * WeChat iLink authentic inbound message normalizer.
 */
import { randomUUID } from "node:crypto";
import type { WorldChatKind } from "../../shared/vocabulary.js";
import {
  asNonEmptyString,
  normalizeAttachments,
  normalizeMessageParts,
  type NormalizedFrame,
  type WorldIngestRequest,
} from "./shared.js";

/** Normalizes WeChat private and group frames into canonical `NormalizedFrame` records. */
export function normalizeWechatFrame(
  req: WorldIngestRequest,
  nowMs: number,
): NormalizedFrame {
  const { frame } = req;
  const fallbackBotId = req.botId?.trim() || "default";
  const chatKind: WorldChatKind = frame.chatKind === "group" ? "group" : "private";
  const chatId = asNonEmptyString(frame.chatId ?? frame.from) ?? "wx_chat";
  const senderId = asNonEmptyString(frame.senderId ?? frame.from) ?? chatId;
  const eventId =
    asNonEmptyString(frame.id ?? frame.messageId) ?? `wx_${nowMs}_${randomUUID().slice(0, 8)}`;
  const text = (asNonEmptyString(frame.text ?? frame.content) ?? "").trim();
  const att = normalizeAttachments(frame.attachments);
  const parts = normalizeMessageParts(frame.parts);
  return {
    platform: "wechat",
    botId: fallbackBotId,
    chatKind,
    chatId,
    chatLabel:
      asNonEmptyString(frame.chatLabel) ?? (chatKind === "private" ? "微信私聊" : "微信群聊"),
    eventId,
    senderId,
    senderLabel: asNonEmptyString(frame.senderLabel),
    mentioned: frame.mentioned === true || chatKind === "private",
    text,
    ...(parts ? { parts } : {}),
    attachments: att.envelope,
    historyAttachments: att.history,
    timestampMs: nowMs,
    rawFrame: frame,
  };
}
