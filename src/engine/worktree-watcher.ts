/**
 * World Worker Session Watcher & Completion Reporter.
 *
 * Extracted from `worktree-workers.ts` to keep modules cohesive and well below the 900-line ceiling.
 * Handles Worker run view enrichment, PR auto-binding, and channel stream watching/completion delivery.
 */
import { userText, type AmspRecord } from "@prismshadow/penguin-core";
import type { MessagingHistory, WorldState } from "../storage/index.js";
import {
  buildGitHubScopeKey,
  type WorldActivityEntry,
  type WorldBindingRecord,
  type WorldPlatform,
  type WorldWorkerRunRecord,
  type WorldWorkerRunStatus,
} from "../shared/vocabulary.js";
import {
  formatSingleWorkerNotification,
  type QueuedWorkerNotification,
} from "./notification-coalescer.js";
import type { WatchWorkerPrCiInput } from "./pr-ci-watcher.js";
import {
  asNonEmptyString,
  dispatchRunnerTask,
  isNoReplyText,
  isWorldPlatform,
  sanitizeSlug,
  toFallbackMarkdown,
  WATCHER_SAFETY_TTL_MS,
  type ActivityRecordInput,
  type WorldChannelEvent,
  type WorldCreateSessionArgs,
  type WorldDefaultProjectAgent,
  type WorldProactiveSendArgs,
  type WorldProactiveSendResult,
  type WorldSessionChannelsPort,
  type WorldSessionLookup,
  type WorldSessionRecord,
  type WorldTaskRunnerPort,
} from "./runtime-bridge.js";
import { extractPrUrlFromText } from "./worktree-git.js";

export interface WorldWorkerRunView extends WorldWorkerRunRecord {
  pendingApprovalCount?: number;
}

export interface WorktreeWorkersHost {
  worldState: WorldState;
  messagingHistory: MessagingHistory;
  runner: WorldTaskRunnerPort;
  channels: WorldSessionChannelsPort;
  sessions?: WorldSessionLookup;
  createSession?: (args: WorldCreateSessionArgs) => Promise<WorldSessionRecord>;
  resolveDefaultProjectAgent?: (preferredAgentId?: string) => Promise<WorldDefaultProjectAgent | null>;
  activeWatchers: Set<() => void>;
  maxConcurrentWorkers: number;
  getMaxConcurrentWorkers?: () => number;
  sync: () => void;
  now?: () => number;
  recordActivity: (input: ActivityRecordInput) => WorldActivityEntry;
  sendProactiveMessage: (args: WorldProactiveSendArgs) => Promise<WorldProactiveSendResult>;
  enqueueWorkerNotification?: (item: QueuedWorkerNotification) => Promise<unknown>;
  watchPrCi?: (input: WatchWorkerPrCiInput) => () => void;
}

export function enrichWorkerRun(
  worldState: WorldState,
  record: WorldWorkerRunRecord,
): WorldWorkerRunView {
  const pendingCount = worldState
    .listApprovals("pending")
    .filter((a) => a.sessionId === record.sessionId).length;
  if (pendingCount > 0) {
    return { ...record, status: "awaiting_human", pendingApprovalCount: pendingCount };
  }
  return { ...record };
}

export function listWorkerRuns(
  worldState: WorldState,
  filter?: { scopeKey?: string; status?: string },
): WorldWorkerRunView[] {
  const scopeKey = filter?.scopeKey?.trim() || undefined;
  const status = filter?.status?.trim() || undefined;
  const raw = worldState.listWorkerRuns({ ...(scopeKey ? { scopeKey } : {}) });
  const enriched = raw.map((r) => enrichWorkerRun(worldState, r));
  return status ? enriched.filter((r) => r.status === status) : enriched;
}

export function getWorkerRun(
  worldState: WorldState,
  sessionId: string,
): WorldWorkerRunView | null {
  const trimmed = sessionId.trim();
  if (!trimmed) return null;
  const raw = worldState.findWorkerRun(trimmed);
  return raw ? enrichWorkerRun(worldState, raw) : null;
}

