/**
 * World Inbound Turn Orchestrator & Quadrant 4b Passive Reply Pipeline.
 *
 * Responsibilities:
 * - Passive inbound hook filter evaluation & deferred scope debounce buffering
 * - Binding fan-out dispatch (`dispatchInboundToBindings`) and FIFO session execution
 * - Channel event subscription, outbound filter verification, `sendChecked` delivery,
 *   and progress feedback coordination (`deliverInboundReply`, `executeSerializedSessionTurn`)
 * - Re-exports progress, output sync, and queue/abort helpers for controller ergonomics
 *
 * ZERO imports from `controller.ts` or `im-commands.ts`.
 */
import type { AmspRecord } from "@prismshadow/penguin-core";
import type {
  WorldBindingRecord, WorldDeliveryRecord, WorldHistoryMessage, WorldInboundFilterContext,
  WorldInboundFilterDecision, WorldOutboxReceipt, WorldSenderTrustTier,
} from "../shared/vocabulary.js";
import { evaluateInboundFilterChain, type DeferredScopeBuffer, type DeferredScopeMessageItem } from "./hook-filters.js";
import { getPlatformInterimReplyBudget, platformSupportsLiveEdit, platformSupportsTurnReactions } from "../capabilities/index.js";
import {
  asNonEmptyString, dispatchRunnerTask, isNoReplyText, PLATFORM_LABELS, prioritizeExactPassThroughBindings,
  safeActivityPreview, toFallbackMarkdown,
  type ActiveSessionTurn, type NormalizedFrame, type WorldChannelEvent, type WorldIngestRequest, type WorldIngestResult,
} from "./runtime-bridge.js";
import { createTurnFeedbackGuard } from "./turn-ack.js";
import {
  createLiveEditPlaceholderController, createSlidingWatcherWatchdog, deduplicateBindingsByScopeSession,
  extractToolProgressDetails, fireTurnProgressReaction, recordObservedUsage,
  type DeferredScopeLatest, type TurnDispatcherPort,
} from "./turn-progress.js";
import { attachPersistentOutputHook, deliverInboundReply } from "./turn-output.js";
import {
  abortScopeTurn, enqueueCoalescedSessionTurn, formatActiveSessionsMessage, formatScopeStatusMessage,
  listActiveSessionsSummary, runInSessionFifoQueue, trySteerActiveSessionTurn,
} from "./turn-queue.js";

export {
  abortScopeTurn,
  attachPersistentOutputHook,
  deduplicateBindingsByScopeSession,
  fireTurnProgressReaction,
  formatActiveSessionsMessage,
  formatScopeStatusMessage,
  listActiveSessionsSummary,
  type DeferredScopeLatest,
  type TurnDispatcherPort,
};

// ---- Passive Inbound Filter Evaluation & Deferred Scope Buffer (Debounce / Defer) ----

export function hasActiveInboundFilters(port: TurnDispatcherPort): boolean {
  return port.programmaticInboundFilters.size > 0 || port.getPersistedInboundRules().length > 0;
}

/** Evaluates programmatic and persisted inbound filters for an incoming frame. */
export async function evaluateInboundFilters(
  port: TurnDispatcherPort,
  args: {
    scopeKey: string;
    primary: WorldBindingRecord;
    normalized: NormalizedFrame;
    deferredMessages?: DeferredScopeMessageItem[];
  },
): Promise<WorldInboundFilterDecision> {
  const { scopeKey, primary, normalized, deferredMessages } = args;
  const recentMessages: readonly WorldHistoryMessage[] = port.messagingHistory.getPolicy(scopeKey).retain
    ? port.messagingHistory.query(scopeKey, { limit: 20 }).messages
    : [];
  const senderTrustTier: WorldSenderTrustTier = port.isTrustedController(
    primary.platform,
    primary.botId,
    normalized.senderId,
  )
    ? "trusted_controller"
    : "untrusted_member";
  const isOfflineCatchUp = normalized.metadata?.isOfflineCatchUp === true;
  const rawOfflineAge = normalized.metadata?.offlineAgeMs;
  const offlineAgeMs =
    typeof rawOfflineAge === "number" && Number.isFinite(rawOfflineAge) && rawOfflineAge >= 0
      ? rawOfflineAge
      : undefined;
  const ctx: WorldInboundFilterContext = {
    platform: normalized.platform,
    botId: primary.botId,
    scopeKey,
    chatKind: primary.chatKind,
    chatLabel: primary.chatLabel,
    ...(primary.topicLabel ? { topicLabel: primary.topicLabel } : {}),
    eventId: normalized.eventId,
    senderId: normalized.senderId,
    ...(normalized.senderLabel ? { senderName: normalized.senderLabel } : {}),
    text: normalized.text,
    mentioned: normalized.mentioned,
    timestampMs: normalized.timestampMs,
    ...(normalized.historyAttachments.length > 0 ? { attachments: normalized.historyAttachments } : {}),
    ...(normalized.quotedMessage ? { quotedMessage: normalized.quotedMessage } : {}),
    recentMessages,
    ...(deferredMessages && deferredMessages.length > 0 ? { deferredMessages: [...deferredMessages] } : {}),
    ...(isOfflineCatchUp ? { isOfflineCatchUp: true } : {}),
    ...(offlineAgeMs !== undefined ? { offlineAgeMs } : {}),
  };
  return await evaluateInboundFilterChain({
    ctx,
    primary,
    senderTrustTier,
    programmaticFilters: port.programmaticInboundFilters,
    persistedRules: port.getPersistedInboundRules(),
    reportActivity: (entry) => {
      port.recordActivity(entry);
    },
  });
}

