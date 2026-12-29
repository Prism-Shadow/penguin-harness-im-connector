/**
 * World Live Controller Lifecycle, Runtime Status & Inbound Ingestion Orchestration.
 *
 * Extracted from `controller.ts` to keep `WorldLiveController` a crisp public facade
 * while isolating receiver mounting, output-hook lifecycle, teardown, runtime telemetry,
 * and inbound frame routing (`runInboundIngest`) into small, testable functions.
 *
 * ZERO imports from `controller.ts`.
 */
import type { MessagingHistory, WorldState } from "../storage/index.js";
import type { WorldTransportInboundPayload, WorldTransportSupervisor } from "../transports/index.js";
import type {
  WorldAccountRecord, WorldActivityEntry, WorldBindingRecord, WorldOutboxReceipt,
  WorldPlatform, WorldQuestionRecord, WorldRuntimeReceiverInfo, WorldRuntimeStatus, WorldSessionTriggerOrigin,
} from "../shared/vocabulary.js";
import {
  detectApprovalIntent, extractApprovalInteraction, handleApprovalInteractionFrame,
  processNaturalApprovalIntent, type ApprovalsPort,
} from "./approvals.js";
import type { WorldExtensionManager } from "./extension-manager.js";
import { extractExtensionButtonInteraction, runExtensionButtonInteraction } from "./extension-button-router.js";
import { runExtensionBeforeAgent, runExtensionPreGate, runNonMessageExtensionEvent } from "./extension-pipeline.js";
import { abortExtensionRunsForScope, tryStopExtensionRunsForTextCommand } from "./extension-interactive-helpers.js";
import { normalizeNonMessageFrame } from "./frame-normalizers.js";
import { enrichFrameQuotedMessage, recordInboundMessageQuoteRef } from "./message-quote-index.js";
import { applyMessageEditOrRecallMutation } from "./message-mutation.js";
import type { DeferredScopeBuffer } from "./hook-filters.js";
import { extractDiscordSlashCommand, extractStopCallback, isUnifiedControlCommand, type ImCommandsPort } from "./im-commands.js";
import {
  handleDiscordExtensionSlashCommand, handleDiscordSlashCommand, handleStopCallbackFrame,
  handleTextApprovalCommand, handleUnifiedControlCommand,
} from "./im-slash-cmds.js";
import {
  extractQuestionCallback, handleQuestionCallbackFrame, matchQuestionOption,
  type QuestionsPort, type WorldAnswerQuestionArgs, type WorldAnswerQuestionResult,
} from "./questions.js";
import {
  asNonEmptyString, BUILTIN_WORLD_FEATURES, BUILTIN_WORLD_PROTOCOL_MAJOR, buildNativeReceiverEntry,
  isSensitiveOrControlText, mergeStagedAttachments, normalizePlatformFrame, notifyTrustedOwnerOfNewGroup,
  PLATFORM_LABELS, recordInboundHistory, resolveScopeAndBindings, safeActivityPreview, tryAutoSession,
  tryRecordDiscoveredScope, type ActiveSessionTurn, type ActivityRecordInput, type AutoSessionPort,
  type DeliverOutboundArgs, type DiscoveryPort, type MountedReceiverEntry, type NormalizedFrame,
  type ScopePlatformPermissionState, type WorldIngestRequest, type WorldIngestResult, type WorldSessionRecord,
} from "./runtime-bridge.js";
import {
  consumePendingSpeakerRename,
  recordPendingSpeakerRename,
  resolveQqInlineMentions,
} from "./speaker-labels.js";
import {
  applyPassiveInboundFilters,
  attachPersistentOutputHook,
  deduplicateBindingsByScopeSession,
  dispatchInboundToBindings,
  type DeferredScopeLatest,
  type TurnDispatcherPort,
} from "./turn-dispatcher.js";

