/**
 * Agent-Aware IM Runtime Heartbeat & Short-Window TTL Awareness.
 *
 * Responsibilities:
 * - ZERO hardcoded robotic messages sent directly to IM behind the Agent's back.
 * - While an IM turn is actively running across ANY tool (host `exec_command`,
 *   `read_file`, `write_file`, `browser`, or `world_*`), monitors wall-clock silence:
 *   1) Silent-work heartbeat (default 45s, up to 3 gentle reminders per turn):
 *      steers a lightweight internal clock reminder into the running Agent via
 *      `steerIfBusy: true` so the Agent itself narrates a natural progress update.
 *   2) Short passive-reply window urgency (L3 `getPlatformPassiveReplyWindowMs`,
 *      e.g. QQ 5 min -> fires ~75s before cutoff): steers 1 high-priority internal
 *      TTL reminder so the Agent itself speaks or hands off before expiry.
 * - Uses `queueIfBusy: false, steerIfBusy: true` so a heartbeat racing with turn
 *   completion NEVER spawns an orphan follow-up turn.
 *
 * ZERO hardcoded platform names — 100% driven by L3 capability queries.
 */
import { userText } from "@prismshadow/penguin-core";
import { getPlatformPassiveReplyWindowMs } from "../capabilities/index.js";
import type { WorldBindingRecord } from "../shared/vocabulary.js";
import {
  dispatchRunnerTask,
  type ActiveSessionTurn,
  type NormalizedFrame,
} from "./runtime-bridge.js";
import type { TurnDispatcherPort } from "./turn-progress.js";

export const DEFAULT_SILENT_HEARTBEAT_INTERVAL_MS = 45_000;
export const DEFAULT_MAX_SILENT_HEARTBEATS = 3;
export const DEFAULT_PASSIVE_WINDOW_URGENT_MARGIN_MS = 75_000;

export interface TurnFeedbackTimings {
  /** Override interval (ms) for silent-work Agent-aware heartbeat steering. */
  silentHeartbeatIntervalMs?: number;
  /** Maximum silent-work heartbeat steers per turn (default 3). */
  maxSilentHeartbeats?: number;
  /** Override delay (ms) before firing the short passive-reply window urgency steer. */
  passiveWindowSafetyDelayMs?: number;
  /** Allows unit tests without a live socket transport to exercise timers deterministically. */
  forceEnable?: boolean;
}

export interface TurnFeedbackGuard {
  /** Starts the Agent-aware silent-work heartbeat and short-TTL awareness timers. */
  start: () => void;
  /** Cancels all pending heartbeat timers immediately on turn settle/abort. */
  stop: () => void;
}

async function trySteerInternalReminder(
  port: TurnDispatcherPort,
  activeTurn: ActiveSessionTurn,
  text: string,
): Promise<boolean> {
  if (activeTurn.aborted) return false;
  try {
    if (port.runner.statusOf(activeTurn.sessionId) !== "running") return false;
    const res = await dispatchRunnerTask(
      port.runner,
      activeTurn.sessionId,
      [userText(text)],
      { queueIfBusy: false, steerIfBusy: true },
    );
    return res?.steered === true;
  } catch {
    // Expected when the turn settled between status check and steer dispatch; never fail the turn.
    return false;
  }
}

