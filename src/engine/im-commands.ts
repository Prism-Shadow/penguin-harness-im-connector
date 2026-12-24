/**
 * World IM Control Command Parsers, `ImCommandsPort` & Session Relay.
 *
 * Responsibilities:
 * - Unified control command detection (`isUnifiedControlCommand`)
 * - Stop callback (`wstop:`) and Discord Slash Command (`INTERACTION_CREATE` type=2) parsers
 * - Cross-scope session relay (`relaySession`)
 * - Re-exports `buildExternalInboundRecords` from `./inbound-envelope.js`
 *
 * ZERO imports from `controller.ts`, `turn-dispatcher.ts`, or `im-slash-cmds.ts`.
 */
import { randomUUID } from "node:crypto";
import type { MessagingHistory, WorldState } from "../storage/index.js";
import type { BuildScopeCapabilityMatrixInput } from "../capabilities/index.js";
import type { WorldTransportSupervisor } from "../transports/index.js";
import type {
  WorldActivityEntry,
  WorldApprovalEffect,
  WorldApprovalRecord,
  WorldBindingRecord,
  WorldChatKind,
  WorldOutboxReceipt,
  WorldPlatform,
  WorldRelaySessionResult,
  WorldScopeCapabilityItem,
  WorldSessionTriggerOrigin,
  WorldWorkerRunRecord,
} from "../shared/vocabulary.js";
import {
  asNonEmptyString,
  asRecord,
  asStringId,
  buildPlatformSubScopeKey,
  extractBotId,
  firstString,
  isRecord,
  isWorldPlatform,
  omitUndefined,
  parseScopeKey,
  PLATFORM_LABELS,
  prioritizeExactPassThroughBindings,
  sanitizeSlug,
  WorldControllerError,
  type ActiveSessionTurn,
  type ActivityRecordInput,
  type DeliverOutboundArgs,
  type ObservedNativeUsage,
  type ParsedScopeKey,
  type ScopePlatformPermissionState,
  type WorldIngestRequest,
  type WorldTaskRunnerPort,
} from "./runtime-bridge.js";
import { buildExternalInboundRecords } from "./inbound-envelope.js";

export { buildExternalInboundRecords };

// ---- Parsed Command Types ----

export interface ParsedStopCallback {
  interactionId: string;
  rawSessionToken: string;
  senderId?: string;
  senderLabel?: string;
  botId: string;
  chatKind?: WorldChatKind;
  chatId?: string;
  threadId?: string;
  scopeKey?: string;
  callbackQueryId?: string;
  messageId?: string;
}

export interface ParsedDiscordSlashCommand {
  interactionId: string;
  interactionToken?: string;
  applicationId?: string;
  commandName: string;
  options: Record<string, unknown>;
  senderId: string;
  senderLabel?: string;
  botId: string;
  chatKind: WorldChatKind;
  chatId: string;
  threadId?: string;
  guildId?: string;
  scopeKey: string;
  chatLabel: string;
  topicLabel?: string;
}

// ---- Narrow Port ----

