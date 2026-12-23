/**
 * Runtime status, platform manifest, capability matrix, compatibility explain,
 * diagnostics, delivery tracking, and management overview vocabulary.
 */

import type {
  WorldAccountRecord,
  WorldBackMode,
  WorldChatKind,
  WorldCursorRecord,
  WorldDiscoveredScope,
  WorldEmitMode,
  WorldGroupJoinPolicy,
  WorldHistoryAttachment,
  WorldInboundFilterRule,
  WorldMessagePart,
  WorldOfflineCatchUpMode,
  WorldOnMode,
  WorldPlatform,
  WorldScopeCapabilities,
  WorldScopePlatformPermissions,
  WorldSessionGranularity,
  WorldTurnProgressMode,
} from "./vocabulary-core.js";
import type {
  WorldApprovalRecord,
  WorldMemberToolPolicy,
  WorldPendingOwnerClaim,
  WorldQuestionRecord,
  WorldRecentSpeakerRecord,
  WorldTrustedControllerRecord,
  WorldWorkerRunRecord,
} from "./vocabulary-governance.js";
import type {
  WorldEventKind,
  WorldEventSubType,
  WorldExtensionRecord,
  WorldExtensionRestrictedIsolationInfo,
  WorldRegisteredCommandInfo,
} from "./vocabulary-extensions.js";

export interface WorldPlatformManifestResource {
  kind: string;
  maxDepth: number;
  segmentKinds?: string[];
}

export interface WorldPlatformManifestEvent {
  type: string;
  versions: number[];
  optionalFields?: string[];
  matchFilters?: string[];
}

export interface WorldSetupGuideField {
  key: string;
  label: string;
  placeholder: string;
  hint: string;
  required: boolean;
  secret?: boolean;
}

export interface WorldSetupGuideChecklistItem {
  id: string;
  title: string;
  detail: string;
}

export interface WorldSetupGuideTroubleshootItem {
  symptom: string;
  cause: string;
  fix: string;
}

export interface WorldCapabilityCatalogItem {
  key: string;
  label: string;
  category: "core" | "optional" | "platform";
  description: string;
  unlockSteps?: string;
}

export interface WorldPromptExample {
  id: string;
  title: string;
  subtitle: string;
  prompt: string;
  category: "history" | "reopen" | "share" | "capabilities" | "send" | "binding" | "action";
}

export interface WorldScopeCapabilityItem {
  key: string;
  label: string;
  category: "core" | "optional" | "platform";
  status: "allowed" | "locked" | "unsupported";
  statusLabel: string;
  reason: string;
  unlockHint?: string;
  ttlMs?: number;
}

export interface WorldScopeIsolationPeer {
  scopeKey: string;
  chatLabel: string;
  topicLabel?: string;
  platformLabel: string;
}

export interface WorldScopeIsolationInfo {
  mode: "unbound" | "independent" | "shared";
  label: string;
  summary: string;
  sharedWith: WorldScopeIsolationPeer[];
}

export type WorldActivityKind =
  | "inbound"
  | "outbound"
  | "discovered"
  | "approval"
  | "skipped"
  | "delivery"
  | "isolation"
  | "transport"
  | "action"
  | "extension";

export type WorldTransportMode = "live" | "demo" | "disabled";

export type WorldTransportState =
  | "connected"
  | "connecting"
  | "reconnecting"
  | "disconnected"
  | "demo"
  | "error";

export interface WorldTransportStatusInfo {
  platform: WorldPlatform;
  botId: string;
  mode: WorldTransportMode;
  state: WorldTransportState;
  stateLabel: string;
  reconnectAttempts: number;
  lastConnectedAt?: string;
  lastError?: string;
  identityLabel?: string;
  apiBaseUrl?: string;
  gatewayUrl?: string;
}

export interface WorldActivityEntry {
  id: string;
  kind: WorldActivityKind;
  status: "ok" | "info" | "warning" | "error";
  platform?: WorldPlatform;
  scopeKey?: string;
  chatLabel?: string;
  sessionId?: string;
  summary: string;
  detail?: string;
  at: string;
}

