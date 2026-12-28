/**
 * World Per-Session FIFO Queue Guard, Turn Abort & Active Session Telemetry.
 *
 * Responsibilities:
 * - Strict Per-Session FIFO serialization (`runInSessionFifoQueue`) guaranteeing
 *   a failed prior turn never jams subsequent queued turns
 * - `/stop` abort orchestration (`abortScopeTurn`)
 * - Active session summary & IM status formatters (`listActiveSessionsSummary`,
 *   `formatScopeStatusMessage`, `formatActiveSessionsMessage`)
 */
import type { AmspRecord } from "@prismshadow/penguin-core";
import { computeScopeIsolation } from "../capabilities/index.js";
import {
  normalizeWorldSessionGranularity,
  type WorldAccountRecord,
  type WorldBindingRecord,
  type WorldDeliveryRecord,
  type WorldOutboxReceipt,
  type WorldPlatform,
  type WorldSenderTrustTier,
  type WorldStopTurnResult,
  type WorldWorkerRunRecord,
} from "../shared/vocabulary.js";
import {
  asNonEmptyString,
  dispatchRunnerTask,
  isWorldPlatform,
  parseScopeKey,
  PLATFORM_LABELS,
  prioritizeExactPassThroughBindings,
  type ActiveSessionTurn,
  type NormalizedFrame,
  type WorldActiveSessionsSummary,
  type WorldActiveSessionSummaryItem,
  type WorldIngestRequest,
} from "./runtime-bridge.js";
import type { TurnDispatcherPort } from "./turn-progress.js";

export const SILENT_TURN_NUDGE_THRESHOLD_MS = 40_000;

export const SILENT_TURN_NUDGE_TEXT =
  "[IM 内部提醒：距离上次在群里回应已超过 40 秒，请立刻先调用 world_send_message(text='...') 用自然口吻向群里同步 1 句当前进展，再继续后续工具调用。]";

/** Returns a soft internal progress nudge when an active IM turn has been silent for >= 40s. */
export function getSilentTurnNudge(
  activeTurnsBySession: Map<string, ActiveSessionTurn>,
  now: () => number,
  sessionId?: string,
  thresholdMs = SILENT_TURN_NUDGE_THRESHOLD_MS,
): string | null {
  if (!sessionId) return null;
  const turn = activeTurnsBySession.get(sessionId);
  if (!turn || turn.aborted) return null;
  const nowMs = now();
  const lastSpokeAt = turn.lastUserVisibleSendAtMs ?? turn.startedAtMs;
  if (nowMs - lastSpokeAt < thresholdMs) return null;
  if (turn.lastNudgeAtMs !== undefined && nowMs - turn.lastNudgeAtMs < thresholdMs) return null;
  turn.lastNudgeAtMs = nowMs;
  return SILENT_TURN_NUDGE_TEXT;
}

/** Updates an active turn's last user-visible reply timestamp so silent-work nudges stay accurate. */
export function markTurnUserVisibleReply(
  activeTurnsBySession: Map<string, ActiveSessionTurn>,
  now: () => number,
  sessionId?: string,
  scopeKey?: string,
  opts?: { replied?: boolean },
): void {
  if (!sessionId) return;
  const turn = activeTurnsBySession.get(sessionId);
  if (!turn || turn.aborted) return;
  if (scopeKey && turn.scopeKey !== scopeKey) return;
  turn.lastUserVisibleSendAtMs = now();
  turn.pendingHeartbeatSteer = false;
  if (opts?.replied !== false) {
    turn.repliedInTurn = true;
  }
}

interface PendingCoalescedEntry {
  binding: WorldBindingRecord;
  latestFrame: NormalizedFrame;
  latestDelivery: WorldDeliveryRecord;
  latestReq: WorldIngestRequest;
  initialRecords: AmspRecord[];
  items: Array<{ senderLabel: string; text: string; eventId: string }>;
  mutated?: boolean;
  cancelled?: boolean;
  promise: Promise<WorldOutboxReceipt[]>;
}

