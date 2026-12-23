/**
 * L3-Driven Short Passive-Reply Window Expiry Guard.
 *
 * Responsibilities:
 * - On platforms with a strict short passive-reply `msg_id` cutoff (L3
 *   `getPlatformPassiveReplyWindowMs`, e.g. QQ = 5 min), schedules a single safety
 *   progress notice 45s prior to expiry so multi-minute background tasks never vanish
 *   silently after the platform window closes.
 * - Deliberately NEVER injects robotic hardcoded immediate greetings on normal turns:
 *   natural pre-tool replies are authored by the Agent itself (flushed via Pre-Tool
 *   Opening Text Flush or explicit `world_send_message`).
 *
 * ZERO hardcoded platform names — 100% driven by L3 capability queries.
 */
import { getPlatformPassiveReplyWindowMs } from "../capabilities/index.js";
import type { WorldBindingRecord } from "../shared/vocabulary.js";
import type { ActiveSessionTurn, NormalizedFrame } from "./runtime-bridge.js";
import type { TurnDispatcherPort } from "./turn-progress.js";

export const DEFAULT_PASSIVE_WINDOW_SAFETY_MARGIN_MS = 45_000;

export interface TurnFeedbackTimings {
  passiveWindowSafetyDelayMs?: number;
  /** Allows unit tests without a live socket transport to exercise the TTL guard deterministically. */
  forceEnable?: boolean;
}

export interface TurnFeedbackGuard {
  /** Starts the short passive-reply window safety timer (when applicable). */
  start: () => void;
  /** Cancels any pending safety timer immediately on turn settle/abort. */
  stop: () => void;
}

export function createTurnFeedbackGuard(args: {
  port: TurnDispatcherPort;
  binding: WorldBindingRecord;
  frame: NormalizedFrame;
  activeTurn: ActiveSessionTurn;
  isSettled: () => boolean;
  enqueueFeedbackSend: (task: () => Promise<void>) => void;
  timings?: TurnFeedbackTimings;
}): TurnFeedbackGuard {
  const {
    port,
    binding,
    frame,
    activeTurn,
    isSettled,
    enqueueFeedbackSend,
    timings,
  } = args;

  const hasLiveTransport = Boolean(
    port.transportSupervisor.getTransport(binding.platform, binding.botId),
  );
  const activeChannelReady = hasLiveTransport || timings?.forceEnable === true;
  const passiveWindowMs = getPlatformPassiveReplyWindowMs(binding.platform);
  const needsPassiveWindowGuard =
    activeChannelReady &&
    binding.back === "reply" &&
    passiveWindowMs !== null;

  let windowNoticeSent = false;
  let windowTimer: ReturnType<typeof setTimeout> | null = null;

  const clearWindowTimer = () => {
    if (windowTimer) {
      clearTimeout(windowTimer);
      windowTimer = null;
    }
  };

  const triggerPassiveWindowNotice = () => {
    if (!needsPassiveWindowGuard || windowNoticeSent || isSettled() || activeTurn.aborted) return;
    windowNoticeSent = true;
    clearWindowTimer();
    const minutes = Math.max(1, Math.round((passiveWindowMs ?? 300_000) / 60_000));
    const text =
      `⏳ 后台任务仍在继续处理，即将超过平台 ${minutes} 分钟被动回复时效；` +
      "完成后可在群里发一句「好了吗」查看结果，或前往电脑端查看进度。";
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
          activitySummary: `已向「${binding.chatLabel}」发送被动回复窗口临期进度提示`,
        });
      } catch {
        // Best-effort TTL notice must never interrupt or fail the main turn.
      }
    });
  };

  return {
    start: () => {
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
      clearWindowTimer();
    },
  };
}
