/**
 * L3-Driven IM-First Immediate Acknowledgement & Short Passive-Reply Window Guard.
 *
 * Responsibilities:
 * - On platforms without native turn reactions (`!platformSupportsTurnReactions`) or
 *   `live_edit` placeholders (e.g. QQ / WeChat), sends at most 1 concise immediate
 *   acknowledgement when a multi-step tool call starts or thinking exceeds `4s`
 *   without any user-visible reply yet.
 * - On platforms with a strict short passive-reply `msg_id` cutoff (L3
 *   `getPlatformPassiveReplyWindowMs`, e.g. QQ = 5 min), schedules a single safety
 *   progress notice 45s prior to expiry so multi-minute tasks never vanish silently.
 *
 * ZERO hardcoded platform names — 100% driven by L3 capability queries.
 */
import {
  getPlatformPassiveReplyWindowMs,
  platformSupportsTurnReactions,
} from "../capabilities/index.js";
import type { WorldBindingRecord, WorldTurnProgressMode } from "../shared/vocabulary.js";
import type { ActiveSessionTurn, NormalizedFrame } from "./runtime-bridge.js";
import type { TurnDispatcherPort } from "./turn-progress.js";

export const DEFAULT_IMMEDIATE_ACK_DELAY_MS = 4_000;
export const DEFAULT_PASSIVE_WINDOW_SAFETY_MARGIN_MS = 45_000;

export interface TurnFeedbackTimings {
  immediateAckDelayMs?: number;
  passiveWindowSafetyDelayMs?: number;
  /** Allows unit tests without a live socket transport to exercise feedback guards deterministically. */
  forceEnable?: boolean;
}

export interface TurnFeedbackGuard {
  /** Records that a user-visible reply (e.g. opening text or final reply) was queued/sent. */
  markUserVisibleReplySent: () => void;
  /** Called on each real tool call; triggers immediate fallback ack on reactionless platforms. */
  onToolStep: () => void;
  /** Starts the fallback ack and short passive-window timers. */
  start: () => void;
  /** Cancels all pending feedback timers immediately on turn settle/abort. */
  stop: () => void;
}

export function createTurnFeedbackGuard(args: {
  port: TurnDispatcherPort;
  binding: WorldBindingRecord;
  frame: NormalizedFrame;
  activeTurn: ActiveSessionTurn;
  turnProgressMode: WorldTurnProgressMode;
  supportsLiveEdit: boolean;
  isSettled: () => boolean;
  enqueueFeedbackSend: (task: () => Promise<void>) => void;
  timings?: TurnFeedbackTimings;
}): TurnFeedbackGuard {
  const {
    port,
    binding,
    frame,
    activeTurn,
    turnProgressMode,
    supportsLiveEdit,
    isSettled,
    enqueueFeedbackSend,
    timings,
  } = args;

  const hasLiveTransport = Boolean(
    port.transportSupervisor.getTransport(binding.platform, binding.botId),
  );
  const activeChannelReady = hasLiveTransport || timings?.forceEnable === true;
  const needsFallbackAck =
    activeChannelReady &&
    binding.back !== "off" &&
    turnProgressMode !== "off" &&
    !supportsLiveEdit &&
    !platformSupportsTurnReactions(binding.platform);

  const passiveWindowMs = getPlatformPassiveReplyWindowMs(binding.platform);
  const needsPassiveWindowGuard =
    activeChannelReady &&
    binding.back === "reply" &&
    passiveWindowMs !== null;

  let userVisibleReplySent = false;
  let immediateAckSent = false;
  let windowNoticeSent = false;
  let ackTimer: ReturnType<typeof setTimeout> | null = null;
  let windowTimer: ReturnType<typeof setTimeout> | null = null;

  const clearAckTimer = () => {
    if (ackTimer) {
      clearTimeout(ackTimer);
      ackTimer = null;
    }
  };

  const clearWindowTimer = () => {
    if (windowTimer) {
      clearTimeout(windowTimer);
      windowTimer = null;
    }
  };

  const sendBestEffortNotice = (text: string, activitySummary: string) => {
    enqueueFeedbackSend(async () => {
      if (isSettled() || activeTurn.aborted) return;
      const fresh = port.worldState.findBinding(binding.name);
      if (!fresh || !fresh.enabled || fresh.back === "off" || fresh.sessionId !== binding.sessionId) {
        return;
      }
      const replyId =
        fresh.back === "reply" ? (frame.replyToMessageId ?? frame.eventId) : undefined;
      try {
        await port.deliverOutbound({
          binding: fresh,
          chatId: frame.chatId,
          threadId: frame.threadId,
          ...(replyId ? { replyToMessageId: replyId } : {}),
          ...(frame.metadata ? { metadata: frame.metadata } : {}),
          text,
          markdown: false,
          activitySummary,
        });
      } catch {
        // Best-effort UX feedback must never interrupt or fail the main turn.
      }
    });
  };

  const triggerImmediateAck = (reason: "tool_step" | "slow_start") => {
    if (!needsFallbackAck || userVisibleReplySent || immediateAckSent) return;
    if (isSettled() || activeTurn.aborted) return;
    immediateAckSent = true;
    clearAckTimer();
    const text =
      reason === "tool_step"
        ? "⏳ 收到，正在查看资料处理中，稍后回复…"
        : "⏳ 收到，正在思考处理中，稍后回复…";
    sendBestEffortNotice(text, `已向「${binding.chatLabel}」发送即时受理回执`);
  };

  const triggerPassiveWindowNotice = () => {
    if (!needsPassiveWindowGuard || windowNoticeSent || isSettled() || activeTurn.aborted) return;
    windowNoticeSent = true;
    clearWindowTimer();
    const minutes = Math.max(1, Math.round((passiveWindowMs ?? 300_000) / 60_000));
    const text =
      `⏳ 任务较复杂仍在后台继续处理，即将超过平台 ${minutes} 分钟被动回复时效；` +
      "完成后可在群里发一句「好了吗」查看结果，或前往电脑端待处理中心查看进度与审批。";
    sendBestEffortNotice(
      text,
      `已向「${binding.chatLabel}」发送被动回复窗口临期进度提示`,
    );
  };

  return {
    markUserVisibleReplySent: () => {
      userVisibleReplySent = true;
      clearAckTimer();
    },

    onToolStep: () => {
      triggerImmediateAck("tool_step");
    },

    start: () => {
      if (needsFallbackAck) {
        const ackDelayMs = Math.max(
          50,
          timings?.immediateAckDelayMs ?? DEFAULT_IMMEDIATE_ACK_DELAY_MS,
        );
        ackTimer = setTimeout(() => triggerImmediateAck("slow_start"), ackDelayMs);
      }
      if (needsPassiveWindowGuard && passiveWindowMs !== null) {
        const defaultSafetyDelay = Math.max(
          10_000,
          passiveWindowMs - DEFAULT_PASSIVE_WINDOW_SAFETY_MARGIN_MS,
        );
        const safetyDelayMs = Math.max(
          50,
          timings?.passiveWindowSafetyDelayMs ?? defaultSafetyDelay,
        );
        windowTimer = setTimeout(() => triggerPassiveWindowNotice(), safetyDelayMs);
      }
    },

    stop: () => {
      clearAckTimer();
      clearWindowTimer();
    },
  };
}