const pendingCoalescedByChains = new WeakMap<
  Map<string, Promise<void>>,
  Map<string, PendingCoalescedEntry>
>();

function getCoalesceBucket(chains: Map<string, Promise<void>>): Map<string, PendingCoalescedEntry> {
  let bucket = pendingCoalescedByChains.get(chains);
  if (!bucket) {
    bucket = new Map();
    pendingCoalescedByChains.set(chains, bucket);
  }
  return bucket;
}

/**
 * Attempts a real-time mid-turn soft steer (`steerIfBusy: true`) into an actively running
 * session turn when the incoming message belongs to the same `scopeKey` and trust tier
 * (same sender, or trusted owner steering an active trusted-owner turn — NEVER allowing
 * `untrusted_member` to steer into a `trusted_controller` turn).
 */
export async function trySteerActiveSessionTurn(
  port: TurnDispatcherPort,
  args: {
    binding: WorldBindingRecord;
    frame: NormalizedFrame;
    inputRecords: AmspRecord[];
    deliveryRecord: WorldDeliveryRecord;
  },
): Promise<{ steered: boolean }> {
  const { binding, frame, inputRecords, deliveryRecord } = args;
  const activeTurn = port.activeTurnsBySession.get(binding.sessionId);
  if (!activeTurn || activeTurn.aborted) return { steered: false };
  if (activeTurn.scopeKey !== binding.scopeKey) return { steered: false };

  const incomingTier: WorldSenderTrustTier = port.isTrustedController(
    binding.platform,
    binding.botId,
    frame.senderId,
  )
    ? "trusted_controller"
    : "untrusted_member";
  const activeTier = activeTurn.senderTrustTier ?? "untrusted_member";
  if (incomingTier !== activeTier) return { steered: false };

  const sameSender =
    Boolean(frame.senderId && activeTurn.senderId && frame.senderId === activeTurn.senderId);
  if (incomingTier !== "trusted_controller" && !sameSender) return { steered: false };

  try {
    if (port.runner.statusOf(binding.sessionId) !== "running") return { steered: false };
    const res = await dispatchRunnerTask(port.runner, binding.sessionId, inputRecords, {
      queueIfBusy: false,
      steerIfBusy: true,
    });
    if (res?.steered !== true) return { steered: false };
  } catch {
    return { steered: false };
  }

  const nowMs = port.now();
  activeTurn.eventId = frame.eventId;
  activeTurn.replyToMessageId = frame.replyToMessageId ?? frame.eventId;
  activeTurn.replyWindowResetAtMs = nowMs;
  activeTurn.lastUserVisibleSendAtMs = nowMs;
  activeTurn.pendingHeartbeatSteer = false;
  port.transitionDelivery(
    deliveryRecord,
    "delivered",
    "已通过 steerIfBusy 实时注入当前运行中的轮次，并刷新回复锚点。",
  );
  port.recordActivity({
    kind: "delivery",
    status: "info",
    platform: binding.platform,
    scopeKey: binding.scopeKey,
    chatLabel: binding.chatLabel,
    sessionId: binding.sessionId,
    summary: `已实时软纠偏注入「${binding.chatLabel}」运行中的对话轮次`,
  });
  return { steered: true };
}

/** Removes a recalled message from any pending (not yet started) coalesced queue entry. */
export function cancelPendingCoalescedMessage(
  chains: Map<string, Promise<void>>,
  scopeKey: string,
  targetEventId: string,
): { removed: boolean; cancelledEntry: boolean } {
  const bucket = pendingCoalescedByChains.get(chains);
  if (!bucket || !targetEventId) return { removed: false, cancelledEntry: false };
  for (const [key, entry] of bucket.entries()) {
    if (entry.binding.scopeKey !== scopeKey) continue;
    const before = entry.items.length;
    entry.items = entry.items.filter((it) => it.eventId !== targetEventId);
    if (entry.items.length === before) continue;
    entry.mutated = true;
    if (entry.items.length === 0) {
      entry.cancelled = true;
      bucket.delete(key);
      return { removed: true, cancelledEntry: true };
    }
    const last = entry.items[entry.items.length - 1]!;
    if (entry.latestFrame.eventId === targetEventId) {
      entry.latestFrame = {
        ...entry.latestFrame,
        eventId: last.eventId,
        replyToMessageId: last.eventId,
        text: last.text,
      };
    }
    return { removed: true, cancelledEntry: false };
  }
  return { removed: false, cancelledEntry: false };
}