export interface ControllerLifecycleHost {
  worldState: WorldState;
  messagingHistory: MessagingHistory;
  transportSupervisor: WorldTransportSupervisor;
  extensionManager?: WorldExtensionManager;
  mounted: Map<string, MountedReceiverEntry>;
  outputHookUnsubs: Map<string, () => void>;
  activeWatchers: Set<() => void>;
  activeInboundSessions: Map<string, number>;
  activeTriggerBySession: Map<string, WorldSessionTriggerOrigin>;
  activeTurnsBySession: Map<string, ActiveSessionTurn>;
  inFlightAutoSessions: Map<string, Promise<WorldBindingRecord | null>>;
  inFlightAccountSessions: Map<string, Promise<string | null>>;
  deferredScopes: Map<string, DeferredScopeBuffer<DeferredScopeLatest>>;
  scopePlatformPermissions: Map<string, ScopePlatformPermissionState>;
  wechatContextTokens: Map<string, string>;
  isOnline: () => boolean;
  setOnline: (v: boolean) => void;
  now: () => number;
  getStartedAtMs: () => number | null;
  getStartedAtIso: () => string | null;
  getInboundCount: () => number;
  getOutboundCount: () => number;
  getLastEventAt: () => string | null;
  getQueuedDispatchCount: () => number;
  getActiveWorkerCount: () => number;
  getMaxConcurrentWorkers: () => number;
  isDesktopOutputSyncEnabled: (b: WorldBindingRecord) => boolean;
  shouldRetainScopeMedia: (scopeKey: string) => boolean;
  isTrustedController: (platform: WorldPlatform, botId: string, senderId?: string) => boolean;
  isDuplicateEvent: (scopeKey: string, eventId: string) => boolean;
  rememberEvent: (scopeKey: string, eventId: string) => void;
  bumpInbound: (nowMs: number) => void;
  recordHumanActivity?: (scopeKey: string, atMs: number) => void;
  sync: () => void;
  recordActivity: (input: ActivityRecordInput) => WorldActivityEntry;
  recordFeishuWatermark?: (botId: string, scopeKey: string, messageId: string) => void;
  flushWatermarks?: () => void;
  deliverOutbound: (args: DeliverOutboundArgs) => Promise<WorldOutboxReceipt>;
  createRotatedSession: (binding: WorldBindingRecord, title: string, baseId?: string) => Promise<WorldSessionRecord>;
  answerQuestion: (questionId: string, args: WorldAnswerQuestionArgs) => Promise<WorldAnswerQuestionResult>;
  ingestFrame: (req: WorldIngestRequest) => Promise<WorldIngestResult>;
  getApprovalsPort: () => ApprovalsPort;
  getQuestionsPort: () => QuestionsPort;
  getImCommandsPort: () => ImCommandsPort;
  getTurnDispatcherPort: () => TurnDispatcherPort;
  getDiscoveryPort: () => DiscoveryPort;
  getAutoSessionPort: () => AutoSessionPort;
}

// ---- Receiver & Output Hook Synchronization ----

/** Rebuilds the mounted native receiver registry from enabled accounts and bindings. */
export function syncMountedReceivers(
  host: Pick<ControllerLifecycleHost, "worldState" | "mounted" | "isOnline">,
): void {
  host.mounted.clear();

  const accountByBot = new Map<string, WorldAccountRecord>();
  for (const acc of host.worldState.listAccounts()) {
    if (acc.enabled) accountByBot.set(`${acc.platform}:${acc.botId}`, acc);
  }

  const bindingsByBot = new Map<string, WorldBindingRecord[]>();
  for (const b of host.worldState.listBindings()) {
    if (!b.enabled) continue;
    const key = `${b.platform}:${b.botId}`;
    const list = bindingsByBot.get(key) ?? [];
    list.push(b);
    bindingsByBot.set(key, list);
  }

  const online = host.isOnline();
  for (const key of new Set<string>([...accountByBot.keys(), ...bindingsByBot.keys()])) {
    const botBindings = bindingsByBot.get(key) ?? [];
    const account = accountByBot.get(key);
    const platform = (botBindings[0]?.platform ?? account!.platform) as WorldPlatform;
    const botId = botBindings[0]?.botId ?? account!.botId;
    host.mounted.set(
      key,
      buildNativeReceiverEntry({
        online,
        platform,
        botId,
        bindings: botBindings,
        ...(account ? { account } : {}),
      }),
    );
  }
}

/** Reconciles persistent desktop output sync listeners against enabled bindings. */
export function syncDesktopOutputHooks(
  host: Pick<
    ControllerLifecycleHost,
    "worldState" | "outputHookUnsubs" | "isOnline" | "isDesktopOutputSyncEnabled" | "getTurnDispatcherPort"
  >,
): void {
  const desiredSessions = new Set<string>();
  if (host.isOnline()) {
    for (const b of host.worldState.listBindings()) {
      if (b.enabled && host.isDesktopOutputSyncEnabled(b) && b.sessionId) {
        desiredSessions.add(b.sessionId);
      }
    }
  }
  for (const [sessionId, unsub] of [...host.outputHookUnsubs.entries()]) {
    if (!desiredSessions.has(sessionId)) {
      host.outputHookUnsubs.delete(sessionId);
      try {
        unsub();
      } catch {
        // ignore
      }
    }
  }
  for (const sessionId of desiredSessions) {
    if (host.outputHookUnsubs.has(sessionId)) continue;
    host.outputHookUnsubs.set(sessionId, attachPersistentOutputHook(host.getTurnDispatcherPort(), sessionId));
  }
}

