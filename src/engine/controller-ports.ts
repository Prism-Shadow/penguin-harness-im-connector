/**
 * World Live Controller Narrow Subsystem Port Builders.
 *
 * Extracted from `controller.ts` so `WorldLiveController` stays a slim facade
 * while keeping explicit, narrowly typed dependency injection for every engine subsystem.
 */
import { userText } from "@prismshadow/penguin-core";
import type {
  BindingCompatibilityInput,
  BuildScopeCapabilityMatrixInput,
} from "../capabilities/index.js";
import type { WorldTransportSupervisor } from "../transports/index.js";
import type {
  WorldActivityEntry,
  WorldApprovalEffect,
  WorldApprovalRecord,
  WorldBindingRecord,
  WorldCompatibilityResult,
  WorldDeliveryRecord,
  WorldDeliveryState,
  WorldDiagnosticResult,
  WorldInboundFilterFn,
  WorldOneTimeAuthSubmit,
  WorldOutboundFilterContext,
  WorldOutboundFilterDecision,
  WorldOutboxReceipt,
  WorldPlatform,
  WorldPlatformManifest,
  WorldScopeCapabilityItem,
  WorldSessionTriggerOrigin,
  WorldTransportStatusInfo,
  WorldTrustedControllerRecord,
  WorldTurnProgressMode,
} from "../shared/vocabulary.js";
import type { AccountSettingsPort } from "./account-settings.js";
import {
  maybeAutoDispatchApprovalCard,
  type ApprovalsPort,
  type TrackedApprovalCard,
  type WorldResolveGuardedOutcome,
} from "./approvals.js";
import type { AuthVaultHost } from "./auth-flows.js";
import type { WorldExtensionManager } from "./extension-manager.js";
import type { ExtensionRunnerHost, SessionExtensionHintTracker } from "./extension-runner.js";
import { WorkerNotificationCoalescer } from "./notification-coalescer.js";
import { startWorkerPrCiWatcher, type PrChecksSnapshot } from "./pr-ci-watcher.js";
import type {
  CompiledPersistedInboundRule,
  DeferredScopeBuffer,
} from "./hook-filters.js";
import type { ImCommandsPort } from "./im-commands.js";
import {
  buildExternalInboundRecords,
  formatUnreadAmbientGroupContext,
} from "./inbound-envelope.js";
import type { ControllerLifecycleHost } from "./lifecycle.js";
import {
  isPlatformSystemNoiseMessage,
  type ProactiveOpsPort,
} from "./proactive-ops.js";
import { enrichHistoryMessagesSpeakerLabels } from "./speaker-labels.js";
import type {
  QuestionsPort,
  WorldAnswerQuestionArgs,
  WorldAnswerQuestionResult,
} from "./questions.js";
import {
  createProactiveDeliveryRecord,
  dispatchRunnerTask,
  isSensitiveOrControlText,
  recordQQBotStatePermissionsInMap,
  safeActivityPreview,
  type ActiveSessionTurn,
  type ActivityRecordInput,
  type AutoSessionPort,
  type DeliverOutboundArgs,
  type DeliveryPort,
  type DiscoveryPort,
  type MountedReceiverEntry,
  type ObservedNativeUsage,
  type ScopePlatformPermissionState,
  type TransportStatusPort,
  type WorldIngestRequest,
  type WorldIngestResult,
  type WorldLiveControllerDeps,
  type WorldProactiveSendArgs,
  type WorldProactiveSendResult,
  type WorldSessionRecord,
} from "./runtime-bridge.js";
import {
  dispatchToSession,
  type DeferredScopeLatest,
  type TurnDispatcherPort,
} from "./turn-dispatcher.js";
import type {
  WorktreeWorkersHost,
  WorldWorkerRunView,
} from "./worktree-workers.js";