/** Updates an edited message's text inside a pending (not yet started) coalesced queue entry. */
export function updatePendingCoalescedMessage(
  chains: Map<string, Promise<void>>,
  scopeKey: string,
  targetEventId: string,
  newText: string,
): boolean {
  const bucket = pendingCoalescedByChains.get(chains);
  if (!bucket || !targetEventId) return false;
  for (const entry of bucket.values()) {
    if (entry.binding.scopeKey !== scopeKey) continue;
    const item = entry.items.find((it) => it.eventId === targetEventId);
    if (!item) continue;
    item.text = newText;
    entry.mutated = true;
    if (entry.latestFrame.eventId === targetEventId) {
      entry.latestFrame = { ...entry.latestFrame, text: newText };
    }
    return true;
  }
  return false;
}

/**
 * Enqueues a session turn onto the FIFO chain, coalescing consecutive busy-queued messages
 * from the exact same `(sessionId, scopeKey, bindingName, senderTrustTier, senderId)` into 1 combined turn
 * (never mixing different senders or `trusted_controller` / `untrusted_member`, so each user preserves
 * exact `replyToMessageId` pairing while rapid follow-ups from the same user collapse cleanly).
 */
export function enqueueCoalescedSessionTurn(
  port: TurnDispatcherPort,
  args: {
    binding: WorldBindingRecord;
    frame: NormalizedFrame;
    inputRecords: AmspRecord[];
    deliveryRecord: WorldDeliveryRecord;
    req: WorldIngestRequest;
    executeTurn: (params: {
      binding: WorldBindingRecord;
      frame: NormalizedFrame;
      inputRecords: AmspRecord[];
      deliveryRecord: WorldDeliveryRecord;
      req: WorldIngestRequest;
    }) => Promise<WorldOutboxReceipt[]>;
  },
): Promise<WorldOutboxReceipt[]> {
  const { binding, frame, inputRecords, deliveryRecord, req, executeTurn } = args;
  const isBusy = port.sessionDispatchChains.has(binding.sessionId);
  const tier: WorldSenderTrustTier = port.isTrustedController(
    binding.platform,
    binding.botId,
    frame.senderId,
  )
    ? "trusted_controller"
    : "untrusted_member";
  const senderKey = frame.senderId?.trim() || "__anon__";
  const coalesceKey = `${binding.sessionId}::${binding.scopeKey}::${binding.name}::${tier}::${senderKey}`;
  const bucket = getCoalesceBucket(port.sessionDispatchChains);

  if (isBusy) {
    const waiting = bucket.get(coalesceKey);
    if (waiting) {
      const senderLabel = frame.senderLabel?.trim() || frame.senderId || "群友";
      waiting.items.push({ senderLabel, text: frame.text, eventId: frame.eventId });
      waiting.latestFrame = {
        ...frame,
        historyAttachments: [...waiting.latestFrame.historyAttachments, ...frame.historyAttachments].slice(-4),
      };
      waiting.latestDelivery = deliveryRecord;
      waiting.latestReq = req;
      port.transitionDelivery(
        deliveryRecord,
        "running_deferred",
        `已与同群排队中的消息合并（共 ${waiting.items.length} 条），待当前轮完成后统一回复。`,
      );
      return waiting.promise;
    }
  }

  const entry: PendingCoalescedEntry = {
    binding,
    latestFrame: frame,
    latestDelivery: deliveryRecord,
    latestReq: req,
    initialRecords: inputRecords,
    items: [{ senderLabel: frame.senderLabel?.trim() || frame.senderId || "群友", text: frame.text, eventId: frame.eventId }],
    promise: Promise.resolve([]),
  };

  if (isBusy) bucket.set(coalesceKey, entry);

  const runPromise = runInSessionFifoQueue(port, binding.sessionId, async () => {
    if (bucket.get(coalesceKey) === entry) bucket.delete(coalesceKey);
    if (entry.cancelled || entry.items.length === 0) {
      port.transitionDelivery(
        entry.latestDelivery,
        "blocked_target_changed",
        "排队中的原消息已被用户撤回，已取消本次处理。",
      );
      return [];
    }
    let effectiveFrame = entry.latestFrame;
    let effectiveRecords = entry.initialRecords;
    if (entry.items.length > 1) {
      const mergedText = [
        `[排队期间合并收到的 ${entry.items.length} 条连续消息，请一并回应]`,
        ...entry.items.map((it) => `- ${it.senderLabel}: ${it.text}`),
      ].join("\n");
      effectiveFrame = {
        ...entry.latestFrame,
        text: mergedText,
        metadata: {
          ...(entry.latestFrame.metadata ?? {}),
          coalescedEventIds: entry.items.map((it) => it.eventId),
        },
      };
      const rebuilt = await port.buildExternalInboundRecords(entry.binding, effectiveFrame);
      if (rebuilt && rebuilt.length > 0) effectiveRecords = rebuilt;
    } else if (entry.mutated) {
      const only = entry.items[0]!;
      effectiveFrame = { ...entry.latestFrame, text: only.text, eventId: only.eventId, replyToMessageId: only.eventId };
      const rebuilt = await port.buildExternalInboundRecords(entry.binding, effectiveFrame);
      if (rebuilt && rebuilt.length > 0) effectiveRecords = rebuilt;
    }
    return executeTurn({
      binding: entry.binding,
      frame: effectiveFrame,
      inputRecords: effectiveRecords,
      deliveryRecord: entry.latestDelivery,
      req: entry.latestReq,
    });
  });

  entry.promise = runPromise;
  return runPromise;
}