/** Deterministically disposes timers, watchers, hooks, and in-flight state on stop/reload. */
export function disposeControllerResources(
  host: Pick<
    ControllerLifecycleHost,
    | "setOnline"
    | "deferredScopes"
    | "activeWatchers"
    | "outputHookUnsubs"
    | "activeInboundSessions"
    | "activeTriggerBySession"
    | "activeTurnsBySession"
    | "inFlightAutoSessions"
    | "inFlightAccountSessions"
    | "mounted"
    | "flushWatermarks"
    | "extensionManager"
  >,
): void {
  host.setOnline(false);
  host.flushWatermarks?.();
  host.extensionManager?.dispose();
  for (const buf of host.deferredScopes.values()) {
    if (buf.timer) {
      clearTimeout(buf.timer);
      buf.timer = null;
    }
  }
  host.deferredScopes.clear();

  for (const dispose of [...host.activeWatchers]) {
    try {
      dispose();
    } catch {
      // ignore
    }
  }
  host.activeWatchers.clear();

  for (const unsub of [...host.outputHookUnsubs.values()]) {
    try {
      unsub();
    } catch {
      // ignore
    }
  }
  host.outputHookUnsubs.clear();
  host.activeInboundSessions.clear();
  host.activeTriggerBySession.clear();
  host.activeTurnsBySession.clear();
  host.inFlightAutoSessions.clear();
  host.inFlightAccountSessions.clear();
  host.mounted.clear();
}

/** Builds a snapshot of live runtime status including native protocol v1 features and receivers. */
export function buildRuntimeStatus(host: ControllerLifecycleHost): WorldRuntimeStatus {
  const activeReceivers: WorldRuntimeReceiverInfo[] = [...host.mounted.values()].map((m) => {
    const ts = host.transportSupervisor.getStatus(m.platform, m.botId);
    return {
      platform: m.platform,
      botId: m.botId,
      mode: m.mode,
      connection: m.connection,
      scopeCount: m.scopeCount,
      transportMode: ts.mode,
      transportState: ts.state,
      reconnectAttempts: ts.reconnectAttempts,
      ...(ts.identityLabel ? { identityLabel: ts.identityLabel } : {}),
      ...(ts.lastError ? { lastError: ts.lastError } : {}),
    };
  });
  const online = host.isOnline();
  const startedAtMs = host.getStartedAtMs();
  return {
    online,
    startedAt: host.getStartedAtIso(),
    uptimeMs: online && startedAtMs !== null ? Math.max(0, host.now() - startedAtMs) : 0,
    worldProtocolMajor: BUILTIN_WORLD_PROTOCOL_MAJOR,
    worldFeatures: [...BUILTIN_WORLD_FEATURES],
    activeReceivers,
    bindingCount: host.worldState.listBindings().length,
    accountCount: host.worldState.listAccounts().length,
    inboundCount: host.getInboundCount(),
    outboundCount: host.getOutboundCount(),
    lastEventAt: host.getLastEventAt(),
    queuedDispatchCount: host.getQueuedDispatchCount(),
    activeWorkerCount: host.getActiveWorkerCount(),
    maxConcurrentWorkers: host.getMaxConcurrentWorkers(),
  };
}

// ---- Transport Inbound & Normalization ----

/** Bridges a live transport inbound payload into `ingestFrame` with ephemeral media cleanup. */
export async function handleTransportInboundPayload(
  host: Pick<
    ControllerLifecycleHost,
    | "wechatContextTokens"
    | "scopePlatformPermissions"
    | "transportSupervisor"
    | "shouldRetainScopeMedia"
    | "recordFeishuWatermark"
    | "ingestFrame"
  >,
  payload: WorldTransportInboundPayload,
): Promise<void> {
  if (payload.contextToken && payload.scopeKey) {
    host.wechatContextTokens.set(payload.scopeKey, payload.contextToken);
  }
  if (payload.platformPermissions && payload.scopeKey) {
    const prev = host.scopePlatformPermissions.get(payload.scopeKey) ?? {};
    host.scopePlatformPermissions.set(payload.scopeKey, { ...prev, ...payload.platformPermissions });
  }
  let resolvedScopeKey = payload.scopeKey;
  const offlineMeta: Record<string, unknown> = {};
  if (payload.isOfflineCatchUp) offlineMeta.isOfflineCatchUp = true;
  if (typeof payload.offlineAgeMs === "number" && Number.isFinite(payload.offlineAgeMs)) {
    offlineMeta.offlineAgeMs = payload.offlineAgeMs;
  }
  try {
    const result = await host.ingestFrame({
      platform: payload.platform,
      botId: payload.botId,
      ...(payload.scopeKey ? { scopeKey: payload.scopeKey } : {}),
      ...(payload.chatLabel ? { chatLabel: payload.chatLabel } : {}),
      ...(payload.quotedMessage ? { quotedMessage: payload.quotedMessage } : {}),
      frame: payload.frame,
      ...(payload.interactionId ? { interactionId: payload.interactionId } : {}),
      ...(payload.attachments && payload.attachments.length > 0 ? { stagedAttachments: payload.attachments } : {}),
      ...(payload.contextToken ? { contextToken: payload.contextToken } : {}),
      ...(Object.keys(offlineMeta).length > 0 ? { metadata: offlineMeta } : {}),
    });
    resolvedScopeKey = result.scopeKey || resolvedScopeKey;
    if (payload.platform === "feishu" && resolvedScopeKey && result.eventId) {
      host.recordFeishuWatermark?.(payload.botId, resolvedScopeKey, result.eventId);
    }
    if (payload.contextToken && resolvedScopeKey) {
      host.wechatContextTokens.set(resolvedScopeKey, payload.contextToken);
    }
    if (payload.platformPermissions && resolvedScopeKey) {
      const prev = host.scopePlatformPermissions.get(resolvedScopeKey) ?? {};
      host.scopePlatformPermissions.set(resolvedScopeKey, { ...prev, ...payload.platformPermissions });
    }
  } finally {
    const scopeToCheck = resolvedScopeKey ?? payload.scopeKey;
    if (scopeToCheck && !host.shouldRetainScopeMedia(scopeToCheck)) {
      await host.transportSupervisor.cleanupEphemeralMedia(scopeToCheck);
      if (payload.scopeKey && payload.scopeKey !== scopeToCheck) {
        await host.transportSupervisor.cleanupEphemeralMedia(payload.scopeKey);
      }
    }
  }
}