/** Internal controller state bag passed to narrow port factory builders. */
export interface ControllerPortsSource {
  deps: WorldLiveControllerDeps;
  transportSupervisor: WorldTransportSupervisor;
  extensionManager: WorldExtensionManager;
  sessionExtensionHints: SessionExtensionHintTracker;
  mounted: Map<string, MountedReceiverEntry>;
  outbox: WorldOutboxReceipt[];
  deliveries: WorldDeliveryRecord[];
  activeWatchers: Set<() => void>;
  outputHookUnsubs: Map<string, () => void>;
  activeInboundSessions: Map<string, number>;
  activeTriggerBySession: Map<string, WorldSessionTriggerOrigin>;
  activeTurnsBySession: Map<string, ActiveSessionTurn>;
  stopCallbackSessionAliases: Map<string, string>;
  lastObservedUsageBySession: Map<string, ObservedNativeUsage>;
  sessionDispatchChains: Map<string, Promise<void>>;
  inFlightAutoSessions: Map<string, Promise<WorldBindingRecord | null>>;
  inFlightAccountSessions: Map<string, Promise<string | null>>;
  dispatchedEventSessions: Set<string>;
  deferredScopes: Map<string, DeferredScopeBuffer<DeferredScopeLatest>>;
  programmaticInboundFilters: Map<string, WorldInboundFilterFn>;
  botDiagnostics: Map<string, WorldDiagnosticResult>;
  scopePlatformPermissions: Map<string, ScopePlatformPermissionState>;
  lastTransportStatusSig: Map<string, string>;
  liveTransportSeenBots: Set<string>;
  wechatContextTokens: Map<string, string>;
  approvalCardMessages: Map<string, TrackedApprovalCard[]>;
  now: () => number;
  log: (line: string) => void;
  isOnline: () => boolean;
  setOnline: (v: boolean) => void;
  getStartedAtMs: () => number | null;
  getStartedAtIso: () => string | null;
  getInboundCount: () => number;
  getOutboundCount: () => number;
  getLastEventAt: () => string | null;
  getQueuedDispatchCount: () => number;
  adjustQueuedDispatchCount: (delta: number) => void;
  getMaxConcurrentWorkers: () => number;
  getObservedServerOrigin: () => string | undefined;
  getPersistedInboundRules: () => CompiledPersistedInboundRule[];
  bumpInbound: (nowMs: number) => void;
  bumpOutbound: (deliveredAt: string) => void;
  sync: () => void;
  recordActivity: (input: ActivityRecordInput) => WorldActivityEntry;
  recordFeishuWatermark: (botId: string, scopeKey: string, messageId: string) => void;
  flushWatermarks: () => void;
  deliverOutbound: (args: DeliverOutboundArgs) => Promise<WorldOutboxReceipt>;
  createRotatedSession: (anchor: WorldBindingRecord, title: string, prevId?: string) => Promise<WorldSessionRecord>;
  isTrustedController: (p: WorldPlatform, b: string, s?: string) => boolean;
  listBotControllers: (p: WorldPlatform, b: string) => WorldTrustedControllerRecord[];
  grantAccountController: (
    name: string,
    input: { senderId: string; label?: string; sourceScopeKey?: string; sourceChatLabel?: string },
  ) => { controllers: WorldTrustedControllerRecord[] };
  createOneTimeAuthSubmit: (p: WorldPlatform, opts?: { serverUrl?: string }) => WorldOneTimeAuthSubmit;
  hasBotCredentials: (p: WorldPlatform, b: string) => boolean;
  getTransportStatus: (p: WorldPlatform, b: string) => WorldTransportStatusInfo;
  getActiveTriggerOrigin: (sid?: string) => WorldSessionTriggerOrigin;
  getManifest: (platform: string) => WorldPlatformManifest;
  checkCompatibility: (input: BindingCompatibilityInput) => WorldCompatibilityResult;
  buildScopeCapabilityMatrix: (input: BuildScopeCapabilityMatrixInput) => WorldScopeCapabilityItem[];
  computeAccountFingerprint: (binding: Pick<WorldBindingRecord, "platform" | "botId">) => string;
  createDeliveryRecord: (b: WorldBindingRecord, eid: string, req: WorldIngestRequest) => WorldDeliveryRecord;
  transitionDelivery: (
    rec: WorldDeliveryRecord,
    st: WorldDeliveryState,
    reason: string,
    extra?: { receiptId?: string; chatLabel?: string },
  ) => void;
  getAccountTurnProgressMode: (p?: WorldPlatform, b?: string) => WorldTurnProgressMode;
  isDesktopOutputSyncEnabled: (b: WorldBindingRecord) => boolean;
  shouldRetainScopeMedia: (sk: string) => boolean;
  evaluateOutboundFilters: (
    ctx: WorldOutboundFilterContext,
    primary?: Pick<WorldBindingRecord, "name" | "outboundFilter"> | null,
  ) => Promise<WorldOutboundFilterDecision>;
  rememberDispatchedEventSession: (key: string) => void;
  isDuplicateEvent: (sk: string, eid: string) => boolean;
  rememberEvent: (sk: string, eid: string) => void;
  listWorkerRuns: (filter?: { scopeKey?: string; status?: string }) => WorldWorkerRunView[];
  sendProactiveMessage: (args: WorldProactiveSendArgs) => Promise<WorldProactiveSendResult>;
  requestCrossGroupShare: (src: string, opts?: { targetScopeKey?: string; requestedBy?: string }) => { approval: WorldApprovalRecord };
  resolveApprovalWithGuard: (
    id: string,
    input: { decision: "approved" | "rejected"; resolvedBy: string; note?: string; viewVersion?: number; interactionId?: string },
  ) => Promise<WorldResolveGuardedOutcome>;
  answerQuestion: (qid: string, args: WorldAnswerQuestionArgs) => Promise<WorldAnswerQuestionResult>;
  ingestFrame: (req: WorldIngestRequest) => Promise<WorldIngestResult>;
}

