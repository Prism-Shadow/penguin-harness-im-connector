/**
 * World IM Fast-Path Control & Slash Command Handlers.
 *
 * Responsibilities:
 * - Stop button callback fast-path (`handleStopCallbackFrame`)
 * - Private trusted-owner text approval command (`/confirm`, `/approve`, `/reject`)
 * - Unified IM text control commands (`/stop`, `/status`, `/sessions`, `/relay`)
 * - Discord Slash Commands (`/status`, `/stop`, `/sessions`, `/relay`, `/new`, `/share`)
 *
 * Strict DAG: imports `./im-commands.js`, `./turn-queue.js`, and `./runtime-bridge.js`.
 */
import { randomUUID } from "node:crypto";
import type {
  WorldApprovalRecord,
  WorldBindingRecord,
  WorldChatKind,
  WorldEvent,
  WorldOutboxReceipt,
  WorldPlatform,
} from "../shared/vocabulary.js";
import type { WorldExtensionManager } from "./extension-manager.js";
import { mapReplyButtons } from "./extension-pipeline.js";
import {
  asNonEmptyString,
  MAX_OUTBOX_ENTRIES,
  PLATFORM_LABELS,
  safeActivityPreview,
  WorldControllerError,
  type NormalizedFrame,
  type WorldIngestRequest,
  type WorldIngestResult,
} from "./runtime-bridge.js";
import {
  abortScopeTurn,
  formatActiveSessionsMessage,
  formatScopeStatusMessage,
  listActiveSessionsSummary,
} from "./turn-queue.js";
import {
  relaySession,
  type ImCommandsPort,
  type ParsedDiscordSlashCommand,
  type ParsedStopCallback,
} from "./im-commands.js";

function isOriginatingTurnSender(
  port: Pick<ImCommandsPort, "activeTurnsBySession" | "activeTriggerBySession">,
  sessionId: string | undefined,
  senderId: string | undefined,
): boolean {
  if (!sessionId || !senderId) return false;
  return (
    port.activeTurnsBySession.get(sessionId)?.senderId === senderId ||
    port.activeTriggerBySession.get(sessionId)?.senderId === senderId
  );
}

/** Shared executor for `/stop`, `/sessions`, `/relay` across text commands and Discord Slash commands. */
async function executeSharedControlVerb(args: {
  port: ImCommandsPort;
  verb: "stop" | "sessions" | "relay";
  platform: WorldPlatform;
  botId: string;
  chatKind: WorldChatKind;
  scopeKey: string;
  eventId: string;
  senderId: string;
  senderLabel?: string;
  sessionId?: string;
  stopReason: string;
  sessionsReason: string;
  stopDenyMsg: string;
  sessionsDenyMsg: string;
  relayTargetScope: string;
  relayForce: boolean;
  relayUsageMsg: string;
  sendReply: (text: string, sessionIdOverride?: string) => Promise<WorldOutboxReceipt>;
}): Promise<WorldIngestResult> {
  const { port, verb, platform, botId, chatKind, scopeKey, eventId, senderId, senderLabel, sessionId, sendReply } = args;
  const isTrusted = port.isTrustedController(platform, botId, senderId);
  const base = { scopeKey, eventId };

  if (verb === "stop") {
    const isOriginating = isOriginatingTurnSender(port, sessionId, senderId);
    if (chatKind !== "private" && !isTrusted && !isOriginating) {
      const receipt = await sendReply(args.stopDenyMsg);
      return { ...base, outcome: "denied", reason: "stop_unauthorized", ...(sessionId ? { sessionId } : {}), receipts: [receipt] };
    }
    const stopRes = await abortScopeTurn(port, scopeKey, {
      ...(sessionId ? { sessionId } : {}),
      actor: senderLabel || senderId,
      reason: args.stopReason,
    });
    const receipt = await sendReply(stopRes.summary, stopRes.sessionId);
    const resolvedSessionId = stopRes.sessionId ?? sessionId;
    return {
      ...base,
      outcome: "observed",
      reason: stopRes.aborted ? "turn_aborted" : "turn_not_running",
      ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
      receipts: [receipt],
    };
  }

  if (verb === "sessions") {
    if (chatKind !== "private" && !isTrusted) {
      const receipt = await sendReply(args.sessionsDenyMsg);
      return { ...base, outcome: "denied", reason: "sessions_unauthorized", ...(sessionId ? { sessionId } : {}), receipts: [receipt] };
    }
    const summary = listActiveSessionsSummary(port, { platform, botId });
    const receipt = await sendReply(formatActiveSessionsMessage(summary));
    return { ...base, outcome: "observed", reason: args.sessionsReason, ...(sessionId ? { sessionId } : {}), receipts: [receipt] };
  }

  if (!isTrusted) {
    const receipt = await sendReply(
      "权限不足：/relay 会话接力迁移仅限获授权的可信主人执行。请先在电脑端「我的机器人与群 → 谁可以指挥机器人」中完成授权。",
    );
    return { ...base, outcome: "denied", reason: "relay_unauthorized", ...(sessionId ? { sessionId } : {}), receipts: [receipt] };
  }
  if (!args.relayTargetScope) {
    const receipt = await sendReply(args.relayUsageMsg);
    return { ...base, outcome: "observed", reason: "relay_usage_hint", ...(sessionId ? { sessionId } : {}), receipts: [receipt] };
  }
  try {
    const relayRes = await relaySession(port, {
      fromScopeKey: scopeKey,
      toScopeKey: args.relayTargetScope,
      force: args.relayForce,
      actor: senderLabel || senderId,
    });
    const receipt = await sendReply(`✅ ${relayRes.summary}`, relayRes.sessionId);
    return { ...base, outcome: "observed", reason: "session_relayed", sessionId: relayRes.sessionId, receipts: [receipt] };
  } catch (err) {
    const receipt = await sendReply(`❌ 会话接力迁移失败：${err instanceof Error ? err.message : String(err)}`);
    return {
      ...base,
      outcome: err instanceof WorldControllerError && err.statusCode === 409 ? "conflict" : "denied",
      reason: err instanceof WorldControllerError ? err.code : "relay_failed",
      ...(sessionId ? { sessionId } : {}),
      receipts: [receipt],
    };
  }
}

