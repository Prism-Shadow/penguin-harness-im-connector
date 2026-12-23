/**
 * L2 Platform-Agnostic Button Interaction Normalizer (C35).
 *
 * Extracts a canonical `WorldNormalizedButtonFrame` from raw platform button
 * callback frames (Telegram `callback_query`, Discord `INTERACTION_CREATE`,
 * Feishu `card.action.trigger`, direct `interaction.created`, or pre-normalized
 * `_worldButton`). Prefix-agnostic so L2 stays decoupled from L4 routing policies.
 *
 * Strict L2 DAG: imports ONLY `../shared/*` and `./types.js`.
 */
import type { WorldChatKind, WorldPlatform } from "../shared/vocabulary.js";
import { isRecord } from "./types.js";

export interface WorldNormalizedButtonFrame {
  interactionId?: string;
  callbackData: string;
  platform: WorldPlatform;
  botId: string;
  scopeKey?: string;
  chatId?: string;
  chatKind?: WorldChatKind;
  threadId?: string;
  senderId?: string;
  senderLabel?: string;
  targetMessageId?: string;
  callbackQueryId?: string;
  interactionToken?: string;
  applicationId?: string;
  timestampMs?: number;
}

export interface NormalizeButtonFrameArgs {
  platform: WorldPlatform;
  botId: string;
  frame: Record<string, unknown>;
  scopeKey?: string;
  interactionId?: string;
  nowMs?: number;
}

const VALID_PLATFORMS = new Set<string>(["qq", "feishu", "telegram", "discord", "wechat", "github"]);
const asRec = (v: unknown): Record<string, unknown> => (isRecord(v) ? v : {});
const asStr = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined);
const asId = (v: unknown): string | undefined => (v !== undefined && v !== null && String(v) !== "" ? String(v) : undefined);
const asChatKind = (v: unknown): WorldChatKind | undefined => (v === "private" || v === "group" ? v : undefined);
const asPlatform = (v: unknown): WorldPlatform | undefined =>
  typeof v === "string" && VALID_PLATFORMS.has(v) ? (v as WorldPlatform) : undefined;
const finiteTs = (v: unknown, fb?: number): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : fb;

function firstStr(...vals: unknown[]): string | undefined {
  for (const v of vals) {
    const s = asStr(v);
    if (s !== undefined) return s;
  }
  return undefined;
}

function omitUndefined<T extends object>(obj: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = v;
  return out as T;
}

function parseScopeHint(scopeKey?: string): { chatKind?: WorldChatKind; chatId?: string; threadId?: string } | null {
  if (!scopeKey) return null;
  const p = scopeKey.split("/");
  const chatKind: WorldChatKind | undefined =
    p[2] === "private" || p[2] === "dm" ? "private" : p[2] === "group" ? "group" : undefined;
  const threadId = (p[4] === "topic" || p[4] === "thread") && p[5] ? p[5] : undefined;
  return { chatKind, chatId: p[3] || undefined, threadId };
}

function buildScopeKey(
  platform: WorldPlatform,
  botId: string,
  chatKind: WorldChatKind,
  chatId?: string,
  threadId?: string,
): string | undefined {
  if (!chatId) return undefined;
  const sub = platform === "discord" ? "thread" : "topic";
  return threadId
    ? `${platform}/${botId}/${chatKind}/${chatId}/${sub}/${threadId}`
    : `${platform}/${botId}/${chatKind}/${chatId}`;
}

function parsePreNormalizedButton(
  wb: Record<string, unknown>,
  args: NormalizeButtonFrameArgs,
): WorldNormalizedButtonFrame | null {
  const callbackData = asStr(wb.callbackData);
  if (!callbackData) return null;
  const platform = asPlatform(wb.platform) ?? args.platform;
  const botId = asStr(wb.botId) ?? args.botId;
  const rawScope = firstStr(wb.scopeKey, args.scopeKey);
  const hint = parseScopeHint(rawScope);
  const chatKind = asChatKind(wb.chatKind) ?? hint?.chatKind;
  const chatId = firstStr(asId(wb.chatId), hint?.chatId);
  const threadId = firstStr(asId(wb.threadId), hint?.threadId);
  return omitUndefined<WorldNormalizedButtonFrame>({
    interactionId: firstStr(asId(wb.interactionId), args.interactionId),
    callbackData, platform, botId, chatId, chatKind, threadId,
    scopeKey: rawScope ?? (chatKind ? buildScopeKey(platform, botId, chatKind, chatId, threadId) : undefined),
    senderId: asId(wb.senderId), senderLabel: asStr(wb.senderLabel),
    targetMessageId: asId(wb.targetMessageId), callbackQueryId: asId(wb.callbackQueryId),
    interactionToken: asStr(wb.interactionToken), applicationId: asId(wb.applicationId),
    timestampMs: finiteTs(wb.timestampMs, args.nowMs),
  });
}

