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
import {
  normalizeWorldSessionGranularity,
  type WorldAccountRecord,
  type WorldBackMode,
  type WorldBindingRecord,
  type WorldOnMode,
  type WorldWorkerRunRecord,
} from "../shared/vocabulary.js";
import {
  asNonEmptyString,
  firstString,
  isWorldPlatform,
  omitUndefined,
  parseScopeKey,
  PLATFORM_LABELS,
  sanitizeSlug,
  sha256Hex,
  WorldControllerError,
  type ParsedScopeKey,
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
import {
  autoBindWorkerPrScope,
  enrichWorkerRun,
  getWorkerRun,
  listWorkerRuns,
  startWorkerTaskAndWatch,
  type WorldWorkerRunView,
  type WorktreeWorkersHost,
} from "./worktree-watcher.js";

export {
  autoBindWorkerPrScope,
  createIsolatedGitWorktree,
  enrichWorkerRun,
  extractPrUrlFromText,
  getWorkerRun,
  GITHUB_PR_URL_RE,
  listWorkerRuns,
  removeIsolatedGitWorktree,
  runGitCommand,
  sanitizeGitBranchName,
  startWorkerTaskAndWatch,
  type ExtractedPrUrl,
  type WorldWorkerRunView,
  type WorktreeWorkersHost,
};

export interface WorldHandoverScopeArgs {
  scopeKey: string;
  action?: "handover" | "release" | "background";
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
  replyToMessageId?: string;
  parentSessionId?: string;
  cleanupWorktree?: boolean;
  forceNew?: boolean;
}

export interface WorldHandoverScopeResult {
  ok: boolean;
  action: "handover" | "release" | "background";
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
    replyToMessageId?: string;
    isBackgroundTask?: boolean;
    trimmedPrompt?: string;
    wt: { resolvedRepo: string; worktreePath: string; branch: string } | null;
  },
): Promise<{ worker: WorldWorkerRunRecord; dispatched: boolean }> {
  const { targetSessionId, scopeKey, parentSessionId, notifyScopeKey, replyToMessageId, isBackgroundTask, trimmedPrompt, wt } = params;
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
        replyToMessageId,
        isBackgroundTask,
        branch: wt?.branch,
      }),
    );
  }
  return {
    worker: getWorkerRun(host.worldState, targetSessionId) ?? workerRun,
    dispatched: Boolean(trimmedPrompt),
  };
}

const MAX_ORIGINAL_INTENT_CHARS = 500;

/**
 * Extracts the triggering human message from local history so a Worker receives the
 * user's verbatim constraints alongside the Coordinator's task summary.
 */
export function buildOriginalUserIntentAnchor(
  host: Pick<WorktreeWorkersHost, "messagingHistory">,
  scopeKey: string,
  replyToMessageId?: string,
): string | null {
  try {
    const targetId = replyToMessageId?.trim();
    const byEvent =
      targetId && host.messagingHistory.findByEventId
        ? host.messagingHistory.findByEventId(scopeKey, targetId)
        : null;
    let matched = byEvent && byEvent.direction === "inbound" && byEvent.body.trim() !== "" ? byEvent : null;
    if (!matched) {
      const recent = host.messagingHistory.query(scopeKey, { limit: 12 }).messages;
      const inbound = recent.filter((m) => m.direction === "inbound" && m.body.trim() !== "");
      matched =
        (targetId ? inbound.find((m) => m.eventId === targetId || String(m.id) === targetId) : undefined) ??
        inbound[inbound.length - 1] ??
        null;
    }
    if (!matched) return null;
    const sender = matched.senderLabel?.trim() || matched.senderId || "用户";
    const clipped =
      matched.body.trim().length > MAX_ORIGINAL_INTENT_CHARS
        ? `${matched.body.trim().slice(0, MAX_ORIGINAL_INTENT_CHARS)}…`
        : matched.body.trim();
    return [
      `[原始用户意图参考 · 来源 ${scopeKey} · ${sender}]`,
      clipped,
      "（以上为触发本次任务的原始消息，仅供还原用户细节约束；如需更多前情可调 world_read_history 查询。）",
    ].join("\n");
  } catch {
    return null;
  }
}

