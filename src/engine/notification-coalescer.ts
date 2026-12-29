/**
 * Attention-Aware Worker Notification Coalescer (L4).
 *
 * Protects human attention when multiple background Workers or Threads finish concurrently:
 * - Tracks per-scope human presence using latest inbound activity timestamp:
 *   - Active (`< 60s`): holds worker completion updates (`holding_updates`) and schedules
 *     a Quiet Wake after the user pauses typing, bounded by a Time Limit Wake so updates
 *     never starve indefinitely.
 *   - Present (`1m..30m`): delivers urgent (`failed` / `awaiting_human`) outcomes immediately;
 *     short-batches routine `completed` outcomes so simultaneous completions merge cleanly.
 *   - Away (`>= 30m`): holds routine completions for a single Catch-up Wake when the user
 *     returns (or when the away hold limit expires), avoiding fragmented notification spam.
 * - Formats all worker milestones into 3 clean outcomes: Needs You / Finished / Failed.
 * - Respects short passive-reply windows (L3 capability) so time-critical replies never expire.
 *
 * ZERO hardcoded platform names; injectable clock/timers for deterministic unit tests.
 */

import { getPlatformPassiveReplyWindowMs } from "../capabilities/index.js";
import type { WorldPlatform } from "../shared/vocabulary.js";

export type WorkerNotificationOutcome = "completed" | "awaiting_human" | "failed";

export type HumanPresenceState = "active" | "present" | "away";

export interface QueuedWorkerNotification {
  scopeKey: string;
  platform?: WorldPlatform;
  sessionId: string;
  outcome: WorkerNotificationOutcome;
  summary: string;
  branch?: string;
  prUrl?: string;
  prBound?: boolean;
  ciNote?: string;
  replyToMessageId?: string;
  isBackgroundTask?: boolean;
  createdAtMs: number;
}

export interface WorkerNotificationCoalescerOptions {
  deliver: (args: {
    scopeKey: string;
    text: string;
    replyToMessageId?: string;
    items: readonly QueuedWorkerNotification[];
  }) => Promise<void>;
  getLastHumanActivityMs?: (scopeKey: string) => number | null;
  now?: () => number;
  activeWindowMs?: number;
  awayThresholdMs?: number;
  quietDelayMs?: number;
  batchWindowMs?: number;
  maxHoldMs?: number;
  awayTimeLimitMs?: number;
  maxQueuedPerScope?: number;
}

export const DEFAULT_ACTIVE_WINDOW_MS = 60_000;
export const DEFAULT_AWAY_THRESHOLD_MS = 30 * 60_000;
export const DEFAULT_QUIET_DELAY_MS = 25_000;
export const DEFAULT_BATCH_WINDOW_MS = 6_000;
export const DEFAULT_MAX_HOLD_MS = 10 * 60_000;
export const DEFAULT_AWAY_TIME_LIMIT_MS = 30 * 60_000;
const DEFAULT_MAX_QUEUED_PER_SCOPE = 20;

interface ScopeQueueState {
  items: QueuedWorkerNotification[];
  firstEnqueuedAtMs: number;
  heldBecauseAway: boolean;
  flushTimer: ReturnType<typeof setTimeout> | null;
  maxHoldTimer: ReturnType<typeof setTimeout> | null;
}

function outcomeTitle(outcome: WorkerNotificationOutcome, isBackground?: boolean): string {
  if (outcome === "failed") return isBackground ? "后台任务执行失败" : "Worker 任务执行失败";
  if (outcome === "awaiting_human") return "需要你确认后继续";
  return isBackground ? "后台任务已完成" : "Worker 任务已完成";
}