export interface ImCommandsPort {
  worldState: WorldState;
  messagingHistory: MessagingHistory;
  runner: WorldTaskRunnerPort;
  transportSupervisor: WorldTransportSupervisor;
  activeTurnsBySession: Map<string, ActiveSessionTurn>;
  activeTriggerBySession: Map<string, WorldSessionTriggerOrigin>;
  stopCallbackSessionAliases: Map<string, string>;
  lastObservedUsageBySession: Map<string, ObservedNativeUsage>;
  scopePlatformPermissions: Map<string, ScopePlatformPermissionState>;
  outbox: WorldOutboxReceipt[];
  maxConcurrentWorkers: number;
  getQueuedDispatchCount: () => number;
  now: () => number;
  log: (line: string) => void;
  sync: () => void;
  recordActivity: (input: ActivityRecordInput) => WorldActivityEntry;
  bumpInbound: (nowMs: number) => void;
  bumpOutbound: (deliveredAt: string) => void;
  isTrustedController: (platform: WorldPlatform, botId: string, senderId?: string) => boolean;
  listWorkerRuns: (filter?: { scopeKey?: string; status?: string }) => WorldWorkerRunRecord[];
  buildScopeCapabilityMatrix: (
    input: BuildScopeCapabilityMatrixInput,
  ) => WorldScopeCapabilityItem[];
  deliverOutbound: (args: DeliverOutboundArgs) => Promise<WorldOutboxReceipt>;
  createRotatedSession: (
    anchor: WorldBindingRecord,
    title: string,
    previousSessionId?: string,
  ) => Promise<{ sessionId: string }>;
  requestCrossGroupShare: (
    sourceScopeKey: string,
    opts?: { targetScopeKey?: string; requestedBy?: string },
  ) => { approval: WorldApprovalRecord };
  resolveApprovalGuarded: (
    id: string,
    input: {
      decision: "approved" | "rejected";
      resolvedBy: string;
      note?: string;
      viewVersion?: number;
      interactionId?: string;
    },
  ) => Promise<
    | { status: "not_found" }
    | { status: "duplicate"; approval: WorldApprovalRecord; effect?: WorldApprovalEffect }
    | { status: "stale_view"; approval: WorldApprovalRecord; currentViewVersion: number; reason: string }
    | { status: "already_resolved"; approval: WorldApprovalRecord; reason: string }
    | { status: "accepted"; approval: WorldApprovalRecord; effect: WorldApprovalEffect }
  >;
  formatHelpMessage?: (scopeKey: string) => string;
}

// ---- Command & Callback Parsers ----

export function isUnifiedControlCommand(trimmedText: string): boolean {
  return /^\/(stop|sessions|status|relay|help|new|reset)(?:@[A-Za-z0-9_.-]+)?(?:\s|$)/i.test(trimmedText);
}

function extractStopToken(raw: string | undefined): string | null {
  if (!raw || !raw.startsWith("wstop:")) return null;
  const token = raw.slice("wstop:".length).trim();
  return token || null;
}

function parseDirectStopCallback(
  req: WorldIngestRequest,
  botId: string,
): ParsedStopCallback | null {
  const { frame } = req;
  const rawSessionToken = extractStopToken(firstString(frame.callbackData, frame.custom_id, frame.data));
  if (!rawSessionToken) return null;

  const chatKind: WorldChatKind | undefined =
    frame.chatKind === "private" || frame.chatKind === "group" ? frame.chatKind : undefined;
  return omitUndefined<ParsedStopCallback>({
    interactionId: firstString(req.interactionId, frame.interactionId) ?? `stop_cb_${randomUUID().slice(0, 10)}`,
    rawSessionToken,
    senderId: asNonEmptyString(frame.senderId),
    senderLabel: firstString(frame.senderLabel, frame.resolvedBy),
    botId,
    chatKind,
    scopeKey: req.scopeKey || undefined,
  });
}

function parseTelegramStopCallback(
  req: WorldIngestRequest,
  cq: Record<string, unknown>,
  botId: string,
): ParsedStopCallback | null {
  const rawSessionToken = extractStopToken(asNonEmptyString(cq.data));
  if (!rawSessionToken) return null;

  const from = asRecord(cq.from);
  const msg = asRecord(cq.message);
  const chat = asRecord(msg.chat);
  const senderId = asStringId(from.id);
  const chatKind: WorldChatKind = chat.type === "private" ? "private" : "group";
  const chatId = asStringId(chat.id);
  const threadId = asStringId(msg.message_thread_id);
  const callbackQueryId = asStringId(cq.id);

  return omitUndefined<ParsedStopCallback>({
    interactionId: callbackQueryId ?? asNonEmptyString(req.interactionId) ?? `tg_stop_${randomUUID().slice(0, 10)}`,
    rawSessionToken,
    senderId,
    senderLabel: firstString(from.first_name, from.username, senderId),
    botId,
    chatKind,
    chatId,
    threadId,
    scopeKey: req.scopeKey ?? buildPlatformSubScopeKey("telegram", botId, chatKind, chatId, threadId),
    callbackQueryId,
    messageId: asStringId(msg.message_id),
  });
}

