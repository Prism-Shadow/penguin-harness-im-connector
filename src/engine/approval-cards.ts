/**
 * World Native IM Approval Cards (Telegram, Discord & Feishu).
 *
 * Responsibilities:
 * - Resolving the primary trusted owner's Telegram/Discord/Feishu private scope for auto-pushing cards
 * - Dispatching interactive approval button cards (`✅ 批准` / `❌ 拒绝`)
 * - Freezing / updating dispatched cards in place after approval resolution
 */
import type { MessagingHistory, WorldState } from "../storage/index.js";
import type { WorldTransportSupervisor } from "../transports/index.js";
import type {
  WorldApprovalEffect,
  WorldApprovalRecord,
  WorldBindingRecord,
  WorldChatKind,
  WorldOutboundButton,
  WorldOutboxReceipt,
  WorldPlatform,
} from "../shared/vocabulary.js";
import { listBotControllers } from "./account-settings.js";
import {
  asNonEmptyString,
  isWorldPlatform,
  parseScopeKey,
  PLATFORM_LABELS,
  type DeliverOutboundArgs,
} from "./runtime-bridge.js";

export type NativeApprovalCardPlatform = "telegram" | "discord" | "feishu";

function isNativeCardPlatform(value: unknown): value is NativeApprovalCardPlatform {
  return value === "telegram" || value === "discord" || value === "feishu";
}

export interface TrackedApprovalCard {
  platform: NativeApprovalCardPlatform;
  botId: string;
  scopeKey: string;
  chatKind: WorldChatKind;
  chatId: string;
  threadId?: string;
  messageId: string;
}

export interface WorldNativeApprovalCardResult {
  ok: boolean;
  dispatched: boolean;
  scopeKey?: string;
  platform?: WorldPlatform;
  messageId?: string;
  receipt?: WorldOutboxReceipt;
  reason: string;
}

export interface ApprovalCardsPort {
  worldState: WorldState;
  messagingHistory: MessagingHistory;
  transportSupervisor: WorldTransportSupervisor;
  approvalCardMessages: Map<string, TrackedApprovalCard[]>;
  now: () => number;
  log: (line: string) => void;
  deliverOutbound: (args: DeliverOutboundArgs) => Promise<WorldOutboxReceipt>;
}

export function trackApprovalCardMessage(
  map: Map<string, TrackedApprovalCard[]>,
  approvalId: string,
  card: TrackedApprovalCard,
): void {
  const list = map.get(approvalId) ?? [];
  const exists = list.some(
    (c) =>
      c.platform === card.platform &&
      c.botId === card.botId &&
      c.chatId === card.chatId &&
      c.messageId === card.messageId,
  );
  if (!exists) {
    list.push(card);
    map.set(approvalId, list);
  }
}

/** Finds the best trusted owner Telegram/Discord/Feishu DM scope to receive a native approval card. */
export function resolveAutoApprovalCardTarget(
  port: Pick<ApprovalCardsPort, "worldState" | "transportSupervisor">,
  approval: WorldApprovalRecord,
): string | null {
  const payloadPlatform = isWorldPlatform(approval.payload.platform) ? approval.payload.platform : undefined;
  const payloadBotId = asNonEmptyString(approval.payload.botId);
  const sourceParsed = approval.sourceScopeKey
    ? parseScopeKey(approval.sourceScopeKey, payloadPlatform ?? "qq", payloadBotId ?? "default")
    : null;
  const preferredPlatform = payloadPlatform ?? sourceParsed?.platform;
  const preferredBotId = payloadBotId ?? sourceParsed?.botId;

  const allBindings = port.worldState.listBindings();
  const candidateBots: Array<{ platform: NativeApprovalCardPlatform; botId: string }> = [];
  if (isNativeCardPlatform(preferredPlatform) && preferredBotId) {
    candidateBots.push({ platform: preferredPlatform, botId: preferredBotId });
  }
  for (const acc of port.worldState.listAccounts().filter((a) => a.enabled)) {
    if (!isNativeCardPlatform(acc.platform)) continue;
    if (!candidateBots.some((b) => b.platform === acc.platform && b.botId === acc.botId)) {
      candidateBots.push({ platform: acc.platform, botId: acc.botId });
    }
  }

  for (const bot of candidateBots) {
    const controllers = listBotControllers(port.worldState, bot.platform, bot.botId);
    if (controllers.length === 0) continue;

    for (const ctrl of controllers) {
      if (ctrl.sourceScopeKey) {
        const parsed = parseScopeKey(ctrl.sourceScopeKey, bot.platform, bot.botId);
        if (isNativeCardPlatform(parsed.platform) && parsed.chatKind === "private") {
          return ctrl.sourceScopeKey;
        }
      }
    }

    const dmBinding = allBindings.find((b) => {
      if (!b.enabled || b.platform !== bot.platform || b.botId !== bot.botId || b.chatKind !== "private") return false;
      const parsed = parseScopeKey(b.scopeKey, b.platform, b.botId, "private");
      return controllers.some((c) => c.senderId === parsed.chatId);
    });
    if (dmBinding) return dmBinding.scopeKey;

    if (bot.platform === "telegram" && port.transportSupervisor.getTransport("telegram", bot.botId)) {
      const numericCtrl = controllers.find((c) => /^-?\d+$/.test(c.senderId.trim()));
      if (numericCtrl) return `telegram/${bot.botId}/private/${numericCtrl.senderId.trim()}`;
    }

    if (bot.platform === "feishu" && port.transportSupervisor.getTransport("feishu", bot.botId)) {
      const openIdCtrl = controllers.find((c) => c.senderId.trim().startsWith("ou_"));
      if (openIdCtrl) return `feishu/${bot.botId}/private/${openIdCtrl.senderId.trim()}`;
    }
  }
  return null;
}

