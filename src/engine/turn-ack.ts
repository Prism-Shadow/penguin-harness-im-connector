/**
 * Agent-Aware IM Runtime Heartbeat & Short-Window TTL Awareness.
 *
 * Responsibilities:
 * - ZERO hardcoded robotic messages sent directly to IM behind the Agent's back.
 * - While an IM turn is actively running across ANY tool (host `exec_command`,
 *   `read_file`, `write_file`, `browser`, or `world_*`), monitors wall-clock silence:
 *   1) Stepped silent-work heartbeat (first trigger at 45s so multi-step tool chains
 *      never sit silent, then 60s backoff, up to 2 reminders per turn): steers an
 *      actionable reminder via `steerIfBusy: true` asking the Agent to call
 *      `world_send_message(text="...")` with a brief natural progress update.
 *   2) Compaction pause & single-unconsumed dedupe: NEVER stacks duplicate reminders
 *      while `activeTurn.inCompaction` or `activeTurn.pendingHeartbeatSteer` is true.
 *   3) Short passive-reply window urgency (L3 `getPlatformPassiveReplyWindowMs`,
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

export const DEFAULT_INITIAL_SILENT_HEARTBEAT_MS = 45_000;
export const DEFAULT_SILENT_HEARTBEAT_INTERVAL_MS = 60_000;
export const DEFAULT_MAX_SILENT_HEARTBEATS = 2;
export const DEFAULT_PASSIVE_WINDOW_URGENT_MARGIN_MS = 75_000;

export interface TurnFeedbackTimings {
  /** Override first silent-work trigger delay (ms, default 45s). */
  initialSilentHeartbeatMs?: number;
  /** Override subsequent silent-work heartbeat interval (ms, default 60s). */
  silentHeartbeatIntervalMs?: number;
  /** Maximum silent-work heartbeat steers per turn (default 2). */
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

function buildSilentHeartbeatReminder(elapsedSec: number, latestStep?: string): string {
  const stepHint = latestStep ? `，当前步骤：${latestStep}` : "";
  return (
    `[World 运行时时钟提醒] 当前 IM 任务已静默执行约 ${elapsedSec} 秒（群里尚未看到进展${stepHint}）。` +
    "若你仍在执行耗时步骤且尚未给出最终结论，请调用 world_send_message(text='...') 用自然口吻向群聊同步 1 句真实进展（超数分钟任务建议委托隔离 subagent（如宿主支持）或调用 world_handover_scope(action='background')）；" +
    "若你上一条已经输出了完整最终正文（即使尚未出现在历史库中，系统会在本轮结束时自动原路发出），请直接回复 NO_REPLY 结束，切勿调用 world_read_history 复查或重复发送。"
  );
}

function buildPassiveWindowUrgencyReminder(minutes: number, remainSec: number): string {
  return (
    `[World 平台时效提醒] 当前平台被动回复窗口（${minutes} 分钟）仅剩约 ${remainSec} 秒。` +
    "请立即先调用 world_send_message(text='...') 用你自己的自然口吻向群聊发出阶段汇报（或切后台任务），避免超时后无法直接回复原消息。"
  );
}

