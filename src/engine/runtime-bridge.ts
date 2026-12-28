/**
 * World Runtime Bridge — Layer 0 foundation module.
 *
 * Responsibilities:
 * - Built-in native protocol metadata (`BUILTIN_WORLD_PROTOCOL_MAJOR`, `BUILTIN_WORLD_FEATURES`)
 * - Shared core controller types, constants, `WorldControllerError`, text guards
 *   (`isSensitiveOrControlText`, `isNoReplyText`, `safeActivityPreview`)
 * - Native receiver registry entry builder (`buildNativeReceiverEntry`)
 * - Scope resolution (`resolveScopeAndBindings`)
 * - Re-exports of `./frame-normalizers.js`, `./delivery-checked.js`, and `./session-routing.js`
 *
 * ZERO imports from `controller.ts`; strict DAG (imports ONLY Layer 0a/0b/0c).
 */
import type { AmspRecord } from "@prismshadow/penguin-core";
import type {
  WorldHostChannels,
  WorldHostCreateSessionArgs,
  WorldHostRunner,
  WorldHostSessionRecord,
  WorldHostSessions,
} from "../shared/ports.js";
import type { MessagingHistory, WorldState } from "../storage/index.js";
import { redactDiagnosticSecrets } from "../capabilities/index.js";
import type { WorldTransportCredentials } from "../transports/index.js";
import {
  buildGitHubScopeKey,
  type WorldAccountRecord,
  type WorldApprovalEffect,
  type WorldApprovalRecord,
  type WorldBackMode,
  type WorldBindingRecord,
  type WorldChatKind,
  type WorldDeliveryRecord,
  type WorldDeliveryState,
  type WorldDiagnosticStep,
  type WorldDiscoveredScope,
  type WorldEmitMode,
  type WorldGitHubResourceKind,
  type WorldOnMode,
  type WorldOutboxReceipt,
  type WorldPlatform,
  type WorldSenderTrustTier,
  type WorldWorkerRunStatus,
} from "../shared/vocabulary.js";
import {
  prioritizeExactPassThroughBindings,
  type MountedReceiverEntry,
  type WorldCreateSessionArgs,
  type WorldDefaultProjectAgent,
  type WorldSessionLookup,
  type WorldSessionRecord,
} from "./delivery-checked.js";
import {
  asNonEmptyString,
  parseScopeKey,
  toNumericId,
  toSnowflake,
  type NormalizedFrame,
} from "./frame-normalizers.js";

// ---- Re-Exports ----
export * from "./delivery-checked.js";
export * from "./session-routing.js";
export * from "./frame-normalizers.js";

// ---- Built-in Protocol Constants ----

export const BUILTIN_WORLD_PROTOCOL_MAJOR = 1;

export const BUILTIN_WORLD_FEATURES = [
  "scopes",
  "origin.reply",
  "qq.receiver",
  "feishu.receiver",
  "telegram.receiver",
  "discord.receiver",
  "wechat.receiver",
  "github.receiver",
] as const;

export const REQUIRED_WORLD_FEATURES = [
  "scopes",
  "origin.reply",
  "qq.receiver",
  "feishu.receiver",
  "telegram.receiver",
  "discord.receiver",
] as const;

export const WORLD_SUBSCRIPTION = "world-live";
export const WORLD_CONSUMER = "world-live";

export const STEP_STATUS_LABELS: Readonly<Record<WorldDiagnosticStep["status"], string>> = {
  passed: "通过",
  warning: "提示",
  failed: "失败",
  skipped: "跳过",
};

// ---- Structural Host Port Adapters ----

export interface WorldChannelEvent {
  readonly event?: unknown;
  readonly data?: unknown;
  readonly type?: unknown;
}

export interface WorldChannelsPort {
  get(key: string): { subscribe(listener: (event: WorldChannelEvent) => void): () => void };
}