/** Auto-binds a newly opened GitHub PR scope directly to the creating Worker session. */
export function autoBindWorkerPrScope(
  host: WorktreeWorkersHost,
  input: { owner: string; repo: string; prNumber: number; sessionId: string },
): WorldBindingRecord | null {
  const ghAccount = host.worldState.listAccounts().find((a) => a.enabled && a.platform === "github");
  if (!ghAccount) return null;

  const prScopeKey = buildGitHubScopeKey({
    botId: ghAccount.botId,
    owner: input.owner,
    repo: input.repo,
    resourceKind: "pr",
    number: input.prNumber,
  });
  const accountSessionId =
    ghAccount.accountSessionId ?? asNonEmptyString(ghAccount.config.accountSessionId);
  const existingForPr = host.worldState.listBindings().filter((b) => b.scopeKey === prScopeKey);
  const existingReusableName = existingForPr.find(
    (b) => b.sessionId === input.sessionId || (!accountSessionId || b.sessionId !== accountSessionId),
  )?.name;
  for (const b of existingForPr) {
    if (
      b.name !== existingReusableName &&
      accountSessionId &&
      b.sessionId === accountSessionId &&
      b.sessionId !== input.sessionId
    ) {
      host.worldState.deleteBinding(b.name);
    }
  }

  const bindingName =
    existingReusableName ??
    sanitizeSlug(`worker-pr-${input.owner}-${input.repo}-${input.prNumber}-${input.sessionId.slice(-6)}`);
  const binding = host.worldState.upsertBinding({
    name: bindingName,
    scopeKey: prScopeKey,
    sessionId: input.sessionId,
    botId: ghAccount.botId,
    platform: "github",
    chatKind: "group",
    chatLabel: `${input.owner}/${input.repo}`,
    topicLabel: `#${input.prNumber}`,
    on: "all",
    observe: false,
    back: "reply",
    emit: "final",
    split: false,
    markdown: true,
    retainHistory: ghAccount.retainHistory,
    allowProactiveTool: true,
    enabled: true,
  });
  host.worldState.deleteDiscoveredScope(prScopeKey);
  host.sync();
  host.recordActivity({
    kind: "isolation",
    status: "ok",
    platform: "github",
    scopeKey: prScopeKey,
    chatLabel: `${input.owner}/${input.repo}`,
    sessionId: input.sessionId,
    summary: `已自动将新创建的 PR ${input.owner}/${input.repo}#${input.prNumber} 直通绑定至 Worker 会话（${input.sessionId}）`,
  });
  return binding;
}

async function finalizeWorkerRun(args: {
  host: WorktreeWorkersHost;
  sessionId: string;
  scopeKey: string;
  notifyScopeKey?: string;
  replyToMessageId?: string;
  isBackgroundTask?: boolean;
  branch?: string;
  failed: boolean;
  errorDetail?: string;
  capturedError: string | null;
  lastAssistantText: string | null;
  assistantTexts: string[];
}): Promise<void> {
  const {
    host, sessionId, scopeKey, notifyScopeKey, replyToMessageId, isBackgroundTask,
    branch, failed, errorDetail, capturedError, lastAssistantText, assistantTexts,
  } = args;
  const pr = extractPrUrlFromText(assistantTexts.join("\n").trim());
  const prUrl = pr?.url;
  let prBound = false;
  if (pr && !isBackgroundTask) {
    try {
      prBound = Boolean(autoBindWorkerPrScope(host, { owner: pr.owner, repo: pr.repo, prNumber: pr.prNumber, sessionId }));
    } catch {
      // Best-effort PR auto-binding; never crash worker completion.
    }
  }

  const pendingApprovals = host.worldState.listApprovals("pending").filter((a) => a.sessionId === sessionId);
  const status: WorldWorkerRunStatus = failed
    ? "failed"
    : pendingApprovals.length > 0
      ? "awaiting_human"
      : "completed";
  const summary = failed
    ? (errorDetail || capturedError || lastAssistantText || "Worker 任务执行失败。").slice(0, 600)
    : (lastAssistantText || "Worker 任务已完成。").slice(0, 600);

  host.worldState.upsertWorkerRun({ sessionId, scopeKey, status, summary, ...(prUrl ? { prUrl } : {}) });
  host.recordActivity({
    kind: "action",
    status: failed ? "error" : status === "awaiting_human" ? "warning" : "ok",
    scopeKey,
    sessionId,
    summary: failed
      ? `Worker 会话（${sessionId}）执行失败`
      : status === "awaiting_human"
        ? `Worker 会话（${sessionId}）正在等待人工确认`
        : `Worker 会话（${sessionId}）已完成任务${prUrl ? `并产出 ${prUrl}` : ""}`,
    detail: summary.slice(0, 240),
  });

  const rawNotifyPf = notifyScopeKey?.split("/")[0]?.trim();
  const notifyPlatform: WorldPlatform | undefined =
    rawNotifyPf && isWorldPlatform(rawNotifyPf) ? rawNotifyPf : undefined;

  if (pr && !failed && host.watchPrCi) {
    try {
      host.watchPrCi({
        sessionId,
        scopeKey,
        ...(notifyScopeKey ? { notifyScopeKey } : {}),
        ...(notifyPlatform ? { notifyPlatform } : {}),
        ...(replyToMessageId ? { replyToMessageId } : {}),
        ...(isBackgroundTask ? { isBackgroundTask: true } : {}),
        ...(branch ? { branch } : {}),
        owner: pr.owner,
        repo: pr.repo,
        prNumber: pr.prNumber,
        prUrl: pr.url,
        initialSummary: summary,
      });
    } catch {
      // Best-effort PR CI watcher attachment
    }
  }

  if (!notifyScopeKey) return;
  if (isBackgroundTask && !failed && lastAssistantText && isNoReplyText(lastAssistantText)) {
    return;
  }

  const notification: QueuedWorkerNotification = {
    scopeKey: notifyScopeKey,
    ...(notifyPlatform ? { platform: notifyPlatform } : {}),
    sessionId,
    outcome: status === "failed" ? "failed" : status === "awaiting_human" ? "awaiting_human" : "completed",
    summary: isBackgroundTask && !failed ? (lastAssistantText?.trim() || summary) : summary,
    ...(branch ? { branch } : {}),
    ...(prUrl ? { prUrl } : {}),
    ...(prBound ? { prBound: true } : {}),
    ...(replyToMessageId ? { replyToMessageId } : {}),
    ...(isBackgroundTask ? { isBackgroundTask: true } : {}),
    createdAtMs: host.now ? host.now() : Date.now(),
  };

  if (host.enqueueWorkerNotification) {
    try {
      await host.enqueueWorkerNotification(notification);
      return;
    } catch {
      // Fall back to direct send below
    }
  }

  const textToSend = formatSingleWorkerNotification(notification);
  try {
    await host.sendProactiveMessage({
      scopeKey: notifyScopeKey,
      text: textToSend,
      allowUnbound: true,
      ...(replyToMessageId ? { replyToMessageId } : {}),
    });
  } catch {
    // Best-effort milestone notification
  }
}