/** Serializes async work per `sessionId` in strict FIFO order without jamming on prior errors. */
export async function runInSessionFifoQueue<T>(
  port: Pick<TurnDispatcherPort, "sessionDispatchChains" | "adjustQueuedDispatchCount">,
  sessionId: string,
  work: () => Promise<T>,
): Promise<T> {
  const prevChain = port.sessionDispatchChains.get(sessionId);
  let releaseSlot!: () => void;
  const currentSlot = new Promise<void>((resolve) => {
    releaseSlot = resolve;
  });
  port.sessionDispatchChains.set(sessionId, currentSlot);

  if (prevChain) {
    port.adjustQueuedDispatchCount(1);
    try {
      await prevChain;
    } catch {
      // Swallow prior turn errors so a failed turn NEVER jams subsequent queued turns.
    } finally {
      port.adjustQueuedDispatchCount(-1);
    }
  }

  try {
    return await work();
  } finally {
    releaseSlot();
    if (port.sessionDispatchChains.get(sessionId) === currentSlot) {
      port.sessionDispatchChains.delete(sessionId);
    }
  }
}

export function isPassThroughBinding(
  acc: WorldAccountRecord | undefined,
  binding: Pick<WorldBindingRecord, "enabled" | "sessionId"> | undefined,
): boolean {
  if (!acc || !binding?.enabled) return false;
  const granularity = acc.sessionGranularity ?? normalizeWorldSessionGranularity(acc.config.sessionGranularity);
  const accSessionId = acc.accountSessionId ?? asNonEmptyString(acc.config.accountSessionId);
  return granularity === "per_account" && Boolean(accSessionId) && binding.sessionId !== accSessionId;
}