export interface WorldAmspRunnerPort {
  statusOf(sessionId: string): string;
  startTask(
    sessionId: string,
    input: AmspRecord[],
    opts: { queueIfBusy: boolean; steerIfBusy?: boolean; recall?: unknown },
  ): Promise<{ sessionId: string; queued: boolean; steered?: boolean }>;
  keepLoaded(sessionId: string, on: boolean): void;
  ensureLoaded?(sessionId: string): Promise<void>;
  abortTask?(sessionId: string): Promise<boolean> | boolean;
  clearQueue?(sessionId: string): Promise<number> | number;
}

export type WorldTaskRunnerPort = WorldHostRunner | WorldAmspRunnerPort;
export type WorldSessionChannelsPort = WorldHostChannels | WorldChannelsPort;

export function dispatchRunnerTask(
  runner: WorldTaskRunnerPort,
  sessionId: string,
  input: AmspRecord[],
  opts: { queueIfBusy: boolean; steerIfBusy?: boolean; recall?: unknown },
): Promise<{ sessionId: string; queued: boolean; steered?: boolean }> {
  return (
    runner.startTask as (
      sid: string,
      records: unknown[],
      options: { queueIfBusy: boolean; steerIfBusy?: boolean; recall?: unknown },
    ) => Promise<{ sessionId: string; queued: boolean; steered?: boolean }>
  )(sessionId, input, opts);
}

// ---- Core Public & Shared Controller Types ----

export interface WorldLiveControllerDeps {
  worldState: WorldState;
  messagingHistory: MessagingHistory;
  runner: WorldTaskRunnerPort;
  channels: WorldSessionChannelsPort;
  sessions?: WorldHostSessions & WorldSessionLookup;
  createSession?: (
    args: WorldHostCreateSessionArgs & WorldCreateSessionArgs,
  ) => Promise<WorldHostSessionRecord & WorldSessionRecord>;
  resolveDefaultProjectAgent?: (preferredAgentId?: string) => Promise<WorldDefaultProjectAgent | null>;
  dataRoot?: string;
  credentialStorePath?: string;
  mediaStagingDir?: string;
  legacyCredentialsProvider?: () => Map<string, WorldTransportCredentials>;
  maxConcurrentWorkers?: number;
  log?: (line: string) => void;
  now?: () => number;
}

export interface WorldIngestResult {
  outcome:
    | "dispatched"
    | "observed"
    | "duplicate"
    | "ignored"
    | "denied"
    | "discovered_unbound"
    | "rotated"
    | "approval_requested"
    | "approval_resolved"
    | "conflict";
  scopeKey: string;
  eventId: string;
  reason?: string;
  conflictCode?: "stale_view" | "already_resolved" | "not_found";
  duplicate?: boolean;
  sessionId?: string;
  oldSessionId?: string;
  newSessionId?: string;
  autoCreatedSession?: boolean;
  bindingNames?: string[];
  approval?: WorldApprovalRecord;
  effect?: WorldApprovalEffect;
  receipts?: WorldOutboxReceipt[];
  delivery?: WorldDeliveryRecord;
  pending?: boolean;
  discoveredScope?: WorldDiscoveredScope;
  whitelistHint?: string;
}

export interface WorldOutboxFilter {
  scopeKey?: string;
  platform?: WorldPlatform;
  sessionId?: string;
  limit?: number;
}

export interface WorldDeliveryFilter {
  scopeKey?: string;
  bindingName?: string;
  state?: WorldDeliveryState;
  limit?: number;
}

export interface WorldActivityFilter {
  scopeKey?: string;
  limit?: number;
}

export interface WorldSplitIndependentResult {
  binding: WorldBindingRecord;
  newSessionId: string;
  previousSessionId: string;
  summary: string;
}

export interface WorldManageBindingArgs {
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
  sessionId?: string;
  chatLabel?: string;
  topicLabel?: string;
  requestedBy?: string;
}

export interface WorldManageBindingResult {
  ok: boolean;
  operation: WorldManageBindingArgs["operation"];
  requiresApproval?: boolean;
  approval?: WorldApprovalRecord;
  binding?: WorldBindingRecord | null;
  summary?: string;
  code?: string;
  reason?: string;
}

export interface WorldScopeActionArgs {
  scopeKey: string;
  action: string;
  args?: Record<string, unknown>;
  eventId?: string;
}

