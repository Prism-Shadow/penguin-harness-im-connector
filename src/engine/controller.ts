/**
 * World Live Controller — L4 live runtime facade for `@penguinharness/world`.
 *
 * Preserves 100% of the public `WorldLiveController` API surface while delegating
 * port construction, lifecycle, and domain logic to cohesive sibling modules under `src/engine/`.
 */
import { randomUUID } from "node:crypto";
import type { PatchWorldGlobalSettingsInput, UpsertWorldInboundFilterInput, WorldGlobalSettings } from "../storage/index.js";
import { buildScopeCapabilityMatrix, checkBindingCompatibility, evaluateExplain, getPlatformManifest, getScopePromptExamples, getSetupGuides, redactDiagnosticSecrets, type BindingCompatibilityInput, type BuildScopeCapabilityMatrixInput } from "../capabilities/index.js";
import { WorldTransportSupervisor, type WorldPlatformTransport, type WorldTransportCredentials, type WorldTransportWatermarkUpdate } from "../transports/index.js";
import type { WorldAccountTestRequest, WorldActivityEntry, WorldApprovalEffect, WorldApprovalRecord, WorldAvatarRequest, WorldBindingRecord, WorldCompatibilityResult, WorldDeliveryRecord, WorldDeliveryState, WorldDiagnosticResult, WorldExplainRequest, WorldExplainResponse, WorldExtensionRecord, WorldExtensionRunInput, WorldExtensionRunResult, WorldFilterRevisionRecord, WorldFilterSourceRecord, WorldFilterTestResult, WorldHookFilterDirection, WorldHookFilterRule, WorldInboundFilterFn, WorldInboundFilterRule, WorldMemberToolPolicy, WorldOfflineCatchUpMode, WorldOneTimeAuthSubmit, WorldOutboundFilterContext, WorldOutboundFilterDecision, WorldOutboxReceipt, WorldPendingOwnerClaim, WorldPlatform, WorldPlatformManifest, WorldPlatformSetupGuide, WorldPromptExample, WorldQuestionRecord, WorldQuestionStatus, WorldRecentSpeakerRecord, WorldRegisteredCommandInfo, WorldRelaySessionResult, WorldRuntimeStatus, WorldScopeCapabilityItem, WorldScopeMessagesResponse, WorldSessionGranularity, WorldSessionTriggerOrigin, WorldStopTurnResult, WorldTransportStatusInfo, WorldTransportWatermarkRecord, WorldTrustedControllerRecord, WorldTurnProgressMode } from "../shared/vocabulary.js";

// ---- Subsystem Modules (strict DAG, zero circular imports) ----
import { getAccountTurnProgressMode, getMemberToolPolicy, grantAccountController, isTrustedController, listBotControllers, listBotRecentSpeakers, revokeAccountController, setAccountMemberToolPolicy, setAccountOfflineCatchUp, setAccountSecuritySettings, setAccountSessionGranularity, setAccountTurnProgressMode } from "./account-settings.js";
import { dispatchNativeApprovalCard, executeApproval, maybeAutoDispatchApprovalCard, requestCrossGroupShare, requestFileSendApproval, requestGitHubPrMerge, requestGroupReopenApproval, resolveApprovalGuarded, type TrackedApprovalCard, type WorldApprovalRequestResult, type WorldNativeApprovalCardResult, type WorldRequestCrossGroupShareOptions, type WorldRequestCrossGroupShareResult, type WorldRequestFileSendOptions, type WorldRequestGitHubPrMergeOptions, type WorldRequestGroupReopenOptions, type WorldResolveGuardedOutcome } from "./approvals.js";
import { claimFirstOwner, getAuthStatus, listPendingOwnerClaims, OneTimeAuthTokenManager, startAuthFlow, testAccountConnection, testLiveConnection, type WorldAuthStatusResponse, type WorldClaimFirstOwnerInput, type WorldClaimFirstOwnerResult, type WorldStartAuthFlowResult } from "./auth-flows.js";
import { manageScopeBinding, splitScopeToIndependentSession } from "./binding-manager.js";
import { buildAccountSettingsPort, buildApprovalsPort, buildAuthVaultHost, buildAutoSessionPort, buildDeliveryPort, buildExtensionRunnerHost, buildImCommandsPort, buildLifecycleHost, buildProactiveOpsPort, buildQuestionsPort, buildTransportStatusPort, buildTurnDispatcherPort, buildWorkersHost, type ControllerPortsSource } from "./controller-ports.js";
import { WorldExtensionManager } from "./extension-manager.js";
import { buildExtWriteApprovalInput, type WorldRequestExtensionWriteApprovalInput } from "./extension-pipeline.js";
import { runExtensionCommandByIntent, SessionExtensionHintTracker } from "./extension-runner.js";
import { abortScopeTurnWithExtensions, buildExtensionManagerDeps, wireCommandMenuSync, type CommandMenuSyncCoordinator } from "./extension-runtime-wiring.js";
import { captureScriptSnapshotForRule, dispatchCircuitBreakerAlert, FilterCircuitBreakerTracker, FilterSourceError, readFilterSource, rollbackFilterRevision, syncFilterRulesFromDir, testFilterRule, writeFilterSource, type FilterCircuitBreakerTripEvent, type SyncFilterRulesFromDirOptions, type TestFilterRuleInput, type WorldFilterDirSyncResult, type WorldFilterRollbackResult, type WriteFilterSourceResult } from "./filter-revisions.js";
import { compilePersistedInboundRule, compilePersistedOutboundRule, evaluateOutboundFilterChain, PERSISTED_FILTER_PREFIX, validatePersistedFilterInput, type CompiledPersistedInboundRule, type CompiledPersistedOutboundRule, type DeferredScopeBuffer, type WorldOutboundFilterFn } from "./hook-filters.js";
import { relaySession } from "./im-commands.js";
import { buildRuntimeStatus, disposeControllerResources, handleTransportInboundPayload, runInboundIngest, syncDesktopOutputHooks, syncMountedReceivers } from "./lifecycle.js";
import { runColdStartCatchUp, TransportWatermarkTracker, type OfflineCatchUpPort } from "./offline-catchup.js";
import { callScopeAction, getScopeHistory, sendProactiveMessage } from "./proactive-ops.js";
import { answerQuestion, askUser, listQuestions, type WorldAnswerQuestionArgs, type WorldAnswerQuestionResult, type WorldAskUserArgs, type WorldAskUserResult } from "./questions.js";
import { BUILTIN_WORLD_PROTOCOL_MAJOR, computeAccountFingerprint, createInboundDeliveryRecord, createRotatedSession, deliverOutbound, handleTransportStatusChange, isNoReplyText, isSensitiveOrControlText, MAX_ACTIVITY_ENTRIES, MAX_DEDUPE_ENTRIES, transitionDeliveryRecord, WorldControllerError, type ActiveSessionTurn, type ActivityRecordInput, type DeliverOutboundArgs, type MountedReceiverEntry, type ObservedNativeUsage, type ScopePlatformPermissionState, type WorldActiveSessionsSummary, type WorldActivityFilter, type WorldDeliveryFilter, type WorldIngestRequest, type WorldIngestResult, type WorldLiveControllerDeps, type WorldManageBindingArgs, type WorldManageBindingResult, type WorldOutboxFilter, type WorldProactiveSendArgs, type WorldProactiveSendResult, type WorldScopeActionArgs, type WorldScopeActionResult, type WorldSessionRecord, type WorldSplitIndependentResult } from "./runtime-bridge.js";
import { abortScopeTurn, listActiveSessionsSummary, type DeferredScopeLatest } from "./turn-dispatcher.js";
import { getSilentTurnNudge, markTurnUserVisibleReply } from "./turn-queue.js";
import { getWorkerRun, handoverScope, listWorkerRuns, type WorldHandoverScopeArgs, type WorldHandoverScopeResult, type WorldWorkerRunView } from "./worktree-workers.js";