/** Applies passive inbound filters (drop / defer / textOverride) prior to runner dispatch. */
export async function applyPassiveInboundFilters(
  port: TurnDispatcherPort,
  args: {
    scopeKey: string;
    activePrimary: WorldBindingRecord;
    normalized: NormalizedFrame;
    wakingBindings: WorldBindingRecord[];
    autoCreatedSession: boolean;
    req: WorldIngestRequest;
  },
): Promise<{ earlyResult?: WorldIngestResult; effectiveNormalized: NormalizedFrame }> {
  const { scopeKey, activePrimary, normalized, wakingBindings, autoCreatedSession, req } = args;
  if (!hasActiveInboundFilters(port)) return { effectiveNormalized: normalized };

  const existingBuf = port.deferredScopes.get(scopeKey);
  const filterDecision = await evaluateInboundFilters(port, {
    scopeKey,
    primary: activePrimary,
    normalized,
    ...(existingBuf ? { deferredMessages: [...existingBuf.messages] } : {}),
  });

  if (filterDecision.action === "drop") {
    port.recordActivity({
      kind: "skipped",
      status: "info",
      platform: normalized.platform,
      scopeKey,
      chatLabel: activePrimary.chatLabel,
      sessionId: activePrimary.sessionId,
      summary: `「${activePrimary.chatLabel}」消息已被前置过滤器丢弃，未唤醒 AI`,
      ...(filterDecision.reason ? { detail: filterDecision.reason } : {}),
    });
    return {
      effectiveNormalized: normalized,
      earlyResult: {
        outcome: "ignored",
        reason: filterDecision.reason ?? "dropped_by_inbound_filter",
        scopeKey,
        eventId: normalized.eventId,
      },
    };
  }

  if (filterDecision.action === "defer") {
    scheduleDeferredScope(port, scopeKey, filterDecision.delayMs, {
      req,
      normalized,
      wakingBindings,
      autoCreatedSession,
    });
    return {
      effectiveNormalized: normalized,
      earlyResult: {
        outcome: "ignored",
        reason: filterDecision.reason ?? "deferred_by_inbound_filter",
        scopeKey,
        eventId: normalized.eventId,
        pending: true,
      },
    };
  }

  if (existingBuf) {
    if (existingBuf.timer) clearTimeout(existingBuf.timer);
    port.deferredScopes.delete(scopeKey);
  }
  return {
    effectiveNormalized:
      filterDecision.textOverride !== undefined
        ? { ...normalized, text: filterDecision.textOverride }
        : normalized,
  };
}

export function scheduleDeferredScope(
  port: TurnDispatcherPort,
  scopeKey: string,
  delayMs: number,
  entry: DeferredScopeLatest,
): void {
  const existing = port.deferredScopes.get(scopeKey);
  const msgItem: DeferredScopeMessageItem = {
    eventId: entry.normalized.eventId,
    senderId: entry.normalized.senderId,
    ...(entry.normalized.senderLabel ? { senderName: entry.normalized.senderLabel } : {}),
    text: entry.normalized.text,
    timestampMs: entry.normalized.timestampMs,
  };

  const buffer: DeferredScopeBuffer<DeferredScopeLatest> = existing ?? {
    timer: null,
    messages: [],
    latest: entry,
  };
  if (buffer.timer) {
    clearTimeout(buffer.timer);
    buffer.timer = null;
  }
  if (!buffer.messages.some((m) => m.eventId === msgItem.eventId)) {
    buffer.messages.push(msgItem);
  }
  buffer.latest = entry;
  buffer.timer = setTimeout(() => {
    void flushDeferredScope(port, scopeKey);
  }, delayMs);
  port.deferredScopes.set(scopeKey, buffer);
}