/** Aborts the active runner turn and cleans up watchers for the resolved session of `scopeKey`. */
export async function abortScopeTurn(
  port: Pick<TurnDispatcherPort, "worldState" | "runner" | "activeTurnsBySession" | "log" | "recordActivity">,
  scopeKey: string,
  opts?: { sessionId?: string; actor?: string; reason?: string },
): Promise<WorldStopTurnResult> {
  const trimmedScope = scopeKey.trim();
  const allBindings = port.worldState.listBindings();
  const enabledForScope = prioritizeExactPassThroughBindings(
    port.worldState,
    allBindings.filter((b) => b.enabled && b.scopeKey === trimmedScope),
  );

  let targetSessionId = opts?.sessionId?.trim() || enabledForScope[0]?.sessionId;
  if (!targetSessionId && trimmedScope) {
    for (const turn of port.activeTurnsBySession.values()) {
      if (turn.scopeKey === trimmedScope) {
        targetSessionId = turn.sessionId;
        break;
      }
    }
  }
  if (!targetSessionId && trimmedScope) {
    const firstSeg = trimmedScope.split("/")[0];
    if (isWorldPlatform(firstSeg)) {
      const parsed = parseScopeKey(trimmedScope, firstSeg);
      const acc = port.worldState
        .listAccounts()
        .find((a) => a.enabled && a.platform === parsed.platform && a.botId === parsed.botId);
      targetSessionId = acc?.accountSessionId ?? asNonEmptyString(acc?.config?.accountSessionId);
    }
  }
  if (!targetSessionId && trimmedScope) {
    targetSessionId = allBindings.find((b) => b.scopeKey === trimmedScope)?.sessionId;
  }

  if (!targetSessionId) {
    return { ok: true, scopeKey: trimmedScope, aborted: false, summary: "当前空间尚未绑定活跃会话，暂无可中止的任务。" };
  }

  const activeTurn = port.activeTurnsBySession.get(targetSessionId);
  let runnerAborted = false;
  try {
    runnerAborted = Boolean(port.runner.abortTask?.(targetSessionId));
  } catch (err) {
    port.log(`[world] runner.abortTask failed for session=${targetSessionId}: ${err instanceof Error ? err.message : String(err)}`);
  }

  const hadActiveTurn = Boolean(activeTurn && !activeTurn.aborted);
  if (activeTurn) {
    activeTurn.aborted = true;
    try {
      activeTurn.forceFinish();
    } catch {
      // ignore cleanup error
    }
  }

  const aborted = runnerAborted || hadActiveTurn;
  const effectiveScope = trimmedScope || activeTurn?.scopeKey || "";
  const firstSeg = effectiveScope.split("/")[0];
  const platform = isWorldPlatform(firstSeg) ? firstSeg : undefined;
  const summary = aborted
    ? `⏹ 已中止当前正在执行的任务（会话 ${targetSessionId}），会话上下文已完整保留，您可以直接发送下一条消息。`
    : `当前会话（${targetSessionId}）没有正在执行的任务。`;

  port.recordActivity({
    kind: "action",
    status: aborted ? "warning" : "info",
    ...(platform ? { platform } : {}),
    ...(effectiveScope ? { scopeKey: effectiveScope } : {}),
    sessionId: targetSessionId,
    summary: aborted
      ? `已中止会话 ${targetSessionId} 的进行中任务${opts?.actor ? `（操作人：${opts.actor}）` : ""}`
      : `收到中止指令，但会话 ${targetSessionId} 当前处于空闲状态`,
    ...(opts?.reason ? { detail: opts.reason } : {}),
  });

  return { ok: true, scopeKey: effectiveScope, sessionId: targetSessionId, aborted, summary };
}

