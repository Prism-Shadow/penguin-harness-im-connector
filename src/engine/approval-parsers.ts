/**
 * Pure Approval Interaction Callback Parsers & Natural-Language Approval Intent Detectors.
 *
 * Extracted from `approvals.ts` to keep approval request creation & side-effect execution
 * cleanly separated from platform frame callback parsing.
 */
import { randomUUID } from "node:crypto";
import type { WorldChatKind } from "../shared/vocabulary.js";
import {
  asNonEmptyString,
  asRecord,
  asStringId,
  buildPlatformSubScopeKey,
  extractBotId,
  firstString,
  isRecord,
  omitUndefined,
  type WorldIngestRequest,
} from "./runtime-bridge.js";

export interface ParsedApprovalInteraction {
  interactionId: string;
  approvalId: string;
  decision: "approved" | "rejected";
  viewVersion?: number;
  resolvedBy: string;
  note?: string;
  scopeKey?: string;
  senderId?: string;
  botId?: string;
  chatKind?: WorldChatKind;
  chatId?: string;
  threadId?: string;
  cardMessageId?: string;
  callbackQueryId?: string;
  isNativeButton?: boolean;
}

const APPROVAL_CALLBACK_RE = /^(?:world_appr:)?(approve|reject|confirm):([A-Za-z0-9_-]+)(?::v(\d+))?$/i;

function parseDecisionValue(raw: unknown): "approved" | "rejected" | null {
  if (raw === "approve" || raw === "approved" || raw === "confirm") return "approved";
  if (raw === "reject" || raw === "rejected" || raw === "deny") return "rejected";
  return null;
}

function parseFiniteInt(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isFinite(raw) ? Math.floor(raw) : undefined;
}

function extractDiscordActor(d: Record<string, unknown>): Record<string, unknown> {
  if (isRecord(d.member) && isRecord(d.member.user)) return d.member.user;
  return asRecord(d.user);
}

function parseDirectApprovalInteraction(req: WorldIngestRequest): ParsedApprovalInteraction | null {
  const { frame } = req;
  const approvalId = asNonEmptyString(frame.approvalId);
  const decision = parseDecisionValue(frame.decision ?? frame.action);
  if (!approvalId || !decision) return null;

  const senderId = firstString(frame.senderId, frame.operatorId);
  const resolvedBy = firstString(frame.senderLabel, frame.sender, senderId) ?? "platform_user";
  return omitUndefined<ParsedApprovalInteraction>({
    interactionId: firstString(frame.interactionId, req.interactionId) ?? `int_${randomUUID().slice(0, 12)}`,
    approvalId,
    decision,
    viewVersion: parseFiniteInt(frame.viewVersion),
    resolvedBy,
    note: asNonEmptyString(frame.note),
    scopeKey: req.scopeKey || undefined,
    senderId,
    botId: req.botId || undefined,
  });
}

function parseTelegramApprovalCallback(
  req: WorldIngestRequest,
  cq: Record<string, unknown>,
): ParsedApprovalInteraction | null {
  const cbMatch = APPROVAL_CALLBACK_RE.exec(asNonEmptyString(cq.data) ?? "");
  if (!cbMatch) return null;
  const decision = parseDecisionValue(cbMatch[1]!.toLowerCase());
  const approvalId = cbMatch[2]!;
  if (!approvalId || !decision) return null;

  const from = asRecord(cq.from);
  const msg = asRecord(cq.message);
  const chat = asRecord(msg.chat);
  const senderId = asStringId(from.id);
  const chatKind: WorldChatKind = chat.type === "private" ? "private" : "group";
  const chatId = asStringId(chat.id);
  const threadId = asStringId(msg.message_thread_id);
  const callbackQueryId = asStringId(cq.id);
  const botId = extractBotId(req);

  return omitUndefined<ParsedApprovalInteraction>({
    interactionId: callbackQueryId ?? asNonEmptyString(req.interactionId) ?? `tg_cb_${randomUUID().slice(0, 10)}`,
    approvalId,
    decision,
    viewVersion: cbMatch[3] ? Number(cbMatch[3]) : undefined,
    resolvedBy: firstString(from.first_name, from.username, senderId) ?? "telegram_user",
    scopeKey: req.scopeKey ?? buildPlatformSubScopeKey("telegram", botId, chatKind, chatId, threadId),
    senderId,
    botId,
    chatKind,
    chatId,
    threadId,
    cardMessageId: asStringId(msg.message_id),
    callbackQueryId,
    isNativeButton: true,
  });
}