async function runBackgroundWorkerScope(args: {
  host: WorktreeWorkersHost;
  req: WorldHandoverScopeArgs;
  scopeKey: string;
  parsed: ParsedScopeKey;
  scopeBindings: WorldBindingRecord[];
  account: WorldAccountRecord | undefined;
  accountSessionId: string | undefined;
}): Promise<WorldHandoverScopeResult> {
  const { host, req, scopeKey, parsed, scopeBindings, account, accountSessionId } = args;
  const rawPrompt = req.prompt?.trim();
  if (!rawPrompt) {
    throw new WorldControllerError(400, "missing_prompt", "background 模式缺少必填参数 prompt。");
  }
  const effectiveMax = host.getMaxConcurrentWorkers ? host.getMaxConcurrentWorkers() : host.maxConcurrentWorkers;
  const runningWorkers = listWorkerRuns(host.worldState, { status: "running" });
  if (runningWorkers.length >= effectiveMax) {
    const summary = `当前运行中的后台 Worker 已达并发上限（${runningWorkers.length}/${effectiveMax}），请等待现有任务完成或先用 /stop 释放。`;
    host.recordActivity({ kind: "isolation", status: "warning", platform: parsed.platform, scopeKey, summary });
    return {
      ok: false,
      action: "background",
      code: "worker_concurrency_limit",
      scopeKey,
      activeWorkerCount: runningWorkers.length,
      maxConcurrentWorkers: effectiveMax,
      activeWorkers: runningWorkers,
      isPassThrough: false,
      summary,
    };
  }
  const { previousSessionId, chatLabel, topicLabel } = resolveHandoverLabels(
    host, req, scopeKey, parsed, scopeBindings, accountSessionId,
  );
  const wt = req.repoPath?.trim() ? await createIsolatedGitWorktree(req.repoPath.trim(), req.branch) : null;
  const bgReq: WorldHandoverScopeArgs = {
    ...req,
    title: req.title?.trim() || `后台任务 · ${chatLabel}${topicLabel ? ` / ${topicLabel}` : ""}`,
  };
  const targetSessionId = await provisionWorkerSession({
    host, req: bgReq, parsed, account, chatLabel, topicLabel, worktreePath: wt?.worktreePath,
  });
  const notifyScopeKey = req.notifyScopeKey?.trim() || scopeKey;
  const replyId = req.replyToMessageId?.trim();
  const intentAnchor = buildOriginalUserIntentAnchor(host, notifyScopeKey, replyId);
  const workerPrompt = [
    `[World 后台独立任务] 来源空间：${notifyScopeKey}${replyId ? `（原消息 replyToMessageId: ${replyId}）` : ""}`,
    "你正在隔离后台会话中执行耗时任务，群聊前台已释放可继续响应其他成员。若产出本机图片/文件请直接调用 world_send_message(scopeKey, replyToMessageId, attachments=[{filePath}], text) 投递后回复 NO_REPLY 避免重复发两遍；若仅返回文字结论，直接输出清晰简洁的最终结果与交付物链接即可，系统会自动汇总发回。",
    ...(intentAnchor ? ["", intentAnchor] : []),
    "",
    rawPrompt,
  ].join("\n");

  const { worker, dispatched } = await dispatchHandoverWorkerRun(host, {
    targetSessionId,
    scopeKey,
    parentSessionId: req.parentSessionId?.trim() || previousSessionId || undefined,
    notifyScopeKey,
    ...(replyId ? { replyToMessageId: replyId } : {}),
    isBackgroundTask: true,
    trimmedPrompt: workerPrompt,
    wt,
  });
  const summary = `已为「${chatLabel}」派生后台独立任务（${targetSessionId}），原群前台绑定保持不变，群聊可立即继续正常对话；任务完成后将自动回推结果。`;
  host.recordActivity({ kind: "isolation", status: "ok", platform: parsed.platform, scopeKey, chatLabel, sessionId: targetSessionId, summary });
  return omitUndefined<WorldHandoverScopeResult>({
    ok: true,
    action: "background",
    scopeKey,
    sessionId: targetSessionId,
    previousSessionId,
    worker,
    worktreePath: wt?.worktreePath,
    branch: wt?.branch,
    dispatched,
    isPassThrough: false,
    activeWorkerCount: listWorkerRuns(host.worldState, { status: "running" }).length,
    maxConcurrentWorkers: effectiveMax,
    summary,
  });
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
  if (args.action === "background") {
    return runBackgroundWorkerScope({ host, req: args, scopeKey, parsed, scopeBindings, account, accountSessionId });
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

  const rawHandoverPrompt = args.prompt?.trim();
  const handoverAnchor = rawHandoverPrompt
    ? buildOriginalUserIntentAnchor(
        host,
        args.notifyScopeKey?.trim() || scopeKey,
        args.replyToMessageId?.trim(),
      )
    : null;
  const enrichedHandoverPrompt = rawHandoverPrompt
    ? handoverAnchor
      ? `${handoverAnchor}\n\n${rawHandoverPrompt}`
      : rawHandoverPrompt
    : undefined;

  const { worker, dispatched } = await dispatchHandoverWorkerRun(host, {
    targetSessionId,
    scopeKey,
    parentSessionId: args.parentSessionId?.trim() || previousSessionId || undefined,
    notifyScopeKey: args.notifyScopeKey?.trim() || undefined,
    ...(args.replyToMessageId?.trim() ? { replyToMessageId: args.replyToMessageId.trim() } : {}),
    trimmedPrompt: enrichedHandoverPrompt,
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
