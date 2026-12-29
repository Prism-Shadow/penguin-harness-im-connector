/**
 * Event-Driven PR CI Cross-Turn Watcher (L4).
 *
 * Allows a background or handover code Worker that opened a GitHub PR to keep its
 * task alive across turns without occupying the foreground session or interrupting
 * the user with raw progress:
 * - Polls ONLY active Worker-created PRs via existing L2 `github.pr.checks` (zero idle quota).
 * - While checks are pending/in_progress -> silent.
 * - On check failure (up to `maxAutoFixAttempts`, default 2) -> wakes ONLY the Worker
 *   session with failing check details so it can fix & push autonomously.
 * - On all checks green -> auto-unsubscribes and reports `[任务已完成]` via coalescer.
 * - On failure after max auto-fix attempts -> auto-unsubscribes and escalates to human.
 * - If a repo has no CI checks configured after grace polls -> cleanly unsubscribes.
 */

import { userText } from "@prismshadow/penguin-core";
import {
  buildGitHubScopeKey,
  type WorldActivityEntry,
  type WorldPlatform,
} from "../shared/vocabulary.js";
import {
  dispatchRunnerTask,
  type ActivityRecordInput,
  type WorldTaskRunnerPort,
} from "./runtime-bridge.js";
import type { WorkerNotificationOutcome } from "./notification-coalescer.js";

export interface PrCheckRunItem {
  name: string;
  status: string;
  conclusion: string | null;
  htmlUrl?: string;
}

export interface PrStatusItem {
  context: string;
  state: string;
  description?: string;
  targetUrl?: string;
}

export interface PrChecksSnapshot {
  ok: boolean;
  passed: number;
  failed: number;
  pending: number;
  checkRuns: PrCheckRunItem[];
  statuses: PrStatusItem[];
}

export interface WatchWorkerPrCiInput {
  sessionId: string;
  scopeKey: string;
  notifyScopeKey?: string;
  notifyPlatform?: WorldPlatform;
  replyToMessageId?: string;
  isBackgroundTask?: boolean;
  branch?: string;
  owner: string;
  repo: string;
  prNumber: number;
  prUrl: string;
  initialSummary: string;
}

export interface WatchWorkerPrCiHost {
  activeWatchers: Set<() => void>;
  runner: WorldTaskRunnerPort;
  fetchPrChecks: (args: {
    botId: string;
    scopeKey: string;
    owner: string;
    repo: string;
    prNumber: number;
  }) => Promise<PrChecksSnapshot | null>;
  findGitHubBotId: () => string | null;
  updateWorkerStatus: (args: {
    sessionId: string;
    scopeKey: string;
    status: "running" | "completed" | "failed" | "awaiting_human";
    summary: string;
    prUrl: string;
  }) => void;
  notifyOutcome: (args: {
    scopeKey: string;
    platform?: WorldPlatform;
    sessionId: string;
    outcome: WorkerNotificationOutcome;
    summary: string;
    branch?: string;
    prUrl: string;
    ciNote: string;
    replyToMessageId?: string;
    isBackgroundTask?: boolean;
  }) => Promise<void>;
  recordActivity: (input: ActivityRecordInput) => WorldActivityEntry;
}

export interface PrCiWatcherTimings {
  initialDelayMs?: number;
  pollIntervalMs?: number;
  maxPolls?: number;
  noChecksGracePolls?: number;
  maxAutoFixAttempts?: number;
}

const DEFAULT_INITIAL_DELAY_MS = 25_000;
const DEFAULT_POLL_INTERVAL_MS = 45_000;
const DEFAULT_MAX_POLLS = 24;
const DEFAULT_NO_CHECKS_GRACE_POLLS = 3;
const DEFAULT_MAX_AUTO_FIX_ATTEMPTS = 2;

function summarizeFailedChecks(snap: PrChecksSnapshot): string {
  const names: string[] = [];
  for (const r of snap.checkRuns) {
    if (
      r.status === "completed" &&
      r.conclusion &&
      r.conclusion !== "success" &&
      r.conclusion !== "neutral" &&
      r.conclusion !== "skipped"
    ) {
      names.push(`${r.name || "check"}(${r.conclusion})${r.htmlUrl ? ` ${r.htmlUrl}` : ""}`);
    }
  }
  for (const s of snap.statuses) {
    if (s.state !== "success" && s.state !== "pending") {
      names.push(`${s.context || "status"}(${s.state})${s.description ? `: ${s.description}` : ""}`);
    }
  }
  return names.length > 0 ? names.slice(0, 6).join("; ") : `${snap.failed} 项检查未通过`;
}

/**
 * Starts a bounded, self-disposing CI watcher for a Worker's newly created PR.
 * Returns a disposer function (also registered in `host.activeWatchers`).
 */
