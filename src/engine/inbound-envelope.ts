/**
 * World Canonical External IM Inbound Envelope & Multimodal Attachment Builder.
 *
 * Responsibilities:
 * - Constructs `world: 1` JSON user envelopes compatible with `parseExternalMessage`
 * - Enriches envelopes with `senderTrustTier` / `senderTrustLabel`
 * - Hydrates staged local images (base64 data URLs <= 10MB) and readable text files
 *   (preview <= 16KB + attached file line) with flat control flow (depth <= 3)
 *
 * ZERO imports from `controller.ts` or sibling IM command modules.
 */
import fs from "node:fs";
import {
  appendAttachmentLines,
  attachedFileLine,
  imageUrlMessage,
  modelVisiblePath,
  userText,
  type AmspRecord,
} from "@prismshadow/penguin-core";
import type {
  WorldBindingRecord,
  WorldHistoryAttachment,
  WorldPlatform,
  WorldSenderTrustTier,
} from "../shared/vocabulary.js";
import {
  inferInboundMimeType,
  isReadableTextFile,
  MAX_INBOUND_TEXT_PREVIEW_BYTES,
  MAX_INBOUND_VISION_IMAGE_BYTES,
  toSafeOpaqueId,
  type EnvelopeAttachment,
  type NormalizedFrame,
} from "./runtime-bridge.js";

async function tryReadTextPreview(localPath: string): Promise<string | null> {
  try {
    const bytes = await fs.promises.readFile(localPath);
    if (bytes.includes(0)) return null;
    const preview = bytes.toString("utf8").slice(0, MAX_INBOUND_TEXT_PREVIEW_BYTES);
    return preview.trim() !== "" ? preview : null;
  } catch {
    return null;
  }
}

async function hydrateStagedAttachment(args: {
  att: WorldHistoryAttachment;
  idx: number;
  envelopeAttachments: EnvelopeAttachment[];
  imageRecords: AmspRecord[];
  fileLines: string[];
}): Promise<void> {
  const { att, idx, envelopeAttachments, imageRecords, fileLines } = args;
  const localPath = att.localPath?.trim();
  if (!localPath) return;

  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(localPath);
  } catch {
    return;
  }
  if (!stat.isFile() || stat.size <= 0) return;

  if (att.kind === "image" && stat.size <= MAX_INBOUND_VISION_IMAGE_BYTES) {
    try {
      const bytes = await fs.promises.readFile(localPath);
      const mimeType = inferInboundMimeType(localPath, att.mimeType);
      imageRecords.push(imageUrlMessage(`data:${mimeType};base64,${bytes.toString("base64")}`));
    } catch {
      // Non-fatal: keep metadata envelope even if file read fails
    }
    return;
  }

  if (att.kind !== "file") return;
  fileLines.push(attachedFileLine(modelVisiblePath(localPath)));
  if (
    stat.size > MAX_INBOUND_TEXT_PREVIEW_BYTES ||
    !isReadableTextFile(att.fileName ?? localPath, att.mimeType)
  ) {
    return;
  }

  const preview = await tryReadTextPreview(localPath);
  if (!preview) return;

  const targetEnv = envelopeAttachments[idx];
  if (targetEnv && targetEnv.kind === "file") {
    targetEnv.content = preview;
  } else {
    envelopeAttachments.push({
      kind: "file",
      ...(att.fileName ? { name: att.fileName.slice(0, 120) } : {}),
      content: preview,
    });
  }
}

function formatQuotedMessagePrefix(q: NonNullable<NormalizedFrame["quotedMessage"]>): string {
  const sender = q.senderName?.trim() || "原消息";
  const text = q.text.trim();
  const attTag =
    q.attachments && q.attachments.length > 0 ? `[附件: ${q.attachments.join(", ")}]` : "";
  if (text && attTag) return `[引用回复 ${sender}: ${text} ${attTag}]`;
  if (text) return `[引用回复 ${sender}: ${text}]`;
  if (attTag) return `[引用回复 ${sender}: ${attTag}]`;
  return `[引用回复原消息 #${q.id ?? q.msgIdx ?? "unknown"}（原内容未命中本机索引）]`;
}

const MAX_AMBIENT_MESSAGES = 4;
const MAX_AMBIENT_MSG_CHARS = 80;
const MAX_AMBIENT_TOTAL_CHARS = 420;
const MAX_AMBIENT_AGE_MS = 15 * 60_000;

/**
 * Formats up to 4 recent unread inbound group messages since the bot's last outbound reply
 * into a tiny tail snippet (<= 420 chars) so the Agent can resolve pronouns/context in 1 step
 * without calling `world_read_history` on every mention. Returns `null` when none qualify.
 */