export interface WorldPlatformSetupGuide {
  displayName: string;
  tagline: string;
  helpUrl?: string;
  helpLabel?: string;
  supportsQrScan?: boolean;
  quickstartSteps: string[];
  fields: WorldSetupGuideField[];
  checklist: WorldSetupGuideChecklistItem[];
  troubleshooting: WorldSetupGuideTroubleshootItem[];
  friendlyHint: string;
  capabilitiesSummary: string[];
  capabilityCatalog?: WorldCapabilityCatalogItem[];
  promptExamples?: WorldPromptExample[];
}

export type WorldDiagnosticStage =
  | "credential.verify"
  | "permission.check"
  | "connection.start"
  | "message.receive"
  | "message.send";

export interface WorldDiagnosticStep {
  stage: WorldDiagnosticStage;
  stageLabel: string;
  status: "passed" | "warning" | "failed" | "skipped";
  detail: string;
  fixHint?: string;
}

export interface WorldDiagnosticResult {
  ok: boolean;
  platform: WorldPlatform;
  botId: string;
  status: "healthy" | "warning" | "error";
  statusLabel: string;
  stage: WorldDiagnosticStage;
  stageLabel: string;
  title: string;
  summary: string;
  fixHint?: string;
  checkedAt: string;
  referenceId: string;
  steps: WorldDiagnosticStep[];
  copyText: string;
  /** Whether credential/network checks ran against a live protocol endpoint or local offline check. */
  probeMode?: "live" | "local";
  /** Sanitized bot identity discovered during live probe (never contains secrets). */
  identityLabel?: string;
}

export interface WorldPlatformManifest {
  platform: string;
  adapter: string;
  readOnly: boolean;
  supportedResources: WorldPlatformManifestResource[];
  supportedEvents: WorldPlatformManifestEvent[];
  requiredActions: string[];
  optionalActions: string[];
  platformSpecificActions: string[];
  dynamicConditions?: Record<string, string>;
  setupGuide?: WorldPlatformSetupGuide;
}

export interface WorldConsumerAcceptRule {
  kind: string;
  segments?: string[] | null;
  eventType: string;
  versions: number[];
  fields?: string[];
  requiredFields?: string[];
}

export interface WorldConsumerManifest {
  consumer: string;
  accepts: WorldConsumerAcceptRule[];
  supportsInteractions?: boolean;
  supportsParts?: boolean;
}

export type WorldCompatibilityStatus = "compatible" | "degraded" | "incompatible";

export interface WorldCompatibilityResult {
  status: WorldCompatibilityStatus;
  code: string;
  reason: string;
  warnings: string[];
  missingFields?: string[];
}

export type WorldExplainPreset =
  | "plain_group"
  | "mention_group"
  | "rich_parts"
  | "channel_button"
  | "topic_button"
  | "board_event";

export interface WorldExplainRequest {
  preset?: WorldExplainPreset;
  scopeKey?: string;
  platform?: WorldPlatform | "board";
  chatKind?: string;
  topicLabel?: string;
  text?: string;
  mentioned?: boolean;
  eventType?: "message.created" | "interaction.created";
  eventKind?: WorldEventKind;
  eventSubType?: WorldEventSubType;
  eventVersion?: number;
  parts?: WorldMessagePart[];
  interactionId?: string;
  action?: string;
  senderId?: string;
  consumer?: string;
}

export interface WorldExplainMatch {
  bindingName: string;
  sessionId?: string;
  decision: "matched" | "skipped" | "incompatible";
  code: string;
  reason: string;
  compatibility?: WorldCompatibilityResult;
}

export interface WorldExplainAction {
  name: string;
  available: boolean;
  reason: string;
  ttlMs?: number;
}

export interface WorldExplainPipelineStep {
  key: string;
  title: string;
  state: "done" | "stopped" | "failed" | "pending";
  fact: string;
  detail?: string;
  filterName?: string;
  extensionName?: string;
}

export interface WorldFilterSourceRecord {
  name: string;
  scriptPath: string;
  content: string;
  sha256: string;
  currentRevision: number;
  updatedAt: string;
}