function parseDirectButton(args: NormalizeButtonFrameArgs): WorldNormalizedButtonFrame | null {
  const { frame, platform, botId } = args;
  const act = isRecord(frame.action) ? frame.action : null;
  const callbackData = firstStr(
    frame.callbackData, frame.actionValue, frame.buttonId, frame.custom_id, frame.data,
    typeof frame.action === "string" ? frame.action : undefined,
    act ? firstStr(act.callbackData, act.value) : undefined,
  );
  if (!callbackData) return null;
  const rawScope = firstStr(args.scopeKey, frame.scopeKey);
  const hint = parseScopeHint(rawScope);
  const chatKind: WorldChatKind = asChatKind(frame.chatKind) ?? hint?.chatKind ?? "group";
  const chatId = firstStr(asId(frame.chatId), hint?.chatId) ?? "direct";
  const threadId = firstStr(asId(frame.threadId), hint?.threadId);
  const senderId = firstStr(asId(frame.senderId), asId(frame.operatorId));
  return omitUndefined<WorldNormalizedButtonFrame>({
    interactionId: firstStr(frame.interactionId, args.interactionId),
    callbackData, platform, botId, chatId, chatKind, threadId, senderId,
    scopeKey: rawScope ?? buildScopeKey(platform, botId, chatKind, chatId, threadId),
    senderLabel: firstStr(frame.senderLabel, frame.sender, senderId),
    targetMessageId: firstStr(asId(frame.targetMessageId), asId(frame.messageId)),
    callbackQueryId: asId(frame.callbackQueryId),
    interactionToken: firstStr(asStr(frame.interactionToken), asStr(frame.token)),
    applicationId: firstStr(asId(frame.applicationId), asId(frame.application_id)),
    timestampMs: finiteTs(frame.timestampMs, args.nowMs),
  });
}

function parseTelegramButton(
  cq: Record<string, unknown>,
  args: NormalizeButtonFrameArgs,
): WorldNormalizedButtonFrame | null {
  const callbackData = asStr(cq.data);
  if (!callbackData) return null;
  const from = asRec(cq.from);
  const msg = asRec(cq.message);
  const chat = asRec(msg.chat);
  const hint = parseScopeHint(args.scopeKey);
  const senderId = asId(from.id);
  const chatKind: WorldChatKind =
    chat.type === "private" ? "private" : chat.type ? "group" : (hint?.chatKind ?? "group");
  const chatId = asId(chat.id) ?? hint?.chatId ?? "0";
  const threadId = asId(msg.message_thread_id) ?? hint?.threadId;
  const callbackQueryId = asId(cq.id);
  return omitUndefined<WorldNormalizedButtonFrame>({
    interactionId: callbackQueryId ?? asStr(args.interactionId),
    callbackData, platform: "telegram", botId: args.botId, chatId, chatKind, threadId, senderId, callbackQueryId,
    scopeKey: args.scopeKey ?? buildScopeKey("telegram", args.botId, chatKind, chatId, threadId),
    senderLabel: firstStr(from.first_name, from.username, senderId),
    targetMessageId: asId(msg.message_id), timestampMs: args.nowMs,
  });
}