/** Dispatches a prompt to a Worker session and watches its channel stream until completion/error. */
export async function startWorkerTaskAndWatch(
  host: WorktreeWorkersHost,
  args: {
    sessionId: string;
    scopeKey: string;
    prompt: string;
    notifyScopeKey?: string;
    replyToMessageId?: string;
    isBackgroundTask?: boolean;
    branch?: string;
  },
): Promise<void> {
  const { sessionId, scopeKey, prompt, notifyScopeKey, replyToMessageId, isBackgroundTask, branch } = args;
  let settled = false;
  let inCompaction = false;
  let sawRunning = false;
  let lastAssistantText: string | null = null;
  const assistantTexts: string[] = [];
  let capturedError: string | null = null;
  let unsubscribe: (() => void) | null = null;
  let safetyTimer: ReturnType<typeof setTimeout> | null = null;

  const detach = () => {
    if (safetyTimer) {
      clearTimeout(safetyTimer);
      safetyTimer = null;
    }
    if (unsubscribe) {
      const unsub = unsubscribe;
      unsubscribe = null;
      host.activeWatchers.delete(detach);
      try { unsub(); } catch { /* ignore */ }
    }
  };

  const settle = async (failed: boolean, errorDetail?: string) => {
    if (settled) return;
    settled = true;
    detach();
    await finalizeWorkerRun({
      host,
      sessionId,
      scopeKey,
      ...(notifyScopeKey ? { notifyScopeKey } : {}),
      ...(replyToMessageId ? { replyToMessageId } : {}),
      ...(isBackgroundTask ? { isBackgroundTask: true } : {}),
      ...(branch ? { branch } : {}),
      failed,
      ...(errorDetail ? { errorDetail } : {}),
      capturedError,
      lastAssistantText,
      assistantTexts,
    });
  };

  unsubscribe = host.channels.get(sessionId).subscribe((evt: WorldChannelEvent) => {
    if (settled || typeof evt.data !== "string") return;
    let data: unknown;
    try {
      data = JSON.parse(evt.data);
    } catch {
      return;
    }

    if (evt.event === "server_event") {
      const ev = data as { type?: string; state?: string; message?: string; error?: string };
      if (ev.type === "error") {
        capturedError = asNonEmptyString(ev.message) ?? asNonEmptyString(ev.error) ?? "task_error";
        void settle(true, capturedError);
        return;
      }
      if (ev.type === "task_state" && typeof ev.state === "string") {
        if (ev.state === "running") sawRunning = true;
        else if (ev.state === "error" || ev.state === "failed") {
          capturedError = asNonEmptyString(ev.message) ?? asNonEmptyString(ev.error) ?? "task_failed";
          void settle(true, capturedError);
        } else if (ev.state === "idle" && (sawRunning || lastAssistantText !== null || capturedError !== null)) {
          void settle(capturedError !== null, capturedError ?? undefined);
        }
      }
      return;
    }

    const msg = data as AmspRecord;
    if (msg.origin !== undefined && msg.origin.length > 0) return;
    const payload = msg.payload as { type?: string; role?: string; text?: string; message?: string };
    if (msg.type === "event_msg") {
      if (payload.type === "compaction_begin") inCompaction = true;
      else if (payload.type === "compaction_end") inCompaction = false;
      else if (payload.type === "error") {
        capturedError = asNonEmptyString(payload.message) ?? asNonEmptyString(payload.text) ?? "event_error";
      }
      return;
    }
    if (msg.type !== "model_msg" || inCompaction) return;
    if (payload.type === "text" && payload.role === "assistant" && typeof payload.text === "string") {
      const body = toFallbackMarkdown(payload.text).trim();
      if (body) {
        lastAssistantText = body;
        assistantTexts.push(body);
      }
    }
  });

  host.activeWatchers.add(detach);
  safetyTimer = setTimeout(() => detach(), WATCHER_SAFETY_TTL_MS);

  try {
    await dispatchRunnerTask(host.runner, sessionId, [userText(prompt)], { queueIfBusy: true });
  } catch (err) {
    await settle(true, err instanceof Error ? err.message : String(err));
    throw err;
  }
}