export interface WorldExplainResponse {
  sideEffects: false;
  eventSummary: {
    type: string;
    version: number;
    kind: string;
    mentioned: boolean;
    hasParts: boolean;
    partsCount?: number;
    interactionId?: string;
    platform: string;
    scopeKey?: string;
    textPreview?: string;
  };
  matches: WorldExplainMatch[];
  actions: WorldExplainAction[];
  pipelineSteps?: WorldExplainPipelineStep[];
}

export type WorldDeliveryState =
  | "waiting"
  | "running_deferred"
  | "delivered"
  | "reply_expired"
  | "blocked_target_changed"
  | "uncertain";

export interface WorldDeliveryRecord {
  id: string;
  scopeKey: string;
  bindingName: string;
  sessionId: string;
  platform: WorldPlatform;
  botId: string;
  accountFingerprint: string;
  chatLabel: string;
  eventId?: string;
  state: WorldDeliveryState;
  stateLabel: string;
  reason: string;
  replyExpiresAtMs?: number;
  receiptId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface WorldAuthAccountSummary {
  name: string;
  platform: WorldPlatform;
  platformLabel: string;
  botId: string;
  botLabel: string;
  enabled: boolean;
  hasCredentials: boolean;
  connected: boolean;
  transportState: WorldTransportState;
  identityLabel?: string;
  controllerCount: number;
  sessionGranularity: WorldSessionGranularity;
}

export interface WorldBotInfo {
  botId: string;
  accountName?: string;
  platform: WorldPlatform;
  platformLabel: string;
  label: string;
  state: "connected" | "configured" | "disconnected" | "attention";
  statusLabel: string;
  hint: string;
  autoSession: boolean;
  /** Session granularity: per_channel (isolated per group/topic) or per_account (shared account session with origin-tracked reply). */
  sessionGranularity?: WorldSessionGranularity;
  /** Persisted shared session ID when sessionGranularity === "per_account". */
  accountSessionId?: string;
  /** Policy when bot receives a first message from an unbound group (`discover_only` vs `auto_session`). */
  groupJoinPolicy?: WorldGroupJoinPolicy;
  /** Lightweight turn progress feedback mode (`off`, `reaction` 👀->✅, or `live_edit` progress message + Stop button). */
  turnProgressMode?: WorldTurnProgressMode;
  agentId?: string;
  scopeCount: number;
  hasCredentials?: boolean;
  lastDiagnostic?: WorldDiagnosticResult;
  transportMode?: WorldTransportMode;
  transportState?: WorldTransportState;
  transportLabel?: string;
  reconnectAttempts?: number;
  identityLabel?: string;
  lastTransportError?: string;
  /** Authorized trusted controllers (human owners) who may manage this bot from IM. */
  controllers?: WorldTrustedControllerRecord[];
  /** Recently observed real speakers for this bot (sanitized, zero secrets) for one-click trust grant. */
  recentSpeakers?: WorldRecentSpeakerRecord[];
  /** Security policy for local Penguin tools when triggered by untrusted group members (default "chat_only"). */
  memberToolPolicy?: WorldMemberToolPolicy;
}

export interface WorldScopeNode {
  scopeKey: string;
  botId: string;
  platform: WorldPlatform;
  platformLabel: string;
  chatKind: WorldChatKind;
  chatLabel: string;
  topicLabel?: string;
  statusLabel: string;
  hint: string;
  capabilities: WorldScopeCapabilities;
  /** Live platform-reported permissions (e.g. QQ `bot_state` `recv_msg_setting` / `allow_proactive_msg` / `admin_permissions`). */
  platformPermissions?: WorldScopePlatformPermissions;
  boundSessionIds: string[];
  bindingNames: string[];
  compatibility?: WorldCompatibilityResult;
  /** True when auto-discovered from an authentic first inbound message without a bound session yet. */
  discovered?: boolean;
  lastSeenAt?: string;
  firstMessagePreview?: string;
  whitelistHint?: string;
  /** Live per-scope dynamic Capability Discovery matrix (✅ 可用 / 🔒 未开通 / ⛔ 平台不支持). */
  capabilityMatrix?: WorldScopeCapabilityItem[];
  /** Explicit context isolation state (unbound / independent / shared with peer groups). */
  isolation?: WorldScopeIsolationInfo;
  /** Ready-to-use natural-language prompt examples for this scope. */
  promptExamples?: WorldPromptExample[];
  /** True when an exact scope binding takes precedence over an account-level `per_account` Router session. */
  isPassThrough?: boolean;
  /** Persisted consumer cursors attached to this scope. */
  cursors?: WorldCursorRecord[];
}

export interface WorldBindingRecord {
  name: string;
  scopeKey: string;
  sessionId: string;
  botId: string;
  platform: WorldPlatform;
  chatKind: WorldChatKind;
  chatLabel: string;
  topicLabel?: string;
  on: WorldOnMode;
  observe: boolean;
  back: WorldBackMode;
  emit: WorldEmitMode;
  split: boolean;
  markdown: boolean;
  retainHistory: boolean;
  /** Whether the Agent is allowed to explicitly send messages via `world_send_message` (independent of auto-reply Hook). */
  allowProactiveTool?: boolean;
  /** Whether desktop-initiated replies in this session auto-broadcast to this scope (Output Hook broadcast mode; default false). */
  syncDesktopOutput?: boolean;
  /** Optional direct inbound hook filter name attached to this binding. */
  inboundFilter?: string;
  /** Optional direct outbound hook filter name attached to this binding. */
  outboundFilter?: string;
  /** Optional binding-level offline catch-up override (`skip_to_now` | `digest_batch` | `replay_recent`). */
  offlineCatchUp?: WorldOfflineCatchUpMode;
  enabled: boolean;
  compatibility?: WorldCompatibilityResult;
  isolation?: WorldScopeIsolationInfo;
  /** True when this exact scope binding overrides an account-level `per_account` Router session (Pass-Through). */
  isPassThrough?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface WorldRuntimeReceiverInfo {
  platform: WorldPlatform;
  botId: string;
  mode: string;
  connection: string;
  scopeCount: number;
  transportMode?: WorldTransportMode;
  transportState?: WorldTransportState;
  reconnectAttempts?: number;
  identityLabel?: string;
  lastError?: string;
}

export interface WorldRuntimeStatus {
  online: boolean;
  startedAt: string | null;
  uptimeMs: number;
  worldProtocolMajor: number | null;
  worldFeatures: string[];
  activeReceivers: WorldRuntimeReceiverInfo[];
  bindingCount: number;
  accountCount: number;
  inboundCount: number;
  outboundCount: number;
  lastEventAt: string | null;
  /** Number of inbound dispatches currently waiting in per-session FIFO serial queues. */
  queuedDispatchCount?: number;
  /** Number of currently running isolated Worker sessions. */
  activeWorkerCount?: number;
  /** Maximum concurrent running Worker sessions allowed before guardrails engage (default 3). */
  maxConcurrentWorkers?: number;
}

export interface WorldOutboxReceipt {
  id: string;
  scopeKey: string;
  platform: WorldPlatform;
  botId: string;
  chatId: string;
  threadId?: string;
  replyToMessageId?: string;
  sessionId: string;
  text: string;
  markdown: boolean;
  deliveredAt: string;
  transportDelivered?: boolean;
  transportError?: string;
  remoteMessageId?: string;
  attachments?: WorldHistoryAttachment[];
}

export interface WorldOverviewResponse {
  bots: WorldBotInfo[];
  scopes: WorldScopeNode[];
  bindings: WorldBindingRecord[];
  accounts: WorldAccountRecord[];
  approvals: WorldApprovalRecord[];
  runtime?: WorldRuntimeStatus;
  deliveries?: WorldDeliveryRecord[];
  setupGuides?: Partial<Record<WorldPlatform, WorldPlatformSetupGuide>>;
  discoveredScopes?: WorldDiscoveredScope[];
  diagnosticsByBot?: Record<string, WorldDiagnosticResult>;
  recentActivity?: WorldActivityEntry[];
  cursors?: WorldCursorRecord[];
  pendingOwners?: WorldPendingOwnerClaim[];
  filters?: WorldInboundFilterRule[];
  extensions?: WorldExtensionRecord[];
  commands?: WorldRegisteredCommandInfo[];
  restrictedIsolation?: WorldExtensionRestrictedIsolationInfo;
  workers?: WorldWorkerRunRecord[];
  questions?: WorldQuestionRecord[];
}