/** Resolves bot self identity from account/transport metadata and normalizes an inbound frame. */
export function normalizeInboundFrame(
  host: Pick<ControllerLifecycleHost, "worldState" | "mounted" | "transportSupervisor">,
  req: WorldIngestRequest,
  nowMs: number,
): NormalizedFrame | null {
  const preEntry = req.botId ? host.mounted.get(`${req.platform}:${req.botId}`) : undefined;
  const preAccount = req.botId
    ? host.worldState.listAccounts().find((a) => a.platform === req.platform && a.botId === req.botId)
    : undefined;
  const liveIdLabel = req.botId
    ? (host.transportSupervisor.getStatus(req.platform, req.botId).identityLabel ?? "")
    : "";
  const resolvedSelfOpenId =
    req.platform === "feishu"
      ? (/\((ou_[A-Za-z0-9_-]+)\)/.exec(liveIdLabel)?.[1] ?? asNonEmptyString(preAccount?.config?.selfOpenId))
      : preEntry?.config.selfOpenId;
  const resolvedSelfId =
    req.platform === "discord"
      ? (/\((\d{6,22})\)/.exec(liveIdLabel)?.[1] ?? asNonEmptyString(preAccount?.config?.applicationId) ?? preEntry?.config.applicationId)
      : (preEntry?.config.tgBotId ?? preEntry?.config.applicationId);
  const resolvedSelfUsername =
    req.platform === "telegram"
      ? (/@([A-Za-z0-9_]+)/.exec(liveIdLabel)?.[1] ?? asNonEmptyString(preAccount?.config?.selfUsername) ?? preEntry?.config.selfUsername)
      : preEntry?.config.selfUsername;

  const raw = normalizePlatformFrame(req, nowMs, {
    ...(resolvedSelfOpenId ? { selfOpenId: resolvedSelfOpenId } : {}),
    ...(resolvedSelfId ? { selfId: resolvedSelfId } : {}),
    ...(resolvedSelfUsername ? { selfUsername: resolvedSelfUsername } : {}),
  });
  if (!raw) return null;
  const merged = mergeStagedAttachments(raw, req.stagedAttachments);
  const reqMeta = req.metadata;
  if (!reqMeta) return merged;
  const extraMeta: Record<string, unknown> = {};
  if (reqMeta.isOfflineCatchUp === true) extraMeta.isOfflineCatchUp = true;
  if (typeof reqMeta.offlineAgeMs === "number" && Number.isFinite(reqMeta.offlineAgeMs)) {
    extraMeta.offlineAgeMs = reqMeta.offlineAgeMs;
  }
  if (typeof reqMeta.maxPassiveReplyAgeMs === "number" && Number.isFinite(reqMeta.maxPassiveReplyAgeMs)) {
    extraMeta.maxPassiveReplyAgeMs = reqMeta.maxPassiveReplyAgeMs;
  }
  if (reqMeta.isOfflineDigest === true) extraMeta.isOfflineDigest = true;
  if (Object.keys(extraMeta).length === 0) return merged;
  return {
    ...merged,
    ...(reqMeta.isOfflineDigest === true ? { mentioned: true } : {}),
    metadata: { ...(merged.metadata ?? {}), ...extraMeta },
  };
}

// ---- Fast-Path Callbacks & Inbound Frame Orchestration ----

const BUILTIN_DISCORD_SLASH_VERBS = new Set(["status", "new", "reset", "share", "stop", "sessions", "relay"]);