export function createTurnFeedbackGuard(args: {
  port: TurnDispatcherPort;
  binding: WorldBindingRecord;
  frame: NormalizedFrame;
  activeTurn: ActiveSessionTurn;
  isSettled: () => boolean;
  /** Retained for signature compatibility; Agent-aware guard never injects direct IM text. */
  enqueueFeedbackSend?: (task: () => Promise<void>) => void;
  timings?: TurnFeedbackTimings;
}): TurnFeedbackGuard {
  const { port, binding, activeTurn, isSettled, timings } = args;

  const hasLiveTransport = Boolean(
    port.transportSupervisor.getTransport(binding.platform, binding.botId),
  );
  const activeChannelReady = hasLiveTransport || timings?.forceEnable === true;
  const passiveWindowMs = getPlatformPassiveReplyWindowMs(binding.platform);
  const silentIntervalMs = Math.max(
    40,
    timings?.silentHeartbeatIntervalMs ?? DEFAULT_SILENT_HEARTBEAT_INTERVAL_MS,
  );
  const maxSilentHeartbeats = Math.max(
    0,
    timings?.maxSilentHeartbeats ?? DEFAULT_MAX_SILENT_HEARTBEATS,
  );

  let silentSentCount = 0;
  let lastTtlSteerBaselineMs = -1;
  let silentTimer: ReturnType<typeof setTimeout> | null = null;
  let windowTimer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;

  const clearTimers = () => {
    if (silentTimer) {
      clearTimeout(silentTimer);
      silentTimer = null;
    }
    if (windowTimer) {
      clearTimeout(windowTimer);
      windowTimer = null;
    }
  };

  const scheduleNextSilentCheck = (delayMs: number) => {
    if (stopped || isSettled() || activeTurn.aborted) return;
    if (silentSentCount >= maxSilentHeartbeats) return;
    silentTimer = setTimeout(() => {
      void checkSilentHeartbeat();
    }, Math.max(25, delayMs));
  };

  const checkSilentHeartbeat = async () => {
    silentTimer = null;
    if (stopped || isSettled() || activeTurn.aborted) return;
    if (silentSentCount >= maxSilentHeartbeats) return;

    const nowMs = port.now();
    const lastSpokeAt = activeTurn.lastUserVisibleSendAtMs ?? activeTurn.startedAtMs;
    const elapsedSilentMs = nowMs - lastSpokeAt;
    if (elapsedSilentMs < silentIntervalMs) {
      scheduleNextSilentCheck(silentIntervalMs - elapsedSilentMs);
      return;
    }

    const elapsedSec = Math.max(1, Math.round(elapsedSilentMs / 1000));
    const reminder =
      `[World 运行时时钟提醒] 当前 IM 任务已静默执行约 ${elapsedSec} 秒（期间未向群聊输出可见消息）。` +
      "请顺手用你自己的自然口吻简短同步一句当前真实进展，说完继续手头工作即可；若剩余步骤仍需数分钟，也可说明进度或用 world_handover_scope(action='background') 释放前台。";
    const steered = await trySteerInternalReminder(port, activeTurn, reminder);
    if (steered) {
      silentSentCount += 1;
      activeTurn.lastNudgeAtMs = port.now();
      activeTurn.lastUserVisibleSendAtMs = port.now();
    }
    scheduleNextSilentCheck(silentIntervalMs);
  };

  const schedulePassiveWindowUrgency = () => {
    if (stopped || isSettled() || activeTurn.aborted) return;
    if (!activeChannelReady || binding.back !== "reply" || passiveWindowMs === null) return;

    const baselineMs = activeTurn.replyWindowResetAtMs ?? activeTurn.startedAtMs;
    if (lastTtlSteerBaselineMs === baselineMs) return;

    const defaultDelay = Math.max(
      10_000,
      passiveWindowMs - DEFAULT_PASSIVE_WINDOW_URGENT_MARGIN_MS,
    );
    const targetDelayMs = timings?.passiveWindowSafetyDelayMs ?? defaultDelay;
    const elapsedSinceBaseline = Math.max(0, port.now() - baselineMs);
    const remainingDelay = Math.max(40, targetDelayMs - elapsedSinceBaseline);

    windowTimer = setTimeout(() => {
      void triggerPassiveWindowSteer(baselineMs);
    }, remainingDelay);
  };

  const triggerPassiveWindowSteer = async (scheduledBaselineMs: number) => {
    windowTimer = null;
    if (stopped || isSettled() || activeTurn.aborted || passiveWindowMs === null) return;

    // If a fresh user steer refreshed the passive-reply window, reschedule against the newer baseline.
    const latestBaseline = activeTurn.replyWindowResetAtMs ?? activeTurn.startedAtMs;
    if (latestBaseline > scheduledBaselineMs) {
      schedulePassiveWindowUrgency();
      return;
    }

    lastTtlSteerBaselineMs = latestBaseline;
    const minutes = Math.max(1, Math.round(passiveWindowMs / 60_000));
    const remainSec = Math.max(
      15,
      Math.round((passiveWindowMs - (port.now() - latestBaseline)) / 1000),
    );
    const reminder =
      `[World 平台时效提醒] 当前平台被动回复窗口（${minutes} 分钟）仅剩约 ${remainSec} 秒。` +
      "请立即用你自己的自然口吻向群聊发出阶段汇报（或切后台任务），避免超时后无法直接回复原消息。";
    const steered = await trySteerInternalReminder(port, activeTurn, reminder);
    if (steered) {
      activeTurn.lastNudgeAtMs = port.now();
    }
  };

  return {
    start: () => {
      if (!activeChannelReady || binding.back === "off") return;
      scheduleNextSilentCheck(silentIntervalMs);
      schedulePassiveWindowUrgency();
    },

    stop: () => {
      stopped = true;
      clearTimers();
    },
  };
}