export function buildDeliveryPort(src: ControllerPortsSource): DeliveryPort {
  return {
    worldState: src.deps.worldState,
    messagingHistory: src.deps.messagingHistory,
    transportSupervisor: src.transportSupervisor,
    mounted: src.mounted,
    outbox: src.outbox,
    wechatContextTokens: src.wechatContextTokens,
    now: src.now,
    log: src.log,
    bumpOutbound: src.bumpOutbound,
    recordActivity: src.recordActivity,
    formatActivityPreview: safeActivityPreview,
  };
}

export function buildTransportStatusPort(src: ControllerPortsSource): TransportStatusPort {
  return {
    worldState: src.deps.worldState,
    transportSupervisor: src.transportSupervisor,
    scopePlatformPermissions: src.scopePlatformPermissions,
    lastTransportStatusSig: src.lastTransportStatusSig,
    liveTransportSeenBots: src.liveTransportSeenBots,
    recordActivity: src.recordActivity,
  };
}

export function buildDiscoveryPort(src: ControllerPortsSource): DiscoveryPort {
  return {
    worldState: src.deps.worldState,
    mounted: src.mounted,
    listBotControllers: src.listBotControllers,
    sendProactiveMessage: src.sendProactiveMessage,
    isSensitiveOrControlText,
  };
}

export function buildAutoSessionPort(src: ControllerPortsSource): AutoSessionPort {
  return {
    worldState: src.deps.worldState,
    messagingHistory: src.deps.messagingHistory,
    inFlightAutoSessions: src.inFlightAutoSessions,
    inFlightAccountSessions: src.inFlightAccountSessions,
    ...(src.deps.sessions ? { sessions: src.deps.sessions } : {}),
    ...(src.deps.createSession ? { createSession: src.deps.createSession } : {}),
    ...(src.deps.resolveDefaultProjectAgent ? { resolveDefaultProjectAgent: src.deps.resolveDefaultProjectAgent } : {}),
    sync: src.sync,
  };
}

export function buildAccountSettingsPort(src: ControllerPortsSource): AccountSettingsPort {
  return {
    worldState: src.deps.worldState,
    messagingHistory: src.deps.messagingHistory,
    now: src.now,
    recordActivity: src.recordActivity,
  };
}

export function buildAuthVaultHost(src: ControllerPortsSource): AuthVaultHost {
  return {
    worldState: src.deps.worldState,
    transportSupervisor: src.transportSupervisor,
    mounted: src.mounted,
    botDiagnostics: src.botDiagnostics,
    isOnline: src.isOnline,
    now: src.now,
    getObservedServerOrigin: src.getObservedServerOrigin,
    hasBotCredentials: src.hasBotCredentials,
    getTransportStatus: src.getTransportStatus,
    listBotControllers: src.listBotControllers,
    grantAccountController: src.grantAccountController,
    createOneTimeAuthSubmit: src.createOneTimeAuthSubmit,
    ...(src.deps.createSession ? { createSession: src.deps.createSession } : {}),
    ...(src.deps.resolveDefaultProjectAgent ? { resolveDefaultProjectAgent: src.deps.resolveDefaultProjectAgent } : {}),
    sync: src.sync,
  };
}