async function tryHandleFastPathCallbacks(
  host: ControllerLifecycleHost,
  req: WorldIngestRequest,
  nowMs: number,
): Promise<WorldIngestResult | null> {
  const interaction = extractApprovalInteraction(req);
  if (interaction) {
    return await handleApprovalInteractionFrame(host.getApprovalsPort(), req, interaction, nowMs);
  }
  const stopCb = extractStopCallback(req);
  if (stopCb) {
    const res = await handleStopCallbackFrame(host.getImCommandsPort(), req, stopCb, nowMs);
    if (res.outcome !== "denied") await abortExtensionRunsForScope(res.scopeKey);
    return res;
  }
  const questionCb = extractQuestionCallback(req);
  if (questionCb) {
    return await handleQuestionCallbackFrame(host.getQuestionsPort(), req, questionCb, nowMs);
  }
  const extButton = extractExtensionButtonInteraction(req, nowMs);
  if (extButton) {
    return await runExtensionButtonInteraction(host, { parsed: extButton, nowMs });
  }
  const slashCmd = extractDiscordSlashCommand(req);
  if (slashCmd) {
    if (BUILTIN_DISCORD_SLASH_VERBS.has(slashCmd.commandName)) {
      const res = await handleDiscordSlashCommand(host.getImCommandsPort(), slashCmd, req, nowMs);
      if (slashCmd.commandName === "stop" && res.outcome !== "denied") await abortExtensionRunsForScope(res.scopeKey);
      return res;
    }
    return await handleDiscordExtensionSlashCommand(host.getImCommandsPort(), host.extensionManager, slashCmd, nowMs, (args) =>
      dispatchInboundToBindings(host.getTurnDispatcherPort(), { ...args, req }),
    );
  }
  return null;
}

async function handleUnboundInboundFrame(
  host: ControllerLifecycleHost,
  scopeKey: string,
  normalized: NormalizedFrame,
  req: WorldIngestRequest,
  nowMs: number,
): Promise<WorldIngestResult> {
  const unboundPendingQs = host.worldState
    .listQuestions({ scopeKey, status: "pending" })
    .filter((q) => {
      const exp = Date.parse(q.expiresAt);
      return !Number.isFinite(exp) || nowMs <= exp;
    });
  if (
    unboundPendingQs.length === 1 &&
    matchQuestionOption(unboundPendingQs[0]!.options, { text: normalized.text.trim() })
  ) {
    const answerRes = await host.answerQuestion(unboundPendingQs[0]!.id, {
      text: normalized.text.trim(),
      answeredBy: normalized.senderLabel || normalized.senderId,
      senderId: normalized.senderId,
      interactionId: req.interactionId ?? `txt_${normalized.eventId}`,
    });
    if (answerRes.status === "unauthorized") {
      return { outcome: "denied", reason: "question_unauthorized", scopeKey, eventId: normalized.eventId };
    }
    if (answerRes.ok) {
      return {
        outcome: "observed",
        reason: "question_answered",
        scopeKey,
        eventId: normalized.eventId,
        ...(answerRes.question?.sessionId ? { sessionId: answerRes.question.sessionId } : {}),
      };
    }
  }

  const discoveryPort = host.getDiscoveryPort();
  const discovered = tryRecordDiscoveredScope(discoveryPort, scopeKey, normalized, nowMs);
  if (discovered) {
    host.recordActivity({
      kind: "discovered",
      status: "info",
      platform: normalized.platform,
      scopeKey,
      chatLabel: discovered.chatLabel,
      summary: `发现新聊天待绑定：${PLATFORM_LABELS[normalized.platform]}「${discovered.chatLabel}」`,
      ...(discovered.firstMessagePreview ? { detail: discovered.firstMessagePreview } : {}),
    });
    if (normalized.chatKind === "group" && discovered.messageCount === 1) {
      await notifyTrustedOwnerOfNewGroup(discoveryPort, discovered, normalized);
    }
    return {
      outcome: "discovered_unbound",
      reason: "unbound_whitelist_default",
      scopeKey,
      eventId: normalized.eventId,
      discoveredScope: discovered,
      whitelistHint: discovered.whitelistHint,
    };
  }

  host.recordActivity({
    kind: "skipped",
    status: "info",
    platform: normalized.platform,
    scopeKey,
    chatLabel: normalized.chatLabel,
    summary: `收到未绑定来源消息（${PLATFORM_LABELS[normalized.platform]}），已安全忽略`,
  });
  return { outcome: "ignored", reason: "unbound", scopeKey, eventId: normalized.eventId };
}