export async function flushDeferredScope(
  port: TurnDispatcherPort,
  scopeKey: string,
): Promise<void> {
  if (!port.isOnline()) return;
  const buffer = port.deferredScopes.get(scopeKey);
  if (!buffer) return;
  buffer.timer = null;

  const latest = buffer.latest;
  const enabledCurrent = port.worldState
    .listBindings()
    .filter((b) => b.enabled && b.scopeKey === scopeKey && b.on !== "off");
  const effectiveBindings = deduplicateBindingsByScopeSession(
    enabledCurrent.length > 0
      ? prioritizeExactPassThroughBindings(port.worldState, enabledCurrent)
      : latest.wakingBindings.filter((b) => port.worldState.findBinding(b.name)?.enabled),
  );
  if (effectiveBindings.length === 0) {
    port.deferredScopes.delete(scopeKey);
    return;
  }

  const activePrimary = effectiveBindings[0]!;
  let effectiveNormalized = latest.normalized;

  if (hasActiveInboundFilters(port)) {
    const decision = await evaluateInboundFilters(port, {
      scopeKey,
      primary: activePrimary,
      normalized: latest.normalized,
      deferredMessages: [...buffer.messages],
    });
    if (decision.action === "drop") {
      port.deferredScopes.delete(scopeKey);
      port.recordActivity({
        kind: "skipped",
        status: "info",
        platform: latest.normalized.platform,
        scopeKey,
        chatLabel: activePrimary.chatLabel,
        sessionId: activePrimary.sessionId,
        summary: `「${activePrimary.chatLabel}」暂缓消息已被前置过滤器丢弃，未唤醒 AI`,
        ...(decision.reason ? { detail: decision.reason } : {}),
      });
      return;
    }
    if (decision.action === "defer") {
      buffer.timer = setTimeout(() => {
        void flushDeferredScope(port, scopeKey);
      }, decision.delayMs);
      return;
    }
    if (decision.textOverride !== undefined) {
      effectiveNormalized = { ...latest.normalized, text: decision.textOverride };
    }
  }

  port.deferredScopes.delete(scopeKey);
  await dispatchInboundToBindings(port, {
    scopeKey,
    normalized: effectiveNormalized,
    wakingBindings: effectiveBindings,
    autoCreatedSession: latest.autoCreatedSession,
    req: { ...latest.req, waitForReplyMs: 0 },
  });
}

// ---- Per-Session FIFO Serial Dispatch & Quadrant 4b Inbound Reply ----