export interface WorldScopeActionResult {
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

export interface WorldActiveSessionSummaryItem {
  bindingName: string;
  scopeKey: string;
  sessionId: string;
  platform: WorldPlatform;
  platformLabel: string;
  botId: string;
  chatKind: WorldChatKind;
  chatLabel: string;
  topicLabel?: string;
  on: WorldOnMode;
  back: WorldBackMode;
  isPassThrough: boolean;
  activeTurn: boolean;
  activeTurnElapsedMs?: number;
  activeTurnStepCount?: number;
  activeTurnLastTool?: string;
  workerStatus?: WorldWorkerRunStatus;
  workerBranch?: string;
  prUrl?: string;
}

export interface WorldActiveSessionsSummary {
  sessions: WorldActiveSessionSummaryItem[];
  activeWorkerCount: number;
  maxConcurrentWorkers: number;
  queuedDispatchCount: number;
}

export interface ActiveSessionTurn {
  scopeKey: string;
  sessionId: string;
  senderId?: string;
  senderLabel?: string;
  senderTrustTier?: WorldSenderTrustTier;
  eventId?: string;
  replyToMessageId?: string;
  replyWindowResetAtMs?: number;
  aborted: boolean;
  forceFinish: () => void;
  startedAtMs: number;
  stepCount: number;
  lastTool?: string;
  /** Timestamp of the last user-visible reply sent to IM during this turn (for silent-work nudge). */
  lastUserVisibleSendAtMs?: number;
  /** Timestamp of the last silent-work soft nudge emitted to the agent. */
  lastNudgeAtMs?: number;
  /** True while the host session is running `compaction_begin -> compaction_end` (pauses heartbeat stacking). */
  inCompaction?: boolean;
  /** True while a steered silent-work heartbeat is awaiting consumption by the next model step or visible reply. */
  pendingHeartbeatSteer?: boolean;
  /** True once the assistant emitted a non-empty final draft text (cleared if another tool_call follows). */
  hasDraftReply?: boolean;
  /** True once a user-visible reply has been delivered to this turn's scope (via enqueueDelivery or successful same-scope world_send_message). */
  repliedInTurn?: boolean;
  /** Human-readable intent label extracted from the latest tool call (e.g. `exec_command.description`). */
  latestToolProgressLabel?: string;
  /** True when a live_edit progress card is actively projecting step descriptions in-place. */
  liveEditProgressActive?: boolean;
}

export interface ObservedNativeUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  observedAt: string;
}

export class WorldControllerError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "WorldControllerError";
  }
}

// ---- Text Safety & Silent-Exit Guards ----

/** Reserved control commands and credential-bearing strings must never persist into local history. */
export function isSensitiveOrControlText(text: string): boolean {
  if (!text) return false;
  if (/^\s*\/(?:pair|confirm)(?:\s|$)/i.test(text)) return true;
  if (/\/(?:pair|confirm)\s+[a-f0-9]{16,}/i.test(text)) return true;
  if (/\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|xoxb-[A-Za-z0-9-]{16,})\b/.test(text)) {
    return true;
  }
  if (/(?:bot_?token|app_?secret|api_?key|access_?token)\s*[:=]\s*\S{8,}/i.test(text)) {
    return true;
  }
  return false;
}

/**
 * Recognizes the explicit silent-exit sentinel (`NO_REPLY` / `[NO_REPLY]`, ignoring
 * surrounding whitespace and inline/fenced backticks). When an assistant emits this sentinel,
 * World suppresses all external delivery cleanly with zero outbox receipts.
 */
export function isNoReplyText(text: string): boolean {
  if (!text) return false;
  const stripped = text.trim().replace(/^`+|`+$/g, "").trim();
  return /^\[?NO_REPLY\]?$/i.test(stripped);
}

export function safeActivityPreview(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  if (isSensitiveOrControlText(trimmed)) return "（已隐藏敏感或控制消息）";
  return redactDiagnosticSecrets(trimmed.slice(0, 100));
}

// ---- Native Receiver Entry Builder ----