const COALESCERS_BY_WATCHER_SET = new WeakMap<Set<() => void>, WorkerNotificationCoalescer>();

function getOrCreateNotificationCoalescer(src: ControllerPortsSource): WorkerNotificationCoalescer {
  const existing = COALESCERS_BY_WATCHER_SET.get(src.activeWatchers);
  if (existing) return existing;
  const coalescer = new WorkerNotificationCoalescer({
    now: src.now,
    getLastHumanActivityMs: (scopeKey) => {
      try {
        const recent = src.deps.messagingHistory.query(scopeKey, { limit: 10 }).messages;
        for (let i = recent.length - 1; i >= 0; i -= 1) {
          if (recent[i]?.direction === "inbound" && typeof recent[i]?.createdAtMs === "number") {
            return recent[i]!.createdAtMs;
          }
        }
      } catch {
        // ignore lookup errors
      }
      return null;
    },
    deliver: async ({ scopeKey, text, replyToMessageId }) => {
      await src.sendProactiveMessage({
        scopeKey,
        text,
        allowUnbound: true,
        ...(replyToMessageId ? { replyToMessageId } : {}),
      });
    },
  });
  COALESCERS_BY_WATCHER_SET.set(src.activeWatchers, coalescer);
  src.activeWatchers.add(() => {
    coalescer.dispose();
    COALESCERS_BY_WATCHER_SET.delete(src.activeWatchers);
  });
  return coalescer;
}

export function buildWorkersHost(src: ControllerPortsSource): WorktreeWorkersHost {
  const coalescer = getOrCreateNotificationCoalescer(src);
  return {
    worldState: src.deps.worldState,
    messagingHistory: src.deps.messagingHistory,
    runner: src.deps.runner,
    channels: src.deps.channels,
    ...(src.deps.sessions ? { sessions: src.deps.sessions } : {}),
    ...(src.deps.createSession ? { createSession: src.deps.createSession } : {}),
    ...(src.deps.resolveDefaultProjectAgent ? { resolveDefaultProjectAgent: src.deps.resolveDefaultProjectAgent } : {}),
    activeWatchers: src.activeWatchers,
    maxConcurrentWorkers: src.getMaxConcurrentWorkers(),
    getMaxConcurrentWorkers: src.getMaxConcurrentWorkers,
    sync: src.sync,
    now: src.now,
    recordActivity: src.recordActivity,
    sendProactiveMessage: src.sendProactiveMessage,
    enqueueWorkerNotification: (item) => coalescer.enqueue(item),
    watchPrCi: (input) =>
      startWorkerPrCiWatcher(
        {
          activeWatchers: src.activeWatchers,
          runner: src.deps.runner,
          findGitHubBotId: () =>
            src.deps.worldState.listAccounts().find((a) => a.enabled && a.platform === "github")?.botId ?? null,
          fetchPrChecks: async ({ botId, scopeKey, owner, repo, prNumber }) => {
            const res = await src.transportSupervisor.callAction("github", botId, {
              scopeKey,
              chatId: `${owner}/${repo}`,
              chatKind: "group",
              threadId: String(prNumber),
              action: "github.pr.checks",
            });
            if (!res.ok || !res.result) return null;
            const r = res.result as Record<string, unknown>;
            return {
              ok: true,
              passed: Number(r.passed ?? 0),
              failed: Number(r.failed ?? 0),
              pending: Number(r.pending ?? 0),
              checkRuns: Array.isArray(r.checkRuns) ? (r.checkRuns as PrChecksSnapshot["checkRuns"]) : [],
              statuses: Array.isArray(r.statuses) ? (r.statuses as PrChecksSnapshot["statuses"]) : [],
            };
          },
          updateWorkerStatus: (patch) => {
            src.deps.worldState.upsertWorkerRun(patch);
          },
          notifyOutcome: async (item) => {
            await coalescer.enqueue({ ...item, createdAtMs: src.now() });
          },
          recordActivity: src.recordActivity,
        },
        input,
      ),
  };
}

