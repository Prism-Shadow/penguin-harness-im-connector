/**
 * Message Recall & Edit Mutation Synchronizer (Privacy-Safe History + Active/Pending Turn Linkage).
 *
 * Responsibilities:
 * - On `message_recall`: silently erases the stored body/attachments in local history
 *   (`messaging_history_messages` + quote-ref index) so summaries never leak recalled text,
 *   cancels any matching pending queued turn, or steers an active running turn whose trigger
 *   was just recalled. NEVER exposes recalled content publicly.
 * - On `message_edit`: silently updates stored body in local history + quote-ref index,
 *   updates matching pending queued turn text, or steers an active running turn whose trigger
 *   was just edited.
 * - Strictly NEVER wakes or triggers an Agent turn for edits/recalls on older historical messages.
 */
import { userText } from "@prismshadow/penguin-core";
import type { MessagingHistory } from "../storage/index.js";
import type { WorldEvent } from "../shared/vocabulary.js";
import {
  dispatchRunnerTask,
  type ActiveSessionTurn,
  type ActivityRecordInput,
} from "./runtime-bridge.js";
import type { TurnDispatcherPort } from "./turn-progress.js";
import {
  cancelPendingCoalescedMessage,
  updatePendingCoalescedMessage,
} from "./turn-queue.js";
import { mutateMessageQuoteRef } from "./message-quote-index.js";

export interface MessageMutationHost {
  messagingHistory: MessagingHistory;
  activeTurnsBySession: Map<string, ActiveSessionTurn>;
  getTurnDispatcherPort: () => TurnDispatcherPort;
  recordActivity: (input: ActivityRecordInput) => unknown;
}

export interface MessageMutationResult {
  handled: boolean;
  historyUpdated: boolean;
  pendingAffected: boolean;
  activeSteered: boolean;
}

async function steerMatchingActiveTurn(
  host: MessageMutationHost,
  event: WorldEvent,
  targetId: string,
): Promise<boolean> {
  let matchedTurn: ActiveSessionTurn | null = null;
  for (const turn of host.activeTurnsBySession.values()) {
    if (turn.aborted || turn.scopeKey !== event.scopeKey) continue;
    if (turn.eventId === targetId || turn.replyToMessageId === targetId) {
      matchedTurn = turn;
      break;
    }
  }
  if (!matchedTurn) return false;

  const turnPort = host.getTurnDispatcherPort();
  try {
    if (turnPort.runner.statusOf(matchedTurn.sessionId) !== "running") return false;
    const notice =
      event.subType === "message_recall"
        ? `[World 消息变更通知] 用户刚刚撤回了触发当前轮次的原消息（id=${targetId}）。若尚未对外回复且无需继续执行，请立即停止并回复 NO_REPLY。`
        : `[World 消息变更通知] 用户刚刚编辑了触发当前轮次的原消息（id=${targetId}），最新内容为：\n${(event.text ?? "").trim()}\n请以最新编辑后的内容为准继续处理。`;
    const res = await dispatchRunnerTask(
      turnPort.runner,
      matchedTurn.sessionId,
      [userText(notice)],
      { queueIfBusy: false, steerIfBusy: true },
    );
    if (res?.steered === true) {
      host.recordActivity({
        kind: "delivery",
        status: "info",
        platform: event.platform,
        scopeKey: event.scopeKey,
        sessionId: matchedTurn.sessionId,
        summary:
          event.subType === "message_recall"
            ? "原触发消息已被撤回，已实时通知运行中的对话轮次"
            : "原触发消息已被编辑，已通过 steer 同步最新内容至运行中的轮次",
      });
      return true;
    }
  } catch {
    // Non-blocking when session transitioned to idle concurrently
  }
  return false;
}

/**
 * Applies privacy-safe local history sync and active/pending turn linkage for
 * `message_recall` and `message_edit` events. Never wakes Agents for old messages.
 */
export async function applyMessageEditOrRecallMutation(
  host: MessageMutationHost,
  event: WorldEvent,
): Promise<MessageMutationResult> {
  if (event.kind !== "notice") {
    return { handled: false, historyUpdated: false, pendingAffected: false, activeSteered: false };
  }
  if (event.subType !== "message_recall" && event.subType !== "message_edit") {
    return { handled: false, historyUpdated: false, pendingAffected: false, activeSteered: false };
  }
  const targetId = event.targetMessageId?.trim();
  if (!targetId) {
    return { handled: false, historyUpdated: false, pendingAffected: false, activeSteered: false };
  }

  let historyUpdated = false;
  let pendingAffected = false;
  const turnPort = host.getTurnDispatcherPort();

  if (event.subType === "message_recall") {
    historyUpdated = Boolean(host.messagingHistory.markRecalledByEventId?.(event.scopeKey, targetId));
    mutateMessageQuoteRef(host.messagingHistory, event.scopeKey, targetId, { kind: "recall" });
    const cancelled = cancelPendingCoalescedMessage(
      turnPort.sessionDispatchChains,
      event.scopeKey,
      targetId,
    );
    pendingAffected = cancelled.removed;
    if (pendingAffected) {
      host.recordActivity({
        kind: "delivery",
        status: "info",
        platform: event.platform,
        scopeKey: event.scopeKey,
        summary: "排队中的消息已被用户撤回，已自动取消待执行轮次",
      });
    }
  } else {
    const editedText = (event.text ?? "").trim();
    if (editedText) {
      historyUpdated = Boolean(
        host.messagingHistory.updateBodyByEventId?.(event.scopeKey, targetId, editedText),
      );
      mutateMessageQuoteRef(host.messagingHistory, event.scopeKey, targetId, {
        kind: "edit",
        text: editedText,
      });
      pendingAffected = updatePendingCoalescedMessage(
        turnPort.sessionDispatchChains,
        event.scopeKey,
        targetId,
        editedText,
      );
      if (pendingAffected) {
        host.recordActivity({
          kind: "delivery",
          status: "info",
          platform: event.platform,
          scopeKey: event.scopeKey,
          summary: "排队中的消息已被用户编辑，已原地更新待执行文本",
        });
      }
    }
  }

  const activeSteered =
    event.subType === "message_edit" && !(event.text ?? "").trim()
      ? false
      : await steerMatchingActiveTurn(host, event, targetId);

  return { handled: true, historyUpdated, pendingAffected, activeSteered };
}