function resolveHeartbeatTimings(
  port: TurnDispatcherPort,
  binding: WorldBindingRecord,
  timings?: TurnFeedbackTimings,
) {
  const hasLiveTransport = Boolean(
    port.transportSupervisor.getTransport(binding.platform, binding.botId),
  );
  const subsequentIntervalMs = Math.max(
    40,
    timings?.silentHeartbeatIntervalMs ?? DEFAULT_SILENT_HEARTBEAT_INTERVAL_MS,
  );
  const initialIntervalMs = Math.max(
    40,
    timings?.initialSilentHeartbeatMs ??
      timings?.silentHeartbeatIntervalMs ??
      DEFAULT_INITIAL_SILENT_HEARTBEAT_MS,
  );
  return {
    activeChannelReady: hasLiveTransport || timings?.forceEnable === true,
    passiveWindowMs: getPlatformPassiveReplyWindowMs(binding.platform),
    subsequentIntervalMs,
    initialIntervalMs,
    maxSilentHeartbeats: Math.max(0, timings?.maxSilentHeartbeats ?? DEFAULT_MAX_SILENT_HEARTBEATS),
    passiveWindowSafetyDelayMs: timings?.passiveWindowSafetyDelayMs,
  };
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
  const {
    activeChannelReady,
    passiveWindowMs,
    subsequentIntervalMs,
    initialIntervalMs,
    maxSilentHeartbeats,
    passiveWindowSafetyDelayMs,
  } = resolveHeartbeatTimings(port, binding, timings);

  let silentSentCount = 0;
  let lastTtlSteerBaselineMs = -1;
  let silentTimer: ReturnType<typeof setTimeout> | null = null;
  let windowTimer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;

  const clearTimers = () => {
    if (silentTimer) { clearTimeout(silentTimer); silentTimer = null; }
    if (windowTimer) { clearTimeout(windowTimer); windowTimer = null; }
  };

  const currentThresholdMs = () => (silentSentCount === 0 ? initialIntervalMs : subsequentIntervalMs);

  const scheduleNextSilentCheck = (delayMs: number) => {
    if (stopped || isSettled() || activeTurn.aborted || silentSentCount >= maxSilentHeartbeats) return;
    silentTimer = setTimeout(() => { void checkSilentHeartbeat(); }, Math.max(25, delayMs));
  };

  const checkSilentHeartbeat = async () => {
    silentTimer = null;
    if (stopped || isSettled() || activeTurn.aborted || silentSentCount >= maxSilentHeartbeats) return;

    // Stop silent-work timer once the turn has already delivered a visible reply,
    // or when a live_edit progress card is already projecting step descriptions in-place.
    if (activeTurn.repliedInTurn === true || activeTurn.liveEditProgressActive === true) return;

    // Pause during host context compaction, single-shot 0-tool replies, finalized draft replies,
    // and never stack duplicate unconsumed heartbeats.
    if (
      activeTurn.inCompaction === true ||
      activeTurn.pendingHeartbeatSteer === true ||
      activeTurn.hasDraftReply === true ||
      activeTurn.stepCount <= 0
    ) {
      scheduleNextSilentCheck(Math.min(subsequentIntervalMs, 10_000));
      return;
    }

    const nowMs = port.now();
    const thresholdMs = currentThresholdMs();
    const lastSpokeAt = activeTurn.lastUserVisibleSendAtMs ?? activeTurn.startedAtMs;
    const elapsedSilentMs = nowMs - lastSpokeAt;
    if (elapsedSilentMs < thresholdMs) {
      scheduleNextSilentCheck(thresholdMs - elapsedSilentMs);
      return;
    }

    const elapsedSec = Math.max(1, Math.round(elapsedSilentMs / 1000));
    const steered = await trySteerInternalReminder(
      port,
      activeTurn,
      buildSilentHeartbeatReminder(elapsedSec, activeTurn.latestToolProgressLabel),
    );
    if (steered) {
      silentSentCount += 1;
      activeTurn.pendingHeartbeatSteer = true;
      activeTurn.lastNudgeAtMs = port.now();
      activeTurn.lastUserVisibleSendAtMs = port.now();
    }
    scheduleNextSilentCheck(subsequentIntervalMs);
  };

  const schedulePassiveWindowUrgency = () => {
    if (stopped || isSettled() || activeTurn.aborted) return;
    if (!activeChannelReady || binding.back !== "reply" || passiveWindowMs === null) return;

    const baselineMs = activeTurn.replyWindowResetAtMs ?? activeTurn.startedAtMs;
    if (lastTtlSteerBaselineMs === baselineMs) return;

    const defaultDelay = Math.max(10_000, passiveWindowMs - DEFAULT_PASSIVE_WINDOW_URGENT_MARGIN_MS);
    const targetDelayMs = passiveWindowSafetyDelayMs ?? defaultDelay;
    const elapsedSinceBaseline = Math.max(0, port.now() - baselineMs);
    const remainingDelay = Math.max(40, targetDelayMs - elapsedSinceBaseline);

    windowTimer = setTimeout(() => { void triggerPassiveWindowSteer(baselineMs); }, remainingDelay);
  };

  const triggerPassiveWindowSteer = async (scheduledBaselineMs: number) => {
    windowTimer = null;
    if (stopped || isSettled() || activeTurn.aborted || passiveWindowMs === null) return;
    if (activeTurn.repliedInTurn === true) return;

    const latestBaseline = activeTurn.replyWindowResetAtMs ?? activeTurn.startedAtMs;
    if (latestBaseline > scheduledBaselineMs) {
      schedulePassiveWindowUrgency();
      return;
    }
    if (activeTurn.inCompaction === true) {
      windowTimer = setTimeout(() => { void triggerPassiveWindowSteer(scheduledBaselineMs); }, Math.min(subsequentIntervalMs, 5_000));
      return;
    }

    lastTtlSteerBaselineMs = latestBaseline;
    const minutes = Math.max(1, Math.round(passiveWindowMs / 60_000));
    const remainSec = Math.max(15, Math.round((passiveWindowMs - (port.now() - latestBaseline)) / 1000));
    const steered = await trySteerInternalReminder(
      port,
      activeTurn,
      buildPassiveWindowUrgencyReminder(minutes, remainSec),
    );
    if (steered) activeTurn.lastNudgeAtMs = port.now();
  };

  return {
    start: () => {
      if (!activeChannelReady || binding.back === "off") return;
      scheduleNextSilentCheck(initialIntervalMs);
      schedulePassiveWindowUrgency();
    },
    stop: () => {
      stopped = true;
      clearTimers();
    },
  };
}