/** Dispatches a normalized inbound frame across all waking bindings for `scopeKey`. */
export async function dispatchInboundToBindings(
  port: TurnDispatcherPort,
  args: {
    scopeKey: string;
    normalized: NormalizedFrame;
    wakingBindings: WorldBindingRecord[];
    autoCreatedSession: boolean;
    req: WorldIngestRequest;
  },
): Promise<WorldIngestResult> {
  const { scopeKey, normalized, autoCreatedSession, req } = args;
  const wakingBindings = deduplicateBindingsByScopeSession(args.wakingBindings);
  const activePrimary = wakingBindings[0]!;
  const inputRecords = await port.buildExternalInboundRecords(activePrimary, normalized);
  if (!inputRecords || inputRecords.length === 0) {
    port.recordActivity({
      kind: "skipped",
      status: "info",
      platform: normalized.platform,
      scopeKey,
      chatLabel: activePrimary.chatLabel,
      sessionId: activePrimary.sessionId,
      summary: `「${activePrimary.chatLabel}」收到空内容消息，已跳过`,
    });
    return { outcome: "ignored", reason: "empty_payload", scopeKey, eventId: normalized.eventId };
  }

  port.recordActivity({
    kind: "inbound",
    status: "ok",
    platform: normalized.platform,
    scopeKey,
    chatLabel: activePrimary.chatLabel,
    sessionId: activePrimary.sessionId,
    summary: `收到 ${PLATFORM_LABELS[normalized.platform]}「${activePrimary.chatLabel}」消息，已转交 AI 对话处理`,
    ...(safeActivityPreview(normalized.text) ? { detail: safeActivityPreview(normalized.text) } : {}),
  });

  const replyPromises: Array<Promise<WorldOutboxReceipt[]>> = [];
  const trackedDeliveries: WorldDeliveryRecord[] = [];
  for (const binding of wakingBindings) {
    const dispatchKey = `${binding.scopeKey}::${normalized.eventId}::${binding.sessionId}`;
    if (port.dispatchedEventSessions.has(dispatchKey)) continue;
    port.rememberDispatchedEventSession(dispatchKey);
    const deliveryRec = port.createDeliveryRecord(binding, normalized.eventId, req);
    trackedDeliveries.push(deliveryRec);
    const bindingRecords =
      binding.sessionId === activePrimary.sessionId
        ? inputRecords
        : ((await port.buildExternalInboundRecords(binding, normalized)) ?? inputRecords);
    replyPromises.push(
      dispatchToSession(port, binding, normalized, bindingRecords, deliveryRec, req),
    );
  }

  const waitMs =
    typeof req.waitForReplyMs === "number" && Number.isFinite(req.waitForReplyMs)
      ? Math.max(0, Math.min(60_000, Math.floor(req.waitForReplyMs)))
      : 0;

  if (waitMs > 0) {
    const combined = Promise.all(replyPromises).then((lists) => lists.flat());
    const raced = await Promise.race([
      combined.then((receipts) => ({ done: true as const, receipts })),
      new Promise<{ done: false; receipts: WorldOutboxReceipt[] }>((resolve) =>
        setTimeout(() => resolve({ done: false, receipts: [] }), waitMs),
      ),
    ]);
    if (!raced.done) {
      for (const d of trackedDeliveries) {
        if (d.state === "waiting") {
          port.transitionDelivery(
            d,
            "running_deferred",
            "前台等待超时，后台任务继续运行，完成后将自动复核目标并延迟投递。",
          );
        }
      }
    }
    return {
      outcome: "dispatched",
      scopeKey,
      eventId: normalized.eventId,
      sessionId: activePrimary.sessionId,
      autoCreatedSession,
      bindingNames: wakingBindings.map((b) => b.name),
      receipts: raced.receipts,
      ...(trackedDeliveries[0] ? { delivery: { ...trackedDeliveries[0] } } : {}),
      pending: !raced.done,
    };
  }

  for (const d of trackedDeliveries) {
    if (d.state === "waiting") {
      port.transitionDelivery(
        d,
        "running_deferred",
        "已转入后台延迟投递模式，任务完成后将执行账号指纹、目标路径与回复窗口复核。",
      );
    }
  }
  void Promise.all(replyPromises).catch((err: unknown) => {
    port.log(`[world] background task delivery error: ${err instanceof Error ? err.message : String(err)}`);
  });

  return {
    outcome: "dispatched",
    scopeKey,
    eventId: normalized.eventId,
    sessionId: activePrimary.sessionId,
    autoCreatedSession,
    bindingNames: wakingBindings.map((b) => b.name),
    ...(trackedDeliveries[0] ? { delivery: { ...trackedDeliveries[0] } } : {}),
    pending: true,
  };
}

/** Enqueues an inbound turn onto the binding session's FIFO queue (steering running same-tier turns or coalescing busy follow-ups). */
export async function dispatchToSession(
  port: TurnDispatcherPort,
  binding: WorldBindingRecord,
  frame: NormalizedFrame,
  inputRecords: AmspRecord[],
  deliveryRecord: WorldDeliveryRecord,
  req: WorldIngestRequest,
): Promise<WorldOutboxReceipt[]> {
  const steered = await trySteerActiveSessionTurn(port, {
    binding,
    frame,
    inputRecords,
    deliveryRecord,
  });
  if (steered.steered) return [];
  return enqueueCoalescedSessionTurn(port, {
    binding,
    frame,
    inputRecords,
    deliveryRecord,
    req,
    executeTurn: (p) =>
      executeSerializedSessionTurn(
        port,
        p.binding,
        p.frame,
        p.inputRecords,
        p.deliveryRecord,
        p.req,
      ),
  });
}

const DEFAULT_INTERIM_NARRATION_COOLDOWN_MS = 15_000;
const MAX_INTERIM_MILESTONE_CHARS = 280;
const NON_WORK_SELF_CHECK_TOOLS = new Set([
  "world_read_history",
  "world_list_scopes",
  "world_inspect_capabilities",
]);