/** Lists active enabled bindings enriched with live turn progress and worker metadata. */
export function listActiveSessionsSummary(
  port: Pick<
    TurnDispatcherPort,
    "worldState" | "activeTurnsBySession" | "listWorkerRuns" | "maxConcurrentWorkers" | "getQueuedDispatchCount" | "now"
  >,
  filter?: { accountName?: string; platform?: WorldPlatform; botId?: string },
): WorldActiveSessionsSummary {
  const accountByBot = new Map<string, WorldAccountRecord>();
  for (const acc of port.worldState.listAccounts()) {
    const k = `${acc.platform}:${acc.botId}`;
    if (!accountByBot.has(k) || acc.enabled) accountByBot.set(k, acc);
  }

  let filterPlatform = filter?.platform;
  let filterBotId = filter?.botId?.trim() || undefined;
  if (filter?.accountName?.trim()) {
    const acc = port.worldState.findAccount(filter.accountName.trim());
    if (!acc) {
      return {
        sessions: [],
        activeWorkerCount: port.listWorkerRuns({ status: "running" }).length,
        maxConcurrentWorkers: port.maxConcurrentWorkers,
        queuedDispatchCount: port.getQueuedDispatchCount(),
      };
    }
    filterPlatform = acc.platform;
    filterBotId = acc.botId;
  }

  const workers = port.listWorkerRuns();
  const workerBySession = new Map<string, WorldWorkerRunRecord>();
  const workerByScope = new Map<string, WorldWorkerRunRecord>();
  for (const w of workers) {
    if (!workerBySession.has(w.sessionId)) workerBySession.set(w.sessionId, w);
    if (!workerByScope.has(w.scopeKey) || w.status === "running") workerByScope.set(w.scopeKey, w);
  }

  const nowMs = port.now();
  const sessions: WorldActiveSessionSummaryItem[] = port.worldState
    .listBindings()
    .filter((b) => b.enabled && (!filterPlatform || b.platform === filterPlatform) && (!filterBotId || b.botId === filterBotId))
    .map((b) => {
      const turn = port.activeTurnsBySession.get(b.sessionId);
      const running = Boolean(turn && !turn.aborted);
      const worker = workerBySession.get(b.sessionId) ?? workerByScope.get(b.scopeKey);
      return {
        bindingName: b.name,
        scopeKey: b.scopeKey,
        sessionId: b.sessionId,
        platform: b.platform,
        platformLabel: PLATFORM_LABELS[b.platform],
        botId: b.botId,
        chatKind: b.chatKind,
        chatLabel: b.chatLabel,
        ...(b.topicLabel ? { topicLabel: b.topicLabel } : {}),
        on: b.on,
        back: b.back,
        isPassThrough: isPassThroughBinding(accountByBot.get(`${b.platform}:${b.botId}`), b),
        activeTurn: running,
        ...(running && turn
          ? {
              activeTurnElapsedMs: Math.max(0, nowMs - turn.startedAtMs),
              activeTurnStepCount: turn.stepCount,
              ...(turn.lastTool ? { activeTurnLastTool: turn.lastTool } : {}),
            }
          : {}),
        ...(worker
          ? {
              workerStatus: worker.status,
              ...(worker.branch ? { workerBranch: worker.branch } : {}),
              ...(worker.prUrl ? { prUrl: worker.prUrl } : {}),
            }
          : {}),
      };
    });

  return {
    sessions,
    activeWorkerCount: workers.filter((w) => w.status === "running").length,
    maxConcurrentWorkers: port.maxConcurrentWorkers,
    queuedDispatchCount: port.getQueuedDispatchCount(),
  };
}