export function startWorkerPrCiWatcher(
  host: WatchWorkerPrCiHost,
  input: WatchWorkerPrCiInput,
  timings?: PrCiWatcherTimings,
): () => void {
  const ghBotId = host.findGitHubBotId();
  if (!ghBotId) return () => {};

  const prScopeKey = buildGitHubScopeKey({
    botId: ghBotId,
    owner: input.owner,
    repo: input.repo,
    resourceKind: "pr",
    number: input.prNumber,
  });

  const initialDelayMs = Math.max(10, timings?.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS);
  const pollIntervalMs = Math.max(10, timings?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
  const maxPolls = Math.max(1, timings?.maxPolls ?? DEFAULT_MAX_POLLS);
  const noChecksGracePolls = Math.max(1, timings?.noChecksGracePolls ?? DEFAULT_NO_CHECKS_GRACE_POLLS);
  const maxAutoFixAttempts = Math.max(0, timings?.maxAutoFixAttempts ?? DEFAULT_MAX_AUTO_FIX_ATTEMPTS);

  let stopped = false;
  let pollCount = 0;
  let emptyCheckPolls = 0;
  let autoFixAttempts = 0;
  let lastFailureSignature = "";
  let timer: ReturnType<typeof setTimeout> | null = null;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    host.activeWatchers.delete(stop);
  };

  const scheduleNext = (delayMs: number) => {
    if (stopped) return;
    timer = setTimeout(() => {
      timer = null;
      void tick();
    }, delayMs);
  };

  const emitFinal = async (
    outcome: WorkerNotificationOutcome,
    ciNote: string,
    summary: string,
  ) => {
    stop();
    host.updateWorkerStatus({
      sessionId: input.sessionId,
      scopeKey: input.scopeKey,
      status: outcome === "failed" ? "failed" : "completed",
      summary,
      prUrl: input.prUrl,
    });
    if (!input.notifyScopeKey) return;
    await host.notifyOutcome({
      scopeKey: input.notifyScopeKey,
      ...(input.notifyPlatform ? { platform: input.notifyPlatform } : {}),
      sessionId: input.sessionId,
      outcome,
      summary,
      ...(input.branch ? { branch: input.branch } : {}),
      prUrl: input.prUrl,
      ciNote,
      ...(input.replyToMessageId ? { replyToMessageId: input.replyToMessageId } : {}),
      ...(input.isBackgroundTask ? { isBackgroundTask: true } : {}),
    });
  };

  const tick = async () => {
    if (stopped) return;
    pollCount += 1;
    if (pollCount > maxPolls) {
      stop();
      return;
    }

    // Wait while the Worker is currently mid-turn fixing an earlier CI failure
    if (host.runner.statusOf(input.sessionId) === "running") {
      scheduleNext(pollIntervalMs);
      return;
    }

    let snap: PrChecksSnapshot | null = null;
    try {
      snap = await host.fetchPrChecks({
        botId: ghBotId,
        scopeKey: prScopeKey,
        owner: input.owner,
        repo: input.repo,
        prNumber: input.prNumber,
      });
    } catch {
      snap = null;
    }
    if (stopped) return;

    if (!snap || !snap.ok) {
      scheduleNext(pollIntervalMs);
      return;
    }

    const total = snap.passed + snap.failed + snap.pending;
    if (total === 0) {
      emptyCheckPolls += 1;
      if (emptyCheckPolls >= noChecksGracePolls) {
        // Repository has no CI checks registered -> conclude cleanly without spamming
        stop();
        return;
      }
      scheduleNext(pollIntervalMs);
      return;
    }

    if (snap.pending > 0 && snap.failed === 0) {
      scheduleNext(pollIntervalMs);
      return;
    }

    if (snap.failed === 0 && snap.passed > 0) {
      const msg = `PR ${input.owner}/${input.repo}#${input.prNumber} 全部 ${snap.passed} 项 CI 检查已通过，可进行审阅或合并。`;
      host.recordActivity({
        kind: "action",
        status: "ok",
        platform: "github",
        scopeKey: prScopeKey,
        sessionId: input.sessionId,
        summary: msg,
      });
      await emitFinal("completed", `CI 全绿 ${snap.passed}/${snap.passed}`, msg);
      return;
    }

    // One or more checks failed
    const failSummary = summarizeFailedChecks(snap);
    const sig = `${snap.failed}:${failSummary}`;
    if (sig === lastFailureSignature && snap.pending > 0) {
      scheduleNext(pollIntervalMs);
      return;
    }
    lastFailureSignature = sig;

    if (autoFixAttempts < maxAutoFixAttempts) {
      autoFixAttempts += 1;
      const wakePrompt = [
        `[World PR CI 自动唤醒 · 第 ${autoFixAttempts}/${maxAutoFixAttempts} 次]`,
        `你创建的 PR ${input.prUrl} 有 CI 检查未通过：${failSummary}`,
        "请直接拉取/排查失败原因，在当前隔离工作树中修复并推送新提交；修复完成后保持简短总结即可，系统会继续监测 CI 直到通过。",
      ].join("\n");
      host.updateWorkerStatus({
        sessionId: input.sessionId,
        scopeKey: input.scopeKey,
        status: "running",
        summary: `CI 失败自动修复中（第 ${autoFixAttempts}/${maxAutoFixAttempts} 次）：${failSummary.slice(0, 300)}`,
        prUrl: input.prUrl,
      });
      host.recordActivity({
        kind: "action",
        status: "warning",
        platform: "github",
        scopeKey: prScopeKey,
        sessionId: input.sessionId,
        summary: `PR #${input.prNumber} CI 失败，已静默唤醒 Worker 自动修复（第 ${autoFixAttempts}/${maxAutoFixAttempts} 次）`,
        detail: failSummary.slice(0, 240),
      });
      try {
        await dispatchRunnerTask(host.runner, input.sessionId, [userText(wakePrompt)], {
          queueIfBusy: true,
        });
      } catch {
        // If dispatch fails, next tick or escalation handles it
      }
      scheduleNext(pollIntervalMs);
      return;
    }

    const escSummary = `PR ${input.owner}/${input.repo}#${input.prNumber} 经过 ${autoFixAttempts} 次自动修复后 CI 仍未通过，需要人工介入：${failSummary}`;
    host.recordActivity({
      kind: "action",
      status: "error",
      platform: "github",
      scopeKey: prScopeKey,
      sessionId: input.sessionId,
      summary: `PR #${input.prNumber} CI 连续失败，已停止自动重试并升级通知人类`,
      detail: failSummary.slice(0, 240),
    });
    await emitFinal("failed", `CI 失败 ${snap.failed} 项`, escSummary);
  };

  host.activeWatchers.add(stop);
  scheduleNext(initialDelayMs);
  return stop;
}