// ---- Re-Exports ----
export { buildWorldAuthChallenge, getWorldAuthChallengeKind, type WorldAuthPlatformSummary, type WorldAuthStatusResponse, type WorldClaimFirstOwnerInput, type WorldClaimFirstOwnerResult, type WorldStartAuthFlowResult } from "./auth-flows.js";
export { captureScriptSnapshotForRule, FilterCircuitBreakerTracker, FilterSourceError, readFilterSource, rollbackFilterRevision, syncFilterRulesFromDir, testFilterRule, writeFilterSource, type FilterCircuitBreakerTripEvent, type SyncFilterRulesFromDirOptions, type TestFilterRuleInput, type WorldFilterDirSyncResult, type WorldFilterRollbackResult, type WriteFilterSourceResult } from "./filter-revisions.js";
export { createDebounceInboundFilter, evaluateInboundFilterChain, evaluateOutboundFilterChain, executeExternalHookScript, matchesFilterScope, sanitizeFilterChildEnv, type WorldOutboundFilterFn } from "./hook-filters.js";
export { buildOfflineDigestEnvelope, resolveOfflineCatchUpPolicy, runColdStartCatchUp, TransportWatermarkTracker, type ColdStartCatchUpSummary, type ResolvedOfflineCatchUpPolicy } from "./offline-catchup.js";
export { extractPrUrlFromText, type WorldHandoverScopeArgs, type WorldHandoverScopeResult, type WorldWorkerRunView } from "./worktree-workers.js";
export { isNoReplyText, isSensitiveOrControlText, WorldControllerError };
export type { WorldApprovalRequestResult, WorldNativeApprovalCardResult, WorldRequestCrossGroupShareOptions, WorldRequestCrossGroupShareResult, WorldRequestFileSendOptions, WorldRequestGitHubPrMergeOptions, WorldRequestGroupReopenOptions, WorldResolveGuardedOutcome };
export type { WorldAnswerQuestionArgs, WorldAnswerQuestionResult, WorldAskUserArgs, WorldAskUserResult };
export type { WorldOutboundFilterContext, WorldOutboundFilterDecision, WorldRequestExtensionWriteApprovalInput };
export type { WorldActiveSessionsSummary, WorldActiveSessionSummaryItem, WorldActivityFilter, WorldCreateSessionArgs, WorldDefaultProjectAgent, WorldDeliveryFilter, WorldIngestRequest, WorldIngestResult, WorldLiveControllerDeps, WorldManageBindingArgs, WorldManageBindingResult, WorldOutboxFilter, WorldProactiveSendArgs, WorldProactiveSendAttachment, WorldProactiveSendResult, WorldScopeActionArgs, WorldScopeActionResult, WorldSessionLookup, WorldSessionRecord, WorldSplitIndependentResult } from "./runtime-bridge.js";

export class WorldLiveController {
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly transportSupervisor: WorldTransportSupervisor;
  private readonly extensionManager: WorldExtensionManager;
  private readonly oneTimeAuthManager: OneTimeAuthTokenManager;
  private readonly filterCircuitBreaker = new FilterCircuitBreakerTracker();
  private readonly sessionExtensionHints: SessionExtensionHintTracker;
  private readonly watermarkTracker: TransportWatermarkTracker;
  private readonly commandMenuSync: CommandMenuSyncCoordinator;
  private readonly portsSource: ControllerPortsSource;
  private circuitBreakerListener: ((event: FilterCircuitBreakerTripEvent) => void | Promise<void>) | null = null;

  private online = false;
  private startedAtMs: number | null = null;
  private startedAtIso: string | null = null;
  private inboundCount = 0;
  private outboundCount = 0;
  private lastEventAt: string | null = null;

  private readonly mounted = new Map<string, MountedReceiverEntry>();
  private readonly dedupeKeys = new Set<string>();
  private readonly outbox: WorldOutboxReceipt[] = [];
  private readonly deliveries: WorldDeliveryRecord[] = [];
  private readonly activityLog: WorldActivityEntry[] = [];
  private readonly activeWatchers = new Set<() => void>();
  private readonly outputHookUnsubs = new Map<string, () => void>();
  private readonly activeInboundSessions = new Map<string, number>();
  private readonly activeTriggerBySession = new Map<string, WorldSessionTriggerOrigin>();
  private readonly activeTurnsBySession = new Map<string, ActiveSessionTurn>();
  private readonly stopCallbackSessionAliases = new Map<string, string>();
  private readonly lastObservedUsageBySession = new Map<string, ObservedNativeUsage>();
  private readonly sessionDispatchChains = new Map<string, Promise<void>>();
  private readonly inFlightAutoSessions = new Map<string, Promise<WorldBindingRecord | null>>();
  private readonly inFlightAccountSessions = new Map<string, Promise<string | null>>();
  private readonly dispatchedEventSessions = new Set<string>();
  private queuedDispatchCount = 0;
  private readonly defaultMaxConcurrentWorkers: number;
  private readonly botCredentialPresence = new Map<string, boolean>();
  private readonly botDiagnostics = new Map<string, WorldDiagnosticResult>();
  private readonly scopePlatformPermissions = new Map<string, ScopePlatformPermissionState>();
  private readonly lastTransportStatusSig = new Map<string, string>();
  private readonly liveTransportSeenBots = new Set<string>();
  private readonly wechatContextTokens = new Map<string, string>();
  private readonly approvalCardMessages = new Map<string, TrackedApprovalCard[]>();
  private readonly programmaticInboundFilters = new Map<string, WorldInboundFilterFn>();
  private readonly programmaticOutboundFilters = new Map<string, WorldOutboundFilterFn>();
  private persistedInboundRules: CompiledPersistedInboundRule[] = [];
  private persistedOutboundRules: CompiledPersistedOutboundRule[] = [];
  private readonly deferredScopes = new Map<string, DeferredScopeBuffer<DeferredScopeLatest>>();
  private observedServerOrigin?: string;