async function handleBindingControlFastPaths(
  host: ControllerLifecycleHost,
  args: {
    trimmedText: string;
    scopeKey: string;
    activePrimary: WorldBindingRecord;
    wakingBindings: WorldBindingRecord[];
    enabledNonOffBindings: WorldBindingRecord[];
    singlePendingQuestion: WorldQuestionRecord | null;
    matchesPendingQuestionOption: boolean;
    normalized: NormalizedFrame;
    autoCreatedSession: boolean;
    req: WorldIngestRequest;
  },
): Promise<WorldIngestResult | null> {
  const { trimmedText, scopeKey, activePrimary, wakingBindings, enabledNonOffBindings, singlePendingQuestion, matchesPendingQuestionOption, normalized, autoCreatedSession, req } = args;
  const imPort = host.getImCommandsPort();

  const textApprovalRes = await handleTextApprovalCommand({ host: imPort, trimmedText, scopeKey, activePrimary, normalized, req });
  if (textApprovalRes) return textApprovalRes;

  const extStopRes = await tryStopExtensionRunsForTextCommand(host, { trimmedText, scopeKey, activePrimary, normalized });
  if (extStopRes) return extStopRes;

  const unifiedCmdRes = await handleUnifiedControlCommand({ host: imPort, trimmedText, scopeKey, activePrimary, normalized });
  if (unifiedCmdRes) return unifiedCmdRes;

  if (singlePendingQuestion && matchesPendingQuestionOption) {
    const answerRes = await host.answerQuestion(singlePendingQuestion.id, {
      text: trimmedText,
      answeredBy: normalized.senderLabel || normalized.senderId,
      senderId: normalized.senderId,
      interactionId: req.interactionId ?? `txt_${normalized.eventId}`,
    });
    if (answerRes.status === "unauthorized" || answerRes.ok) {
      const receipt = await host.deliverOutbound({
        binding: activePrimary,
        chatId: normalized.chatId,
        threadId: normalized.threadId,
        replyToMessageId: normalized.eventId,
        text:
          answerRes.status === "unauthorized"
            ? (answerRes.reason ?? answerRes.summary)
            : `✅ 已收到选择：${answerRes.question?.answerText ?? trimmedText}`,
        markdown: activePrimary.markdown,
      });
      return {
        outcome: answerRes.status === "unauthorized" ? "denied" : "observed",
        reason: answerRes.status === "unauthorized" ? "question_unauthorized" : "question_answered",
        scopeKey,
        eventId: normalized.eventId,
        ...(answerRes.ok && answerRes.question?.sessionId ? { sessionId: answerRes.question.sessionId } : {}),
        receipts: [receipt],
      };
    }
  }

  const isNewCmd = /^\/(new|reset)(?:@[A-Za-z0-9_.-]+)?(?:\s|$)/i.test(trimmedText);
  const isAuthorizedReopen =
    activePrimary.chatKind === "private" ||
    req.authorizedReopen === true ||
    host.isTrustedController(activePrimary.platform, activePrimary.botId, normalized.senderId);
  const rotateTargets = wakingBindings.length > 0 ? wakingBindings : enabledNonOffBindings;
  if (isNewCmd && isAuthorizedReopen) {
    const oldSessionId = activePrimary.sessionId;
    const created = await host.createRotatedSession(
      activePrimary,
      `${PLATFORM_LABELS[activePrimary.platform]} · ${activePrimary.chatLabel}${activePrimary.topicLabel ? ` / ${activePrimary.topicLabel}` : ""}`,
    );
    for (const b of rotateTargets) host.worldState.patchBinding(b.name, { sessionId: created.sessionId });
    host.sync();
    const receipt = await host.deliverOutbound({
      binding: { ...activePrimary, sessionId: created.sessionId },
      chatId: normalized.chatId,
      threadId: normalized.threadId,
      replyToMessageId: normalized.eventId,
      text: "已开启全新会话，后续消息将进入新会话继续对话。",
      markdown: activePrimary.markdown,
    });
    return {
      outcome: "rotated",
      scopeKey,
      eventId: normalized.eventId,
      oldSessionId,
      newSessionId: created.sessionId,
      sessionId: created.sessionId,
      autoCreatedSession,
      bindingNames: rotateTargets.map((b) => b.name),
      receipts: [receipt],
    };
  }
  if (isNewCmd && !isAuthorizedReopen && wakingBindings.length === 0) {
    return { outcome: "ignored", reason: "not_mentioned", scopeKey, eventId: normalized.eventId };
  }

  const approvalKind = detectApprovalIntent(trimmedText, activePrimary.chatKind, isNewCmd, isAuthorizedReopen);
  if (approvalKind !== null) {
    const isTrustedSender = host.isTrustedController(
      activePrimary.platform,
      activePrimary.botId,
      normalized.senderId,
    );
    const { approval, replyText } = await processNaturalApprovalIntent(host.getApprovalsPort(), {
      approvalKind,
      binding: activePrimary,
      frame: normalized,
      scopeKey,
      isAuthorizedReopen,
      isTrustedSender,
    });
    const receipt = await host.deliverOutbound({
      binding: activePrimary,
      chatId: normalized.chatId,
      threadId: normalized.threadId,
      replyToMessageId: normalized.eventId,
      text: replyText,
      markdown: activePrimary.markdown,
    });
    return {
      outcome: "approval_requested",
      scopeKey,
      eventId: normalized.eventId,
      sessionId: activePrimary.sessionId,
      autoCreatedSession,
      bindingNames: wakingBindings.map((b) => b.name),
      approval,
      receipts: [receipt],
    };
  }

  return null;
}

function recordInboundSpeaker(
  host: Pick<ControllerLifecycleHost, "worldState" | "getLastEventAt">,
  normalized: NormalizedFrame,
  scopeKey: string,
  initialBindings: WorldBindingRecord[],
): void {
  const trimmedSender = normalized.senderId.trim();
  if (!trimmedSender || trimmedSender.startsWith("bot:") || trimmedSender === "system") return;
  try {
    const rec = host.worldState.upsertRecentSpeaker({
      platform: normalized.platform,
      botId: initialBindings[0]?.botId ?? normalized.botId,
      senderId: trimmedSender,
      ...(normalized.senderLabel?.trim() ? { senderLabel: normalized.senderLabel.trim() } : {}),
      scopeKey,
      chatLabel: initialBindings[0]?.chatLabel ?? normalized.chatLabel,
      seenAt: host.getLastEventAt()!,
    });
    if (rec.previousSenderLabel) {
      recordPendingSpeakerRename(host.worldState, scopeKey, trimmedSender, rec.previousSenderLabel);
    }
  } catch {
    // Non-blocking
  }
}