export function formatScopeStatusMessage(
  port: Pick<
    TurnDispatcherPort,
    "worldState" | "activeTurnsBySession" | "lastObservedUsageBySession" | "listWorkerRuns" | "maxConcurrentWorkers" | "getQueuedDispatchCount" | "now"
  >,
  scopeKey: string,
  primary: WorldBindingRecord | undefined,
  fallbackChatLabel: string,
  fallbackTopicLabel?: string,
): string {
  const allBindings = port.worldState.listBindings();
  const firstSeg = scopeKey.split("/")[0];
  const platform: WorldPlatform = primary?.platform ?? (isWorldPlatform(firstSeg) ? firstSeg : "qq");
  const botId = primary?.botId ?? (scopeKey.split("/")[1] || "default");
  const acc = port.worldState.listAccounts().find((a) => a.platform === platform && a.botId === botId);
  const isPassThrough = isPassThroughBinding(acc, primary);
  const isolation = computeScopeIsolation(scopeKey, allBindings, []);
  const activeTurn = primary ? port.activeTurnsBySession.get(primary.sessionId) : undefined;
  const turnRunning = Boolean(activeTurn && !activeTurn.aborted);
  const elapsedMs = turnRunning && activeTurn ? Math.max(0, port.now() - activeTurn.startedAtMs) : 0;
  const activeWorkers = port.listWorkerRuns().filter((w) => w.status === "running").length;
  const observedUsage = primary ? port.lastObservedUsageBySession.get(primary.sessionId) : undefined;
  const chatLabel = primary?.chatLabel ?? fallbackChatLabel;
  const topicLabel = primary?.topicLabel ?? fallbackTopicLabel;

  const lines = [
    `📊 空间状态：${chatLabel}${topicLabel ? ` / ${topicLabel}` : ""}`,
    `• 空间标识：${scopeKey}`,
    primary
      ? `• 绑定会话：${primary.sessionId}（${primary.enabled ? "已启用" : "已暂停"}，唤醒=${primary.on}，回发=${primary.back}）`
      : "• 绑定会话：未绑定",
    `• 隔离/路由：${isolation.label}${isPassThrough ? " · Pass-Through 直通模式" : ""}`,
    turnRunning && activeTurn
      ? `• 当前任务：运行中（已耗时 ${elapsedMs}ms / ${(elapsedMs / 1000).toFixed(1)}s${activeTurn.stepCount > 0 ? `，步骤 ${activeTurn.stepCount}` : ""}${activeTurn.lastTool ? `，最近工具 ${activeTurn.lastTool}` : ""}）`
      : "• 当前任务：空闲",
    `• 排队消息数：${port.getQueuedDispatchCount()}`,
    `• 活跃 Worker：${activeWorkers} / ${port.maxConcurrentWorkers}`,
  ];
  if (observedUsage) {
    const parts = [
      observedUsage.inputTokens !== undefined ? `输入 ${observedUsage.inputTokens}` : "",
      observedUsage.outputTokens !== undefined ? `输出 ${observedUsage.outputTokens}` : "",
      observedUsage.totalTokens !== undefined ? `总计 ${observedUsage.totalTokens}` : "",
    ].filter(Boolean);
    if (parts.length > 0) lines.push(`• 原生用量（实测）：${parts.join(" / ")} tokens`);
  }
  return lines.join("\n");
}

export function formatActiveSessionsMessage(summary: WorldActiveSessionsSummary): string {
  const header = `📋 活跃绑定会话列表（共 ${summary.sessions.length} 项 · 活跃 Worker ${summary.activeWorkerCount} / ${summary.maxConcurrentWorkers} · 排队消息 ${summary.queuedDispatchCount}）`;
  if (summary.sessions.length === 0) return `${header}\n当前该机器人暂无已启用的绑定会话。`;
  const lines = summary.sessions.slice(0, 20).map((s, idx) => {
    const tags = [
      ...(s.isPassThrough ? ["Pass-Through直通"] : []),
      s.activeTurn ? `运行中 ${((s.activeTurnElapsedMs ?? 0) / 1000).toFixed(1)}s` : "空闲",
      ...(s.workerStatus ? [`Worker:${s.workerStatus}${s.workerBranch ? `@${s.workerBranch}` : ""}`] : []),
    ];
    return `${idx + 1}. ${s.chatLabel}${s.topicLabel ? ` / ${s.topicLabel}` : ""} → 会话 ${s.sessionId} [${tags.join(" · ")}]\n   scope: ${s.scopeKey}${s.prUrl ? `\n   PR: ${s.prUrl}` : ""}`;
  });
  return [header, ...lines].join("\n");
}