export function buildApprovalsPort(src: ControllerPortsSource): ApprovalsPort {
  return {
    worldState: src.deps.worldState,
    messagingHistory: src.deps.messagingHistory,
    transportSupervisor: src.transportSupervisor,
    approvalCardMessages: src.approvalCardMessages,
    now: src.now,
    log: src.log,
    sync: src.sync,
    recordActivity: src.recordActivity,
    createRotatedSession: src.createRotatedSession,
    deliverOutbound: src.deliverOutbound,
    bumpInbound: src.bumpInbound,
    dispatchWorkerRebase: async (args) => {
      if (src.deps.runner.ensureLoaded) {
        await src.deps.runner.ensureLoaded(args.sessionId).catch(() => {});
      }
      try {
        const existingRun = src.deps.worldState.findWorkerRun(args.sessionId);
        if (existingRun) {
          src.deps.worldState.upsertWorkerRun({
            sessionId: existingRun.sessionId,
            scopeKey: existingRun.scopeKey,
            status: "running",
            summary: `PR ${args.owner}/${args.repo}#${args.prNumber} 合并冲突，正在自动执行 rebase 修复`,
          });
        }
      } catch {
        // Best-effort worker status update
      }
      await dispatchRunnerTask(src.deps.runner, args.sessionId, [userText(args.prompt)], { queueIfBusy: true });
      return true;
    },
    executeExtensionWrite: (approval) => src.extensionManager.executeExtensionWriteApproval(approval),
  };
}

export function buildQuestionsPort(src: ControllerPortsSource): QuestionsPort {
  return {
    worldState: src.deps.worldState,
    messagingHistory: src.deps.messagingHistory,
    runner: src.deps.runner,
    transportSupervisor: src.transportSupervisor,
    now: src.now,
    log: src.log,
    recordActivity: src.recordActivity,
    isTrustedController: src.isTrustedController,
    deliverOutbound: src.deliverOutbound,
    createDeliveryRecord: src.createDeliveryRecord,
    dispatchToSession: (b, f, recs, dlv, req) =>
      dispatchToSession(buildTurnDispatcherPort(src), b, f, recs, dlv, req),
    bumpInbound: src.bumpInbound,
  };
}

export function buildProactiveOpsPort(src: ControllerPortsSource): ProactiveOpsPort {
  return {
    worldState: src.deps.worldState,
    messagingHistory: src.deps.messagingHistory,
    transportSupervisor: src.transportSupervisor,
    scopePlatformPermissions: src.scopePlatformPermissions,
    now: src.now,
    log: src.log,
    sync: src.sync,
    recordActivity: src.recordActivity,
    getActiveTriggerOrigin: src.getActiveTriggerOrigin,
    getManifest: src.getManifest,
    checkCompatibility: src.checkCompatibility,
    buildScopeCapabilityMatrix: src.buildScopeCapabilityMatrix,
    recordQQBotStatePermissions: (sk, d) => recordQQBotStatePermissionsInMap(src.scopePlatformPermissions, sk, d),
    computeAccountFingerprint: src.computeAccountFingerprint,
    createProactiveDeliveryRecord: (b, eid, fp, sk) =>
      createProactiveDeliveryRecord({ deliveries: src.deliveries, now: src.now, binding: b, eventId: eid, accountFingerprint: fp, scopeKey: sk }),
    transitionDelivery: src.transitionDelivery,
    deliverOutbound: src.deliverOutbound,
    createRotatedSession: src.createRotatedSession,
    hasCreateSession: () => Boolean(src.deps.createSession),
    requestCrossGroupShare: src.requestCrossGroupShare,
    maybeAutoDispatchApprovalCard: (approval) => maybeAutoDispatchApprovalCard(buildApprovalsPort(src), approval),
  };
}

