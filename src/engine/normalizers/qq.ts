/**
 * QQ Bot authentic inbound frame normalizer.
 */
import { randomUUID } from "node:crypto";
import type { WorldChatKind } from "../../shared/vocabulary.js";
import {
  asNonEmptyString,
  isRecord,
  normalizeAttachments,
  normalizeMessageParts,
  stripLeadingMention,
  type KnownBotSelfIdentity,
  type NormalizedFrame,
  type WorldIngestRequest,
} from "./shared.js";

/** Normalizes QQ C2C and Group gateway frames into canonical `NormalizedFrame` records. */
export function normalizeQqFrame(
  req: WorldIngestRequest,
  nowMs: number,
  knownBotSelf?: KnownBotSelfIdentity,
): NormalizedFrame {
  const { frame } = req;
  const fallbackBotId = req.botId?.trim() || "default";
  const t = asNonEmptyString(frame.t) ?? "GROUP_AT_MESSAGE_CREATE";
  const d = isRecord(frame.d) ? frame.d : frame;
  const author = isRecord(d.author) ? d.author : {};
  const isPrivate = t === "C2C_MESSAGE_CREATE";
  const chatKind: WorldChatKind = isPrivate ? "private" : "group";
  const senderId =
    asNonEmptyString(author.member_openid) ??
    asNonEmptyString(author.user_openid) ??
    asNonEmptyString(author.id) ??
    "qq_user";
  const chatId = isPrivate
    ? (asNonEmptyString(author.user_openid) ?? senderId)
    : (asNonEmptyString(d.group_openid) ?? asNonEmptyString(d.group_id) ?? "qq_group");
  const eventId = asNonEmptyString(d.id) ?? `qq_${nowMs}_${randomUUID().slice(0, 8)}`;
  const rawContent = typeof d.content === "string" ? d.content : "";
  const qqMentions = Array.isArray(d.mentions) ? d.mentions : [];
  const selfMentionObj = qqMentions.find(
    (m) =>
      isRecord(m) &&
      (m.is_you === true ||
        (knownBotSelf?.selfId && String(m.id ?? "").trim() === knownBotSelf.selfId)),
  ) as Record<string, unknown> | undefined;
  const mentioned =
    t === "GROUP_AT_MESSAGE_CREATE"
      ? true
      : t === "GROUP_MESSAGE_CREATE"
        ? d.mentioned === true || Boolean(selfMentionObj)
        : false;
  let cleanText = rawContent.trim();
  if (mentioned) {
    if (selfMentionObj && typeof selfMentionObj.id === "string" && selfMentionObj.id.trim() !== "") {
      const escapedId = selfMentionObj.id.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      cleanText = stripLeadingMention(cleanText, new RegExp(`^<@!?${escapedId}>\\s*`));
    }
    cleanText = stripLeadingMention(cleanText, /^<@!?[^>]+>\s*/);
  }
  const att = normalizeAttachments(d.attachments);
  const parts = normalizeMessageParts(d.parts ?? frame.parts);
  return {
    platform: "qq",
    botId: fallbackBotId,
    chatKind,
    chatId,
    chatLabel:
      asNonEmptyString(d.group_name) ?? (isPrivate ? "QQ 私聊" : `QQ 群 ${chatId.slice(-6)}`),
    eventId,
    senderId,
    senderLabel: asNonEmptyString(author.username ?? author.nick ?? author.nickname),
    mentioned,
    text: cleanText,
    ...(parts ? { parts } : {}),
    attachments: att.envelope,
    historyAttachments: att.history,
    timestampMs: nowMs,
    rawFrame: frame,
  };
}