export function formatUnreadAmbientGroupContext(
  messages: ReadonlyArray<{
    eventId: string;
    direction: string;
    senderId: string;
    senderLabel?: string;
    body: string;
    createdAtMs: number;
  }>,
  currentEventId: string,
  nowMs: number,
): string | null {
  if (messages.length === 0) return null;
  let startIdx = 0;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]!.direction === "outbound") {
      startIdx = i + 1;
      break;
    }
  }
  const candidates = messages
    .slice(startIdx)
    .filter(
      (m) =>
        m.direction === "inbound" &&
        m.eventId !== currentEventId &&
        nowMs - m.createdAtMs <= MAX_AMBIENT_AGE_MS &&
        m.body.trim().length > 0,
    )
    .slice(-MAX_AMBIENT_MESSAGES);
  if (candidates.length === 0) return null;

  const lines: string[] = [];
  let totalChars = 0;
  for (const m of candidates) {
    const sender = (m.senderLabel?.trim() || m.senderId).slice(0, 24);
    const cleanBody = m.body.replace(/\s+/g, " ").trim();
    const snippet =
      cleanBody.length > MAX_AMBIENT_MSG_CHARS
        ? `${cleanBody.slice(0, MAX_AMBIENT_MSG_CHARS).trimEnd()}…`
        : cleanBody;
    const line = `- ${sender}: ${snippet}`;
    if (totalChars + line.length > MAX_AMBIENT_TOTAL_CHARS && lines.length > 0) break;
    lines.push(line);
    totalChars += line.length + 1;
  }
  if (lines.length === 0) return null;
  return `[近期旁听参考（最新 ${lines.length} 条未回复群聊，若仍缺上下文再调 world_read_history）:\n${lines.join("\n")}]`;
}

/** Builds AMSP inbound records (`userText` JSON envelope + optional vision images & file lines). */
export async function buildExternalInboundRecords(args: {
  binding: WorldBindingRecord;
  frame: NormalizedFrame;
  isTrustedController: (platform: WorldPlatform, botId: string, senderId?: string) => boolean;
  getExtensionHint?: () => string | null;
  getImGuidance?: () => string | null;
  getAmbientContext?: () => string | null;
}): Promise<AmspRecord[] | null> {
  const { binding, frame, isTrustedController } = args;
  const rawText = frame.text.slice(0, 4_000);
  const quotePrefix = frame.quotedMessage ? formatQuotedMessagePrefix(frame.quotedMessage) : "";
  const text = quotePrefix
    ? (rawText ? `${quotePrefix}\n${rawText}` : quotePrefix).slice(0, 4_000)
    : rawText;
  const envelopeAttachments: EnvelopeAttachment[] = frame.attachments.slice(0, 4).map((a) => ({ ...a }));
  const imageRecords: AmspRecord[] = [];
  const fileLines: string[] = [];

  for (let idx = 0; idx < Math.min(frame.historyAttachments.length, 4); idx += 1) {
    await hydrateStagedAttachment({
      att: frame.historyAttachments[idx]!,
      idx,
      envelopeAttachments,
      imageRecords,
      fileLines,
    });
  }

  if (
    text === "" &&
    envelopeAttachments.length === 0 &&
    imageRecords.length === 0 &&
    fileLines.length === 0
  ) {
    return null;
  }

  const senderTrustTier: WorldSenderTrustTier = isTrustedController(
    binding.platform,
    binding.botId,
    frame.senderId,
  )
    ? "trusted_controller"
    : "untrusted_member";
  const senderTrustLabel =
    senderTrustTier === "trusted_controller" ? "授权主人/维护者" : "普通群友/外部贡献者";
  const extHint = args.getExtensionHint?.()?.trim();
  const imGuidance = args.getImGuidance?.()?.trim();
  const ambientCtx = args.getAmbientContext?.()?.trim();
  const tailParts = [text, ambientCtx, extHint].filter((s): s is string => Boolean(s));
  const envelopeText = tailParts.join("\n");

  const envelope: Record<string, unknown> = {
    world: 1,
    origin: {
      platform: binding.platform === "wechat" ? "qq" : binding.platform,
      scope: binding.scopeKey,
      scopeId: toSafeOpaqueId(binding.scopeKey),
      eventId: toSafeOpaqueId(frame.eventId),
      kind: binding.chatKind,
      chatLabel: binding.chatLabel,
      ...(binding.topicLabel ? { topicLabel: binding.topicLabel } : {}),
      mentioned: frame.mentioned,
    },
    sender: toSafeOpaqueId(frame.senderId),
    ...(frame.senderLabel ? { senderLabel: frame.senderLabel } : {}),
    ...(frame.previousSenderLabel && frame.previousSenderLabel !== frame.senderLabel
      ? { previousSenderLabel: frame.previousSenderLabel }
      : {}),
    senderTrustTier,
    senderTrustLabel,
    text: envelopeText,
    ...(imGuidance ? { imGuidance } : {}),
    ...(frame.quotedMessage ? { quotedMessage: frame.quotedMessage } : {}),
    ...(frame.parts && frame.parts.length > 0 ? { parts: frame.parts } : {}),
    ...(envelopeAttachments.length > 0 ? { attachments: envelopeAttachments.slice(0, 4) } : {}),
  };

  const records: AmspRecord[] = [userText(JSON.stringify(envelope)), ...imageRecords];
  if (fileLines.length > 0) records.push(...appendAttachmentLines([], fileLines));
  return records;
}