function parseDiscordApprovalCallback(req: WorldIngestRequest): ParsedApprovalInteraction | null {
  const { frame } = req;
  const d = isRecord(frame.d) ? frame.d : frame;
  const data = asRecord(d.data);
  const customId = asNonEmptyString(data.custom_id) ?? "";
  const cidMatch = APPROVAL_CALLBACK_RE.exec(customId);

  const approvalId = asNonEmptyString(data.approvalId) ?? cidMatch?.[2];
  const decision = parseDecisionValue(data.decision) ?? (cidMatch ? parseDecisionValue(cidMatch[1]!.toLowerCase()) : null);
  if (!approvalId || !decision) return null;

  const viewVersion = parseFiniteInt(data.viewVersion) ?? (cidMatch?.[3] ? Number(cidMatch[3]) : undefined);
  const actor = extractDiscordActor(d);
  const senderId = asStringId(actor.id);
  const chatKind: WorldChatKind = d.guild_id != null ? "group" : "private";
  const chatId = asStringId(d.channel_id);
  const threadId = asStringId(d.thread_id);
  const msg = asRecord(d.message);
  const botId = extractBotId(req);

  return omitUndefined<ParsedApprovalInteraction>({
    interactionId: firstString(d.id, req.interactionId) ?? `dc_int_${randomUUID().slice(0, 10)}`,
    approvalId,
    decision,
    viewVersion,
    resolvedBy: firstString(actor.username, senderId) ?? "discord_user",
    scopeKey: req.scopeKey ?? buildPlatformSubScopeKey("discord", botId, chatKind, chatId, threadId),
    senderId,
    botId,
    chatKind,
    chatId,
    threadId,
    cardMessageId: asStringId(msg.id),
    isNativeButton: /^world_appr:/i.test(customId),
  });
}

function parseFeishuApprovalCard(req: WorldIngestRequest): ParsedApprovalInteraction | null {
  const { frame } = req;
  const header = asRecord(frame.header);
  const event = isRecord(frame.event) ? frame.event : frame;
  const value = isRecord(event.action) && isRecord(event.action.value) ? event.action.value : null;
  if (!value || (header.event_type !== "card.action.trigger" && !value.approvalId)) return null;

  const approvalId = asNonEmptyString(value.approvalId);
  const decision = parseDecisionValue(value.decision ?? value.action);
  if (!approvalId || !decision) return null;

  const operator = asRecord(event.operator);
  return omitUndefined<ParsedApprovalInteraction>({
    interactionId:
      firstString(header.event_id, event.token, req.interactionId) ?? `fs_int_${randomUUID().slice(0, 10)}`,
    approvalId,
    decision,
    viewVersion: parseFiniteInt(value.viewVersion),
    resolvedBy: firstString(operator.open_id, operator.user_id) ?? "feishu_user",
    scopeKey: req.scopeKey || undefined,
  });
}

/** Parses approval resolution callbacks from direct interaction frames, Telegram, Discord, or Feishu cards. */
export function extractApprovalInteraction(req: WorldIngestRequest): ParsedApprovalInteraction | null {
  const { frame, platform } = req;
  if (frame.type === "interaction.created") return parseDirectApprovalInteraction(req);
  if (platform === "telegram" && isRecord(frame.callback_query)) {
    return parseTelegramApprovalCallback(req, frame.callback_query);
  }
  if (platform === "discord" && asNonEmptyString(frame.t) === "INTERACTION_CREATE") {
    return parseDiscordApprovalCallback(req);
  }
  if (platform === "feishu") return parseFeishuApprovalCard(req);
  return null;
}

/** Detects natural-language approval intents (`group_reopen`, `cross_group_share`, `file_send`). */
export function detectApprovalIntent(
  text: string,
  chatKind: WorldChatKind,
  isNewCommand: boolean,
  authorizedReopen: boolean,
): "group_reopen" | "cross_group_share" | "file_send" | null {
  if (isNewCommand && chatKind === "group" && !authorizedReopen) return "group_reopen";
  if (/申请共享|跨群共享|请让.*共享会话|一起共享会话|同步到.*群/.test(text)) return "cross_group_share";
  if (/申请发送文件|发送文件到|请把.*发到本群|把.*文件.*发到|发送附件/.test(text)) return "file_send";
  if (
    chatKind === "group" &&
    /请求重开授权|申请重开|重开会话|我们重新开个对话|重新开个对话|重新开一个会话|开启新会话/.test(text)
  ) {
    return "group_reopen";
  }
  return null;
}
