/**
 * Shared TypeScript contracts for World Agent Tools and the host tool guard.
 *
 * Strict DAG rule: leaf type module — MUST NOT import any sibling `./tool-*.js` module.
 */
import type {
  MessagingHistory,
  PatchWorldGlobalSettingsInput,
  WorldGlobalSettings,
  WorldState,
} from "../storage/index.js";
import type { BuildScopeCapabilityMatrixInput } from "../capabilities/index.js";
import type {
  WorldFilterDirSyncResult,
  WorldFilterRollbackResult,
} from "../engine/filter-revisions.js";
import type { WorldExtensionManager } from "../engine/extension-manager.js";
import type { WorldRequestExtensionWriteApprovalInput } from "../engine/extension-pipeline.js";
import type {
  WorldAccountRecord,
  WorldApprovalRecord,
  WorldAuthAccountSummary,
  WorldAuthChallenge,
  WorldBackMode,
  WorldBindingRecord,
  WorldDeliveryRecord,
  WorldEmitMode,
  WorldExplainRequest,
  WorldExplainResponse,
  WorldExtensionRecord,
  WorldFilterRevisionRecord,
  WorldFilterTestResult,
  WorldHookFilterDirection,
  WorldHookFilterOnError,
  WorldHookFilterRule,
  WorldInboundFilterKind,
  WorldInboundFilterRule,
  WorldMemberToolPolicy,
  WorldOfflineCatchUpMode,
  WorldOnMode,
  WorldOneTimeAuthSubmit,
  WorldOutboxReceipt,
  WorldPendingOwnerClaim,
  WorldPlatform,
  WorldPlatformSetupGuide,
  WorldQuestionOption,
  WorldQuestionRecord,
  WorldQuestionStatus,
  WorldRegisteredCommandInfo,
  WorldRelaySessionResult,
  WorldRuntimeStatus,
  WorldScopeCapabilityItem,
  WorldScopeMessagesResponse,
  WorldSessionTriggerOrigin,
  WorldStopTurnResult,
  WorldTransportWatermarkRecord,
  WorldTrustedControllerRecord,
  WorldWorkerRunRecord,
} from "../shared/vocabulary.js";

export interface WorldProactiveSendResult {
  ok: boolean;
  code?: string;
  reason: string;
  receipt?: WorldOutboxReceipt;
  delivery?: WorldDeliveryRecord;
}

export interface WorldAgentManageBindingArgs {
  operation: "upsert" | "update" | "pause" | "resume" | "remove";
  scopeKey?: string;
  bindingName?: string;
  on?: WorldOnMode;
  observe?: boolean;
  back?: WorldBackMode;
  emit?: WorldEmitMode;
  split?: boolean;
  markdown?: boolean;
  retainHistory?: boolean;
  allowProactiveTool?: boolean;
  syncDesktopOutput?: boolean;
  inboundFilter?: string | null;
  outboundFilter?: string | null;
  offlineCatchUp?: WorldOfflineCatchUpMode | null;
  sessionId?: string;
  chatLabel?: string;
  topicLabel?: string;
  requestedBy?: string;
}

export interface WorldAgentManageBindingResult {
  ok: boolean;
  operation: WorldAgentManageBindingArgs["operation"];
  requiresApproval?: boolean;
  approval?: WorldApprovalRecord;
  binding?: WorldBindingRecord | null;
  summary?: string;
  code?: string;
  reason?: string;
}

export interface WorldAgentScopeActionArgs {
  scopeKey: string;
  action: string;
  args?: Record<string, unknown>;
  eventId?: string;
}

export interface WorldAgentScopeActionResult {
  ok: boolean;
  status: "allowed" | "locked" | "unsupported";
  action: string;
  scopeKey: string;
  viaTransport?: boolean;
  result?: Record<string, unknown>;
  reason: string;
  unlockHint?: string;
  errorCode?: string;
}