/** Handles `wstop:` inline button callbacks on Telegram/Discord before normal turn dispatch. */
export async function handleStopCallbackFrame(
  port: ImCommandsPort,
  req: WorldIngestRequest,
  stopCb: ParsedStopCallback,
  nowMs: number,
): Promise<WorldIngestResult> {
  const targetSessionId =
    port.stopCallbackSessionAliases.get(stopCb.rawSessionToken) ?? stopCb.rawSessionToken;
  const activeTurn = port.activeTurnsBySession.get(targetSessionId);
  const bindingForSession = port.worldState.listBindings().find((b) => b.enabled && b.sessionId === targetSessionId);
  const resolvedScope = stopCb.scopeKey ?? activeTurn?.scopeKey ?? bindingForSession?.scopeKey ?? `${req.platform}/${stopCb.botId}`;
  const callerId = stopCb.senderId?.trim();
  const isTrusted = callerId ? port.isTrustedController(req.platform, stopCb.botId, callerId) : false;
  const isOriginating = isOriginatingTurnSender(port, targetSessionId, callerId);

  const answerTelegramCb = async (toastText: string, showAlert = false) => {
    if (req.platform === "telegram" && stopCb.callbackQueryId && port.transportSupervisor.getTransport("telegram", stopCb.botId)) {
      await port.transportSupervisor
        .callAction("telegram", stopCb.botId, {
          scopeKey: resolvedScope,
          chatId: stopCb.chatId ?? "0",
          chatKind: stopCb.chatKind ?? "group",
          ...(stopCb.threadId ? { threadId: stopCb.threadId } : {}),
          action: "telegram.callback.answer",
          args: { callbackQueryId: stopCb.callbackQueryId, text: toastText, showAlert },
        })
        .catch(() => {});
    }
  };

  if (!isTrusted && stopCb.chatKind !== "private" && !isOriginating) {
    const denyMsg = "权限不足：仅获授权的可信主人或当前任务的发起人可以点击停止按钮中止回复。";
    port.recordActivity({
      kind: "action",
      status: "warning",
      platform: req.platform,
      scopeKey: resolvedScope,
      sessionId: targetSessionId,
      summary: `已拦截未授权的停止按钮点击（${stopCb.senderLabel || stopCb.senderId || "unknown"}）`,
      detail: denyMsg,
    });
    await answerTelegramCb(denyMsg, true);
    return { outcome: "denied", reason: "stop_unauthorized", scopeKey: resolvedScope, eventId: stopCb.interactionId, sessionId: targetSessionId };
  }

  const stopRes = await abortScopeTurn(port, resolvedScope, {
    sessionId: targetSessionId,
    ...(stopCb.senderLabel || stopCb.senderId ? { actor: stopCb.senderLabel || stopCb.senderId } : {}),
    reason: "button_stop",
  });
  await answerTelegramCb(stopRes.aborted ? "⏹ 已停止当前任务" : "当前无正在运行的任务", false);
  port.bumpInbound(nowMs);
  return {
    outcome: "observed",
    reason: stopRes.aborted ? "turn_aborted" : "turn_not_running",
    scopeKey: resolvedScope,
    eventId: stopCb.interactionId,
    ...(stopRes.sessionId ? { sessionId: stopRes.sessionId } : {}),
  };
}