  observeServerOrigin(origin: string): void {
    const trimmed = origin.trim().replace(/\/+$/, "");
    if (/^https?:\/\//i.test(trimmed)) this.observedServerOrigin = trimmed;
  }

  constructor(private readonly deps: WorldLiveControllerDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.log = deps.log ?? (() => {});
    this.oneTimeAuthManager = new OneTimeAuthTokenManager(this.now); this.sessionExtensionHints = new SessionExtensionHintTracker(undefined, deps.worldState);
    this.watermarkTracker = new TransportWatermarkTracker(deps.worldState, this.now);
    this.defaultMaxConcurrentWorkers =
      typeof deps.maxConcurrentWorkers === "number" &&
      Number.isFinite(deps.maxConcurrentWorkers) &&
      deps.maxConcurrentWorkers >= 1
        ? Math.floor(deps.maxConcurrentWorkers)
        : 3;
    this.transportSupervisor = new WorldTransportSupervisor({
      ...(deps.credentialStorePath ? { credentialStorePath: deps.credentialStorePath } : {}),
      ...(deps.mediaStagingDir ? { mediaStagingDir: deps.mediaStagingDir } : {}),
      shouldRetainScopeMedia: (scopeKey) => this.shouldRetainScopeMedia(scopeKey),
      getInitialWatermarks: (platform, botId) => this.getInitialWatermarksForBot(platform, botId),
      onWatermarkUpdate: (platform, botId, update) => {
        this.recordBotWatermarkUpdate(platform, botId, update);
      },
      onColdStartCatchUp: async (args) => {
        await runColdStartCatchUp({ port: this.buildOfflineCatchUpPort(), ...args });
      },
      onBeforeTransportStop: (platform, botId, transport) => {
        this.flushTransportSnapshot(platform, botId, transport);
      },
      onInbound: async (payload) => {
        await handleTransportInboundPayload(buildLifecycleHost(this.portsSource), payload);
      },
      onStatusChange: (status) => {
        handleTransportStatusChange(buildTransportStatusPort(this.portsSource), status);
        if (status.state === "connected") this.commandMenuSync?.scheduleSync("transport_online");
        else if (status.state === "disconnected" || status.state === "error") this.commandMenuSync?.invalidateBot(status.platform, status.botId);
      },
      log: this.log,
    });
    this.extensionManager = new WorldExtensionManager(
      buildExtensionManagerDeps(() => this.portsSource, deps, {
        now: this.now,
        log: this.log,
        recordActivity: (input) => this.recordActivity(input),
        isTrustedController: (p, b, s) => this.isTrustedController(p, b, s),
      }),
    );
    this.portsSource = this.createPortsSource();
    this.commandMenuSync = wireCommandMenuSync(this.portsSource);
  }

  private createPortsSource(): ControllerPortsSource {
    return {
      deps: this.deps,
      transportSupervisor: this.transportSupervisor,
      extensionManager: this.extensionManager,
      sessionExtensionHints: this.sessionExtensionHints,
      mounted: this.mounted,
      outbox: this.outbox,
      deliveries: this.deliveries,
      activeWatchers: this.activeWatchers,
      outputHookUnsubs: this.outputHookUnsubs,
      activeInboundSessions: this.activeInboundSessions,
      activeTriggerBySession: this.activeTriggerBySession,
      activeTurnsBySession: this.activeTurnsBySession,
      stopCallbackSessionAliases: this.stopCallbackSessionAliases,
      lastObservedUsageBySession: this.lastObservedUsageBySession,
      sessionDispatchChains: this.sessionDispatchChains,
      inFlightAutoSessions: this.inFlightAutoSessions,
      inFlightAccountSessions: this.inFlightAccountSessions,
      dispatchedEventSessions: this.dispatchedEventSessions,
      deferredScopes: this.deferredScopes,
      programmaticInboundFilters: this.programmaticInboundFilters,
      botDiagnostics: this.botDiagnostics,
      scopePlatformPermissions: this.scopePlatformPermissions,
      lastTransportStatusSig: this.lastTransportStatusSig,
      liveTransportSeenBots: this.liveTransportSeenBots,
      wechatContextTokens: this.wechatContextTokens,
      approvalCardMessages: this.approvalCardMessages,
      now: this.now,
      log: this.log,
      isOnline: () => this.online,
      setOnline: (v) => { this.online = v; },
      getStartedAtMs: () => this.startedAtMs,
      getStartedAtIso: () => this.startedAtIso,
      getInboundCount: () => this.inboundCount,
      getOutboundCount: () => this.outboundCount,
      getLastEventAt: () => this.lastEventAt,
      getQueuedDispatchCount: () => this.queuedDispatchCount,
      adjustQueuedDispatchCount: (d) => { this.queuedDispatchCount = Math.max(0, this.queuedDispatchCount + d); },
      getMaxConcurrentWorkers: () => this.getMaxConcurrentWorkers(),
      getObservedServerOrigin: () => this.observedServerOrigin,
      getPersistedInboundRules: () => this.persistedInboundRules,
      bumpInbound: (nowMs) => { this.inboundCount += 1; this.lastEventAt = new Date(nowMs).toISOString(); },
      bumpOutbound: (at) => { this.outboundCount += 1; this.lastEventAt = at; },
      sync: () => this.sync(),
      recordActivity: (input) => this.recordActivity(input),
      recordFeishuWatermark: (botId, scopeKey, messageId) => {
        this.recordBotWatermarkUpdate("feishu", botId, {
          scopeKey,
          cursorType: "feishu_msg_id",
          cursorValue: messageId,
        });
      },
      flushWatermarks: () => {
        this.flushTransportWatermarks();
      },
      deliverOutbound: (args) => this.deliverOutbound(args),
      createRotatedSession: (a, t, p) => this.createRotatedSession(a, t, p),
      isTrustedController: (p, b, s) => this.isTrustedController(p, b, s),
      listBotControllers: (p, b) => this.listBotControllers(p, b),
      grantAccountController: (n, i) => this.grantAccountController(n, i),
      createOneTimeAuthSubmit: (p, o) => this.createOneTimeAuthSubmit(p, o),
      hasBotCredentials: (p, b) => this.hasBotCredentials(p, b),
      getTransportStatus: (p, b) => this.getTransportStatus(p, b),
      getActiveTriggerOrigin: (sid) => this.getActiveTriggerOrigin(sid),
      getManifest: (platform) => this.getManifest(platform),
      checkCompatibility: (input) => this.checkCompatibility(input),
      buildScopeCapabilityMatrix: (input) => this.buildScopeCapabilityMatrix(input),
      computeAccountFingerprint: (b) => this.computeAccountFingerprint(b),
      createDeliveryRecord: (b, eid, req) => this.createDeliveryRecord(b, eid, req),
      transitionDelivery: (r, s, m, e) => this.transitionDelivery(r, s, m, e),
      getAccountTurnProgressMode: (p, b) => this.getAccountTurnProgressMode(p, b),
      isDesktopOutputSyncEnabled: (b) => this.isDesktopOutputSyncEnabled(b),
      shouldRetainScopeMedia: (sk) => this.shouldRetainScopeMedia(sk),
      evaluateOutboundFilters: (ctx, p) => this.evaluateOutboundFilters(ctx, p),
      rememberDispatchedEventSession: (k) => this.rememberDispatchedEventSession(k),
      isDuplicateEvent: (sk, eid) => this.isDuplicateEvent(sk, eid),
      rememberEvent: (sk, eid) => this.rememberEvent(sk, eid),
      listWorkerRuns: (f) => this.listWorkerRuns(f),
      sendProactiveMessage: (a) => this.sendProactiveMessage(a),
      requestCrossGroupShare: (s, o) => this.requestCrossGroupShare(s, o),
      resolveApprovalWithGuard: (id, i) => this.resolveApprovalWithGuard(id, i),
      answerQuestion: (q, a) => this.answerQuestion(q, a),
      ingestFrame: (req) => this.ingestFrame(req),
    };
  }

  getMaxConcurrentWorkers(): number { return this.deps.worldState.getGlobalSettings(this.defaultMaxConcurrentWorkers).maxConcurrentWorkers; }
  getGlobalSettings(): WorldGlobalSettings { return this.deps.worldState.getGlobalSettings(this.defaultMaxConcurrentWorkers); }
  patchGlobalSettings(patch: PatchWorldGlobalSettingsInput): WorldGlobalSettings { return this.deps.worldState.patchGlobalSettings(patch); }
  listTransportWatermarks(filter?: { accountName?: string; platform?: WorldPlatform }): WorldTransportWatermarkRecord[] {
    this.watermarkTracker.flushAll();
    return this.deps.worldState.listTransportWatermarks(filter);
  }
  flushTransportWatermarks(): number {
    try {
      for (const acc of this.deps.worldState.listAccounts()) {
        const tr = this.transportSupervisor.getTransport(acc.platform, acc.botId);
        if (tr) this.flushTransportSnapshot(acc.platform, acc.botId, tr, false);
      }
      return this.watermarkTracker.flushAll();
    } catch {
      return 0;
    }
  }
  setOnCircuitBreakerTripped(listener: ((event: FilterCircuitBreakerTripEvent) => void | Promise<void>) | null): void {
    this.circuitBreakerListener = listener;
  }

  // ---- Lifecycle: Start, Sync, Output Hooks, Stop ----

  async start(): Promise<void> {
    this.online = true;
    this.startedAtMs = this.now();
    this.startedAtIso = new Date(this.startedAtMs).toISOString();
    this.hydratePersistedFilters();
    await this.extensionManager.hydrateExtensions();
    await this.syncAsync();
    this.commandMenuSync.scheduleSync("startup");
    this.syncOutputHooks();
    this.log(
      `[world] live controller started (protocol=v${BUILTIN_WORLD_PROTOCOL_MAJOR}, receivers=${this.mounted.size}, outputHooks=${this.outputHookUnsubs.size}, inFilters=${this.persistedInboundRules.length}, outFilters=${this.persistedOutboundRules.length})`,
    );
  }

  async syncAsync(): Promise<void> {
    this.sync();
    await this.transportSupervisor.syncAccounts(
      this.deps.worldState.listAccounts(),
      this.deps.legacyCredentialsProvider?.(),
    );
  }

  sync(): void {
    syncMountedReceivers(buildLifecycleHost(this.portsSource));
    this.syncOutputHooks();
  }

  private isDesktopOutputSyncEnabled(b: WorldBindingRecord): boolean {
    if (typeof b.syncDesktopOutput === "boolean") return b.syncDesktopOutput;
    return b.on === "off" && !b.observe && b.back === "send";
  }

  syncOutputHooks(): void {
    syncDesktopOutputHooks(buildLifecycleHost(this.portsSource));
  }

  stop(): void {
    this.sessionExtensionHints.clear();
    this.commandMenuSync.dispose();
    this.flushTransportWatermarks();
    disposeControllerResources(buildLifecycleHost(this.portsSource));
    void this.transportSupervisor.stopAll();
    this.watermarkTracker.dispose();
    this.log("[world] live controller stopped");
  }

  async stopAsync(): Promise<void> {
    this.sessionExtensionHints.clear();
    this.commandMenuSync.dispose();
    this.flushTransportWatermarks();
    disposeControllerResources(buildLifecycleHost(this.portsSource));
    await this.transportSupervisor.stopAll();
    this.watermarkTracker.dispose();
    this.log("[world] live controller stopped (async)");
  }

  // ---- Runtime Telemetry, Capabilities & Query Surface ----

  status(): WorldRuntimeStatus {
    return buildRuntimeStatus(buildLifecycleHost(this.portsSource));
  }

  getOutbox(filter: WorldOutboxFilter = {}): WorldOutboxReceipt[] {
    let items = this.outbox;
    if (filter.scopeKey) items = items.filter((r) => r.scopeKey === filter.scopeKey);
    if (filter.platform) items = items.filter((r) => r.platform === filter.platform);
    if (filter.sessionId) items = items.filter((r) => r.sessionId === filter.sessionId);
    const limit = Math.max(1, Math.min(500, Math.floor(filter.limit ?? 100)));
    return items.slice(-limit);
  }

  getDeliveries(filter: WorldDeliveryFilter = {}): WorldDeliveryRecord[] {
    let items = this.deliveries;
    if (filter.scopeKey) items = items.filter((d) => d.scopeKey === filter.scopeKey);
    if (filter.bindingName) items = items.filter((d) => d.bindingName === filter.bindingName);
    if (filter.state) items = items.filter((d) => d.state === filter.state);
    const limit = Math.max(1, Math.min(500, Math.floor(filter.limit ?? 100)));
    return items.slice(-limit).reverse().map((d) => ({ ...d }));
  }

  getManifest(platform: string): WorldPlatformManifest {
    return getPlatformManifest(platform);
  }
  getSetupGuides(): Record<WorldPlatform, WorldPlatformSetupGuide> {
    return getSetupGuides();
  }
  buildScopeCapabilityMatrix(input: BuildScopeCapabilityMatrixInput): WorldScopeCapabilityItem[] {
    const scopeKey = input.binding?.scopeKey;
    const livePerms = scopeKey ? this.scopePlatformPermissions.get(scopeKey) : undefined;
    return buildScopeCapabilityMatrix({
      ...input,
      ...(input.platformPermissions ?? livePerms
        ? { platformPermissions: { ...livePerms, ...input.platformPermissions } }
        : {}),
    });
  }
  getScopePlatformPermissions(scopeKey: string): ScopePlatformPermissionState | undefined {
    return this.scopePlatformPermissions.get(scopeKey);
  }
  getScopePromptExamples(platform: WorldPlatform, chatLabel?: string): WorldPromptExample[] {
    return getScopePromptExamples(platform, chatLabel);
  }
  getRecentActivity(opts: WorldActivityFilter = {}): WorldActivityEntry[] {
    const items = opts.scopeKey ? this.activityLog.filter((a) => a.scopeKey === opts.scopeKey) : this.activityLog;
    const limit = Math.max(1, Math.min(MAX_ACTIVITY_ENTRIES, Math.floor(opts.limit ?? 50)));
    return items.slice(0, limit).map((a) => ({ ...a }));
  }
  checkCompatibility(input: BindingCompatibilityInput): WorldCompatibilityResult {
    return checkBindingCompatibility(input);
  }
  explainEvent(input: WorldExplainRequest): WorldExplainResponse {
    return evaluateExplain(input, {
      bindings: this.deps.worldState.listBindings(),
      accounts: this.deps.worldState.listAccounts(),
      isHistoryRetained: (scopeKey) => this.deps.messagingHistory.getPolicy(scopeKey).retain,
      filters: this.deps.worldState.listHookFilters(),
      extensions: this.listExtensions(),
      commands: this.listRegisteredCommands(),
    });
  }

  // ---- Symmetric Inbound & Outbound Hook Filter Engine ----

  registerInboundFilter(name: string, fn: WorldInboundFilterFn): () => void {
    const key = name.trim();
    if (!key) throw new WorldControllerError(400, "invalid_filter_name", "前置过滤器名称不能为空。");
    this.programmaticInboundFilters.set(key, fn);
    return () => {
      if (this.programmaticInboundFilters.get(key) === fn) this.programmaticInboundFilters.delete(key);
    };
  }
  unregisterInboundFilter(name: string): boolean {
    return this.programmaticInboundFilters.delete(name.trim());
  }
  listInboundFilters(): string[] {
    return [
      ...this.programmaticInboundFilters.keys(),
      ...this.persistedInboundRules.map((c) => `${PERSISTED_FILTER_PREFIX}${c.rule.name}`),
    ];
  }
  registerOutboundFilter(name: string, fn: WorldOutboundFilterFn): () => void {
    const key = name.trim();
    if (!key) throw new WorldControllerError(400, "invalid_filter_name", "出站过滤器名称不能为空。");
    this.programmaticOutboundFilters.set(key, fn);
    return () => {
      if (this.programmaticOutboundFilters.get(key) === fn) this.programmaticOutboundFilters.delete(key);
    };
  }
  unregisterOutboundFilter(name: string): boolean {
    return this.programmaticOutboundFilters.delete(name.trim());
  }
  listOutboundFilters(): string[] {
    return [
      ...this.programmaticOutboundFilters.keys(),
      ...this.persistedOutboundRules.map((c) => `${PERSISTED_FILTER_PREFIX}${c.rule.name}`),
    ];
  }
  hydratePersistedFilters(): void {
    const nextInbound: CompiledPersistedInboundRule[] = [];
    const nextOutbound: CompiledPersistedOutboundRule[] = [];
    const runtimeOpts = {
      worldState: this.deps.worldState,
      circuitBreaker: this.filterCircuitBreaker,
      onCircuitBreakerTripped: (event: FilterCircuitBreakerTripEvent) =>
        this.notifyCircuitBreakerTripped(event),
    };
    for (const rule of this.deps.worldState.listHookFilters()) {
      if (!rule.enabled) continue;
      if (rule.direction === "outbound") {
        nextOutbound.push(compilePersistedOutboundRule(rule, this.portsSource.recordActivity, runtimeOpts));
      } else {
        nextInbound.push(compilePersistedInboundRule(rule, this.portsSource.recordActivity, runtimeOpts));
      }
    }
    this.persistedInboundRules = nextInbound;
    this.persistedOutboundRules = nextOutbound;
  }
  hydratePersistedInboundFilters(): void {
    this.hydratePersistedFilters();
  }
  listPersistedFilters(filter?: { direction?: WorldHookFilterDirection; scopeKey?: string; bindingName?: string }): WorldHookFilterRule[] {
    return this.deps.worldState.listHookFilters(filter);
  }
  listPersistedInboundFilters(): WorldInboundFilterRule[] {
    return this.deps.worldState.listInboundFilters();
  }
  upsertPersistedFilter(input: UpsertWorldInboundFilterInput): WorldHookFilterRule {
    let validated: ReturnType<typeof validatePersistedFilterInput>;
    try {
      validated = validatePersistedFilterInput(input);
    } catch (err) {
      const e = err as Error & { statusCode?: number; code?: string };
      throw new WorldControllerError(e.statusCode ?? 400, e.code ?? "invalid_filter_config", e.message);
    }
    const rule = this.deps.worldState.upsertInboundFilter(validated);
    captureScriptSnapshotForRule(this.deps.worldState, rule, "rule_upsert");
    this.filterCircuitBreaker.reset(rule.name);
    this.hydratePersistedFilters();
    const dirLabel = rule.direction === "outbound" ? "出站" : "入站";
    this.recordActivity({
      kind: "action",
      status: "ok",
      ...(rule.scopeKey !== "*" ? { scopeKey: rule.scopeKey } : {}),
      summary: `已更新持久化${dirLabel}过滤器「${rule.name}」（${rule.kind}，范围 ${rule.scopeKey}${rule.bindingName ? `，绑定 ${rule.bindingName}` : ""}，${rule.enabled ? "已启用" : "已停用"}）`,
    });
    return rule;
  }
  upsertPersistedInboundFilter(input: UpsertWorldInboundFilterInput): WorldInboundFilterRule {
    return this.upsertPersistedFilter(input);
  }
  deletePersistedFilter(name: string): boolean {
    const trimmed = name.trim();
    if (!trimmed) return false;
    const deleted = this.deps.worldState.deleteInboundFilter(trimmed);
    this.filterCircuitBreaker.reset(trimmed);
    this.hydratePersistedFilters();
    if (deleted) this.recordActivity({ kind: "action", status: "ok", summary: `已移除持久化过滤器「${trimmed}」` });
    return deleted;
  }
  deletePersistedInboundFilter(name: string): boolean {
    return this.deletePersistedFilter(name);
  }
  testFilterRule(ruleName: string, input: TestFilterRuleInput = {}): Promise<WorldFilterTestResult> {
    return testFilterRule({ worldState: this.deps.worldState, messagingHistory: this.deps.messagingHistory }, ruleName, input);
  }
  listFilterRevisions(ruleName: string, limit?: number): WorldFilterRevisionRecord[] {
    return this.deps.worldState.listFilterRevisions(ruleName, limit);
  }
  rollbackFilterRevision(ruleName: string, revision: number): WorldFilterRollbackResult {
    return rollbackFilterRevision(
      { worldState: this.deps.worldState, circuitBreaker: this.filterCircuitBreaker, rehydrateFilters: () => this.hydratePersistedFilters(), reportActivity: this.portsSource.recordActivity },
      ruleName,
      revision,
    );
  }
  async readFilterSource(ruleName: string): Promise<WorldFilterSourceRecord> {
    try {
      return await readFilterSource({ worldState: this.deps.worldState }, ruleName);
    } catch (err) {
      if (err instanceof FilterSourceError) {
        throw new WorldControllerError(err.statusCode, err.code, err.message);
      }
      throw err;
    }
  }
  async writeFilterSource(
    ruleName: string,
    content: string,
    note?: string,
  ): Promise<WriteFilterSourceResult> {
    try {
      return await writeFilterSource(
        {
          worldState: this.deps.worldState,
          circuitBreaker: this.filterCircuitBreaker,
          rehydrateFilters: () => this.hydratePersistedFilters(),
          reportActivity: this.portsSource.recordActivity,
        },
        ruleName,
        content,
        note,
      );
    } catch (err) {
      if (err instanceof FilterSourceError) {
        throw new WorldControllerError(err.statusCode, err.code, err.message);
      }
      throw err;
    }
  }
  syncFilterRulesFromDir(dirPath: string, opts: SyncFilterRulesFromDirOptions = {}): Promise<WorldFilterDirSyncResult> {
    return syncFilterRulesFromDir(
      { worldState: this.deps.worldState, upsertFilter: (input) => this.upsertPersistedFilter(input), reportActivity: this.portsSource.recordActivity },
      dirPath,
      opts,
    );
  }
  async evaluateOutboundFilters(
    ctx: WorldOutboundFilterContext,
    primaryOverride?: Pick<WorldBindingRecord, "name" | "outboundFilter"> | null,
  ): Promise<WorldOutboundFilterDecision> {
    if (this.programmaticOutboundFilters.size === 0 && this.persistedOutboundRules.length === 0) {
      return { action: "send" };
    }
    const primary =
      primaryOverride !== undefined
        ? primaryOverride
        : ctx.bindingName
          ? this.deps.worldState.findBinding(ctx.bindingName)
          : null;
    return await evaluateOutboundFilterChain({
      ctx,
      primary,
      programmaticFilters: this.programmaticOutboundFilters,
      persistedRules: this.persistedOutboundRules,
      reportActivity: this.portsSource.recordActivity,
    });
  }

  // ---- 3-Tier Trusted Identity, Security Settings, Approvals & Questions ----

  getActiveTriggerOrigin(sessionId?: string): WorldSessionTriggerOrigin {
    const active = sessionId ? this.activeTriggerBySession.get(sessionId) : undefined;
    return active ? { ...active } : { tier: "local_desktop", startedAtMs: this.now() };
  }
  listBotControllers(platform: WorldPlatform, botId: string): WorldTrustedControllerRecord[] {
    return listBotControllers(this.deps.worldState, platform, botId);
  }
  isTrustedController(platform: WorldPlatform, botId: string, senderId?: string): boolean {
    return isTrustedController(this.deps.worldState, platform, botId, senderId);
  }
  getMemberToolPolicy(platform?: WorldPlatform, botId?: string): WorldMemberToolPolicy {
    return getMemberToolPolicy(this.deps.worldState, platform, botId);
  }
  setAccountMemberToolPolicy(accountName: string, policy: WorldMemberToolPolicy) {
    return setAccountMemberToolPolicy(buildAccountSettingsPort(this.portsSource), accountName, policy);
  }
  getAccountTurnProgressMode(platform?: WorldPlatform, botId?: string): WorldTurnProgressMode {
    return getAccountTurnProgressMode(this.deps.worldState, platform, botId);
  }
  setAccountTurnProgressMode(accountName: string, mode: WorldTurnProgressMode) {
    return setAccountTurnProgressMode(buildAccountSettingsPort(this.portsSource), accountName, mode);
  }
  setAccountSecuritySettings(accountName: string, patch: { memberToolPolicy?: WorldMemberToolPolicy; turnProgressMode?: WorldTurnProgressMode }) {
    return setAccountSecuritySettings(buildAccountSettingsPort(this.portsSource), accountName, patch);
  }
  setAccountSessionGranularity(accountName: string, granularity: WorldSessionGranularity) {
    return setAccountSessionGranularity(buildAccountSettingsPort(this.portsSource), accountName, granularity);
  }
  setAccountOfflineCatchUp(accountName: string, mode: WorldOfflineCatchUpMode) {
    return setAccountOfflineCatchUp(buildAccountSettingsPort(this.portsSource), accountName, mode);
  }
  recordToolGuardBlock(input: { platform?: WorldPlatform; scopeKey?: string; chatLabel?: string; sessionId?: string; toolName: string; policy: WorldMemberToolPolicy; senderLabel?: string; senderId?: string }): void {
    const who = input.senderLabel || input.senderId || "未授权群成员";
    this.recordActivity({
      kind: "approval",
      status: "warning",
      ...(input.platform ? { platform: input.platform } : {}),
      ...(input.scopeKey ? { scopeKey: input.scopeKey } : {}),
      ...(input.chatLabel ? { chatLabel: input.chatLabel } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      summary: `安全沙箱拦截普通群友调用本机工具「${input.toolName}」（${who}）`,
      detail: `当前群友安全档位为 ${input.policy}，已阻止执行以防提示词注入。`,
    });
  }
  listBotRecentSpeakers(platform: WorldPlatform, botId: string): WorldRecentSpeakerRecord[] {
    return listBotRecentSpeakers(buildAccountSettingsPort(this.portsSource), platform, botId);
  }
  grantAccountController(accountName: string, input: { senderId: string; label?: string; sourceScopeKey?: string; sourceChatLabel?: string }) {
    return grantAccountController(buildAccountSettingsPort(this.portsSource), accountName, input);
  }
  revokeAccountController(accountName: string, senderId: string) {
    return revokeAccountController(buildAccountSettingsPort(this.portsSource), accountName, senderId);
  }
  requestCrossGroupShare(sourceScopeKey: string, opts: WorldRequestCrossGroupShareOptions = {}): WorldRequestCrossGroupShareResult {
    return requestCrossGroupShare(buildApprovalsPort(this.portsSource), sourceScopeKey, opts);
  }
  requestGroupReopenApproval(scopeKey: string, opts: WorldRequestGroupReopenOptions = {}): WorldApprovalRequestResult {
    return requestGroupReopenApproval(buildApprovalsPort(this.portsSource), scopeKey, opts);
  }
  requestFileSendApproval(scopeKey: string, opts: WorldRequestFileSendOptions = {}): WorldApprovalRequestResult {
    return requestFileSendApproval(buildApprovalsPort(this.portsSource), scopeKey, opts);
  }
  requestGitHubPrMerge(scopeKey: string, opts: WorldRequestGitHubPrMergeOptions = {}): WorldApprovalRequestResult {
    return requestGitHubPrMerge(buildApprovalsPort(this.portsSource), scopeKey, opts);
  }
  getExtensionManager(): WorldExtensionManager { return this.extensionManager; }
  listExtensions(filter?: { enabled?: boolean; scopeKey?: string }): WorldExtensionRecord[] { return this.extensionManager.listExtensions(filter); }
  listRegisteredCommands(scopeKey?: string): WorldRegisteredCommandInfo[] { return this.extensionManager.listCommands(scopeKey); }
  runExtensionCommand(input: WorldExtensionRunInput): Promise<WorldExtensionRunResult> { return runExtensionCommandByIntent(buildExtensionRunnerHost(this.portsSource), input); }
  requestExtensionWriteApproval(input: WorldRequestExtensionWriteApprovalInput): WorldApprovalRequestResult {
    const approval = this.deps.worldState.createApproval(buildExtWriteApprovalInput(input));
    this.recordActivity({ kind: "approval", status: "warning", ...(approval.sourceScopeKey ? { scopeKey: approval.sourceScopeKey } : {}), ...(approval.sessionId ? { sessionId: approval.sessionId } : {}), summary: `已发起扩展写入审批：${approval.title}`, detail: approval.summary });
    void maybeAutoDispatchApprovalCard(buildApprovalsPort(this.portsSource), approval);
    return { approval };
  }
  dispatchNativeApprovalCard(approval: WorldApprovalRecord, opts?: { targetScopeKey?: string }): Promise<WorldNativeApprovalCardResult> {
    return dispatchNativeApprovalCard(buildApprovalsPort(this.portsSource), approval, opts);
  }
  resolveApprovalWithGuard(
    id: string,
    input: { decision: "approved" | "rejected"; resolvedBy: string; note?: string; viewVersion?: number; interactionId?: string },
  ): Promise<WorldResolveGuardedOutcome> {
    return resolveApprovalGuarded(buildApprovalsPort(this.portsSource), id, input);
  }
  executeApproval(approval: WorldApprovalRecord): Promise<WorldApprovalEffect> {
    return executeApproval(buildApprovalsPort(this.portsSource), approval);
  }
  listQuestions(filter?: { scopeKey?: string; status?: WorldQuestionStatus }): WorldQuestionRecord[] {
    return listQuestions(this.deps.worldState, filter);
  }
  askUser(args: WorldAskUserArgs): Promise<WorldAskUserResult> {
    return askUser(buildQuestionsPort(this.portsSource), args);
  }
  answerQuestion(questionId: string, args: WorldAnswerQuestionArgs): Promise<WorldAnswerQuestionResult> {
    return answerQuestion(buildQuestionsPort(this.portsSource), questionId, args);
  }

  // ---- Isolated Git Worktree Workers ----

  listWorkerRuns(filter?: { scopeKey?: string; status?: string }): WorldWorkerRunView[] {
    return listWorkerRuns(this.deps.worldState, filter);
  }
  getWorkerRun(sessionId: string): WorldWorkerRunView | null {
    return getWorkerRun(this.deps.worldState, sessionId);
  }
  handoverScope(args: WorldHandoverScopeArgs): Promise<WorldHandoverScopeResult> {
    return handoverScope(buildWorkersHost(this.portsSource), args);
  }
  getSilentTurnNudge(sessionId?: string): string | null { return getSilentTurnNudge(this.activeTurnsBySession, this.now, sessionId); }
  markTurnUserVisibleReply(sessionId?: string, scopeKey?: string, opts?: { replied?: boolean }): void { markTurnUserVisibleReply(this.activeTurnsBySession, this.now, sessionId, scopeKey, opts); }

  // ---- Auth Vault, One-Time Tokens, First-Owner Claim & Diagnostics ----

  createOneTimeAuthSubmit(platform: WorldPlatform, opts?: { serverUrl?: string }): WorldOneTimeAuthSubmit {
    return this.oneTimeAuthManager.create(platform, {
      ...(opts?.serverUrl ? { serverUrl: opts.serverUrl } : {}),
      ...(this.observedServerOrigin ? { observedServerOrigin: this.observedServerOrigin } : {}),
    });
  }
  peekOneTimeAuthToken(code: string) {
    return this.oneTimeAuthManager.peek(code);
  }
  consumeOneTimeAuthToken(code: string) {
    return this.oneTimeAuthManager.consume(code);
  }
  getAuthStatus(): WorldAuthStatusResponse {
    return getAuthStatus(buildAuthVaultHost(this.portsSource));
  }
  startAuthFlow(platform: WorldPlatform, opts?: { serverUrl?: string }): WorldStartAuthFlowResult {
    return startAuthFlow(buildAuthVaultHost(this.portsSource), platform, opts);
  }
  listPendingOwnerClaims(): WorldPendingOwnerClaim[] {
    return listPendingOwnerClaims(buildAuthVaultHost(this.portsSource));
  }
  claimFirstOwner(input: WorldClaimFirstOwnerInput): Promise<WorldClaimFirstOwnerResult> {
    return claimFirstOwner(buildAuthVaultHost(this.portsSource), input);
  }
  saveBotCredentials(platform: WorldPlatform, botId: string, credentials: WorldTransportCredentials): void {
    this.transportSupervisor.setCredentials(platform, botId, credentials);
    if (this.transportSupervisor.hasCredentials(platform, botId)) this.markBotCredentialsSaved(platform, botId, true);
  }
  markBotCredentialsSaved(platform: WorldPlatform, botId: string, hasCredentials: boolean): void {
    const key = `${platform}:${botId}`;
    if (hasCredentials) this.botCredentialPresence.set(key, true);
    else this.botCredentialPresence.delete(key);
  }
  hasBotCredentials(platform: WorldPlatform, botId: string): boolean {
    return this.botCredentialPresence.get(`${platform}:${botId}`) === true || this.transportSupervisor.hasCredentials(platform, botId);
  }
  getTransportStatus(platform: WorldPlatform, botId: string): WorldTransportStatusInfo {
    return this.transportSupervisor.getStatus(platform, botId);
  }
  listTransportStatuses(): WorldTransportStatusInfo[] {
    return this.transportSupervisor.listStatuses();
  }
  shouldRetainScopeMedia(scopeKey: string): boolean {
    return (
      this.deps.messagingHistory.getPolicy(scopeKey).retain ||
      this.deps.worldState.listBindings().some((b) => b.enabled && b.scopeKey === scopeKey && b.retainHistory)
    );
  }
  getDiagnosticsByBot(): Record<string, WorldDiagnosticResult> {
    const out: Record<string, WorldDiagnosticResult> = {};
    for (const [k, v] of this.botDiagnostics.entries()) out[k] = { ...v, steps: v.steps.map((s) => ({ ...s })) };
    return out;
  }
  testAccountConnection(req: WorldAccountTestRequest): WorldDiagnosticResult {
    return testAccountConnection(buildAuthVaultHost(this.portsSource), req);
  }
  testAccountConnectionLive(req: WorldAccountTestRequest): Promise<WorldDiagnosticResult> {
    return testLiveConnection(buildAuthVaultHost(this.portsSource), req);
  }

  // ---- Active Pull, Active Push, Scope Actions, Binding Mgmt & IM Controls ----

  getScopeHistory(scopeKey: string, opts: { limit?: number; sinceMs?: number; sinceSeq?: number; beforeSeq?: number } = {}): Promise<WorldScopeMessagesResponse> {
    return getScopeHistory(buildProactiveOpsPort(this.portsSource), scopeKey, opts);
  }
  sendProactiveMessage(args: WorldProactiveSendArgs): Promise<WorldProactiveSendResult> {
    return sendProactiveMessage(buildProactiveOpsPort(this.portsSource), args);
  }
  splitScopeToIndependentSession(scopeKey: string): Promise<WorldSplitIndependentResult> {
    return splitScopeToIndependentSession(buildProactiveOpsPort(this.portsSource), scopeKey);
  }
  manageScopeBinding(args: WorldManageBindingArgs): WorldManageBindingResult {
    return manageScopeBinding(buildProactiveOpsPort(this.portsSource), args);
  }
  deleteDiscoveredScope(scopeKey: string): boolean {
    const trimmed = scopeKey.trim();
    if (!trimmed) return false;
    const deleted = this.deps.worldState.deleteDiscoveredScope(trimmed);
    if (deleted) {
      this.recordActivity({
        kind: "action",
        status: "ok",
        scopeKey: trimmed,
        summary: `已清理未绑定待发现空间「${trimmed}」`,
      });
    }
    return deleted;
  }
  callScopeAction(args: WorldScopeActionArgs): Promise<WorldScopeActionResult> {
    return callScopeAction(buildProactiveOpsPort(this.portsSource), args);
  }
  abortScopeTurn(scopeKey: string, opts?: { sessionId?: string; actor?: string; reason?: string }): Promise<WorldStopTurnResult> {
    return abortScopeTurnWithExtensions(() => abortScopeTurn(buildTurnDispatcherPort(this.portsSource), scopeKey, opts), scopeKey);
  }
  relaySession(args: { fromScopeKey: string; toScopeKey: string; force?: boolean; actor?: string }): Promise<WorldRelaySessionResult> {
    return relaySession(buildImCommandsPort(this.portsSource), args);
  }
  listActiveSessionsSummary(filter?: { accountName?: string; platform?: WorldPlatform; botId?: string }): WorldActiveSessionsSummary {
    return listActiveSessionsSummary(buildTurnDispatcherPort(this.portsSource), filter);
  }

  // ---- Quadrant 3: Passive Inbound Pipeline ----

  async ingestFrame(req: WorldIngestRequest): Promise<WorldIngestResult> {
    return runInboundIngest(buildLifecycleHost(this.portsSource), req);
  }

  // ---- Dedupe, Session Rotation & Delivery Helpers ----

  private isDuplicateEvent(scopeKey: string, eventId: string): boolean {
    const key = `${scopeKey}::${eventId}`;
    if (this.dedupeKeys.has(key)) return true;
    try {
      const recent = this.deps.messagingHistory.query(scopeKey, { limit: 100 });
      if (recent.messages.some((m) => m.eventId === eventId)) {
        this.rememberEvent(scopeKey, eventId);
        return true;
      }
    } catch {
      // ignore read errors
    }
    return false;
  }

  private rememberEvent(scopeKey: string, eventId: string): void {
    this.dedupeKeys.add(`${scopeKey}::${eventId}`);
    while (this.dedupeKeys.size > MAX_DEDUPE_ENTRIES) {
      const oldest = this.dedupeKeys.values().next();
      if (oldest.done) break;
      this.dedupeKeys.delete(oldest.value);
    }
  }

  private rememberDispatchedEventSession(key: string): void {
    this.dispatchedEventSessions.add(key);
    while (this.dispatchedEventSessions.size > MAX_DEDUPE_ENTRIES) {
      const oldest = this.dispatchedEventSessions.values().next();
      if (oldest.done) break;
      this.dispatchedEventSessions.delete(oldest.value);
    }
  }

  private createRotatedSession(binding: WorldBindingRecord, title: string, explicitBaseSessionId?: string): Promise<WorldSessionRecord> {
    return createRotatedSession(buildAutoSessionPort(this.portsSource), binding, title, explicitBaseSessionId);
  }
  private computeAccountFingerprint(binding: Pick<WorldBindingRecord, "platform" | "botId">): string {
    return computeAccountFingerprint(this.deps.worldState, this.mounted, binding);
  }
  private createDeliveryRecord(binding: WorldBindingRecord, eventId: string, req: WorldIngestRequest): WorldDeliveryRecord {
    const m = req.metadata;
    const offlineAgeMs = typeof m?.offlineAgeMs === "number" && Number.isFinite(m.offlineAgeMs) ? m.offlineAgeMs : undefined;
    const maxAgeMs = typeof m?.maxPassiveReplyAgeMs === "number" && Number.isFinite(m.maxPassiveReplyAgeMs) ? m.maxPassiveReplyAgeMs : undefined;
    return createInboundDeliveryRecord({
      deliveries: this.deliveries,
      now: this.now,
      binding,
      eventId,
      accountFingerprint: this.computeAccountFingerprint(binding),
      ...(req.replyTtlMs !== undefined ? { replyTtlMs: req.replyTtlMs } : {}),
      ...(m?.isOfflineCatchUp === true ? { isOfflineCatchUp: true } : {}),
      ...(offlineAgeMs !== undefined ? { offlineAgeMs } : {}),
      ...(maxAgeMs !== undefined ? { maxPassiveReplyAgeMs: maxAgeMs } : {}),
    });
  }
  private resolveAccountNameForBot(platform: WorldPlatform, botId: string): string {
    return this.deps.worldState.listAccounts().find((a) => a.platform === platform && a.botId === botId)?.name ?? `${platform}:${botId}`;
  }
  private getInitialWatermarksForBot(platform: WorldPlatform, botId: string): WorldTransportWatermarkRecord[] {
    return this.deps.worldState.listTransportWatermarks({ accountName: this.resolveAccountNameForBot(platform, botId), platform });
  }
  private recordBotWatermarkUpdate(platform: WorldPlatform, botId: string, update: WorldTransportWatermarkUpdate): void {
    this.watermarkTracker.enqueue({ accountName: this.resolveAccountNameForBot(platform, botId), platform, ...update });
  }
  private flushTransportSnapshot(platform: WorldPlatform, botId: string, transport: WorldPlatformTransport, immediate = true): void {
    this.watermarkTracker.recordSnapshots(this.resolveAccountNameForBot(platform, botId), platform, transport.getWatermarkSnapshot?.(), immediate);
  }
  private buildOfflineCatchUpPort(): OfflineCatchUpPort {
    return {
      worldState: this.deps.worldState,
      messagingHistory: this.deps.messagingHistory,
      watermarkTracker: this.watermarkTracker,
      now: this.now,
      log: this.log,
      recordActivity: (input) => this.recordActivity(input),
      rememberEvent: (sk, eid) => this.rememberEvent(sk, eid),
      ingestFrame: (req) => this.ingestFrame(req),
      sendProactiveMessage: (args) => this.sendProactiveMessage(args),
    };
  }
  private notifyCircuitBreakerTripped(event: FilterCircuitBreakerTripEvent): Promise<void> {
    const depsListener = (this.deps as { onCircuitBreakerTripped?: (e: FilterCircuitBreakerTripEvent) => void | Promise<void> }).onCircuitBreakerTripped;
    return dispatchCircuitBreakerAlert({
      event,
      listeners: [this.circuitBreakerListener, depsListener],
      worldState: this.deps.worldState,
      hasBotControllers: (p, b) => this.listBotControllers(p, b).length > 0,
      sendProactive: (scopeKey, text) => this.sendProactiveMessage({ scopeKey, text }),
    });
  }
  private transitionDelivery(record: WorldDeliveryRecord, state: WorldDeliveryState, reason: string, extra?: { receiptId?: string; chatLabel?: string }): void {
    transitionDeliveryRecord({ record, state, reason, now: this.now, recordActivity: this.portsSource.recordActivity, ...(extra ? { extra } : {}) });
  }
  private recordActivity(input: ActivityRecordInput, knownSecrets: readonly string[] = []): WorldActivityEntry {
    const entry: WorldActivityEntry = {
      id: `act_${this.now().toString(36)}_${randomUUID().slice(0, 6)}`,
      kind: input.kind,
      status: input.status,
      ...(input.platform ? { platform: input.platform } : {}),
      ...(input.scopeKey ? { scopeKey: input.scopeKey } : {}),
      ...(input.chatLabel ? { chatLabel: redactDiagnosticSecrets(input.chatLabel, knownSecrets) } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      summary: redactDiagnosticSecrets(input.summary, knownSecrets),
      ...(input.detail ? { detail: redactDiagnosticSecrets(input.detail, knownSecrets) } : {}),
      at: input.at ?? new Date(this.now()).toISOString(),
    };
    this.activityLog.unshift(entry);
    if (this.activityLog.length > MAX_ACTIVITY_ENTRIES) this.activityLog.length = MAX_ACTIVITY_ENTRIES;
    return entry;
  }
  private deliverOutbound(args: DeliverOutboundArgs): Promise<WorldOutboxReceipt> {
    return deliverOutbound(buildDeliveryPort(this.portsSource), args);
  }
  invalidateTransportAuthCache(platform: WorldPlatform, botId: string): boolean { return this.transportSupervisor.invalidateAuthCache(platform, botId); }
  resolveAvatar(req: WorldAvatarRequest, opts?: { refresh?: boolean }) { return this.transportSupervisor.resolveAvatar(req, opts); }
}
