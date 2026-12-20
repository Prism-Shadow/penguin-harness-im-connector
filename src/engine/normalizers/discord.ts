/**
 * Discord Gateway authentic inbound message and interaction normalizer.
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
  stripLeadingMention,
  type KnownBotSelfIdentity,
  type NormalizedFrame,
  type WorldIngestRequest,
} from "./shared.js";

function extractDiscordQuoted(
  req: WorldIngestRequest,
  frame: Record<string, unknown>,
  d: Record<string, unknown>,
): WorldQuotedMessage | undefined {
  const explicit = normalizeQuotedMessage(req.quotedMessage ?? frame.quotedMessage);
  if (explicit) return explicit;
  const refMsg = isRecord(d.referenced_message) ? d.referenced_message : null;
  if (!refMsg) return undefined;
  const rContent = typeof refMsg.content === "string" ? refMsg.content.trim() : "";
  const rHasAtts = Array.isArray(refMsg.attachments) && refMsg.attachments.length > 0;
  const rText = rContent || (rHasAtts ? "[附件]" : "");
  if (!rText) return undefined;
  const rAuthor = isRecord(refMsg.author) ? refMsg.author : null;
  const rName = firstString(rAuthor?.global_name, rAuthor?.username);
  const rId = asStringId(refMsg.id);
  return normalizeQuotedMessage({ id: rId, senderName: rName, text: rText });
}

function resolveDiscordActor(d: Record<string, unknown>): Record<string, unknown> {
  if (isRecord(d.author)) return d.author;
  if (isRecord(d.member) && isRecord(d.member.user)) return d.member.user;
  return asRecord(d.user);
}

function extractDiscordTextAndMention(
  d: Record<string, unknown>,
  isInteraction: boolean,
  fallbackBotId: string,
  knownBotSelf?: KnownBotSelfIdentity,
): { text: string; mentioned: boolean } {
  if (isInteraction) {
    const data = asRecord(d.data);
    return {
      text: firstString(data.custom_id, data.name, d.content) ?? "",
      mentioned: true,
    };
  }
  const rawContent = typeof d.content === "string" ? d.content : "";
  const mentions = Array.isArray(d.mentions) ? d.mentions.filter(isRecord) : [];
  const selfId = knownBotSelf?.selfId || fallbackBotId;
  const explicitMentionInList = mentions.some(
    (m) => m.id !== undefined && (!selfId || String(m.id) === selfId),
  );
  const selfMentionRe = selfId
    ? new RegExp(`<@!?${selfId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}>`, "g")
    : null;
  const explicitMentionInText = selfMentionRe ? selfMentionRe.test(rawContent) : false;
  const refMsg = isRecord(d.referenced_message) ? d.referenced_message : null;
  const refAuthor = refMsg && isRecord(refMsg.author) ? refMsg.author : null;
  const replyToBot =
    refAuthor?.bot === true ||
    Boolean(selfId && refAuthor?.id !== undefined && String(refAuthor.id) === selfId);

  const mentioned = explicitMentionInList || explicitMentionInText || replyToBot;
  if (!mentioned) return { text: rawContent.trim(), mentioned: false };
  const strippedSelf = selfMentionRe
    ? rawContent.replace(selfMentionRe, " ").replace(/\s{2,}/g, " ").trim()
    : rawContent.trim();
  return { text: stripLeadingMention(strippedSelf, /^<@!?\d+>\s*/), mentioned: true };
}

function formatDiscordChannelLabel(
  d: Record<string, unknown>,
  isGroup: boolean,
  chatId: string,
): string {
  const rawChannelName = asNonEmptyString(d.channel_name);
  if (rawChannelName) {
    return isGroup && !rawChannelName.startsWith("#") ? `#${rawChannelName}` : rawChannelName;
  }
  return isGroup ? `Discord 频道 ${chatId.slice(-6)}` : "Discord 私聊";
}

/** Normalizes Discord `MESSAGE_CREATE` and `INTERACTION_CREATE` payloads into canonical `NormalizedFrame` records. */
export function normalizeDiscordFrame(
  req: WorldIngestRequest,
  nowMs: number,
  knownBotSelf?: KnownBotSelfIdentity,
): NormalizedFrame | null {
  const { frame } = req;
  const fallbackBotId = req.botId?.trim() || "default";
  const t = asNonEmptyString(frame.t) ?? "MESSAGE_CREATE";
  const d = isRecord(frame.d) ? frame.d : frame;
  const actor = resolveDiscordActor(d);
  if (actor.bot === true || actor.system === true) return null;

  const isGroup = d.guild_id !== undefined && d.guild_id !== null;
  const chatKind: WorldChatKind = isGroup ? "group" : "private";
  const chatId = asStringId(d.channel_id) ?? "dc_channel";
  const threadId = asStringId(d.thread_id ?? d.threadId);
  const { text, mentioned } = extractDiscordTextAndMention(
    d,
    t === "INTERACTION_CREATE",
    fallbackBotId,
    knownBotSelf,
  );
  const att = normalizeAttachments(d.attachments);
  const rawThreadName = asNonEmptyString(d.thread_name);

  return omitUndefined<NormalizedFrame>({
    platform: "discord",
    botId: fallbackBotId,
    chatKind,
    chatId,
    threadId,
    chatLabel: formatDiscordChannelLabel(d, isGroup, chatId),
    topicLabel: threadId ? (rawThreadName ?? `子区 ${threadId.slice(-6)}`) : undefined,
    eventId: asStringId(d.id) ?? `dc_${nowMs}_${randomUUID().slice(0, 8)}`,
    senderId: asStringId(actor.id) ?? "dc_user",
    senderLabel: firstString(actor.username, actor.global_name),
    mentioned,
    text,
    quotedMessage: extractDiscordQuoted(req, frame, d),
    parts: normalizeMessageParts(d.parts ?? frame.parts),
    attachments: att.envelope,
    historyAttachments: att.history,
    timestampMs: nowMs,
    rawFrame: frame,
  });
}