export interface WorldAgentHandoverScopeArgs {
  action: "handover" | "release" | "background";
  release?: boolean;
  scopeKey: string;
  sessionId?: string;
  parentSessionId?: string;
  title?: string;
  prompt?: string;
  repoPath?: string;
  branch?: string;
  notifyScopeKey?: string;
  replyToMessageId?: string;
  cleanupWorktree?: boolean;
  forceNew?: boolean;
  on?: WorldOnMode;
  back?: WorldBackMode;
  retainHistory?: boolean;
  requestedBy?: string;
}

export interface WorldAgentHandoverScopeResult {
  ok: boolean;
  action?: "handover" | "release" | "background";
  scopeKey?: string;
  binding?: WorldBindingRecord | null;
  workerRun?: WorldWorkerRunRecord | null;
  isPassThrough?: boolean;
  reusedExisting?: boolean;
  activeWorkerCount?: number;
  maxConcurrentWorkers?: number;
  activeWorkers?: WorldWorkerRunRecord[];
  removedBindingName?: string;
  fallbackSessionId?: string;
  summary?: string;
  code?: "worker_already_running" | "worker_concurrency_limit" | (string & {});
  reason?: string;
  [key: string]: unknown;
}

export interface WorldAgentAuthStatusResult {
  accounts: WorldAuthAccountSummary[];
  pendingOwnerClaims?: WorldPendingOwnerClaim[];
  supportedPlatforms?: WorldPlatform[];
  securityNotice?: string;
  [key: string]: unknown;
}

export interface WorldAgentClaimOwnerArgs {
  platform: WorldPlatform;
  botId: string;
  senderId: string;
  label?: string;
  bindPrivateChat?: boolean;
}

export interface WorldAgentClaimOwnerResult {
  ok?: boolean;
  accountName?: string;
  controller?: WorldTrustedControllerRecord;
  controllers?: WorldTrustedControllerRecord[];
  binding?: WorldBindingRecord | null;
  summary?: string;
  code?: string;
  reason?: string;
  [key: string]: unknown;
}

export interface WorldAskUserControllerResult {
  question: WorldQuestionRecord;
  delivery: {
    delivered: boolean;
    renderMode: "buttons" | "text";
    messageId?: string;
    reason?: string;
  };
}

export interface WorldControllerRound18Methods {
  abortScopeTurn?(
    scopeKey: string,
    opts?: { sessionId?: string; actor?: string; reason?: string },
  ): Promise<WorldStopTurnResult> | WorldStopTurnResult;
  relaySession?(args: {
    fromScopeKey: string;
    toScopeKey: string;
    force?: boolean;
    actor?: string;
  }): Promise<WorldRelaySessionResult> | WorldRelaySessionResult;
  askUser?(args: {
    scopeKey: string;
    sessionId?: string;
    question: string;
    options: WorldQuestionOption[];
    allowedSenderIds?: string[];
    timeoutSec?: number;
  }): Promise<WorldAskUserControllerResult> | WorldAskUserControllerResult;
  listQuestions?(filter?: {
    scopeKey?: string;
    status?: WorldQuestionStatus;
  }): WorldQuestionRecord[] | Promise<WorldQuestionRecord[]>;
  listActiveSessionsSummary?(filter?: { accountName?: string }): {
    sessions: Array<{
      scopeKey: string;
      platform: WorldPlatform;
      botId: string;
      chatLabel: string;
      sessionId: string;
      on: WorldOnMode;
      back: WorldBackMode;
      isPassThrough?: boolean;
      activeTurn?: boolean;
      workerStatus?: string;
      workerBranch?: string;
      prUrl?: string;
    }>;
    activeWorkerCount: number;
    maxConcurrentWorkers: number;
    queuedDispatchCount: number;
  };
}