function parseDiscordStopCallback(
  req: WorldIngestRequest,
  botId: string,
): ParsedStopCallback | null {
  const { frame } = req;
  const d = isRecord(frame.d) ? frame.d : frame;
  const data = asRecord(d.data);
  const rawSessionToken = extractStopToken(asNonEmptyString(data.custom_id));
  if (!rawSessionToken) return null;

  const actor = isRecord(d.member) && isRecord(d.member.user) ? d.member.user : asRecord(d.user);
  const senderId = asStringId(actor.id);
  const chatKind: WorldChatKind = d.guild_id != null ? "group" : "private";
  const chatId = asStringId(d.channel_id);
  const threadId = asStringId(d.thread_id);
  const msg = asRecord(d.message);

  return omitUndefined<ParsedStopCallback>({
    interactionId: firstString(d.id, req.interactionId) ?? `dc_stop_${randomUUID().slice(0, 10)}`,
    rawSessionToken,
    senderId,
    senderLabel: firstString(actor.global_name, actor.username, senderId),
    botId,
    chatKind,
    chatId,
    threadId,
    scopeKey: req.scopeKey ?? buildPlatformSubScopeKey("discord", botId, chatKind, chatId, threadId),
    messageId: asStringId(msg.id),
  });
}

function parseFeishuStopCallback(
  req: WorldIngestRequest,
  botId: string,
): ParsedStopCallback | null {
  const { frame } = req;
  const header = asRecord(frame.header);
  const event = isRecord(frame.event) ? frame.event : frame;
  const action = asRecord(event.action);
  const value = asRecord(action.value);
  const metadata = asRecord(frame.metadata);
  const rawSessionToken = extractStopToken(
    firstString(value.callbackData, value.data, metadata.callbackData),
  );
  if (!rawSessionToken) return null;

  const operator = asRecord(event.operator);
  const context = asRecord(event.context);
  const senderId = firstString(operator.open_id, operator.user_id, event.open_id, frame.senderId);
  const rawScopeKey = firstString(req.scopeKey, value.scopeKey);
  const parsedScope = rawScopeKey ? parseScopeKey(rawScopeKey, "feishu", botId) : null;
  const chatKind: WorldChatKind =
    value.chatKind === "private"
      ? "private"
      : value.chatKind === "group"
        ? "group"
        : (parsedScope?.chatKind ?? "group");
  const chatId = firstString(
    context.open_chat_id,
    event.open_chat_id,
    value.chatId,
    parsedScope?.chatId,
  );
  const threadId = firstString(value.threadId, parsedScope?.threadId);
  const scopeKey =
    rawScopeKey ??
    (chatId
      ? threadId
        ? `feishu/${botId}/${chatKind}/${chatId}/topic/${threadId}`
        : `feishu/${botId}/${chatKind}/${chatId}`
      : undefined);
  const messageId = firstString(context.open_message_id, event.open_message_id, value.messageId);

  return omitUndefined<ParsedStopCallback>({
    interactionId:
      firstString(header.event_id, event.token, req.interactionId, messageId) ??
      `fs_stop_${randomUUID().slice(0, 10)}`,
    rawSessionToken,
    senderId,
    senderLabel: firstString(operator.name, senderId),
    botId,
    chatKind,
    chatId,
    threadId,
    scopeKey,
    messageId,
  });
}