/** Handles `/confirm`, `/approve`, and `/reject` commands from trusted private owner chats. */
export async function handleTextApprovalCommand(args: {
  host: ImCommandsPort;
  trimmedText: string;
  scopeKey: string;
  activePrimary: WorldBindingRecord;
  normalized: NormalizedFrame;
  req: WorldIngestRequest;
}): Promise<WorldIngestResult | null> {
  const { host: port, trimmedText, scopeKey, activePrimary, normalized, req } = args;
  const cmdMatch = /^\/(confirm|approve|reject)(?:\s+(apr_[A-Za-z0-9_-]+))?(?:\s+v(\d+))?(?:\s+(.*))?$/i.exec(trimmedText);
  if (!cmdMatch) return null;

  const reply = (text: string) =>
    port.deliverOutbound({
      binding: activePrimary,
      chatId: normalized.chatId,
      threadId: normalized.threadId,
      replyToMessageId: normalized.eventId,
      text,
      markdown: activePrimary.markdown,
    });

  const senderIsTrusted = port.isTrustedController(activePrimary.platform, activePrimary.botId, normalized.senderId);
  if (activePrimary.chatKind !== "private" || !senderIsTrusted) {
    const isGroup = activePrimary.chatKind !== "private";
    const denyMsg = isGroup
      ? "为防止群内越权，审批不能在群聊里直接通过 /confirm 确认。请由获授权的主人在电脑端「本机审批」弹窗点击，或私聊机器人发送 /confirm 确认。"
      : "权限不足：你当前不是获授权的可信主人，无法通过私聊确认审批。请在电脑端「本机审批」处理，或先在「我的机器人与群 → 谁可以指挥机器人」中授予可信主人权限。";
    port.recordActivity({
      kind: "approval",
      status: "warning",
      platform: activePrimary.platform,
      scopeKey,
      chatLabel: activePrimary.chatLabel,
      sessionId: activePrimary.sessionId,
      summary: isGroup
        ? `已拦截群内越权审批指令（${normalized.senderLabel || normalized.senderId}）`
        : `已拦截未授权私聊审批指令（${normalized.senderLabel || normalized.senderId}）`,
      detail: denyMsg,
    });
    const receipt = await reply(denyMsg);
    return {
      outcome: "denied",
      reason: isGroup ? "approval_group_forbidden" : "approval_untrusted_sender",
      scopeKey,
      eventId: normalized.eventId,
      receipts: [receipt],
    };
  }

  const decision: "approved" | "rejected" = cmdMatch[1]!.toLowerCase() === "reject" ? "rejected" : "approved";
  const explicitId = cmdMatch[2];
  const explicitVersion = cmdMatch[3] ? Number(cmdMatch[3]) : undefined;
  const note = cmdMatch[4]?.trim() || undefined;
  const allApprovals = port.worldState.listApprovals();
  const botPrefix = `${activePrimary.platform}/${activePrimary.botId}/`;
  const matchesScopeOrBot = (a: WorldApprovalRecord) =>
    a.sourceScopeKey === scopeKey ||
    a.targetScopeKey === scopeKey ||
    a.sourceScopeKey?.startsWith(botPrefix) ||
    a.targetScopeKey?.startsWith(botPrefix);
  const targetApproval = explicitId
    ? port.worldState.findApproval(explicitId)
    : (allApprovals.find((a) => a.status === "pending" && matchesScopeOrBot(a)) ??
      allApprovals.find((a) => a.sourceScopeKey === scopeKey || a.targetScopeKey === scopeKey || a.sourceScopeKey?.startsWith(botPrefix)) ??
      null);

  if (!targetApproval) {
    return { outcome: "conflict", conflictCode: "not_found", reason: "当前空间未找到待处理的审批请求。", scopeKey, eventId: normalized.eventId };
  }

  const guardOutcome = await port.resolveApprovalGuarded(targetApproval.id, {
    decision,
    resolvedBy: normalized.senderLabel || normalized.senderId,
    ...(note ? { note } : {}),
    ...(explicitVersion !== undefined ? { viewVersion: explicitVersion } : {}),
    interactionId: req.interactionId ?? `txt_${normalized.eventId}`,
  });

  if (guardOutcome.status === "not_found") {
    return { outcome: "conflict", conflictCode: "not_found", reason: "未找到对应的审批请求。", scopeKey, eventId: normalized.eventId };
  }
  if (guardOutcome.status === "duplicate") {
    return { outcome: "duplicate", duplicate: true, reason: "重复指令已幂等返回上次结果，未重复执行。", scopeKey, eventId: normalized.eventId, approval: guardOutcome.approval, ...(guardOutcome.effect ? { effect: guardOutcome.effect } : {}) };
  }
  if (guardOutcome.status === "stale_view" || guardOutcome.status === "already_resolved") {
    const receipt = await reply(guardOutcome.reason);
    return { outcome: "conflict", conflictCode: guardOutcome.status, reason: guardOutcome.reason, scopeKey, eventId: normalized.eventId, approval: guardOutcome.approval, receipts: [receipt] };
  }
  const receipt = await reply(`已通过文本指令完成审批：${guardOutcome.effect.summary}`);
  return { outcome: "approval_resolved", scopeKey, eventId: normalized.eventId, approval: guardOutcome.approval, effect: guardOutcome.effect, receipts: [receipt] };
}

/** Handles unified IM text control commands (`/stop`, `/status`, `/sessions`, `/relay`, `/help`). */
export async function handleUnifiedControlCommand(args: {
  host: ImCommandsPort;
  trimmedText: string;
  scopeKey: string;
  activePrimary: WorldBindingRecord;
  normalized: NormalizedFrame;
}): Promise<WorldIngestResult | null> {
  const { host: port, trimmedText, scopeKey, activePrimary, normalized } = args;
  const cmdMatch = /^\/(stop|sessions|status|relay|help)(?:@[A-Za-z0-9_.-]+)?(?:\s+(.*))?$/i.exec(trimmedText);
  if (!cmdMatch) return null;

  const cmdVerb = cmdMatch[1]!.toLowerCase();
  const sendReply = (text: string) =>
    port.deliverOutbound({
      binding: activePrimary,
      chatId: normalized.chatId,
      threadId: normalized.threadId,
      replyToMessageId: normalized.eventId,
      text,
      markdown: activePrimary.markdown,
    });

  if (cmdVerb === "help") {
    const helpText = port.formatHelpMessage
      ? port.formatHelpMessage(scopeKey)
      : "📖 可用内置控制指令：/stop、/status、/sessions、/relay、/confirm、/approve、/reject、/help";
    const receipt = await sendReply(helpText);
    return {
      outcome: "observed",
      reason: "im_help_command",
      scopeKey,
      eventId: normalized.eventId,
      sessionId: activePrimary.sessionId,
      receipts: [receipt],
    };
  }

  if (cmdVerb === "status") {
    const statusText = formatScopeStatusMessage(port, scopeKey, activePrimary, normalized.chatLabel, normalized.topicLabel);
    const receipt = await sendReply(statusText);
    return {
      outcome: "observed",
      reason: "im_status_command",
      scopeKey,
      eventId: normalized.eventId,
      sessionId: activePrimary.sessionId,
      receipts: [receipt],
    };
  }

  const tokens = (cmdMatch[2] ?? "").trim().split(/\s+/).filter(Boolean);
  return executeSharedControlVerb({
    port,
    verb: cmdVerb as "stop" | "sessions" | "relay",
    platform: activePrimary.platform,
    botId: activePrimary.botId,
    chatKind: activePrimary.chatKind,
    scopeKey,
    eventId: normalized.eventId,
    senderId: normalized.senderId,
    ...(normalized.senderLabel ? { senderLabel: normalized.senderLabel } : {}),
    sessionId: activePrimary.sessionId,
    stopReason: "im_stop_command",
    sessionsReason: "im_sessions_command",
    stopDenyMsg: "权限不足：仅获授权的可信主人或当前任务的发起人可以在群聊中使用 /stop 中止回复。",
    sessionsDenyMsg: "权限不足：仅获授权的可信主人或私聊可使用 /sessions 查看活跃绑定会话列表。",
    relayTargetScope: tokens.find((t) => t !== "--force" && t !== "-f") ?? "",
    relayForce: tokens.includes("--force") || tokens.includes("-f"),
    relayUsageMsg: "用法：/relay <目标 scopeKey> [--force]\n例如：/relay telegram/bot1/private/12345",
    sendReply,
  });
}