async function tryHandleNonMessageInbound(
  host: ControllerLifecycleHost,
  req: WorldIngestRequest,
  nowMs: number,
): Promise<WorldIngestResult | null> {
  const nonMsg = normalizeNonMessageFrame(
    req.platform,
    req.botId ?? "default",
    req.frame,
    new Date(nowMs).toISOString(),
  );
  if (!nonMsg) return null;
  const targetScope = req.scopeKey ?? nonMsg.scopeKey;
  const nonMsgEvent = targetScope === nonMsg.scopeKey ? nonMsg : { ...nonMsg, scopeKey: targetScope };
  if (host.isDuplicateEvent(nonMsgEvent.scopeKey, nonMsgEvent.eventId)) {
    return { outcome: "duplicate", scopeKey: nonMsgEvent.scopeKey, eventId: nonMsgEvent.eventId };
  }
  host.rememberEvent(nonMsgEvent.scopeKey, nonMsgEvent.eventId);
  host.bumpInbound(nowMs);
  const mutation = await applyMessageEditOrRecallMutation(host, nonMsgEvent);
  if (!host.extensionManager) {
    return {
      outcome: mutation.handled ? "observed" : "ignored",
      reason: mutation.handled ? "message_mutation_synced" : "non_message_event_unhandled",
      scopeKey: nonMsgEvent.scopeKey,
      eventId: nonMsgEvent.eventId,
    };
  }
  const matched = host.worldState.listBindings().filter((b) => b.enabled && b.scopeKey === nonMsgEvent.scopeKey);
  return await runNonMessageExtensionEvent(host, { event: nonMsgEvent, bindings: matched, nowMs });
}