/** Extracts a `wstop:` button callback from direct, Telegram callback_query, Discord interaction, or Feishu card action frames. */
export function extractStopCallback(req: WorldIngestRequest): ParsedStopCallback | null {
  const { platform, frame } = req;
  const botId = extractBotId(req);

  const direct = parseDirectStopCallback(req, botId);
  if (direct) return direct;
  if (platform === "telegram" && isRecord(frame.callback_query)) {
    return parseTelegramStopCallback(req, frame.callback_query, botId);
  }
  if (platform === "discord" && asNonEmptyString(frame.t) === "INTERACTION_CREATE") {
    return parseDiscordStopCallback(req, botId);
  }
  if (platform === "feishu") {
    return parseFeishuStopCallback(req, botId);
  }
  return null;
}

function parseDiscordSlashOptions(
  frame: Record<string, unknown>,
  data: Record<string, unknown>,
): Record<string, unknown> {
  const options: Record<string, unknown> = isRecord(frame.options) ? { ...frame.options } : {};
  if (!Array.isArray(data.options)) return options;
  for (const opt of data.options) {
    if (isRecord(opt) && typeof opt.name === "string" && !(opt.name in options)) {
      options[opt.name] = opt.value;
    }
  }
  return options;
}

function formatDiscordSlashLabels(
  d: Record<string, unknown>,
  isGroup: boolean,
  chatId: string,
  threadId?: string,
): { chatLabel: string; topicLabel?: string } {
  const rawChannelName = asNonEmptyString(d.channel_name);
  let chatLabel: string;
  if (rawChannelName) {
    chatLabel = isGroup && !rawChannelName.startsWith("#") ? `#${rawChannelName}` : rawChannelName;
  } else {
    chatLabel = isGroup ? `Discord 频道 ${chatId.slice(-6)}` : "Discord 私聊";
  }
  const topicLabel = threadId ? (asNonEmptyString(d.thread_name) ?? `子区 ${threadId.slice(-6)}`) : undefined;
  return { chatLabel, topicLabel };
}

/** Extracts a Discord application slash command (`INTERACTION_CREATE` type=2). */
export function extractDiscordSlashCommand(
  req: WorldIngestRequest,
): ParsedDiscordSlashCommand | null {
  if (req.platform !== "discord") return null;
  const { frame } = req;
  if (asNonEmptyString(frame.t) !== "INTERACTION_CREATE") return null;
  const d = isRecord(frame.d) ? frame.d : frame;
  if (d.type !== 2 && !asNonEmptyString(frame.commandName)) return null;

  const data = asRecord(d.data);
  const commandName = (firstString(frame.commandName, data.name) ?? "").toLowerCase();
  if (!commandName) return null;

  const actor = isRecord(d.member) && isRecord(d.member.user) ? d.member.user : asRecord(d.user);
  const isGroup = d.guild_id != null || frame.guildId != null;
  const chatKind: WorldChatKind = isGroup ? "group" : "private";
  const chatId = asNonEmptyString(frame.channelId) ?? asStringId(d.channel_id) ?? "dc_channel";
  const threadId = asStringId(d.thread_id ?? d.threadId);
  const botId = extractBotId(req);
  const { chatLabel, topicLabel } = formatDiscordSlashLabels(d, isGroup, chatId, threadId);

  return omitUndefined<ParsedDiscordSlashCommand>({
    interactionId: firstString(d.id, req.interactionId) ?? `dc_cmd_${randomUUID().slice(0, 10)}`,
    interactionToken: firstString(frame.interactionToken, d.token),
    applicationId: firstString(frame.applicationId, d.application_id),
    commandName,
    options: parseDiscordSlashOptions(frame, data),
    senderId: asNonEmptyString(frame.senderId) ?? asStringId(actor.id) ?? "dc_user",
    senderLabel: firstString(actor.global_name, actor.username),
    botId,
    chatKind,
    chatId,
    threadId,
    guildId: asNonEmptyString(frame.guildId) ?? asStringId(d.guild_id),
    scopeKey: req.scopeKey?.trim() || buildPlatformSubScopeKey("discord", botId, chatKind, chatId, threadId)!,
    chatLabel,
    topicLabel,
  });
}