function normalizeTurnReplyForDedupe(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

function shouldSkipInterimMilestoneFlush(candidate: string, toolName?: string): boolean {
  if (candidate.length > MAX_INTERIM_MILESTONE_CHARS) return true;
  if (toolName && NON_WORK_SELF_CHECK_TOOLS.has(toolName.trim().toLowerCase())) return true;
  return false;
}

function subscribeTurnChannelEvents(args: {
  port: TurnDispatcherPort;
  binding: WorldBindingRecord;
  deliveryRecord: WorldDeliveryRecord;
  runSessionId: string;
  activeTurn: ActiveSessionTurn;
  delivered: WorldOutboxReceipt[];
  supportsLiveEdit: boolean;
  isSettled: () => boolean;
  onProgressStep: (toolName: string, isToolCall: boolean) => void;
  onProgressNarrative: (body: string) => void;
  onFlushOpeningReply: (body: string) => void;
  onEnqueueDelivery: (body: string) => void;
  onActivity?: () => void;
  onIdle: () => void;
}): () => void {
  const {
    port, binding, deliveryRecord, runSessionId, activeTurn, delivered, supportsLiveEdit,
    isSettled, onProgressStep, onProgressNarrative, onFlushOpeningReply, onEnqueueDelivery, onActivity, onIdle,
  } = args;
  let inCompaction = false;
  let sawRunning = false;
  let heldReply: string | null = null;
  let interimFlushedCount = 0;
  let lastInterimFlushedAtMs = 0;
  let lastInterimText = "";
  const maxInterimFlushes = getPlatformInterimReplyBudget(binding.platform);
  const interimCooldownMs = Math.max(
    0,
    port.interimNarrationCooldownMs ?? DEFAULT_INTERIM_NARRATION_COOLDOWN_MS,
  );

  const flushMilestoneBeforeTool = (toolName?: string) => {
    if (heldReply === null || activeTurn.aborted || isNoReplyText(heldReply)) return;
    const candidate = heldReply;
    if (supportsLiveEdit) {
      heldReply = null;
      if (candidate !== lastInterimText) {
        lastInterimText = candidate;
        onProgressNarrative(candidate);
      }
      return;
    }
    if (shouldSkipInterimMilestoneFlush(candidate, toolName)) return;
    if (interimFlushedCount >= maxInterimFlushes) return;
    const nowMs = port.now();
    if (interimFlushedCount > 0 && nowMs - lastInterimFlushedAtMs < interimCooldownMs) return;
    if (candidate === lastInterimText) {
      heldReply = null;
      return;
    }
    heldReply = null;
    interimFlushedCount += 1;
    lastInterimFlushedAtMs = nowMs;
    lastInterimText = candidate;
    onFlushOpeningReply(candidate);
  };

  let lastRawTool: string | undefined;
  const handleToolProgress = (
    evPayload: Record<string, unknown>,
    rawTool: string | undefined,
    isToolCall: boolean,
  ) => {
    if (isToolCall) {
      activeTurn.hasDraftReply = false;
      flushMilestoneBeforeTool(rawTool);
    }
    const details = isToolCall
      ? extractToolProgressDetails(evPayload, rawTool)
      : { label: rawTool, explicit: false };
    const progressLabel = details.label ?? rawTool;
    if (!progressLabel) return;
    if (isToolCall) {
      const keepExistingExplicit =
        !details.explicit && Boolean(activeTurn.latestToolProgressLabel) && rawTool === lastRawTool;
      if (!keepExistingExplicit) activeTurn.latestToolProgressLabel = progressLabel;
      lastRawTool = rawTool;
    }
    onProgressStep(progressLabel, isToolCall);
  };

  return port.channels.get(runSessionId).subscribe((evt: WorldChannelEvent) => {
    if (isSettled()) return;
    let data: unknown;
    try {
      if (typeof evt.data !== "string") return;
      data = JSON.parse(evt.data);
    } catch {
      return;
    }

    if (evt.event === "server_event") {
      const ev = data as Record<string, unknown>;
      if (!(ev.type === "task_state" && ev.state === "idle")) onActivity?.();
      if (ev.usage !== undefined) recordObservedUsage(port.lastObservedUsageBySession, port.now, runSessionId, ev.usage);
      else if (ev.type === "usage") recordObservedUsage(port.lastObservedUsageBySession, port.now, runSessionId, ev);
      if (ev.type === "tool_call" || ev.type === "tool_start" || ev.type === "status") {
        const rawTool = asNonEmptyString(ev.tool) ?? asNonEmptyString(ev.toolName) ?? asNonEmptyString(ev.name) ?? asNonEmptyString(ev.status);
        handleToolProgress(ev, rawTool, ev.type !== "status");
        return;
      }
      if (ev.type === "task_state" && typeof ev.state === "string") {
        if (ev.state === "running") {
          sawRunning = true;
        } else if (ev.state === "idle" || ev.state === "error" || ev.state === "failed") {
          inCompaction = false;
          activeTurn.inCompaction = false;
          if (ev.state === "idle" && (sawRunning || heldReply !== null || delivered.length > 0)) {
            const finalText = heldReply;
            heldReply = null;
            if (finalText !== null && !activeTurn.aborted) onEnqueueDelivery(finalText);
            onIdle();
          }
        }
      }
      return;
    }

    const msg = data as AmspRecord;
    if (msg.origin !== undefined && msg.origin.length > 0) return;
    onActivity?.();
    const payload = (msg.payload as unknown as Record<string, unknown> | undefined) ?? {};
    if (payload.usage !== undefined) recordObservedUsage(port.lastObservedUsageBySession, port.now, runSessionId, payload.usage);
    else if (payload.type === "usage") recordObservedUsage(port.lastObservedUsageBySession, port.now, runSessionId, payload);

    if (msg.type === "event_msg") {
      if (payload.type === "compaction_begin") {
        inCompaction = true;
        activeTurn.inCompaction = true;
      } else if (payload.type === "compaction_end") {
        inCompaction = false;
        activeTurn.inCompaction = false;
        port.onSessionCompacted?.(runSessionId);
      } else if (payload.type === "request_begin" && !inCompaction) {
        activeTurn.pendingHeartbeatSteer = false;
        if (heldReply === null) activeTurn.hasDraftReply = false;
      } else if (payload.type === "tool_call" || payload.type === "tool_start" || payload.type === "tool_use" || payload.type === "status") {
        const rawTool = asNonEmptyString(payload.name) ?? asNonEmptyString(payload.tool) ?? asNonEmptyString(payload.toolName) ?? asNonEmptyString(payload.label);
        handleToolProgress(payload, rawTool, payload.type !== "status");
      }
      return;
    }
    if (msg.type !== "model_msg" || inCompaction) return;
    if (payload.type === "tool_call" || payload.type === "tool_use") {
      const rawTool = asNonEmptyString(payload.name) ?? asNonEmptyString(payload.tool_name) ?? asNonEmptyString(payload.toolName);
      handleToolProgress(payload, rawTool, true);
      return;
    }
    if (
      (payload.type === "partial_text" || payload.type === "text_delta") &&
      (payload.role === undefined || payload.role === "assistant") &&
      typeof payload.text === "string" &&
      payload.text.trim().length > 0 &&
      !isNoReplyText(payload.text)
    ) {
      activeTurn.hasDraftReply = true;
      return;
    }
    if (payload.type === "text" && payload.role === "assistant" && typeof payload.text === "string") {
      if (activeTurn.aborted) return;
      const body = toFallbackMarkdown(payload.text).trim();
      if (!body) return;
      const fresh = port.worldState.findBinding(binding.name);
      if (!fresh || !fresh.enabled || fresh.sessionId !== runSessionId) {
        port.transitionDelivery(deliveryRecord, "blocked_target_changed", "挂载会话在任务运行期间已切换，已拦截旧会话的迟到回复。");
        return;
      }
      if (fresh.emit === "final") {
        // NEVER let a trailing NO_REPLY (e.g. from a late internal heartbeat steer) wipe an already-authored reply!
        if (isNoReplyText(body)) {
          if (heldReply !== null && !isNoReplyText(heldReply)) return;
          heldReply = body;
          activeTurn.hasDraftReply = false;
          return;
        }
        heldReply = body;
        activeTurn.hasDraftReply = true;
      } else {
        onEnqueueDelivery(body);
      }
    }
  });
}

function registerActiveInboundTracking(
  port: TurnDispatcherPort,
  binding: WorldBindingRecord,
  frame: NormalizedFrame,
  activeTurn: ActiveSessionTurn,
): () => void {
  const runSessionId = binding.sessionId;
  port.activeInboundSessions.set(runSessionId, (port.activeInboundSessions.get(runSessionId) ?? 0) + 1);
  const triggerTier: WorldSenderTrustTier = port.isTrustedController(binding.platform, binding.botId, frame.senderId)
    ? "trusted_controller"
    : "untrusted_member";
  port.activeTriggerBySession.set(runSessionId, {
    tier: triggerTier,
    platform: binding.platform,
    botId: binding.botId,
    scopeKey: binding.scopeKey,
    chatKind: binding.chatKind,
    chatLabel: binding.chatLabel,
    senderId: frame.senderId,
    ...(frame.senderLabel ? { senderLabel: frame.senderLabel } : {}),
    eventId: frame.eventId,
    startedAtMs: activeTurn.startedAtMs,
  });
  port.activeTurnsBySession.set(runSessionId, activeTurn);

  let released = false;
  return () => {
    if (released) return;
    released = true;
    const remaining = (port.activeInboundSessions.get(runSessionId) ?? 1) - 1;
    if (remaining <= 0) port.activeInboundSessions.delete(runSessionId);
    else port.activeInboundSessions.set(runSessionId, remaining);
    if (port.activeTriggerBySession.get(runSessionId)?.eventId === frame.eventId) {
      port.activeTriggerBySession.delete(runSessionId);
    }
    if (port.activeTurnsBySession.get(runSessionId) === activeTurn) {
      port.activeTurnsBySession.delete(runSessionId);
    }
  };
}

function createActiveSessionTurnRecord(
  port: TurnDispatcherPort,
  binding: WorldBindingRecord,
  frame: NormalizedFrame,
  onForceAbort: () => void,
): ActiveSessionTurn {
  const triggerTier: WorldSenderTrustTier = port.isTrustedController(
    binding.platform,
    binding.botId,
    frame.senderId,
  )
    ? "trusted_controller"
    : "untrusted_member";
  const nowMs = port.now();
  return {
    scopeKey: binding.scopeKey,
    sessionId: binding.sessionId,
    ...(frame.senderId ? { senderId: frame.senderId } : {}),
    ...(frame.senderLabel ? { senderLabel: frame.senderLabel } : {}),
    senderTrustTier: triggerTier,
    eventId: frame.eventId,
    replyToMessageId: frame.replyToMessageId ?? frame.eventId,
    replyWindowResetAtMs: nowMs,
    aborted: false,
    forceFinish: onForceAbort,
    startedAtMs: nowMs,
    lastUserVisibleSendAtMs: nowMs,
    stepCount: 0,
  };
}

/** Runs one serialized inbound turn on `binding.sessionId` with watcher/progress lifecycle cleanup. */
export async function executeSerializedSessionTurn(
  port: TurnDispatcherPort,
  binding: WorldBindingRecord,
  frame: NormalizedFrame,
  inputRecords: AmspRecord[],
  deliveryRecord: WorldDeliveryRecord,
  req: WorldIngestRequest,
): Promise<WorldOutboxReceipt[]> {
  const runSessionId = binding.sessionId;
  const delivered: WorldOutboxReceipt[] = [];
  const turnProgressMode = port.getAccountTurnProgressMode(binding.platform, binding.botId);
  const reactionTargetId = (frame.replyToMessageId ?? frame.eventId)?.trim() || undefined;
  const supportsReactions = platformSupportsTurnReactions(binding.platform);
  const supportsLiveEdit =
    turnProgressMode === "live_edit" &&
    platformSupportsLiveEdit(binding.platform) &&
    binding.back !== "off" &&
    Boolean(port.transportSupervisor.getTransport(binding.platform, binding.botId));

  const placeholder = createLiveEditPlaceholderController(
    port,
    binding,
    frame,
    runSessionId,
    supportsLiveEdit,
  );

  let resolveDone!: (receipts: WorldOutboxReceipt[]) => void;
  const donePromise = new Promise<WorldOutboxReceipt[]>((resolve) => {
    resolveDone = resolve;
  });

  let settled = false;
  let sendChain: Promise<void> = Promise.resolve();
  let unsubscribe: (() => void) | null = null;
  let stopWatchdog = () => {};
  let touchWatchdog = () => {};
  const deliveryState = { finalDelivered: false };
  let releaseTracking = () => {};

  const activeTurn = createActiveSessionTurnRecord(port, binding, frame, () => {
    activeTurn.aborted = true;
    cleanup("aborted");
  });

  const feedbackGuard = createTurnFeedbackGuard({
    port,
    binding,
    frame,
    activeTurn,
    isSettled: () => settled,
  });

  const cleanup = (finishMode: "completed" | "aborted" | "error" | "timeout" = "completed") => {
    releaseTracking();
    feedbackGuard.stop();
    stopWatchdog();
    if (unsubscribe) {
      const unsub = unsubscribe;
      unsubscribe = null;
      port.activeWatchers.delete(cleanupWatcher);
      try { unsub(); } catch { /* ignore */ }
    }
    if (!settled) {
      settled = true;
      placeholder.finalizeOnCleanup(activeTurn.aborted, finishMode);
      if (
        turnProgressMode === "reaction" &&
        supportsReactions &&
        reactionTargetId &&
        !activeTurn.aborted &&
        finishMode === "completed"
      ) {
        fireTurnProgressReaction(port, binding, frame, reactionTargetId, "✅");
      }
      resolveDone(delivered);
    }
  };
  const cleanupWatcher = () => cleanup("aborted");

  const sentReplyFingerprints = new Set<string>();
  const enqueueDelivery = (body: string, isInterimOpening = false) => {
    const dedupeKey = normalizeTurnReplyForDedupe(body);
    if (dedupeKey && !isNoReplyText(body)) {
      if (sentReplyFingerprints.has(dedupeKey)) return;
      sentReplyFingerprints.add(dedupeKey);
    }
    activeTurn.lastUserVisibleSendAtMs = port.now();
    activeTurn.pendingHeartbeatSteer = false;
    touchWatchdog();
    if (!isInterimOpening) activeTurn.repliedInTurn = true;
    const effectiveReplyId = activeTurn.replyToMessageId ?? frame.replyToMessageId ?? frame.eventId;
    const effectiveFrame: NormalizedFrame =
      effectiveReplyId && effectiveReplyId !== frame.replyToMessageId
        ? { ...frame, replyToMessageId: effectiveReplyId }
        : frame;
    const effectiveDelivery: WorldDeliveryRecord =
      activeTurn.replyWindowResetAtMs && activeTurn.replyWindowResetAtMs > activeTurn.startedAtMs
        ? { ...deliveryRecord, createdAt: new Date(activeTurn.replyWindowResetAtMs).toISOString() }
        : deliveryRecord;
    sendChain = sendChain.then(() =>
      deliverInboundReply({
        port,
        binding,
        frame: effectiveFrame,
        deliveryRecord: effectiveDelivery,
        req,
        runSessionId,
        activeTurn,
        placeholder,
        delivered,
        state: deliveryState,
        body,
        ...(isInterimOpening ? { isInterimOpening: true } : {}),
      }),
    );
  };

  unsubscribe = subscribeTurnChannelEvents({
    port, binding, deliveryRecord, runSessionId, activeTurn, delivered, supportsLiveEdit,
    isSettled: () => settled,
    onProgressStep: (toolName, isToolCall) => {
      if (isToolCall) activeTurn.hasDraftReply = false;
      activeTurn.stepCount += 1;
      activeTurn.lastTool = toolName;
      if (!activeTurn.aborted) placeholder.updateProgressStep(activeTurn.stepCount, toolName, activeTurn.startedAtMs);
    },
    onProgressNarrative: (body) => {
      if (!activeTurn.aborted) placeholder.updateProgressNarrative?.(body);
    },
    onFlushOpeningReply: (opening) => enqueueDelivery(opening, true),
    onEnqueueDelivery: (body) => enqueueDelivery(body, false),
    onActivity: () => touchWatchdog(),
    onIdle: () => { void sendChain.finally(() => cleanup(activeTurn.aborted ? "aborted" : "completed")); },
  });

  port.activeWatchers.add(cleanupWatcher);
  const watchdog = createSlidingWatcherWatchdog({
    port, runSessionId, activeTurn, isSettled: () => settled, onTimeout: () => cleanup("timeout"),
  });
  stopWatchdog = watchdog.stop;
  touchWatchdog = watchdog.touch;
  releaseTracking = registerActiveInboundTracking(port, binding, frame, activeTurn);
  feedbackGuard.start();

  try {
    if (turnProgressMode === "reaction" && supportsReactions && reactionTargetId) {
      fireTurnProgressReaction(port, binding, frame, reactionTargetId, "👀");
    } else if (supportsLiveEdit) {
      activeTurn.liveEditProgressActive = (await placeholder.sendInitial()) === true;
    }
    void port.transportSupervisor.sendTyping(binding.platform, binding.botId, {
      scopeKey: binding.scopeKey,
      chatId: frame.chatId,
      chatKind: binding.chatKind,
      ...(frame.threadId ? { threadId: frame.threadId } : {}),
    });
    await dispatchRunnerTask(port.runner, runSessionId, inputRecords, { queueIfBusy: true });
  } catch (err) {
    cleanup("error");
    throw err;
  }

  return donePromise;
}
