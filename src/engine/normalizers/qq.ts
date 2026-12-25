/**
 * QQ Bot authentic inbound frame normalizer.
 */
import { randomUUID } from "node:crypto";
import type { WorldChatKind, WorldQuotedMessage } from "../../shared/vocabulary.js";
import {
  asNonEmptyString,
  firstString,
  firstTrimmedId,
  isRecord,
  normalizeAttachments,
  normalizeMessageParts,
  normalizeQuotedMessage,
  type KnownBotSelfIdentity,
  type NormalizedFrame,
  type WorldIngestRequest,
} from "./shared.js";

function parseQqMessageSceneExt(d: Record<string, unknown>): {
  msgIdx?: string;
  refMsgIdx?: string;
} {
  const scene = isRecord(d.message_scene) ? d.message_scene : null;
  const ext = scene && Array.isArray(scene.ext) ? scene.ext : [];
  let msgIdx: string | undefined;
  let refMsgIdx: string | undefined;
  for (const entry of ext) {
    if (typeof entry !== "string") continue;
    const eq = entry.indexOf("=");
    if (eq <= 0) continue;
    const key = entry.slice(0, eq).trim();
    const val = entry.slice(eq + 1).trim();
    if (!val) continue;
    if (key === "msg_idx" && !msgIdx) msgIdx = val;
    if (key === "ref_msg_idx" && !refMsgIdx) refMsgIdx = val;
  }
  msgIdx = msgIdx ?? asNonEmptyString(scene?.msg_idx) ?? asNonEmptyString(d.msg_idx);
  refMsgIdx = refMsgIdx ?? asNonEmptyString(scene?.ref_msg_idx);
  return {
    ...(msgIdx ? { msgIdx } : {}),
    ...(refMsgIdx ? { refMsgIdx } : {}),
  };
}

function extractQqQuotedMessage(
  req: WorldIngestRequest,
  frame: Record<string, unknown>,
  d: Record<string, unknown>,
  refMsgIdx?: string,
): WorldQuotedMessage | undefined {
  const explicit = normalizeQuotedMessage(req.quotedMessage ?? frame.quotedMessage);
  if (explicit) return explicit;

  const msgRef = isRecord(d.message_reference) ? d.message_reference : null;
  const refMsg = isRecord(d.referenced_message) ? d.referenced_message : null;
  const resolvedRefMsgIdx = refMsgIdx ?? parseQqMessageSceneExt(d).refMsgIdx;

  const refId =
    firstTrimmedId(msgRef?.message_id, msgRef?.id, refMsg?.id) ?? resolvedRefMsgIdx;
  const refAuthor = refMsg && isRecord(refMsg.author) ? refMsg.author : null;
  const senderName = refAuthor
    ? firstString(refAuthor.username, refAuthor.nick, refAuthor.nickname, refAuthor.global_name)
    : undefined;
  const rawRefText =
    typeof refMsg?.content === "string" ? sanitizeQqProtocolTags(refMsg.content).trim() : "";
  const refAttNames = Array.isArray(refMsg?.attachments)
    ? refMsg.attachments
        .filter(isRecord)
        .map((att) => firstString(att.filename, att.name))
        .filter((name): name is string => Boolean(name))
    : [];

  return normalizeQuotedMessage({
    id: refId,
    msgIdx: resolvedRefMsgIdx,
    senderName,
    text: rawRefText,
    ...(refAttNames.length > 0 ? { attachments: refAttNames } : {}),
  });
}

const QQ_FACE_TAG_RE = /<faceType=\d+[^>]*>/gi;
const QQ_FACE_EXT_RE = /\bext="([^"]*)"/i;