function parseDiscordButton(args: NormalizeButtonFrameArgs): WorldNormalizedButtonFrame | null {
  const { frame, botId } = args;
  const d = isRecord(frame.d) ? frame.d : frame;
  if (typeof d.type === "number" && d.type !== 3) return null;
  const callbackData = asStr(asRec(d.data).custom_id);
  if (!callbackData) return null;
  const actor = isRecord(d.member) && isRecord(d.member.user) ? d.member.user : asRec(d.user);
  const hint = parseScopeHint(args.scopeKey);
  const senderId = asId(actor.id);
  const chatKind: WorldChatKind = d.guild_id != null ? "group" : (hint?.chatKind ?? "private");
  const chatId = asId(d.channel_id) ?? hint?.chatId ?? "0";
  const threadId = asId(d.thread_id) ?? hint?.threadId;
  return omitUndefined<WorldNormalizedButtonFrame>({
    interactionId: firstStr(asId(d.id), args.interactionId),
    callbackData, platform: "discord", botId, chatId, chatKind, threadId, senderId,
    scopeKey: args.scopeKey ?? buildScopeKey("discord", botId, chatKind, chatId, threadId),
    senderLabel: firstStr(actor.global_name, actor.username, senderId),
    targetMessageId: asId(asRec(d.message).id),
    interactionToken: firstStr(asStr(d.token), asStr(frame.interactionToken)),
    applicationId: firstStr(asId(d.application_id), asId(frame.applicationId)),
    timestampMs: args.nowMs,
  });
}

function parseFeishuButton(args: NormalizeButtonFrameArgs): WorldNormalizedButtonFrame | null {
  const { frame, botId } = args;
  const header = asRec(frame.header);
  const event = isRecord(frame.event) ? frame.event : frame;
  const rawVal = asRec(event.action).value;
  const valObj = isRecord(rawVal) ? rawVal : {};
  const callbackData =
    typeof rawVal === "string"
      ? asStr(rawVal)
      : firstStr(valObj.callbackData, valObj.value, valObj.data, asRec(frame.metadata).callbackData);
  if (!callbackData) return null;
  const op = asRec(event.operator);
  const ctx = asRec(event.context);
  const senderId = firstStr(op.open_id, op.user_id, event.open_id, frame.senderId);
  const rawScope = firstStr(args.scopeKey, valObj.scopeKey);
  const hint = parseScopeHint(rawScope);
  const chatKind: WorldChatKind = asChatKind(valObj.chatKind) ?? hint?.chatKind ?? "group";
  const chatId = firstStr(ctx.open_chat_id, event.open_chat_id, event.chat_id, valObj.chatId, hint?.chatId) ?? "0";
  const threadId = firstStr(valObj.threadId, hint?.threadId);
  const targetMessageId = firstStr(ctx.open_message_id, event.open_message_id, valObj.openMessageId, valObj.messageId);
  return omitUndefined<WorldNormalizedButtonFrame>({
    interactionId: firstStr(header.event_id, valObj.interactionId, event.token, args.interactionId, targetMessageId),
    callbackData, platform: "feishu", botId, chatId, chatKind, threadId, senderId, targetMessageId,
    scopeKey: rawScope ?? buildScopeKey("feishu", botId, chatKind, chatId, threadId),
    senderLabel: firstStr(op.name, op.open_id, op.user_id, senderId),
    interactionToken: asStr(event.token), timestampMs: args.nowMs,
  });
}

/** Normalizes a raw or pre-tagged platform button frame into `WorldNormalizedButtonFrame`. */
export function normalizePlatformButtonFrame(args: NormalizeButtonFrameArgs): WorldNormalizedButtonFrame | null {
  const { frame, platform } = args;
  if (isRecord(frame._worldButton)) {
    const pre = parsePreNormalizedButton(frame._worldButton, args);
    if (pre) return pre;
  }
  if (frame.type === "interaction.created") {
    const direct = parseDirectButton(args);
    if (direct) return direct;
  }
  if (platform === "telegram" && isRecord(frame.callback_query)) return parseTelegramButton(frame.callback_query, args);
  if (platform === "discord" && asStr(frame.t) === "INTERACTION_CREATE") return parseDiscordButton(args);
  if (platform === "feishu") return parseFeishuButton(args);
  return null;
}

/** Attaches `_worldButton` metadata to an L2 button frame while preserving all raw platform fields. */
export function attachNormalizedButtonMeta(
  platform: WorldPlatform,
  botId: string,
  frame: Record<string, unknown>,
  extra?: { scopeKey?: string; interactionId?: string; nowMs?: number },
): Record<string, unknown> {
  const normalized = normalizePlatformButtonFrame({
    platform, botId, frame,
    ...(extra?.scopeKey ? { scopeKey: extra.scopeKey } : {}),
    ...(extra?.interactionId ? { interactionId: extra.interactionId } : {}),
    ...(extra?.nowMs !== undefined ? { nowMs: extra.nowMs } : {}),
  });
  return normalized ? { ...frame, _worldButton: normalized } : frame;
}
