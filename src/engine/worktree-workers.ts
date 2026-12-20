/**
 * World Isolated Git Worktree Worker Engine (Router -> Worker Pass-Through).
 *
 * Responsibilities:
 * - `handoverScope` Worker dispatch with same-`scopeKey` dedupe (`worker_already_running`)
 *   and global `maxConcurrentWorkers` concurrency cap (`worker_concurrency_limit`)
 * - PR URL detection & automatic exact PR Pass-Through binding (`autoBindWorkerPrScope`)
 * - `release` with worktree cleanup (`removeIsolatedGitWorktree`)
 * - `enrichWorkerRun`, `listWorkerRuns`, `getWorkerRun`, `startWorkerTaskAndWatch`
 * - Re-exports Git worktree primitives from `./worktree-git.js`
 *
 * ZERO imports from `controller.ts`.
 */
import { userText, type AmspRecord } from "@prismshadow/penguin-core";
import type { MessagingHistory, WorldState } from "../storage/index.js";
import {
  buildGitHubScopeKey,
  normalizeWorldSessionGranularity,
  type WorldAccountRecord,
  type WorldActivityEntry,
  type WorldBackMode,
  type WorldBindingRecord,
  type WorldOnMode,
  type WorldWorkerRunRecord,
  type WorldWorkerRunStatus,
} from "../shared/vocabulary.js";
import {
  asNonEmptyString,
  dispatchRunnerTask,
  firstString,
  isWorldPlatform,
  omitUndefined,
  parseScopeKey,
  PLATFORM_LABELS,
  sanitizeSlug,
  sha256Hex,
  toFallbackMarkdown,
  WATCHER_SAFETY_TTL_MS,
  WorldControllerError,
  type ActivityRecordInput,
  type ParsedScopeKey,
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
import {
  createIsolatedGitWorktree,
  extractPrUrlFromText,
  GITHUB_PR_URL_RE,
  removeIsolatedGitWorktree,
  runGitCommand,
  sanitizeGitBranchName,
  type ExtractedPrUrl,
} from "./worktree-git.js";

export {
  createIsolatedGitWorktree,
  extractPrUrlFromText,
  GITHUB_PR_URL_RE,
  removeIsolatedGitWorktree,
  runGitCommand,
  sanitizeGitBranchName,
  type ExtractedPrUrl,
};

export interface WorldHandoverScopeArgs {
  scopeKey: string;
  action?: "handover" | "release";
  release?: boolean;
  sessionId?: string;
  title?: string;
  chatLabel?: string;
  topicLabel?: string;
  on?: WorldOnMode;
  back?: WorldBackMode;
  retainHistory?: boolean;
  requestedBy?: string;
  prompt?: string;
  repoPath?: string;
  branch?: string;
  notifyScopeKey?: string;
  parentSessionId?: string;
  cleanupWorktree?: boolean;
  forceNew?: boolean;
}

export interface WorldWorkerRunView extends WorldWorkerRunRecord {
  pendingApprovalCount?: number;
}

export interface WorldHandoverScopeResult {
  ok: boolean;
  action: "handover" | "release";
  scopeKey: string;
  reusedExisting?: boolean;
  code?: "worker_already_running" | "worker_concurrency_limit";
  activeWorkerCount?: number;
  maxConcurrentWorkers?: number;
  activeWorkers?: WorldWorkerRunRecord[];
  sessionId?: string;
  binding?: WorldBindingRecord;
  previousSessionId?: string;
  removedBindings?: string[];
  removedBindingName?: string;
  fallbackSessionId?: string;
  isPassThrough: boolean;
  summary: string;
  worker?: WorldWorkerRunRecord;
  worktreePath?: string;
  branch?: string;
  dispatched?: boolean;
  cleanedWorktree?: boolean;
  [key: string]: unknown;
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
  recordActivity: (input: ActivityRecordInput) => WorldActivityEntry;
  sendProactiveMessage: (args: WorldProactiveSendArgs) => Promise<WorldProactiveSendResult>;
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
  branch?: string;
  failed: boolean;
  errorDetail?: string;
  capturedError: string | null;
  lastAssistantText: string | null;
  assistantTexts: string[];
}): Promise<void> {
  const { host, sessionId, scopeKey, notifyScopeKey, branch, failed, errorDetail, capturedError, lastAssistantText, assistantTexts } = args;
  const pr = extractPrUrlFromText(assistantTexts.join("\n").trim());
  const prUrl = pr?.url;
  let prBound = false;
  if (pr) {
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

  if (!notifyScopeKey) return;
  const header =
    status === "failed"
      ? "❌ Worker 任务执行失败"
      : status === "awaiting_human"
        ? "⚠️ Worker 任务等待人工确认"
        : "✅ Worker 任务已完成";
  const lines = [
    header,
    `会话：${sessionId}`,
    ...(branch ? [`分支：${branch}`] : []),
    ...(prUrl ? [`PR：${prUrl}${prBound ? "（已自动直通绑定 PR 评论）" : ""}`] : []),
    `摘要：${summary.slice(0, 400)}`,
  ];
  try {
    await host.sendProactiveMessage({ scopeKey: notifyScopeKey, text: lines.join("\n"), allowUnbound: true });
  } catch {
    // Best-effort milestone notification
  }
}

/** Dispatches a prompt to a Worker session and watches its channel stream until completion/error. */
export async function startWorkerTaskAndWatch(
  host: WorktreeWorkersHost,
  args: { sessionId: string; scopeKey: string; prompt: string; notifyScopeKey?: string; branch?: string },
): Promise<void> {
  const { sessionId, scopeKey, prompt, notifyScopeKey, branch } = args;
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

// ---- Handover & Release Helpers ----

async function releaseWorkerScope(args: {
  host: WorktreeWorkersHost;
  req: WorldHandoverScopeArgs;
  scopeKey: string;
  parsed: ParsedScopeKey;
  scopeBindings: WorldBindingRecord[];
  accountSessionId?: string;
}): Promise<WorldHandoverScopeResult> {
  const { host, req, scopeKey, parsed, scopeBindings, accountSessionId } = args;
  const removedBindings: string[] = [];
  const removedSessionIds = new Set<string>();
  for (const b of scopeBindings) {
    const deleted = host.worldState.deleteBinding(b.name);
    if (deleted) {
      removedBindings.push(deleted.name);
      if (deleted.sessionId) removedSessionIds.add(deleted.sessionId);
    }
  }

  const workerBySession = new Map<string, WorldWorkerRunRecord>();
  if (req.sessionId?.trim()) {
    const found = host.worldState.findWorkerRun(req.sessionId.trim());
    if (found) workerBySession.set(found.sessionId, found);
  } else {
    for (const w of host.worldState.listWorkerRuns({ scopeKey })) workerBySession.set(w.sessionId, w);
    for (const sid of removedSessionIds) {
      const found = host.worldState.findWorkerRun(sid);
      if (found) workerBySession.set(found.sessionId, found);
    }
  }

  let cleanedWorktree = false;
  for (const worker of workerBySession.values()) {
    if (worker.status !== "completed") {
      host.worldState.upsertWorkerRun({
        sessionId: worker.sessionId,
        scopeKey: worker.scopeKey,
        status: "completed",
        ...(worker.summary ? {} : { summary: "已释放 Worker 直通绑定。" }),
      });
    }
    if (req.cleanupWorktree === true) {
      const removed = await removeIsolatedGitWorktree(worker.repoPath, worker.worktreePath);
      if (removed) cleanedWorktree = true;
    }
  }

  host.sync();
  const summary =
    removedBindings.length > 0
      ? `已解除「${scopeKey}」的精确直通绑定（共移除 ${removedBindings.length} 条），后续事件将自动回落至账号默认会话。`
      : `「${scopeKey}」当前无精确绑定，事件将按账号默认规则路由。`;
  host.recordActivity({
    kind: "isolation",
    status: "ok",
    platform: parsed.platform,
    scopeKey,
    ...(accountSessionId ? { sessionId: accountSessionId } : {}),
    summary,
  });
  return {
    ok: true,
    action: "release",
    scopeKey,
    removedBindings,
    ...(removedBindings[0] ? { removedBindingName: removedBindings[0] } : {}),
    ...(accountSessionId ? { fallbackSessionId: accountSessionId } : {}),
    ...(req.cleanupWorktree ? { cleanedWorktree } : {}),
    isPassThrough: false,
    summary,
  };
}

function checkWorkerConcurrencyGuards(args: {
  host: WorktreeWorkersHost;
  req: WorldHandoverScopeArgs;
  scopeKey: string;
  parsed: ParsedScopeKey;
  scopeBindings: WorldBindingRecord[];
  effectiveMax: number;
}): WorldHandoverScopeResult | null {
  const { host, req, scopeKey, parsed, scopeBindings, effectiveMax } = args;
  const runningWorkers = listWorkerRuns(host.worldState, { status: "running" });
  const existingScopeRunning = listWorkerRuns(host.worldState, { scopeKey, status: "running" })[0];

  if (existingScopeRunning && !req.forceNew) {
    const existingBinding = scopeBindings.find((b) => b.enabled && b.sessionId === existingScopeRunning.sessionId);
    const summary = `「${scopeKey}」已有运行中的后台 Worker（${existingScopeRunning.sessionId}${existingScopeRunning.branch ? `，分支 ${existingScopeRunning.branch}` : ""}），已直接复用现有 Worker，未重复创建工作树。`;
    host.recordActivity({ kind: "isolation", status: "info", platform: parsed.platform, scopeKey, sessionId: existingScopeRunning.sessionId, summary });
    return {
      ok: true,
      action: "handover",
      reusedExisting: true,
      code: "worker_already_running",
      scopeKey,
      sessionId: existingScopeRunning.sessionId,
      ...(existingBinding ? { binding: existingBinding } : {}),
      ...(existingScopeRunning.worktreePath ? { worktreePath: existingScopeRunning.worktreePath } : {}),
      ...(existingScopeRunning.branch ? { branch: existingScopeRunning.branch } : {}),
      worker: existingScopeRunning,
      isPassThrough: true,
      activeWorkerCount: runningWorkers.length,
      maxConcurrentWorkers: effectiveMax,
      summary,
    };
  }

  const isSpawningNew =
    !req.sessionId?.trim() || Boolean(req.repoPath?.trim()) || Boolean(req.prompt?.trim());
  if (isSpawningNew && runningWorkers.length >= effectiveMax) {
    const summary = `当前运行中的后台 Worker 已达并发上限（${runningWorkers.length}/${effectiveMax}），请等待现有任务完成或释放后再派发。`;
    host.recordActivity({ kind: "isolation", status: "warning", platform: parsed.platform, scopeKey, summary });
    return {
      ok: false,
      action: "handover",
      code: "worker_concurrency_limit",
      scopeKey,
      activeWorkerCount: runningWorkers.length,
      maxConcurrentWorkers: effectiveMax,
      activeWorkers: runningWorkers,
      isPassThrough: false,
      summary,
    };
  }
  return null;
}

async function provisionWorkerSession(args: {
  host: WorktreeWorkersHost;
  req: WorldHandoverScopeArgs;
  parsed: ParsedScopeKey;
  account: WorldAccountRecord | undefined;
  chatLabel: string;
  topicLabel: string | undefined;
  worktreePath: string | undefined;
}): Promise<string> {
  const { host, req, parsed, account, chatLabel, topicLabel, worktreePath } = args;
  const explicit = req.sessionId?.trim();
  if (explicit) return explicit;
  if (!host.createSession) {
    throw new WorldControllerError(500, "create_session_unavailable", "当前运行时未提供 createSession 能力，请显式传入 sessionId。");
  }
  const defaults = await host.resolveDefaultProjectAgent?.(account?.agentId);
  const projectId = defaults?.projectId ?? "default_project";
  const agentId = account?.agentId || defaults?.agentId || "default_agent";
  const title =
    req.title?.trim() ||
    `${PLATFORM_LABELS[parsed.platform]} Worker · ${chatLabel}${topicLabel ? ` / ${topicLabel}` : ""}`;
  const effectiveWorkspace = worktreePath ?? defaults?.workspace;
  const created = await host.createSession({
    projectId,
    agentId,
    ...(defaults?.provider && defaults?.modelId ? { provider: defaults.provider, modelId: defaults.modelId } : {}),
    ...(effectiveWorkspace ? { workspace: effectiveWorkspace } : {}),
    title,
  });
  if (host.sessions?.updateTitle) {
    try {
      host.sessions.updateTitle(created.sessionId, title);
    } catch {
      // non-blocking
    }
  }
  return created.sessionId;
}

function upsertHandoverBinding(args: {
  host: WorktreeWorkersHost;
  req: WorldHandoverScopeArgs;
  scopeKey: string;
  parsed: ParsedScopeKey;
  scopeBindings: WorldBindingRecord[];
  existingAnchor: WorldBindingRecord | undefined;
  discovered: { chatKind: WorldBindingRecord["chatKind"]; chatLabel: string; topicLabel?: string } | undefined;
  account: WorldAccountRecord | undefined;
  accountSessionId: string | undefined;
  targetSessionId: string;
  chatLabel: string;
  topicLabel: string | undefined;
}): WorldBindingRecord {
  const { host, req, scopeKey, parsed, scopeBindings, existingAnchor, discovered, account, accountSessionId, targetSessionId, chatLabel, topicLabel } = args;
  const existingReusableName = scopeBindings.find(
    (b) => b.sessionId === targetSessionId || (!accountSessionId || b.sessionId !== accountSessionId),
  )?.name;
  for (const b of scopeBindings) {
    if (b.name !== existingReusableName && accountSessionId && b.sessionId === accountSessionId && b.sessionId !== targetSessionId) {
      host.worldState.deleteBinding(b.name);
    }
  }
  const bindingName =
    existingReusableName ??
    sanitizeSlug(`handover-${parsed.platform}-${sha256Hex(scopeKey).slice(0, 8)}-${targetSessionId.slice(-6)}`);
  const retainHistory = req.retainHistory ?? existingAnchor?.retainHistory ?? account?.retainHistory ?? false;
  const binding = host.worldState.upsertBinding({
    name: bindingName,
    scopeKey,
    sessionId: targetSessionId,
    botId: parsed.botId,
    platform: parsed.platform,
    chatKind: existingAnchor?.chatKind ?? discovered?.chatKind ?? parsed.chatKind,
    chatLabel,
    ...(topicLabel ? { topicLabel } : {}),
    on: req.on ?? existingAnchor?.on ?? account?.defaultOn ?? "all",
    observe: existingAnchor?.observe ?? false,
    back: req.back ?? existingAnchor?.back ?? account?.defaultBack ?? "reply",
    emit: existingAnchor?.emit ?? "final",
    split: existingAnchor?.split ?? false,
    markdown: existingAnchor?.markdown ?? true,
    retainHistory,
    allowProactiveTool: true,
    enabled: true,
  });
  host.worldState.deleteDiscoveredScope(scopeKey);
  if (req.retainHistory !== undefined) host.messagingHistory.setPolicy(scopeKey, { retain: retainHistory });
  host.sync();
  return binding;
}

function resolveHandoverTargetContext(host: WorktreeWorkersHost, args: WorldHandoverScopeArgs) {
  const scopeKey = args.scopeKey.trim();
  if (!scopeKey) throw new WorldControllerError(400, "invalid_scope_key", "scopeKey 不能为空。");
  const firstSeg = scopeKey.split("/")[0];
  if (!isWorldPlatform(firstSeg)) {
    throw new WorldControllerError(400, "invalid_scope_key", `无效的 scopeKey 平台前缀：「${firstSeg ?? ""}」。`);
  }
  const parsed = parseScopeKey(scopeKey, firstSeg);
  const scopeBindings = host.worldState.listBindings().filter((b) => b.scopeKey === scopeKey);
  const account = host.worldState
    .listAccounts()
    .find((a) => a.platform === parsed.platform && a.botId === parsed.botId);
  const accountGranularity = account
    ? normalizeWorldSessionGranularity(account.sessionGranularity ?? account.config.sessionGranularity)
    : "per_channel";
  const accountSessionId =
    account?.accountSessionId ?? asNonEmptyString(account?.config.accountSessionId);
  return { scopeKey, parsed, scopeBindings, account, accountGranularity, accountSessionId };
}

function resolveHandoverLabels(
  host: WorktreeWorkersHost,
  args: WorldHandoverScopeArgs,
  scopeKey: string,
  parsed: ParsedScopeKey,
  scopeBindings: WorldBindingRecord[],
  accountSessionId: string | undefined,
) {
  const existingAnchor =
    scopeBindings.find((b) => b.enabled && (!accountSessionId || b.sessionId !== accountSessionId)) ??
    scopeBindings.find((b) => b.enabled) ??
    scopeBindings[0];
  const discovered = host.worldState.listDiscoveredScopes().find((d) => d.scopeKey === scopeKey);
  const previousSessionId = existingAnchor?.sessionId ?? accountSessionId;
  const fallbackChatLabel =
    parsed.platform === "github"
      ? parsed.chatId
      : `${PLATFORM_LABELS[parsed.platform]} ${parsed.chatKind === "private" ? "私聊" : "群聊"} ${parsed.chatId}`;
  const chatLabel =
    firstString(args.chatLabel, existingAnchor?.chatLabel, discovered?.chatLabel) ?? fallbackChatLabel;
  const fallbackTopic = parsed.threadId
    ? (parsed.platform === "github" ? `#${parsed.threadId}` : parsed.threadId)
    : undefined;
  const topicLabel = firstString(args.topicLabel, existingAnchor?.topicLabel, discovered?.topicLabel) ?? fallbackTopic;
  return { existingAnchor, discovered, previousSessionId, chatLabel, topicLabel };
}

async function dispatchHandoverWorkerRun(
  host: WorktreeWorkersHost,
  params: {
    targetSessionId: string;
    scopeKey: string;
    parentSessionId?: string;
    notifyScopeKey?: string;
    trimmedPrompt?: string;
    wt: { resolvedRepo: string; worktreePath: string; branch: string } | null;
  },
): Promise<{ worker: WorldWorkerRunRecord; dispatched: boolean }> {
  const { targetSessionId, scopeKey, parentSessionId, notifyScopeKey, trimmedPrompt, wt } = params;
  const workerRun = host.worldState.upsertWorkerRun(
    omitUndefined({
      sessionId: targetSessionId,
      scopeKey,
      parentSessionId,
      notifyScopeKey,
      repoPath: wt?.resolvedRepo,
      worktreePath: wt?.worktreePath,
      branch: wt?.branch,
      promptPreview: trimmedPrompt ? trimmedPrompt.slice(0, 240) : undefined,
      status: trimmedPrompt ? ("running" as const) : ("completed" as const),
    }),
  );
  if (trimmedPrompt) {
    await startWorkerTaskAndWatch(
      host,
      omitUndefined({
        sessionId: targetSessionId,
        scopeKey,
        prompt: trimmedPrompt,
        notifyScopeKey,
        branch: wt?.branch,
      }),
    );
  }
  return {
    worker: getWorkerRun(host.worldState, targetSessionId) ?? workerRun,
    dispatched: Boolean(trimmedPrompt),
  };
}

function buildHandoverSummary(params: {
  chatLabel: string;
  topicLabel?: string;
  targetSessionId: string;
  branch?: string;
  dispatched: boolean;
  isPassThrough: boolean;
}): string {
  const scopeTitle = params.topicLabel ? `${params.chatLabel} / ${params.topicLabel}` : params.chatLabel;
  const branchTag = params.branch ? `（分支 ${params.branch}）` : "";
  const dispatchTag = params.dispatched ? "，并已立即派发执行任务" : "";
  return params.isPassThrough
    ? `已将「${scopeTitle}」精确直通移交至隔离 Worker 会话（${params.targetSessionId}）${branchTag}${dispatchTag}，后续事件将跳过账号级 Router 直接送达该会话。`
    : `已将「${scopeTitle}」绑定至目标会话（${params.targetSessionId}）${branchTag}${dispatchTag}。`;
}

/** Hands over a scope to an isolated Worker session (with optional git worktree) or releases it back. */
export async function handoverScope(
  host: WorktreeWorkersHost,
  args: WorldHandoverScopeArgs,
): Promise<WorldHandoverScopeResult> {
  const { scopeKey, parsed, scopeBindings, account, accountGranularity, accountSessionId } =
    resolveHandoverTargetContext(host, args);
  if (args.action === "release" || args.release === true) {
    return releaseWorkerScope(omitUndefined({ host, req: args, scopeKey, parsed, scopeBindings, accountSessionId }));
  }

  const effectiveMax = host.getMaxConcurrentWorkers ? host.getMaxConcurrentWorkers() : host.maxConcurrentWorkers;
  const guardBlocked = checkWorkerConcurrencyGuards({ host, req: args, scopeKey, parsed, scopeBindings, effectiveMax });
  if (guardBlocked) return guardBlocked;

  const { existingAnchor, discovered, previousSessionId, chatLabel, topicLabel } =
    resolveHandoverLabels(host, args, scopeKey, parsed, scopeBindings, accountSessionId);
  const wt = args.repoPath?.trim() ? await createIsolatedGitWorktree(args.repoPath.trim(), args.branch) : null;
  const targetSessionId = await provisionWorkerSession({
    host, req: args, parsed, account, chatLabel, topicLabel, worktreePath: wt?.worktreePath,
  });
  const binding = upsertHandoverBinding({
    host, req: args, scopeKey, parsed, scopeBindings, existingAnchor,
    discovered, account, accountSessionId, targetSessionId, chatLabel, topicLabel,
  });

  const { worker, dispatched } = await dispatchHandoverWorkerRun(host, {
    targetSessionId,
    scopeKey,
    parentSessionId: args.parentSessionId?.trim() || previousSessionId || undefined,
    notifyScopeKey: args.notifyScopeKey?.trim() || undefined,
    trimmedPrompt: args.prompt?.trim() || undefined,
    wt,
  });

  const isPassThrough = Boolean(
    account && accountGranularity === "per_account" && accountSessionId && targetSessionId !== accountSessionId,
  );
  const enrichedBinding: WorldBindingRecord = isPassThrough ? { ...binding, isPassThrough: true } : binding;
  const summary = buildHandoverSummary({ chatLabel, topicLabel, targetSessionId, branch: wt?.branch, dispatched, isPassThrough });

  host.recordActivity({ kind: "isolation", status: "ok", platform: parsed.platform, scopeKey, chatLabel, sessionId: targetSessionId, summary });
  return omitUndefined<WorldHandoverScopeResult>({
    ok: true,
    action: "handover",
    scopeKey,
    sessionId: targetSessionId,
    binding: enrichedBinding,
    previousSessionId,
    worker,
    worktreePath: wt?.worktreePath,
    branch: wt?.branch,
    dispatched,
    isPassThrough,
    activeWorkerCount: listWorkerRuns(host.worldState, { status: "running" }).length,
    maxConcurrentWorkers: effectiveMax,
    summary,
  });
}