function clipLine(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(1, maxChars - 1))}…`;
}

/** Formats a single worker outcome into a concise 3-category report (deliverables first). */
export function formatSingleWorkerNotification(item: QueuedWorkerNotification): string {
  if (item.isBackgroundTask && item.outcome === "completed" && !item.prUrl && !item.ciNote) {
    return item.summary.trim() || "后台任务已完成。";
  }
  const lines: string[] = [
    `[${outcomeTitle(item.outcome, item.isBackgroundTask)}]`,
  ];
  if (item.prUrl) {
    const note = item.ciNote
      ? `（${item.ciNote}）`
      : item.prBound
        ? "（已关联 PR 动态）"
        : "";
    lines.push(`PR：${item.prUrl}${note}`);
  } else if (item.branch) {
    lines.push(`分支：${item.branch}`);
  }
  if (item.summary.trim()) {
    lines.push(item.summary.trim().slice(0, 500));
  }
  return lines.join("\n");
}

/** Formats multiple coalesced worker outcomes into one distraction-free summary. */
export function formatCoalescedWorkerNotifications(
  items: readonly QueuedWorkerNotification[],
  opts?: { catchUp?: boolean },
): string {
  if (items.length === 0) return "";
  if (items.length === 1 && !opts?.catchUp) {
    return formatSingleWorkerNotification(items[0]!);
  }
  const header = opts?.catchUp
    ? `你离开期间共有 ${items.length} 项后台任务更新：`
    : `后台任务汇总（共 ${items.length} 项）：`;
  const bullets = items.map((item, idx) => {
    const tag =
      item.outcome === "failed"
        ? "失败"
        : item.outcome === "awaiting_human"
          ? "待确认"
          : "已完成";
    const deliverable = item.prUrl ? ` · ${item.prUrl}` : item.branch ? ` · 分支 ${item.branch}` : "";
    const ciPart = item.ciNote ? `（${item.ciNote}）` : "";
    const body = clipLine(item.summary, 160);
    return `${idx + 1}. [${tag}]${deliverable}${ciPart}${body ? ` — ${body}` : ""}`;
  });
  return [header, ...bullets].join("\n");
}

/** Classifies human presence in a scope based on elapsed idle time since last inbound message. */
export function classifyHumanPresence(
  lastHumanMs: number | null,
  nowMs: number,
  activeWindowMs = DEFAULT_ACTIVE_WINDOW_MS,
  awayThresholdMs = DEFAULT_AWAY_THRESHOLD_MS,
): HumanPresenceState {
  if (lastHumanMs === null || !Number.isFinite(lastHumanMs)) return "present";
  const idleMs = Math.max(0, nowMs - lastHumanMs);
  if (idleMs < activeWindowMs) return "active";
  if (idleMs >= awayThresholdMs) return "away";
  return "present";
}

export class WorkerNotificationCoalescer {
  private readonly queues = new Map<string, ScopeQueueState>();
  private readonly lastHumanByScope = new Map<string, number>();
  private readonly now: () => number;
  private readonly activeWindowMs: number;
  private readonly awayThresholdMs: number;
  private readonly quietDelayMs: number;
  private readonly batchWindowMs: number;
  private readonly maxHoldMs: number;
  private readonly awayTimeLimitMs: number;
  private readonly maxQueuedPerScope: number;
  private disposed = false;

  constructor(private readonly opts: WorkerNotificationCoalescerOptions) {
    this.now = opts.now ?? (() => Date.now());
    this.activeWindowMs = opts.activeWindowMs ?? DEFAULT_ACTIVE_WINDOW_MS;
    this.awayThresholdMs = opts.awayThresholdMs ?? DEFAULT_AWAY_THRESHOLD_MS;
    this.quietDelayMs = opts.quietDelayMs ?? DEFAULT_QUIET_DELAY_MS;
    this.batchWindowMs = opts.batchWindowMs ?? DEFAULT_BATCH_WINDOW_MS;
    this.maxHoldMs = opts.maxHoldMs ?? DEFAULT_MAX_HOLD_MS;
    this.awayTimeLimitMs = opts.awayTimeLimitMs ?? DEFAULT_AWAY_TIME_LIMIT_MS;
    this.maxQueuedPerScope = Math.max(2, opts.maxQueuedPerScope ?? DEFAULT_MAX_QUEUED_PER_SCOPE);
  }

  private resolveLastHumanMs(scopeKey: string): number | null {
    const tracked = this.lastHumanByScope.get(scopeKey) ?? null;
    const fromStore = this.opts.getLastHumanActivityMs?.(scopeKey) ?? null;
    if (tracked !== null && fromStore !== null) return Math.max(tracked, fromStore);
    return tracked ?? fromStore;
  }

  private clearTimers(state: ScopeQueueState): void {
    if (state.flushTimer) {
      clearTimeout(state.flushTimer);
      state.flushTimer = null;
    }
    if (state.maxHoldTimer) {
      clearTimeout(state.maxHoldTimer);
      state.maxHoldTimer = null;
    }
  }

  private scheduleFlush(scopeKey: string, state: ScopeQueueState, delayMs: number): void {
    if (this.disposed) return;
    if (state.flushTimer) clearTimeout(state.flushTimer);
    if (delayMs <= 0) {
      state.flushTimer = null;
      void this.flushScope(scopeKey);
      return;
    }
    state.flushTimer = setTimeout(() => {
      state.flushTimer = null;
      void this.flushScope(scopeKey);
    }, delayMs);
  }

  private ensureMaxHoldTimer(scopeKey: string, state: ScopeQueueState, limitMs: number): void {
    if (this.disposed || state.maxHoldTimer) return;
    const elapsed = Math.max(0, this.now() - state.firstEnqueuedAtMs);
    const remain = Math.max(0, limitMs - elapsed);
    state.maxHoldTimer = setTimeout(() => {
      state.maxHoldTimer = null;
      void this.flushScope(scopeKey);
    }, remain);
  }

  /** Records a human inbound message in `scopeKey`, extending Quiet Wake or releasing Away Catch-up. */
  recordUserActivity(scopeKey: string, atMs = this.now()): void {
    if (this.disposed) return;
    const prevMs = this.resolveLastHumanMs(scopeKey);
    this.lastHumanByScope.set(scopeKey, atMs);

    const state = this.queues.get(scopeKey);
    if (!state || state.items.length === 0) return;

    if (state.heldBecauseAway || (prevMs !== null && atMs - prevMs >= this.awayThresholdMs)) {
      // User returned after Away period -> deliver Catch-up summary right away
      void this.flushScope(scopeKey, { catchUp: true });
      return;
    }

    // Active conversation: push Quiet Wake out while bounded by maxHoldTimer
    this.ensureMaxHoldTimer(scopeKey, state, this.maxHoldMs);
    this.scheduleFlush(scopeKey, state, this.quietDelayMs);
  }

  /** Enqueues a worker milestone and applies presence-aware holding, batching, or immediate send. */
  async enqueue(item: QueuedWorkerNotification): Promise<"sent_now" | "held_active" | "batched_present" | "held_away"> {
    if (this.disposed) return "sent_now";
    const nowMs = this.now();
    const lastHuman = this.resolveLastHumanMs(item.scopeKey);
    const presence = classifyHumanPresence(lastHuman, nowMs, this.activeWindowMs, this.awayThresholdMs);

    let state = this.queues.get(item.scopeKey);
    if (!state) {
      state = {
        items: [],
        firstEnqueuedAtMs: nowMs,
        heldBecauseAway: false,
        flushTimer: null,
        maxHoldTimer: null,
      };
      this.queues.set(item.scopeKey, state);
    }
    state.items.push(item);
    if (state.items.length > this.maxQueuedPerScope) {
      state.items.shift();
    }

    // Short passive reply window protection (e.g. QQ 5m window): never let a reply expire while holding
    const passiveWindowMs = item.platform ? getPlatformPassiveReplyWindowMs(item.platform) : null;
    const urgentPassiveReply = Boolean(
      item.replyToMessageId && passiveWindowMs !== null && presence !== "away",
    );

    if (urgentPassiveReply) {
      await this.flushScope(item.scopeKey);
      return "sent_now";
    }

    if (presence === "active") {
      this.ensureMaxHoldTimer(item.scopeKey, state, this.maxHoldMs);
      this.scheduleFlush(item.scopeKey, state, this.quietDelayMs);
      return "held_active";
    }

    if (presence === "away") {
      state.heldBecauseAway = true;
      this.ensureMaxHoldTimer(item.scopeKey, state, this.awayTimeLimitMs);
      return "held_away";
    }

    // Present: urgent outcomes (failed / awaiting_human) send immediately; routine completions short-batch
    if (item.outcome !== "completed" || this.batchWindowMs <= 0) {
      await this.flushScope(item.scopeKey);
      return "sent_now";
    }

    this.ensureMaxHoldTimer(item.scopeKey, state, this.maxHoldMs);
    this.scheduleFlush(item.scopeKey, state, this.batchWindowMs);
    return "batched_present";
  }

  /** Flushes all pending worker notifications for `scopeKey` as one clean message. */
  async flushScope(scopeKey: string, opts?: { catchUp?: boolean }): Promise<number> {
    const state = this.queues.get(scopeKey);
    if (!state || state.items.length === 0) return 0;
    const items = state.items.splice(0, state.items.length);
    const wasAway = state.heldBecauseAway;
    this.clearTimers(state);
    this.queues.delete(scopeKey);

    const text = formatCoalescedWorkerNotifications(items, {
      catchUp: Boolean(opts?.catchUp || wasAway),
    });
    const replyToMessageId = items.length === 1 ? items[0]?.replyToMessageId : undefined;
    try {
      await this.opts.deliver({
        scopeKey,
        text,
        ...(replyToMessageId ? { replyToMessageId } : {}),
        items,
      });
    } catch {
      // Best-effort delivery; never crash caller
    }
    return items.length;
  }

  getPendingCount(scopeKey?: string): number {
    if (scopeKey) return this.queues.get(scopeKey)?.items.length ?? 0;
    let total = 0;
    for (const s of this.queues.values()) total += s.items.length;
    return total;
  }

  dispose(): void {
    this.disposed = true;
    for (const state of this.queues.values()) this.clearTimers(state);
    this.queues.clear();
  }
}