export interface WorldAgentToolsController extends WorldControllerRound18Methods {
  status(): WorldRuntimeStatus;
  explainEvent(req: WorldExplainRequest): WorldExplainResponse;
  buildScopeCapabilityMatrix(
    input: BuildScopeCapabilityMatrixInput,
  ): WorldScopeCapabilityItem[];
  getSetupGuides(): Partial<Record<WorldPlatform, WorldPlatformSetupGuide>>;
  requestCrossGroupShare(
    sourceScopeKey: string,
    opts?: { targetScopeKey?: string; requestedBy?: string },
  ): { approval: WorldApprovalRecord };
  requestGroupReopenApproval(
    scopeKey: string,
    opts?: { reason?: string; requestedBy?: string },
  ): { approval: WorldApprovalRecord };
  requestFileSendApproval(
    scopeKey: string,
    opts?: { summary?: string; reason?: string; requestedBy?: string },
  ): { approval: WorldApprovalRecord };
  requestGitHubPrMerge?(
    scopeKey: string,
    opts?: {
      mergeMethod?: "merge" | "squash" | "rebase";
      commitTitle?: string;
      commitMessage?: string;
      sha?: string;
      reason?: string;
      requestedBy?: string;
    },
  ): { approval: WorldApprovalRecord };
  sendProactiveMessage(args: {
    scopeKey: string;
    text: string;
    sessionId?: string;
    markdown?: boolean;
    replyToMessageId?: string;
    attachments?: Array<{
      kind: "image" | "file" | "voice";
      filePath: string;
      fileName?: string;
      mimeType?: string;
    }>;
  }): Promise<WorldProactiveSendResult>;
  getScopeHistory?(
    scopeKey: string,
    opts?: { limit?: number; sinceMs?: number; sinceSeq?: number; beforeSeq?: number },
  ): Promise<WorldScopeMessagesResponse>;
  readScopeHistory?(
    scopeKey: string,
    opts?: { limit?: number; sinceMs?: number; sinceSeq?: number; beforeSeq?: number },
  ): Promise<WorldScopeMessagesResponse>;
  getScopePlatformPermissions?(scopeKey: string): {
    observeAll?: boolean;
    proactiveSend?: boolean;
    receiveScope?: string;
    adminPermissions?: Record<string, boolean>;
  } | undefined;
  getActiveTriggerOrigin?(sessionId?: string): WorldSessionTriggerOrigin;
  getMemberToolPolicy?(platform?: WorldPlatform, botId?: string): WorldMemberToolPolicy;
  recordToolGuardBlock?(input: {
    platform?: WorldPlatform;
    scopeKey?: string;
    chatLabel?: string;
    sessionId?: string;
    toolName: string;
    policy: WorldMemberToolPolicy;
    senderLabel?: string;
    senderId?: string;
  }): void;
  manageScopeBinding(args: WorldAgentManageBindingArgs): WorldAgentManageBindingResult;
  callScopeAction(args: WorldAgentScopeActionArgs): Promise<WorldAgentScopeActionResult>;
  handoverScope?(
    args: WorldAgentHandoverScopeArgs,
  ): WorldAgentHandoverScopeResult | Promise<WorldAgentHandoverScopeResult>;
  getAuthStatus?():
    | WorldAuthAccountSummary[]
    | WorldAgentAuthStatusResult
    | Promise<WorldAuthAccountSummary[] | WorldAgentAuthStatusResult>;
  startAuthFlow?(platform: WorldPlatform): WorldAuthChallenge | Promise<WorldAuthChallenge>;
  createOneTimeAuthSubmit?(
    platform: WorldPlatform,
    opts?: { serverUrl?: string },
  ): WorldOneTimeAuthSubmit | Promise<WorldOneTimeAuthSubmit>;
  listPendingOwnerClaims?(): WorldPendingOwnerClaim[] | Promise<WorldPendingOwnerClaim[]>;
  claimFirstOwner?(
    args: WorldAgentClaimOwnerArgs,
  ): WorldAgentClaimOwnerResult | Promise<WorldAgentClaimOwnerResult>;
  listPersistedFilters?(filter?: {
    direction?: WorldHookFilterDirection;
    scopeKey?: string;
    bindingName?: string;
  }): WorldHookFilterRule[] | Promise<WorldHookFilterRule[]>;
  listPersistedInboundFilters?(): WorldInboundFilterRule[] | Promise<WorldInboundFilterRule[]>;
  upsertPersistedFilter?(input: {
    name: string;
    scopeKey: string;
    direction?: WorldHookFilterDirection;
    bindingName?: string;
    kind: WorldInboundFilterKind;
    config?: Record<string, unknown>;
    onError?: WorldHookFilterOnError;
    enabled?: boolean;
  }): WorldHookFilterRule | Promise<WorldHookFilterRule>;
  upsertPersistedInboundFilter?(input: {
    name: string;
    scopeKey: string;
    direction?: WorldHookFilterDirection;
    bindingName?: string;
    kind: WorldInboundFilterKind;
    config?: Record<string, unknown>;
    onError?: WorldHookFilterOnError;
    enabled?: boolean;
  }): WorldInboundFilterRule | Promise<WorldInboundFilterRule>;
  deletePersistedFilter?(name: string): boolean | Promise<boolean>;
  deletePersistedInboundFilter?(name: string): boolean | Promise<boolean>;
  testFilterRule?(
    ruleName: string,
    input?: { eventId?: string; scopeKey?: string; sample?: Record<string, unknown> },
  ): WorldFilterTestResult | Promise<WorldFilterTestResult>;
  listFilterRevisions?(
    ruleName: string,
    limit?: number,
  ): WorldFilterRevisionRecord[] | Promise<WorldFilterRevisionRecord[]>;
  rollbackFilterRevision?(
    ruleName: string,
    revision: number,
  ): WorldFilterRollbackResult | Promise<WorldFilterRollbackResult>;
  syncFilterRulesFromDir?(
    dirPath: string,
    opts?: { scopeKey?: string; direction?: WorldHookFilterDirection; enabled?: boolean },
  ): WorldFilterDirSyncResult | Promise<WorldFilterDirSyncResult>;
  listTransportWatermarks?(filter?: {
    accountName?: string;
    platform?: WorldPlatform;
  }): WorldTransportWatermarkRecord[] | Promise<WorldTransportWatermarkRecord[]>;
  getGlobalSettings?(): WorldGlobalSettings;
  patchGlobalSettings?(patch: PatchWorldGlobalSettingsInput): WorldGlobalSettings;
  getSilentTurnNudge?(sessionId?: string): string | null;
  markTurnUserVisibleReply?(sessionId?: string, scopeKey?: string, opts?: { replied?: boolean }): void;
  setAccountOfflineCatchUp?(
    accountName: string,
    mode: WorldOfflineCatchUpMode,
  ): { account: WorldAccountRecord; offlineCatchUp: WorldOfflineCatchUpMode };
  listWorkerRuns?(filter?: {
    scopeKey?: string;
    status?: string;
  }): WorldWorkerRunRecord[] | Promise<WorldWorkerRunRecord[]>;
  getWorkerRun?(
    sessionId: string,
  ): WorldWorkerRunRecord | null | Promise<WorldWorkerRunRecord | null>;
  getExtensionManager?(): WorldExtensionManager;
  listExtensions?(filter?: { enabled?: boolean; scopeKey?: string }): WorldExtensionRecord[];
  listRegisteredCommands?(scopeKey?: string): WorldRegisteredCommandInfo[];
  requestExtensionWriteApproval?(
    input: WorldRequestExtensionWriteApprovalInput,
  ): { approval: WorldApprovalRecord };
  resolveApprovalGuarded?(
    id: string,
    input: {
      decision: "approved" | "rejected";
      resolvedBy: string;
      note?: string;
      viewVersion?: number;
    },
  ): Promise<{
    status: "accepted" | "duplicate" | "stale_view" | "already_resolved" | "not_found";
    approval?: WorldApprovalRecord;
    effect?: { applied: boolean; kind: string; summary: string };
    reason?: string;
  }>;
}

export interface WorldAgentToolsDeps {
  worldState: WorldState;
  messagingHistory: MessagingHistory;
  controller: WorldAgentToolsController;
}