/** Runs the full passive inbound pipeline (fast callbacks -> normalize -> dedupe -> bindings -> filters -> dispatch). */
export async function runInboundIngest(
  host: ControllerLifecycleHost,
  req: WorldIngestRequest,
): Promise<WorldIngestResult> {
  const nowMs = host.now();
  const fastCallbackRes = await tryHandleFastPathCallbacks(host, req, nowMs);
  if (fastCallbackRes) return fastCallbackRes;

  const nonMsgRes = await tryHandleNonMessageInbound(host, req, nowMs);
  if (nonMsgRes) return nonMsgRes;

  const normalized = normalizeInboundFrame(host, req, nowMs);
  if (!normalized) {
    return {
      outcome: "ignored",
      reason: "non_user_or_empty_frame",
      scopeKey: req.scopeKey ?? `${req.platform}/${req.botId ?? "default"}`,
      eventId: `ignored_${nowMs}`,
    };
  }

  const { scopeKey, matchedBindings: initialBindings } = resolveScopeAndBindings(
    host.worldState,
    req.scopeKey,
    normalized,
  );
  if (req.platform === "qq" && asNonEmptyString(req.frame.t) === "GROUP_MESSAGE_CREATE") {
    const prev = host.scopePlatformPermissions.get(scopeKey) ?? {};
    host.scopePlatformPermissions.set(scopeKey, { ...prev, observeAll: true });
  }
  if (host.isDuplicateEvent(scopeKey, normalized.eventId)) {
    return { outcome: "duplicate", scopeKey, eventId: normalized.eventId };
  }
  host.rememberEvent(scopeKey, normalized.eventId);
  host.bumpInbound(nowMs);
  recordInboundSpeaker(host, normalized, scopeKey, initialBindings);
  const resolvedNormalized =
    normalized.platform === "qq" && normalized.text.includes("<@")
      ? { ...normalized, text: resolveQqInlineMentions(host.worldState, scopeKey, initialBindings[0]?.botId ?? normalized.botId, normalized.text) }
      : normalized;
  recordInboundMessageQuoteRef(host.messagingHistory, scopeKey, resolvedNormalized);

  let effectiveFrame = enrichFrameQuotedMessage(host.messagingHistory, scopeKey, resolvedNormalized);
  const initialTrimmed = effectiveFrame.text.trim();
  const isSlashLikeCommand = /^\/[\p{L}\p{N}_-]+/u.test(initialTrimmed);
  let inboundHistoryRecorded = false;
  if (initialBindings.length > 0 && !isSlashLikeCommand) {
    recordInboundHistory(host.messagingHistory, scopeKey, effectiveFrame, initialBindings[0]!, isSensitiveOrControlText);
    inboundHistoryRecorded = true;
  }
  host.recordHumanActivity?.(scopeKey, nowMs);
  let extensionHandoff = false;
  if (host.extensionManager) {
    const preGate = await runExtensionPreGate(host, {
      scopeKey,
      normalized: effectiveFrame,
      bindings: initialBindings,
      nowMs,
    });
    if (preGate.earlyResult) return preGate.earlyResult;
    effectiveFrame = preGate.effectiveNormalized;
    extensionHandoff = Boolean(preGate.handoffPrompt);
  }

  let bindings = initialBindings;
  let autoCreatedSession = false;
  if (bindings.length === 0) {
    const created = await tryAutoSession(host.getAutoSessionPort(), scopeKey, effectiveFrame);
    if (created) {
      host.worldState.deleteDiscoveredScope(scopeKey);
      bindings = [created];
      autoCreatedSession = true;
    } else {
      return await handleUnboundInboundFrame(host, scopeKey, effectiveFrame, req, nowMs);
    }
  }

  const primary = bindings[0]!;
  const trimmedText = effectiveFrame.text.trim();
  if (!inboundHistoryRecorded && !isUnifiedControlCommand(trimmedText)) {
    recordInboundHistory(host.messagingHistory, scopeKey, effectiveFrame, primary, isSensitiveOrControlText);
  }
  const baseWakingBindings = deduplicateBindingsByScopeSession(
    bindings.filter(
      (b) => b.enabled && b.on !== "off" && !(b.chatKind === "group" && b.on === "mention" && !effectiveFrame.mentioned),
    ),
  );
  const wakingBindings =
    extensionHandoff && baseWakingBindings.length === 0
      ? deduplicateBindingsByScopeSession(bindings.filter((b) => b.enabled))
      : baseWakingBindings;
  const enabledNonOffBindings = deduplicateBindingsByScopeSession(
    bindings.filter((b) => b.enabled && b.on !== "off"),
  );
  const pendingQuestions = host.worldState
    .listQuestions({ scopeKey, status: "pending" })
    .filter((q) => {
      const exp = Date.parse(q.expiresAt);
      return !Number.isFinite(exp) || nowMs <= exp;
    });
  const singlePendingQuestion = pendingQuestions.length === 1 ? pendingQuestions[0]! : null;
  const matchesPendingQuestionOption = Boolean(
    singlePendingQuestion && matchQuestionOption(singlePendingQuestion.options, { text: trimmedText }),
  );
  const isDirectControlOrQuestionReply =
    enabledNonOffBindings.length > 0 &&
    (isUnifiedControlCommand(trimmedText) || matchesPendingQuestionOption);

  if (wakingBindings.length === 0 && !isDirectControlOrQuestionReply) {
    const anyObserve = bindings.some((b) => b.on === "off" || b.observe);
    host.recordActivity({
      kind: "skipped",
      status: "info",
      platform: effectiveFrame.platform,
      scopeKey,
      chatLabel: primary.chatLabel,
      sessionId: primary.sessionId,
      summary: anyObserve
        ? `「${primary.chatLabel}」收到消息（仅观察模式，未唤醒 AI）`
        : `「${primary.chatLabel}」收到未 @ 消息，按规则已跳过`,
      ...(safeActivityPreview(effectiveFrame.text) ? { detail: safeActivityPreview(effectiveFrame.text) } : {}),
    });
    return {
      outcome: anyObserve ? "observed" : "ignored",
      reason: anyObserve ? "observe_only" : "not_mentioned",
      scopeKey,
      eventId: effectiveFrame.eventId,
    };
  }

  const activePrimary = wakingBindings[0] ?? enabledNonOffBindings[0]!;
  const controlRes = await handleBindingControlFastPaths(host, {
    trimmedText,
    scopeKey,
    activePrimary,
    wakingBindings,
    enabledNonOffBindings,
    singlePendingQuestion,
    matchesPendingQuestionOption,
    normalized: effectiveFrame,
    autoCreatedSession,
    req,
  });
  if (controlRes) return controlRes;

  if (host.extensionManager) {
    const beforeAgent = await runExtensionBeforeAgent(host, {
      scopeKey,
      normalized: effectiveFrame,
      activePrimary,
    });
    if (beforeAgent.earlyResult) return beforeAgent.earlyResult;
    effectiveFrame = beforeAgent.effectiveNormalized;
  }

  const turnPort = host.getTurnDispatcherPort();
  const filterOutcome = await applyPassiveInboundFilters(turnPort, {
    scopeKey,
    activePrimary,
    normalized: effectiveFrame,
    wakingBindings,
    autoCreatedSession,
    req,
  });
  if (filterOutcome.earlyResult) return filterOutcome.earlyResult;

  const pendingPreviousLabel = consumePendingSpeakerRename(
    host.worldState,
    scopeKey,
    filterOutcome.effectiveNormalized.senderId,
  );
  const dispatchFrame =
    pendingPreviousLabel && pendingPreviousLabel !== filterOutcome.effectiveNormalized.senderLabel
      ? { ...filterOutcome.effectiveNormalized, previousSenderLabel: pendingPreviousLabel }
      : filterOutcome.effectiveNormalized;

  return await dispatchInboundToBindings(turnPort, {
    scopeKey,
    normalized: dispatchFrame,
    wakingBindings,
    autoCreatedSession,
    req,
  });
}