export function buildImCommandsPort(src: ControllerPortsSource): ImCommandsPort {
  return {
    worldState: src.deps.worldState,
    messagingHistory: src.deps.messagingHistory,
    runner: src.deps.runner,
    transportSupervisor: src.transportSupervisor,
    activeTurnsBySession: src.activeTurnsBySession,
    activeTriggerBySession: src.activeTriggerBySession,
    stopCallbackSessionAliases: src.stopCallbackSessionAliases,
    lastObservedUsageBySession: src.lastObservedUsageBySession,
    scopePlatformPermissions: src.scopePlatformPermissions,
    outbox: src.outbox,
    maxConcurrentWorkers: src.getMaxConcurrentWorkers(),
    getQueuedDispatchCount: src.getQueuedDispatchCount,
    now: src.now,
    log: src.log,
    sync: src.sync,
    recordActivity: src.recordActivity,
    bumpInbound: src.bumpInbound,
    bumpOutbound: src.bumpOutbound,
    isTrustedController: src.isTrustedController,
    listWorkerRuns: src.listWorkerRuns,
    buildScopeCapabilityMatrix: src.buildScopeCapabilityMatrix,
    deliverOutbound: src.deliverOutbound,
    createRotatedSession: src.createRotatedSession,
    requestCrossGroupShare: src.requestCrossGroupShare,
    resolveApprovalGuarded: src.resolveApprovalWithGuard,
    formatHelpMessage: (scopeKey) => src.extensionManager.formatHelpMessage(scopeKey),
  };
}

export function buildTurnDispatcherPort(src: ControllerPortsSource): TurnDispatcherPort {
  return {
    worldState: src.deps.worldState,
    messagingHistory: src.deps.messagingHistory,
    runner: src.deps.runner,
    channels: src.deps.channels,
    transportSupervisor: src.transportSupervisor,
    outbox: src.outbox,
    deliveries: src.deliveries,
    activeWatchers: src.activeWatchers,
    activeInboundSessions: src.activeInboundSessions,
    activeTriggerBySession: src.activeTriggerBySession,
    activeTurnsBySession: src.activeTurnsBySession,
    scopePlatformPermissions: src.scopePlatformPermissions,
    stopCallbackSessionAliases: src.stopCallbackSessionAliases,
    lastObservedUsageBySession: src.lastObservedUsageBySession,
    sessionDispatchChains: src.sessionDispatchChains,
    dispatchedEventSessions: src.dispatchedEventSessions,
    deferredScopes: src.deferredScopes,
    programmaticInboundFilters: src.programmaticInboundFilters,
    getPersistedInboundRules: src.getPersistedInboundRules,
    maxConcurrentWorkers: src.getMaxConcurrentWorkers(),
    isOnline: src.isOnline,
    now: src.now,
    log: src.log,
    getQueuedDispatchCount: src.getQueuedDispatchCount,
    adjustQueuedDispatchCount: src.adjustQueuedDispatchCount,
    bumpOutbound: src.bumpOutbound,
    recordActivity: src.recordActivity,
    isTrustedController: src.isTrustedController,
    getAccountTurnProgressMode: src.getAccountTurnProgressMode,
    isDesktopOutputSyncEnabled: src.isDesktopOutputSyncEnabled,
    computeAccountFingerprint: src.computeAccountFingerprint,
    createDeliveryRecord: src.createDeliveryRecord,
    transitionDelivery: src.transitionDelivery,
    deliverOutbound: src.deliverOutbound,
    evaluateOutboundFilters: src.evaluateOutboundFilters,
    dispatchBeforeSend: (payload) => src.extensionManager.dispatchBeforeSend(payload),
    dispatchAfterSend: (receipt) => {
      void src.extensionManager.dispatchAfterSend(receipt);
    },
    buildExternalInboundRecords: (binding, frame) =>
      buildExternalInboundRecords({
        binding,
        frame,
        isTrustedController: src.isTrustedController,
        getExtensionHint: () =>
          src.sessionExtensionHints.getHintIfChanged(
            binding.sessionId,
            binding.scopeKey,
            src.extensionManager.getCommandRegistry(),
          ),
        getImGuidance: () =>
          src.sessionExtensionHints.getImCollabGuidanceOnce(
            binding.sessionId,
            binding.scopeKey,
          ),
        getAmbientContext: () => {
          if (binding.chatKind !== "group" || binding.on !== "mention") return null;
          if (frame.metadata?.isOfflineDigest === true) return null;
          if (!src.deps.messagingHistory.getPolicy(binding.scopeKey).retain) return null;
          const nowMs = src.now();
          const queried = src.deps.messagingHistory.query(binding.scopeKey, { limit: 12, nowMs });
          if (!queried.retained) return null;
          const enriched = enrichHistoryMessagesSpeakerLabels(
            src.deps.worldState,
            binding.scopeKey,
            binding.platform,
            binding.botId,
            queried.messages,
            { normalizeStaleLabels: true },
          );
          const rawCoalesced = frame.metadata?.coalescedEventIds;
          const excludeEventIds = Array.isArray(rawCoalesced)
            ? new Set(rawCoalesced.filter((v): v is string => typeof v === "string"))
            : undefined;
          return formatUnreadAmbientGroupContext(enriched, frame.eventId, nowMs, {
            ...(excludeEventIds ? { excludeEventIds } : {}),
            ...(typeof frame.timestampMs === "number" ? { maxTimestampMs: frame.timestampMs } : {}),
            isNoiseBody: isPlatformSystemNoiseMessage,
            resolveTrustTier: (senderId) =>
              src.isTrustedController(binding.platform, binding.botId, senderId)
                ? "trusted_controller"
                : "untrusted_member",
          });
        },
      }),
    rememberDispatchedEventSession: src.rememberDispatchedEventSession,
    listWorkerRuns: src.listWorkerRuns,
    onSessionCompacted: (sessionId) => src.sessionExtensionHints.clearSession(sessionId),
  };
}