/** Decodes raw QQ `<faceType=...,faceId=...,ext="base64">` protocol tags into readable `[表情]` labels. */
export function sanitizeQqProtocolTags(raw: string): string {
  if (!raw || !/<faceType=/i.test(raw)) return raw;
  return raw.replace(QQ_FACE_TAG_RE, (tag) => {
    const extMatch = QQ_FACE_EXT_RE.exec(tag);
    if (extMatch?.[1]) {
      try {
        const decoded = Buffer.from(extMatch[1], "base64").toString("utf8");
        const parsed = JSON.parse(decoded) as { text?: unknown };
        const label =
          typeof parsed?.text === "string"
            ? parsed.text.replace(/[\r\n\]]+/g, " ").trim().replace(/^\/+/, "").trim()
            : "";
        if (label) return `[${label.slice(0, 24)}]`;
      } catch {
        // Fallback to generic emoji tag below
      }
    }
    return "[表情]";
  });
}

const QQ_LEADING_MENTION_RE = /^<@(!?)([^>\s]+)>\s*/;
const QQ_MEMBER_OPENID_HEX_RE = /^[0-9a-f]{32}$/i;

/**
 * Strips ONLY a leading mention that refers to the bot itself, preserving any
 * leading `<@MEMBER_OPENID>` mention of another group member (in QQ group
 * `GROUP_AT_MESSAGE_CREATE`, Tencent's server already removes the bot's own `@`
 * before delivering `d.content`, so the first `<@...>` is often another member).
 */
function stripLeadingQqBotMention(
  text: string,
  selfMentionObj: Record<string, unknown> | undefined,
  knownBotSelf: KnownBotSelfIdentity | undefined,
  fallbackBotId: string,
  qqMentions: readonly unknown[],
): string {
  const match = QQ_LEADING_MENTION_RE.exec(text);
  if (!match) return text;
  const hasBang = match[1] === "!";
  const mentionId = match[2] ?? "";
  const lowerId = mentionId.toLowerCase();

  const selfIds = new Set<string>();
  for (const cand of [
    typeof selfMentionObj?.id === "string" ? selfMentionObj.id : undefined,
    knownBotSelf?.selfId,
    fallbackBotId !== "default" ? fallbackBotId : undefined,
  ]) {
    if (cand && cand.trim()) selfIds.add(cand.trim().toLowerCase());
  }
  if (selfIds.has(lowerId)) {
    return text.slice(match[0].length);
  }

  const otherIds = new Set<string>();
  for (const m of qqMentions) {
    if (!isRecord(m) || m.is_you === true) continue;
    const id = typeof m.id === "string" ? m.id.trim().toLowerCase() : "";
    if (id && !selfIds.has(id)) otherIds.add(id);
  }
  if (otherIds.has(lowerId) || QQ_MEMBER_OPENID_HEX_RE.test(mentionId)) {
    return text;
  }
  // Legacy Guild / synthetic `<@!BOT_SELF>` fallback when no explicit selfMentionObj is present.
  return !selfMentionObj && hasBang ? text.slice(match[0].length) : text;
}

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
    cleanText = stripLeadingQqBotMention(
      cleanText,
      selfMentionObj,
      knownBotSelf,
      fallbackBotId,
      qqMentions,
    );
  }
  cleanText = sanitizeQqProtocolTags(cleanText).trim();
  const att = normalizeAttachments(d.attachments);
  const parts = normalizeMessageParts(d.parts ?? frame.parts);
  const { msgIdx, refMsgIdx } = parseQqMessageSceneExt(d);
  const quotedMessage = extractQqQuotedMessage(req, frame, d, refMsgIdx);
  const metadata =
    msgIdx || (req.metadata && Object.keys(req.metadata).length > 0)
      ? { ...(req.metadata ?? {}), ...(msgIdx ? { msgIdx } : {}) }
      : undefined;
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
    ...(quotedMessage ? { quotedMessage } : {}),
    ...(metadata ? { metadata } : {}),
    ...(parts ? { parts } : {}),
    attachments: att.envelope,
    historyAttachments: att.history,
    timestampMs: nowMs,
    rawFrame: frame,
  };
}