/** Dispatches a Telegram/Discord/Feishu interactive approval card with approve/reject buttons. */
export async function dispatchNativeApprovalCard(
  port: Pick<
    ApprovalCardsPort,
    "worldState" | "messagingHistory" | "transportSupervisor" | "approvalCardMessages" | "now" | "deliverOutbound"
  >,
  approval: WorldApprovalRecord,
  opts?: { targetScopeKey?: string },
): Promise<WorldNativeApprovalCardResult> {
  const targetScopeKey = opts?.targetScopeKey?.trim() || resolveAutoApprovalCardTarget(port, approval);
  if (!targetScopeKey) {
    return { ok: false, dispatched: false, reason: "未找到可用的 Telegram、Discord 或飞书私聊/目标空间，无法发送原生交互审批卡片。" };
  }
  const firstSeg = targetScopeKey.split("/")[0];
  if (!isNativeCardPlatform(firstSeg)) {
    return { ok: false, dispatched: false, scopeKey: targetScopeKey, reason: `原生交互审批按钮卡片仅支持 Telegram、Discord 或飞书空间（当前目标：${targetScopeKey}）。` };
  }

  const parsed = parseScopeKey(targetScopeKey, firstSeg);
  const existingBinding = port.worldState.listBindings().find((b) => b.enabled && b.scopeKey === targetScopeKey);
  const nowIso = new Date(port.now()).toISOString();
  const cardBinding: WorldBindingRecord = existingBinding ?? {
    name: `approval-card:${parsed.platform}:${parsed.botId}`,
    scopeKey: targetScopeKey,
    sessionId: approval.sessionId ?? "approval_card",
    botId: parsed.botId,
    platform: parsed.platform,
    chatKind: parsed.chatKind,
    chatLabel:
      parsed.chatKind === "private"
        ? `${PLATFORM_LABELS[parsed.platform]} 私聊`
        : `${PLATFORM_LABELS[parsed.platform]} 群聊 ${parsed.chatId}`,
    ...(parsed.threadId ? { topicLabel: parsed.threadId } : {}),
    on: "off",
    observe: false,
    back: "send",
    emit: "final",
    split: false,
    markdown: true,
    retainHistory: port.messagingHistory.getPolicy(targetScopeKey).retain,
    allowProactiveTool: true,
    syncDesktopOutput: false,
    enabled: true,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  const version = approval.viewVersion ?? 1;
  const buttons: WorldOutboundButton[][] = [
    [
      { label: "✅ 批准", callbackData: `world_appr:approve:${approval.id}:v${version}`, style: "success" },
      { label: "❌ 拒绝", callbackData: `world_appr:reject:${approval.id}:v${version}`, style: "danger" },
    ],
  ];
  const cardText = [
    `🔐 本机审批确认（${approval.kindLabel} · v${version}）`,
    `标题：${approval.title}`,
    `摘要：${approval.summary}`,
    `影响：${approval.impact}`,
    `审批编号：${approval.id}`,
  ].join("\n");

  const receipt = await port.deliverOutbound({
    binding: cardBinding,
    chatId: parsed.chatId,
    ...(parsed.threadId ? { threadId: parsed.threadId } : {}),
    text: cardText,
    markdown: true,
    buttons,
    activitySummary: `已向 ${PLATFORM_LABELS[parsed.platform]}「${cardBinding.chatLabel}」推送原生审批按钮卡片`,
  });

  if (receipt.transportDelivered === false) {
    return {
      ok: false,
      dispatched: false,
      scopeKey: targetScopeKey,
      platform: parsed.platform,
      receipt,
      reason: receipt.transportError ?? "原生审批卡片发送失败。",
    };
  }
  if (receipt.remoteMessageId) {
    trackApprovalCardMessage(port.approvalCardMessages, approval.id, {
      platform: firstSeg,
      botId: parsed.botId,
      scopeKey: targetScopeKey,
      chatKind: parsed.chatKind,
      chatId: parsed.chatId,
      ...(parsed.threadId ? { threadId: parsed.threadId } : {}),
      messageId: receipt.remoteMessageId,
    });
  }
  return {
    ok: true,
    dispatched: true,
    scopeKey: targetScopeKey,
    platform: parsed.platform,
    ...(receipt.remoteMessageId ? { messageId: receipt.remoteMessageId } : {}),
    receipt,
    reason: "已推送原生交互审批卡片。",
  };
}

/** Automatically pushes a native approval card if an active Telegram/Discord/Feishu transport is online. */
export async function maybeAutoDispatchApprovalCard(
  port: ApprovalCardsPort,
  approval: WorldApprovalRecord,
): Promise<void> {
  if (approval.status !== "pending") return;
  const targetScopeKey = resolveAutoApprovalCardTarget(port, approval);
  if (!targetScopeKey) return;
  const firstSeg = targetScopeKey.split("/")[0];
  if (!isNativeCardPlatform(firstSeg)) return;
  const parsed = parseScopeKey(targetScopeKey, firstSeg);
  if (!port.transportSupervisor.getTransport(firstSeg, parsed.botId)) return;
  try {
    await dispatchNativeApprovalCard(port, approval, { targetScopeKey });
  } catch (err) {
    port.log(
      `[world] auto approval card dispatch failed for ${approval.id}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/** Edits all tracked approval cards in place and strips their action buttons after resolution. */
export async function updateDispatchedApprovalCards(
  port: Pick<ApprovalCardsPort, "transportSupervisor" | "approvalCardMessages" | "log">,
  approval: WorldApprovalRecord,
  effect: WorldApprovalEffect | undefined,
  extraCard?: TrackedApprovalCard,
): Promise<void> {
  if (extraCard) trackApprovalCardMessage(port.approvalCardMessages, approval.id, extraCard);
  const tracked = [...(port.approvalCardMessages.get(approval.id) ?? [])];
  if (tracked.length === 0) return;

  const updatedText = [
    approval.status === "approved" ? `✅ 已批准：${approval.title}` : `❌ 已拒绝：${approval.title}`,
    ...(approval.resolvedBy ? [`处理人：${approval.resolvedBy}`] : []),
    ...(effect?.summary ? [`结果：${effect.summary}`] : []),
    `审批编号：${approval.id}（v${approval.viewVersion ?? 1}）`,
  ].join("\n");

  for (const card of tracked) {
    if (!port.transportSupervisor.getTransport(card.platform, card.botId)) continue;
    const editAction =
      card.platform === "telegram"
        ? "telegram.message.edit"
        : card.platform === "discord"
          ? "discord.message.edit"
          : "feishu.card.update";
    try {
      await port.transportSupervisor.callAction(card.platform, card.botId, {
        scopeKey: card.scopeKey,
        chatId: card.chatId,
        chatKind: card.chatKind,
        ...(card.threadId ? { threadId: card.threadId } : {}),
        action: editAction,
        args: {
          messageId: card.messageId,
          text: updatedText,
          ...(card.platform === "feishu" ? { markdown: updatedText } : {}),
          clearButtons: true,
        },
        eventId: card.messageId,
      });
    } catch (err) {
      port.log(
        `[world] failed to edit approval card (${card.platform}:${card.messageId}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  port.approvalCardMessages.delete(approval.id);
}