export function buildExtensionRunnerHost(src: ControllerPortsSource): ExtensionRunnerHost {
  return {
    worldState: src.deps.worldState,
    extensionManager: src.extensionManager,
    now: src.now,
    recordActivity: src.recordActivity,
    deliverOutbound: src.deliverOutbound,
  };
}

export function buildLifecycleHost(src: ControllerPortsSource): ControllerLifecycleHost {
  return {
    worldState: src.deps.worldState,
    messagingHistory: src.deps.messagingHistory,
    transportSupervisor: src.transportSupervisor,
    extensionManager: src.extensionManager,
    mounted: src.mounted,
    outputHookUnsubs: src.outputHookUnsubs,
    activeWatchers: src.activeWatchers,
    activeInboundSessions: src.activeInboundSessions,
    activeTriggerBySession: src.activeTriggerBySession,
    activeTurnsBySession: src.activeTurnsBySession,
    inFlightAutoSessions: src.inFlightAutoSessions,
    inFlightAccountSessions: src.inFlightAccountSessions,
    deferredScopes: src.deferredScopes,
    scopePlatformPermissions: src.scopePlatformPermissions,
    wechatContextTokens: src.wechatContextTokens,
    isOnline: src.isOnline,
    setOnline: src.setOnline,
    now: src.now,
    getStartedAtMs: src.getStartedAtMs,
    getStartedAtIso: src.getStartedAtIso,
    getInboundCount: src.getInboundCount,
    getOutboundCount: src.getOutboundCount,
    getLastEventAt: src.getLastEventAt,
    getQueuedDispatchCount: src.getQueuedDispatchCount,
    getActiveWorkerCount: () => src.listWorkerRuns({ status: "running" }).length,
    getMaxConcurrentWorkers: src.getMaxConcurrentWorkers,
    isDesktopOutputSyncEnabled: src.isDesktopOutputSyncEnabled,
    shouldRetainScopeMedia: src.shouldRetainScopeMedia,
    isTrustedController: src.isTrustedController,
    isDuplicateEvent: src.isDuplicateEvent,
    rememberEvent: src.rememberEvent,
    bumpInbound: src.bumpInbound,
    recordHumanActivity: (scopeKey: string, atMs: number) =>
      getOrCreateNotificationCoalescer(src).recordUserActivity(scopeKey, atMs),
    sync: src.sync,
    recordActivity: src.recordActivity,
    recordFeishuWatermark: src.recordFeishuWatermark,
    flushWatermarks: src.flushWatermarks,
    deliverOutbound: src.deliverOutbound,
    createRotatedSession: src.createRotatedSession,
    answerQuestion: src.answerQuestion,
    ingestFrame: src.ingestFrame,
    getApprovalsPort: () => buildApprovalsPort(src),
    getQuestionsPort: () => buildQuestionsPort(src),
    getImCommandsPort: () => buildImCommandsPort(src),
    getTurnDispatcherPort: () => buildTurnDispatcherPort(src),
    getDiscoveryPort: () => buildDiscoveryPort(src),
    getAutoSessionPort: () => buildAutoSessionPort(src),
  };
}