/** Builds a native receiver registry entry from account configuration and bound scopes. */
export function buildNativeReceiverEntry(args: {
  online: boolean;
  platform: WorldPlatform;
  botId: string;
  bindings: WorldBindingRecord[];
  account?: WorldAccountRecord;
}): MountedReceiverEntry {
  const { online, platform, botId, bindings, account } = args;
  const scopeKeys = new Set(bindings.map((b) => b.scopeKey));
  const accCfg = account?.config ?? {};
  const mode =
    platform === "github"
      ? "github-app"
      : scopeKeys.size === 0
        ? `${platform}-account-standby`
        : `${platform}-native`;

  return {
    platform,
    botId,
    mode,
    connection: online ? "ready" : "idle",
    scopeCount: scopeKeys.size,
    config: {
      appId: asNonEmptyString(accCfg.appId) ?? botId,
      tenantKey: asNonEmptyString(accCfg.tenantKey) ?? "tenant_default",
      selfOpenId: asNonEmptyString(accCfg.selfOpenId),
      tgBotId: platform === "telegram" ? toNumericId(botId, false) : undefined,
      selfUsername: asNonEmptyString(accCfg.selfUsername)?.replace(/^@/, ""),
      applicationId:
        platform === "discord"
          ? toSnowflake(asNonEmptyString(accCfg.applicationId) ?? botId)
          : undefined,
      guildId: asNonEmptyString(accCfg.guildId),
    },
  };
}

// ---- Scope Resolution ----

function buildCanonicalScopeKey(frame: NormalizedFrame): string {
  if (frame.platform === "github" && frame.threadId) {
    const num = Number(frame.threadId);
    const [owner, repo] = frame.chatId.split("/");
    const resourceKind: WorldGitHubResourceKind =
      frame.githubResourceKind ??
      (frame.rawFrame.resourceKind === "discussion"
        ? "discussion"
        : frame.rawFrame.resourceKind === "pr" || frame.rawFrame.isPullRequest === true
          ? "pr"
          : "issue");
    if (owner && repo && Number.isInteger(num) && num > 0) {
      return buildGitHubScopeKey({
        botId: frame.botId,
        owner,
        repo,
        resourceKind,
        number: num,
      });
    }
    return `${frame.platform}/${frame.botId}/repo/${frame.chatId}/${resourceKind}/${frame.threadId}`;
  }
  return frame.threadId
    ? `${frame.platform}/${frame.botId}/${frame.chatKind}/${frame.chatId}/topic/${frame.threadId}`
    : `${frame.platform}/${frame.botId}/${frame.chatKind}/${frame.chatId}`;
}

/** Resolves an inbound frame to its canonical scopeKey and prioritized active bindings. */
export function resolveScopeAndBindings(
  worldState: WorldState,
  explicitScopeKey: string | undefined,
  frame: NormalizedFrame,
): { scopeKey: string; matchedBindings: WorldBindingRecord[] } {
  const allBindings = worldState.listBindings().filter((b) => b.enabled);

  if (explicitScopeKey && explicitScopeKey.trim() !== "") {
    const key = explicitScopeKey.trim();
    return {
      scopeKey: key,
      matchedBindings: prioritizeExactPassThroughBindings(
        worldState,
        allBindings.filter((b) => b.scopeKey === key),
      ),
    };
  }

  const canonical = buildCanonicalScopeKey(frame);
  const exact = allBindings.filter((b) => b.scopeKey === canonical);
  if (exact.length > 0) {
    return {
      scopeKey: canonical,
      matchedBindings: prioritizeExactPassThroughBindings(worldState, exact),
    };
  }

  const structural = allBindings.filter((b) => {
    if (b.platform !== frame.platform) return false;
    if (frame.botId !== "default" && b.botId !== frame.botId) return false;
    const p = parseScopeKey(b.scopeKey, b.platform, b.botId, b.chatKind);
    return (
      p.chatKind === frame.chatKind &&
      p.chatId === frame.chatId &&
      (p.threadId ?? undefined) === (frame.threadId ?? undefined)
    );
  });
  if (structural.length > 0) {
    return {
      scopeKey: structural[0]!.scopeKey,
      matchedBindings: prioritizeExactPassThroughBindings(worldState, structural),
    };
  }

  return { scopeKey: canonical, matchedBindings: [] };
}