// ---- Session Relay ----

function validateRelayScopeKey(sk: string, label: string): ParsedScopeKey {
  if (!sk) throw new WorldControllerError(400, "invalid_scope_key", `${label}不能为空。`);
  const parts = sk.split("/").filter(Boolean);
  const prefix = parts[0];
  if (!isWorldPlatform(prefix) || parts.length < 3) {
    throw new WorldControllerError(
      400,
      "invalid_scope_key",
      `${label}格式无效（${sk}），必须以有效平台前缀开头（如 telegram/bot/private/123）。`,
    );
  }
  return parseScopeKey(sk, prefix);
}

/** Relays a live session binding seamlessly from `fromScopeKey` to `toScopeKey` and notifies both ends. */
export async function relaySession(
  port: Pick<ImCommandsPort, "worldState" | "scopePlatformPermissions" | "sync" | "deliverOutbound" | "recordActivity">,
  args: { fromScopeKey: string; toScopeKey: string; force?: boolean; actor?: string },
): Promise<WorldRelaySessionResult> {
  const fromScopeKey = args.fromScopeKey.trim();
  const toScopeKey = args.toScopeKey.trim();
  const parsedFrom = validateRelayScopeKey(fromScopeKey, "源空间 scopeKey");
  const parsedTo = validateRelayScopeKey(toScopeKey, "目标空间 scopeKey");
  if (fromScopeKey === toScopeKey) {
    throw new WorldControllerError(400, "same_scope_key", "源空间与目标空间完全相同，无需进行会话接力迁移。");
  }

  const allBindings = port.worldState.listBindings();
  const sourceBindings = allBindings.filter((b) => b.enabled && b.scopeKey === fromScopeKey);
  if (sourceBindings.length === 0) {
    throw new WorldControllerError(
      404,
      "source_binding_not_found",
      `源空间「${fromScopeKey}」未找到已启用的会话绑定，无法发起接力迁移。`,
    );
  }

  const primarySource = prioritizeExactPassThroughBindings(port.worldState, sourceBindings)[0]!;
  const sessionId = primarySource.sessionId;
  const targetBindings = allBindings.filter((b) => b.enabled && b.scopeKey === toScopeKey);
  const conflictingTargets = targetBindings.filter((b) => b.sessionId !== sessionId);
  if (conflictingTargets.length > 0 && !args.force) {
    throw new WorldControllerError(
      409,
      "target_scope_occupied",
      `目标空间「${toScopeKey}」已绑定到其他会话（${conflictingTargets[0]!.sessionId}）。如需强制接管，请指定 force: true。`,
    );
  }

  const removedBindingNames: string[] = [];
  for (const b of [...(args.force ? conflictingTargets : []), ...sourceBindings]) {
    port.worldState.deleteBinding(b.name);
    removedBindingNames.push(b.name);
  }

  const existingTargetMeta = targetBindings[0] ?? allBindings.find((b) => b.scopeKey === toScopeKey);
  const discoveredTarget = port.worldState.listDiscoveredScopes().find((d) => d.scopeKey === toScopeKey);
  const toChatLabel =
    existingTargetMeta?.chatLabel ??
    discoveredTarget?.chatLabel ??
    (parsedTo.platform === "github"
      ? parsedTo.chatId
      : parsedTo.chatKind === "private"
        ? `${PLATFORM_LABELS[parsedTo.platform]} 私聊`
        : `${PLATFORM_LABELS[parsedTo.platform]} 群聊 ${parsedTo.chatId}`);
  const toTopicLabel = existingTargetMeta?.topicLabel ?? discoveredTarget?.topicLabel ?? parsedTo.threadId;

  const createdBindingName =
    targetBindings.find((b) => b.sessionId === sessionId)?.name ??
    sanitizeSlug(`relay-${parsedTo.platform}-${parsedTo.botId}-${parsedTo.chatId}-${sessionId.slice(-6)}`);

  const createdBinding = port.worldState.upsertBinding({
    name: createdBindingName,
    scopeKey: toScopeKey,
    sessionId,
    botId: parsedTo.botId,
    platform: parsedTo.platform,
    chatKind: existingTargetMeta?.chatKind ?? discoveredTarget?.chatKind ?? parsedTo.chatKind,
    chatLabel: toChatLabel,
    ...(toTopicLabel ? { topicLabel: toTopicLabel } : {}),
    on: primarySource.on,
    observe: primarySource.observe,
    back: primarySource.back,
    emit: primarySource.emit,
    split: primarySource.split,
    markdown: primarySource.markdown,
    retainHistory: primarySource.retainHistory,
    ...(primarySource.allowProactiveTool !== undefined ? { allowProactiveTool: primarySource.allowProactiveTool } : {}),
    ...(primarySource.syncDesktopOutput !== undefined ? { syncDesktopOutput: primarySource.syncDesktopOutput } : {}),
    ...(primarySource.inboundFilter ? { inboundFilter: primarySource.inboundFilter } : {}),
    ...(primarySource.outboundFilter ? { outboundFilter: primarySource.outboundFilter } : {}),
    enabled: true,
  });
  port.worldState.deleteDiscoveredScope(toScopeKey);
  port.sync();

  const fromLabel = primarySource.chatLabel || fromScopeKey;
  const toLabel = createdBinding.chatLabel || toScopeKey;
  const notifiedScopes: Array<{ scopeKey: string; delivered: boolean; reason?: string }> = [];

  const notifyOne = async (
    targetScope: string,
    bindingForSend: WorldBindingRecord,
    parsedScope: ParsedScopeKey,
    text: string,
  ) => {
    if (port.scopePlatformPermissions.get(targetScope)?.proactiveSend === false) {
      notifiedScopes.push({ scopeKey: targetScope, delivered: false, reason: "平台侧未开通主动发消息权限" });
      return;
    }
    try {
      const receipt = await port.deliverOutbound({
        binding: bindingForSend,
        chatId: parsedScope.chatId,
        ...(parsedScope.threadId ? { threadId: parsedScope.threadId } : {}),
        text,
        markdown: bindingForSend.markdown,
        activitySummary: `已向 ${PLATFORM_LABELS[bindingForSend.platform]}「${bindingForSend.chatLabel}」发送会话接力通知`,
      });
      notifiedScopes.push(
        receipt.transportDelivered === false
          ? { scopeKey: targetScope, delivered: false, reason: receipt.transportError ?? "transport_send_failed" }
          : { scopeKey: targetScope, delivered: true },
      );
    } catch (err) {
      notifiedScopes.push({
        scopeKey: targetScope,
        delivered: false,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  };

  await notifyOne(fromScopeKey, primarySource, parsedFrom, `📋 本会话已接力迁移至「${toLabel}」，后续对话将在目标空间继续。`);
  await notifyOne(toScopeKey, createdBinding, parsedTo, `📋 已接力来自「${fromLabel}」的会话上下文（原聊天历史保留在源空间，AI 记忆已无缝衔接）。`);

  const summary = `已将会话 ${sessionId} 从「${fromLabel}」（${fromScopeKey}）接力迁移至「${toLabel}」（${toScopeKey}）。`;
  port.recordActivity({
    kind: "isolation",
    status: "ok",
    platform: createdBinding.platform,
    scopeKey: toScopeKey,
    chatLabel: toLabel,
    sessionId,
    summary: `${summary}${args.actor ? `（操作人：${args.actor}）` : ""}`,
  });

  return { ok: true, fromScopeKey, toScopeKey, sessionId, removedBindingNames, createdBindingName, notifiedScopes, summary };
}