// ---- Discord Slash Command Helpers ----

async function sendDiscordSlashReply(args: {
  port: ImCommandsPort;
  cmd: ParsedDiscordSlashCommand;
  primary: WorldBindingRecord | undefined;
  nowMs: number;
  text: string;
  sessionIdOverride?: string;
}): Promise<WorldOutboxReceipt> {
  const { port, cmd, primary, nowMs, text, sessionIdOverride } = args;
  if (port.transportSupervisor.getTransport("discord", cmd.botId) && cmd.interactionToken) {
    const followup = await port.transportSupervisor.callAction("discord", cmd.botId, {
      scopeKey: cmd.scopeKey,
      chatId: cmd.chatId,
      chatKind: cmd.chatKind,
      ...(cmd.threadId ? { threadId: cmd.threadId } : {}),
      action: "discord.interaction.followup",
      args: {
        ...(cmd.applicationId ? { applicationId: cmd.applicationId } : {}),
        interactionToken: cmd.interactionToken,
        content: text,
      },
      eventId: cmd.interactionId,
    });
    const receipt: WorldOutboxReceipt = {
      id: `out_${randomUUID().slice(0, 12)}`,
      scopeKey: cmd.scopeKey,
      platform: "discord",
      botId: cmd.botId,
      chatId: cmd.chatId,
      ...(cmd.threadId ? { threadId: cmd.threadId } : {}),
      replyToMessageId: cmd.interactionId,
      sessionId: sessionIdOverride ?? primary?.sessionId ?? "discord_slash",
      text,
      markdown: true,
      deliveredAt: new Date(port.now()).toISOString(),
      transportDelivered: followup.ok,
      ...(followup.ok ? {} : { transportError: followup.errorMessage ?? followup.errorCode }),
    };
    port.outbox.push(receipt);
    while (port.outbox.length > MAX_OUTBOX_ENTRIES) port.outbox.shift();
    port.bumpOutbound(receipt.deliveredAt);
    return receipt;
  }

  const nowIso = new Date(nowMs).toISOString();
  const syntheticBinding: WorldBindingRecord = primary ?? {
    name: `discord-slash:${cmd.botId}`,
    scopeKey: cmd.scopeKey,
    sessionId: sessionIdOverride ?? "discord_slash",
    botId: cmd.botId,
    platform: "discord",
    chatKind: cmd.chatKind,
    chatLabel: cmd.chatLabel,
    ...(cmd.topicLabel ? { topicLabel: cmd.topicLabel } : {}),
    on: "mention",
    observe: false,
    back: "reply",
    emit: "final",
    split: false,
    markdown: true,
    retainHistory: false,
    enabled: true,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  return await port.deliverOutbound({
    binding: sessionIdOverride ? { ...syntheticBinding, sessionId: sessionIdOverride } : syntheticBinding,
    chatId: cmd.chatId,
    ...(cmd.threadId ? { threadId: cmd.threadId } : {}),
    replyToMessageId: cmd.interactionId,
    text,
    markdown: true,
    activitySummary: `已响应 Discord 斜杠命令 /${cmd.commandName}（${syntheticBinding.chatLabel}）`,
  });
}

async function handleDiscordStatusSlash(
  port: ImCommandsPort,
  cmd: ParsedDiscordSlashCommand,
  primary: WorldBindingRecord | undefined,
  enabledBindings: WorldBindingRecord[],
  sendSlashReply: (text: string, sessionIdOverride?: string) => Promise<WorldOutboxReceipt>,
): Promise<WorldIngestResult> {
  const historyPolicy = port.messagingHistory.getPolicy(cmd.scopeKey);
  const localHistoryCount = port.messagingHistory.countScope(cmd.scopeKey);
  const matrix = port.buildScopeCapabilityMatrix({
    platform: "discord",
    chatKind: cmd.chatKind,
    ...(primary?.topicLabel ?? cmd.topicLabel ? { topicLabel: primary?.topicLabel ?? cmd.topicLabel } : {}),
    capabilities: {
      mentionOnly: primary ? primary.on === "mention" : true,
      observeAll: primary ? primary.on === "all" || primary.observe : false,
      proactiveSend: primary ? primary.enabled && primary.back === "send" : false,
      localHistoryEnabled: historyPolicy.retain || primary?.retainHistory === true,
      localHistoryCount,
    },
    ...(primary ? { binding: primary } : {}),
  });
  const allowedCaps = matrix.filter((c) => c.status === "allowed").map((c) => c.label).slice(0, 6);
  const lockedCaps = matrix.filter((c) => c.status === "locked").map((c) => c.label).slice(0, 4);
  const lines = [
    formatScopeStatusMessage(port, cmd.scopeKey, primary, cmd.chatLabel, cmd.topicLabel),
    `• 本机记录：${historyPolicy.retain || primary?.retainHistory ? `已开启（${localHistoryCount} 条）` : "未开启"}`,
    ...(allowedCaps.length > 0 ? [`• 可用能力：${allowedCaps.join("、")}`] : []),
    ...(lockedCaps.length > 0 ? [`• 未开通能力：${lockedCaps.join("、")}`] : []),
  ];
  const receipt = await sendSlashReply(lines.join("\n"));
  return {
    outcome: "observed",
    reason: "discord_slash_status",
    scopeKey: cmd.scopeKey,
    eventId: cmd.interactionId,
    ...(primary ? { sessionId: primary.sessionId, bindingNames: enabledBindings.map((b) => b.name) } : {}),
    receipts: [receipt],
  };
}

async function handleDiscordNewSlash(
  port: ImCommandsPort,
  cmd: ParsedDiscordSlashCommand,
  req: WorldIngestRequest,
  primary: WorldBindingRecord | undefined,
  enabledBindings: WorldBindingRecord[],
  sendSlashReply: (text: string, sessionIdOverride?: string) => Promise<WorldOutboxReceipt>,
): Promise<WorldIngestResult> {
  const isAuthorized =
    cmd.chatKind === "private" ||
    req.authorizedReopen === true ||
    port.isTrustedController("discord", cmd.botId, cmd.senderId);
  if (!isAuthorized) {
    const denyMsg =
      `权限不足：仅获授权的可信主人可在频道中使用 /${cmd.commandName} 重开 AI 对话。请由可信主人操作，或前往电脑端「本机审批」处理。`;
    port.recordActivity({
      kind: "approval",
      status: "warning",
      platform: "discord",
      scopeKey: cmd.scopeKey,
      chatLabel: primary?.chatLabel ?? cmd.chatLabel,
      ...(primary ? { sessionId: primary.sessionId } : {}),
      summary: `已拦截未授权的 Discord /${cmd.commandName} 指令（${cmd.senderLabel || cmd.senderId}）`,
      detail: denyMsg,
    });
    const receipt = await sendSlashReply(denyMsg);
    return { outcome: "denied", reason: "slash_new_untrusted_member", scopeKey: cmd.scopeKey, eventId: cmd.interactionId, ...(primary ? { sessionId: primary.sessionId } : {}), receipts: [receipt] };
  }
  if (!primary || enabledBindings.length === 0) {
    const receipt = await sendSlashReply(`当前频道尚未绑定已启用的 AI 对话，请先在「我的机器人与群」中关联对话后再使用 /${cmd.commandName}。`);
    return { outcome: "ignored", reason: "unbound", scopeKey: cmd.scopeKey, eventId: cmd.interactionId, receipts: [receipt] };
  }
  const oldSessionId = primary.sessionId;
  const created = await port.createRotatedSession(
    primary,
    `${PLATFORM_LABELS[primary.platform]} · ${primary.chatLabel}${primary.topicLabel ? ` / ${primary.topicLabel}` : ""}`,
  );
  for (const b of enabledBindings) port.worldState.patchBinding(b.name, { sessionId: created.sessionId });
  port.sync();
  const receipt = await sendSlashReply(
    `✅ 已开启全新 AI 对话（新会话：\`${created.sessionId}\`），后续消息将进入新会话继续对话。`,
    created.sessionId,
  );
  return { outcome: "rotated", scopeKey: cmd.scopeKey, eventId: cmd.interactionId, oldSessionId, newSessionId: created.sessionId, sessionId: created.sessionId, bindingNames: enabledBindings.map((b) => b.name), receipts: [receipt] };
}

async function handleDiscordShareSlash(
  port: ImCommandsPort,
  cmd: ParsedDiscordSlashCommand,
  primary: WorldBindingRecord | undefined,
  allBindings: WorldBindingRecord[],
  enabledBindings: WorldBindingRecord[],
  sendSlashReply: (text: string, sessionIdOverride?: string) => Promise<WorldOutboxReceipt>,
): Promise<WorldIngestResult> {
  if (!primary) {
    const receipt = await sendSlashReply("当前频道尚未绑定 AI 对话，无法发起跨群共享审批。请先在「我的机器人与群」中关联对话。");
    return { outcome: "ignored", reason: "unbound", scopeKey: cmd.scopeKey, eventId: cmd.interactionId, receipts: [receipt] };
  }
  if (primary.chatKind !== "group") {
    const receipt = await sendSlashReply("私聊会话严格隔离，不允许参与跨群共享。");
    return { outcome: "denied", reason: "world_private_share_forbidden", scopeKey: cmd.scopeKey, eventId: cmd.interactionId, sessionId: primary.sessionId, receipts: [receipt] };
  }

  const rawTarget = asNonEmptyString(cmd.options.target);
  let resolvedTargetScopeKey: string | undefined;
  if (rawTarget) {
    const lowerTarget = rawTarget.toLowerCase();
    const otherGroups = allBindings.filter((b) => b.enabled && b.chatKind === "group" && b.scopeKey !== cmd.scopeKey);
    const matchedTarget =
      otherGroups.find((b) => b.scopeKey === rawTarget) ??
      otherGroups.find((b) => b.chatLabel.toLowerCase() === lowerTarget || b.chatLabel.toLowerCase().includes(lowerTarget));
    resolvedTargetScopeKey = matchedTarget?.scopeKey ?? rawTarget;
  }

  try {
    const { approval } = port.requestCrossGroupShare(cmd.scopeKey, {
      ...(resolvedTargetScopeKey ? { targetScopeKey: resolvedTargetScopeKey } : {}),
      requestedBy: cmd.senderLabel || cmd.senderId,
    });
    const receipt = await sendSlashReply(
      `🔐 已提交跨群共享本机审批（审批编号：\`${approval.id}\`，v${approval.viewVersion ?? 1}），绝不会自动跳过审批。请由获授权的主人在 Penguin「本机审批」或私聊审批卡片中确认。`,
    );
    return { outcome: "approval_requested", scopeKey: cmd.scopeKey, eventId: cmd.interactionId, sessionId: primary.sessionId, bindingNames: enabledBindings.map((b) => b.name), approval, receipts: [receipt] };
  } catch (err) {
    const receipt = await sendSlashReply(`无法发起跨群共享审批：${err instanceof Error ? err.message : String(err)}`);
    return { outcome: "denied", reason: err instanceof WorldControllerError ? err.code : "share_request_failed", scopeKey: cmd.scopeKey, eventId: cmd.interactionId, sessionId: primary.sessionId, receipts: [receipt] };
  }
}

/** Dispatches a parsed Discord slash command (`/status`, `/stop`, `/sessions`, `/relay`, `/new`, `/share`). */
export async function handleDiscordSlashCommand(
  port: ImCommandsPort,
  cmd: ParsedDiscordSlashCommand,
  req: WorldIngestRequest,
  nowMs: number,
): Promise<WorldIngestResult> {
  port.bumpInbound(nowMs);
  const allBindings = port.worldState.listBindings();
  const enabledBindings = allBindings.filter((b) => b.enabled && b.scopeKey === cmd.scopeKey);
  const primary = enabledBindings[0] ?? allBindings.find((b) => b.scopeKey === cmd.scopeKey);

  const sendSlashReply = (text: string, sessionIdOverride?: string) =>
    sendDiscordSlashReply({ port, cmd, primary, nowMs, text, ...(sessionIdOverride ? { sessionIdOverride } : {}) });

  if (cmd.commandName === "status") {
    return handleDiscordStatusSlash(port, cmd, primary, enabledBindings, sendSlashReply);
  }
  if (cmd.commandName === "stop" || cmd.commandName === "sessions" || cmd.commandName === "relay") {
    return executeSharedControlVerb({
      port,
      verb: cmd.commandName,
      platform: "discord",
      botId: cmd.botId,
      chatKind: cmd.chatKind,
      scopeKey: cmd.scopeKey,
      eventId: cmd.interactionId,
      senderId: cmd.senderId,
      ...(cmd.senderLabel ? { senderLabel: cmd.senderLabel } : {}),
      ...(primary ? { sessionId: primary.sessionId } : {}),
      stopReason: "discord_slash_stop",
      sessionsReason: "discord_slash_sessions",
      stopDenyMsg: "权限不足：仅获授权的可信主人或当前任务的发起人可以在频道中使用 /stop 中止回复。",
      sessionsDenyMsg: "权限不足：仅获授权的可信主人或私聊可使用 /sessions 查看活跃会话列表。",
      relayTargetScope: asNonEmptyString(cmd.options.target ?? cmd.options.to ?? cmd.options.scopeKey) ?? "",
      relayForce: cmd.options.force === true,
      relayUsageMsg: "用法：/relay target:<目标 scopeKey>",
      sendReply: sendSlashReply,
    });
  }
  if (cmd.commandName === "new" || cmd.commandName === "reset") {
    return handleDiscordNewSlash(port, cmd, req, primary, enabledBindings, sendSlashReply);
  }
  return handleDiscordShareSlash(port, cmd, primary, allBindings, enabledBindings, sendSlashReply);
}

function buildSyntheticSlashBinding(
  cmd: ParsedDiscordSlashCommand,
  nowMs: number,
  tag = "discord-slash",
): WorldBindingRecord {
  const nowIso = new Date(nowMs).toISOString();
  return {
    name: `${tag}:${cmd.botId}`,
    scopeKey: cmd.scopeKey,
    sessionId: `world_${tag}`,
    botId: cmd.botId,
    platform: "discord",
    chatKind: cmd.chatKind,
    chatLabel: cmd.chatLabel,
    ...(cmd.topicLabel ? { topicLabel: cmd.topicLabel } : {}),
    on: "mention",
    observe: false,
    back: "reply",
    emit: "final",
    split: false,
    markdown: true,
    retainHistory: false,
    enabled: true,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

async function ackDiscordSlashInteractionBestEffort(
  port: ImCommandsPort,
  cmd: ParsedDiscordSlashCommand,
): Promise<void> {
  if (!cmd.interactionToken) return;
  await port.transportSupervisor
    .callAction("discord", cmd.botId, {
      scopeKey: cmd.scopeKey,
      chatId: cmd.chatId,
      chatKind: cmd.chatKind,
      ...(cmd.threadId ? { threadId: cmd.threadId } : {}),
      action: "interaction.ack",
      args: {
        interactionId: cmd.interactionId,
        interactionToken: cmd.interactionToken,
        callbackType: 5,
      },
      eventId: cmd.interactionId,
    })
    .catch(() => {});
}

function buildDiscordSlashWorldEvent(args: {
  cmd: ParsedDiscordSlashCommand;
  cmdText: string;
  primary?: WorldBindingRecord;
  isTrusted: boolean;
  nowMs: number;
}): WorldEvent {
  const { cmd, cmdText, primary, isTrusted, nowMs } = args;
  return {
    kind: "message",
    subType: "text",
    eventId: cmd.interactionId,
    platform: "discord",
    botId: cmd.botId,
    scopeKey: cmd.scopeKey,
    chatId: cmd.chatId,
    chatKind: cmd.chatKind,
    chatLabel: primary?.chatLabel ?? cmd.chatLabel,
    ...(primary?.topicLabel ?? cmd.topicLabel ? { topicLabel: primary?.topicLabel ?? cmd.topicLabel } : {}),
    ...(cmd.threadId ? { threadId: cmd.threadId } : {}),
    senderId: cmd.senderId,
    ...(cmd.senderLabel ? { senderLabel: cmd.senderLabel } : {}),
    senderTrustTier: isTrusted ? "trusted_controller" : "untrusted_member",
    mentioned: true,
    text: cmdText,
    timestamp: new Date(nowMs).toISOString(),
    rawMeta: { discordSlashCommand: true, commandName: cmd.commandName, options: cmd.options },
  };
}

function buildDiscordSlashNormalizedFrame(
  cmd: ParsedDiscordSlashCommand,
  prompt: string,
  primary: WorldBindingRecord | undefined,
  nowMs: number,
): NormalizedFrame {
  return {
    platform: "discord",
    botId: cmd.botId,
    chatKind: cmd.chatKind,
    chatId: cmd.chatId,
    ...(cmd.threadId ? { threadId: cmd.threadId } : {}),
    chatLabel: primary?.chatLabel ?? cmd.chatLabel,
    ...(primary?.topicLabel ?? cmd.topicLabel ? { topicLabel: primary?.topicLabel ?? cmd.topicLabel } : {}),
    senderId: cmd.senderId,
    ...(cmd.senderLabel ? { senderLabel: cmd.senderLabel } : {}),
    eventId: cmd.interactionId,
    text: prompt,
    mentioned: true,
    timestampMs: nowMs,
    attachments: [],
    historyAttachments: [],
    rawFrame: { t: "INTERACTION_CREATE", d: { id: cmd.interactionId, type: 2, data: { name: cmd.commandName, options: cmd.options } } },
    metadata: { discordSlashCommand: true, commandName: cmd.commandName, options: cmd.options },
  };
}

export type DiscordSlashHandoffDispatcher = (args: {
  scopeKey: string;
  normalized: NormalizedFrame;
  wakingBindings: WorldBindingRecord[];
  autoCreatedSession: boolean;
}) => Promise<WorldIngestResult>;

/**
 * Fallback handler for Discord Native Slash Commands outside the 6 built-ins:
 * ACKs immediately, serves `/help`, and routes extension commands (`reply` / `drop` / `handoff`).
 */
export async function handleDiscordExtensionSlashCommand(
  port: ImCommandsPort,
  extensionManager: WorldExtensionManager | undefined,
  cmd: ParsedDiscordSlashCommand,
  nowMs: number,
  dispatchHandoff?: DiscordSlashHandoffDispatcher,
): Promise<WorldIngestResult> {
  await ackDiscordSlashInteractionBestEffort(port, cmd);
  port.bumpInbound(nowMs);

  const allBindings = port.worldState.listBindings();
  const exactEnabled = allBindings.filter((b) => b.enabled && b.scopeKey === cmd.scopeKey);
  const enabledBindings =
    exactEnabled.length > 0
      ? exactEnabled
      : allBindings.filter((b) => b.enabled && b.platform === "discord" && b.botId === cmd.botId && b.scopeKey === `discord/${cmd.botId}`);
  const primary = enabledBindings[0] ?? allBindings.find((b) => b.scopeKey === cmd.scopeKey);
  const sendSlashReply = (text: string, sessionIdOverride?: string) =>
    sendDiscordSlashReply({ port, cmd, primary, nowMs, text, ...(sessionIdOverride ? { sessionIdOverride } : {}) });

  if (cmd.commandName === "help") {
    const helpText = extensionManager
      ? extensionManager.formatHelpMessage(cmd.scopeKey)
      : port.formatHelpMessage
        ? port.formatHelpMessage(cmd.scopeKey)
        : "📖 可用内置控制指令：/stop、/status、/sessions、/relay、/confirm、/approve、/reject、/help";
    const receipt = await sendSlashReply(helpText);
    return {
      outcome: "observed",
      reason: "discord_slash_help",
      scopeKey: cmd.scopeKey,
      eventId: cmd.interactionId,
      ...(primary ? { sessionId: primary.sessionId, bindingNames: enabledBindings.map((b) => b.name) } : {}),
      receipts: [receipt],
    };
  }
  if (!extensionManager) {
    return { outcome: "ignored", reason: "discord_slash_unhandled", scopeKey: cmd.scopeKey, eventId: cmd.interactionId };
  }

  const rawArgVal = cmd.options?.args;
  const rawArgs =
    typeof rawArgVal === "string"
      ? rawArgVal.trim()
      : typeof rawArgVal === "number" || typeof rawArgVal === "boolean"
        ? String(rawArgVal)
        : "";
  const cmdText = rawArgs ? `/${cmd.commandName} ${rawArgs}` : `/${cmd.commandName}`;
  const resolved = extensionManager.getCommandRegistry().resolveCommand(cmdText, cmd.scopeKey);
  if (!resolved || resolved.kind !== "extension") {
    const receipt = await sendSlashReply(`未找到当前频道可用的指令 /${cmd.commandName}，请发送 /help 查看可用指令列表。`);
    return { outcome: "ignored", reason: "discord_slash_unknown_command", scopeKey: cmd.scopeKey, eventId: cmd.interactionId, receipts: [receipt] };
  }

  const worldEvent = buildDiscordSlashWorldEvent({
    cmd,
    cmdText,
    ...(primary ? { primary } : {}),
    isTrusted: port.isTrustedController("discord", cmd.botId, cmd.senderId),
    nowMs,
  });
  const dispatch = await extensionManager.dispatchPreGateEvent(worldEvent);
  if (!dispatch.handled || dispatch.decision.action === "next") {
    return { outcome: "ignored", reason: "discord_slash_unhandled", scopeKey: cmd.scopeKey, eventId: cmd.interactionId };
  }
  if (dispatch.decision.action === "drop") {
    return { outcome: "ignored", reason: dispatch.decision.reason ?? "extension_drop", scopeKey: cmd.scopeKey, eventId: cmd.interactionId };
  }
  if (dispatch.decision.action === "handoff") {
    if (!dispatchHandoff || enabledBindings.length === 0) {
      const receipt = await sendSlashReply(
        `扩展「${dispatch.extName ?? "extension"}」需要将 /${cmd.commandName} 转交主 AI 处理，但当前频道尚未绑定可用会话。请先绑定会话后重试。`,
      );
      return { outcome: "ignored", reason: "discord_slash_handoff_unbound", scopeKey: cmd.scopeKey, eventId: cmd.interactionId, receipts: [receipt] };
    }
    port.recordActivity({
      kind: "extension",
      status: "ok",
      platform: "discord",
      scopeKey: cmd.scopeKey,
      chatLabel: primary?.chatLabel ?? cmd.chatLabel,
      ...(primary?.sessionId ? { sessionId: primary.sessionId } : {}),
      summary: `扩展「${dispatch.extName ?? "extension"}」已将 Discord 斜杠命令 /${cmd.commandName} 转交 AI Agent 处理`,
      ...(safeActivityPreview(dispatch.decision.prompt) ? { detail: safeActivityPreview(dispatch.decision.prompt) } : {}),
    });
    return await dispatchHandoff({
      scopeKey: cmd.scopeKey,
      normalized: buildDiscordSlashNormalizedFrame(cmd, dispatch.decision.prompt, primary, nowMs),
      wakingBindings: enabledBindings,
      autoCreatedSession: false,
    });
  }
  if (dispatch.decision.action !== "reply") {
    return { outcome: "ignored", reason: "discord_slash_unhandled", scopeKey: cmd.scopeKey, eventId: cmd.interactionId };
  }

  const attachments =
    dispatch.decision.files?.length && dispatch.extName
      ? extensionManager.resolveReplyAttachments(dispatch.extName, dispatch.decision.files)
      : undefined;
  const buttons = mapReplyButtons(dispatch.extName, dispatch.decision.buttons, "discord");
  const deliveryBinding = primary ?? buildSyntheticSlashBinding(cmd, nowMs, "extension");
  const receipt =
    (attachments && attachments.length > 0) || (buttons && buttons.length > 0)
      ? await port.deliverOutbound({
          binding: deliveryBinding,
          chatId: cmd.chatId,
          ...(cmd.threadId ? { threadId: cmd.threadId } : {}),
          text: dispatch.decision.text,
          markdown: dispatch.decision.markdown ?? deliveryBinding.markdown,
          ...(attachments && attachments.length > 0 ? { attachments } : {}),
          ...(buttons ? { buttons } : {}),
          activitySummary: `扩展「${dispatch.extName ?? "extension"}」通过 Discord 斜杠命令响应 /${cmd.commandName}（零 Token）`,
        })
      : await sendSlashReply(dispatch.decision.text);

  port.recordActivity({
    kind: "extension",
    status: dispatch.permissionDenied ? "warning" : "ok",
    platform: "discord",
    scopeKey: cmd.scopeKey,
    chatLabel: deliveryBinding.chatLabel,
    ...(primary?.sessionId ? { sessionId: primary.sessionId } : {}),
    summary: `扩展「${dispatch.extName ?? "extension"}」已处理 Discord 斜杠命令 /${cmd.commandName}（零 Token）`,
    ...(safeActivityPreview(dispatch.decision.text) ? { detail: safeActivityPreview(dispatch.decision.text) } : {}),
  });
  return {
    outcome: dispatch.permissionDenied ? "denied" : "observed",
    reason: dispatch.permissionDenied ? (dispatch.decision.reason ?? "extension_command_denied") : "extension_reply",
    scopeKey: cmd.scopeKey,
    eventId: cmd.interactionId,
    ...(primary?.sessionId ? { sessionId: primary.sessionId } : {}),
    receipts: [receipt],
  };
}
