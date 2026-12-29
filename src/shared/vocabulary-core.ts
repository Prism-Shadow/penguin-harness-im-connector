/**
 * Core IM connector domain vocabulary: platforms, scopes, accounts, message
 * history, consumer cursors, and inbound/outbound hook filter contracts.
 */

export type WorldPlatform = "qq" | "feishu" | "telegram" | "discord" | "wechat" | "github";

export type WorldAvatarTargetKind = "user" | "bot" | "chat";

export interface WorldAvatarRequest {
  platform: WorldPlatform;
  botId: string;
  kind: WorldAvatarTargetKind;
  /** Platform user/sender ID (`user`), chat/group/repo ID (`chat`), or optional (`bot`). */
  targetId: string;
  /** Optional canonical scopeKey for platform context (e.g. Discord guild lookup or GitHub owner). */
  scopeKey?: string;
}

export type WorldSessionGranularity = "per_channel" | "per_account";

/** Normalizes session granularity to `"per_account"` or `"per_channel"` (default). */
export function normalizeWorldSessionGranularity(raw: unknown): WorldSessionGranularity {
  return raw === "per_account" ? "per_account" : "per_channel";
}

export type WorldGroupJoinPolicy = "discover_only" | "auto_session";

/** Normalizes group-join policy to `"discover_only"` or `"auto_session"` (default). */
export function normalizeWorldGroupJoinPolicy(raw: unknown): WorldGroupJoinPolicy {
  return raw === "discover_only" ? "discover_only" : "auto_session";
}

export type WorldTurnProgressMode = "off" | "reaction" | "live_edit";

/** Normalizes turn progress feedback mode, defaulting to `"reaction"`. */
export function normalizeWorldTurnProgressMode(raw: unknown): WorldTurnProgressMode {
  if (raw === "off" || raw === "live_edit" || raw === "reaction") {
    return raw;
  }
  return "reaction";
}

export type WorldResourceKind = "private" | "group" | "resource" | "video" | "post" | "board";

export type WorldChatKind = "private" | "group";

/** Inbound wakeup mode: off (muted), mention (@ only), or all messages. */
export type WorldOnMode = "off" | "mention" | "all";

/** Outbound reply routing: off (manual/no auto send), reply (in-place reply), or send (proactive/standalone). */
export type WorldBackMode = "off" | "reply" | "send";

/** Outbound emit cadence: final reply only or each assistant message. */
export type WorldEmitMode = "final" | "each";

export type WorldInboundFilterKind = "debounce" | "command";

export type WorldHookFilterDirection = "inbound" | "outbound";

export type WorldHookFilterOnError = "drop" | "dispatch" | "send";

/** Normalizes hook filter direction to `"outbound"` or `"inbound"` (default). */
export function normalizeWorldHookFilterDirection(raw: unknown): WorldHookFilterDirection {
  return raw === "outbound" ? "outbound" : "inbound";
}

/**
 * Normalizes error/timeout fallback policy for hook filters.
 * Defaults fail-closed to `"drop"` on both directions to prevent raw leaks.
 */
export function normalizeWorldHookFilterOnError(
  raw: unknown,
  direction: WorldHookFilterDirection = "inbound",
): WorldHookFilterOnError {
  if (raw === "drop") return "drop";
  if (direction === "inbound" && raw === "dispatch") return "dispatch";
  if (direction === "outbound" && raw === "send") return "send";
  return "drop";
}

export interface WorldHookFilterRule {
  name: string;
  /** Exact scopeKey or `*` wildcard (or platform prefix like `telegram/*`). */
  scopeKey: string;
  /** Hook direction: `inbound` (World -> Session) or `outbound` (Session -> World). Defaults to `inbound`. */
  direction: WorldHookFilterDirection;
  /** Optional binding name when attached directly to a specific Binding. */
  bindingName?: string;
  kind: WorldInboundFilterKind;
  config: Record<string, unknown>;
  /** Error/timeout fallback policy: defaults to `drop` (fail-closed). */
  onError?: WorldHookFilterOnError;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

/** Backwards-compatible alias for persisted runtime hook filter rules. */
export type WorldInboundFilterRule = WorldHookFilterRule;

export interface WorldOutboundButton {
  label: string;
  callbackData: string;
  style?: "primary" | "success" | "danger" | "secondary";
}

export interface WorldQuotedMessage {
  id?: string;
  /** Platform-specific reply/message index (e.g. QQ `ref_msg_idx` / `msg_idx`) for L4 history lookup. */
  msgIdx?: string;
  senderName?: string;
  text: string;
  /** Optional attachment labels/filenames associated with the quoted message. */
  attachments?: string[];
}

export type WorldGitHubResourceKind = "issue" | "pr" | "discussion";

export interface ParsedGitHubScopePath {
  botId: string;
  owner: string;
  repo: string;
  resourceKind: WorldGitHubResourceKind;
  number: number;
}

/**
 * Parses canonical GitHub 3-resource World scope keys:
 * - `github/<botId>/repo/<owner>/<repo>/issue/<num>`
 * - `github/<botId>/repo/<owner>/<repo>/pr/<num>`
 * - `github/<botId>/repo/<owner>/<repo>/discussion/<num>`
 * Backwards-compatible with `github/<botId>/group/<owner>/<repo>#<num>` or legacy `issue/<num>`.
 */
export function parseGitHubScopePath(scopeKey: string): ParsedGitHubScopePath | null {
  const trimmed = scopeKey.trim();
  if (!trimmed) return null;
  const canonical =
    /^github\/([^/]+)\/repo\/([^/]+)\/([^/]+)\/(issue|pr|discussion)\/(\d+)(?:\/|$)/i.exec(
      trimmed,
    );
  if (canonical) {
    const num = Number(canonical[5]);
    if (!Number.isInteger(num) || num <= 0) return null;
    const rawKind = canonical[4]!.toLowerCase();
    const resourceKind: WorldGitHubResourceKind =
      rawKind === "pr" ? "pr" : rawKind === "discussion" ? "discussion" : "issue";
    return {
      botId: canonical[1]!,
      owner: canonical[2]!,
      repo: canonical[3]!,
      resourceKind,
      number: num,
    };
  }
  const legacyGroup = /^github\/([^/]+)\/group\/([^/#]+)\/([^/#]+)#(\d+)$/i.exec(trimmed);
  if (legacyGroup) {
    const num = Number(legacyGroup[4]);
    if (!Number.isInteger(num) || num <= 0) return null;
    return {
      botId: legacyGroup[1]!,
      owner: legacyGroup[2]!,
      repo: legacyGroup[3]!,
      resourceKind: "issue",
      number: num,
    };
  }
  return null;
}

/** Builds a canonical GitHub scope key from structured repo/resource identifiers. */
export function buildGitHubScopeKey(input: {
  botId: string;
  owner: string;
  repo: string;
  resourceKind: WorldGitHubResourceKind;
  number: number;
}): string {
  return `github/${input.botId}/repo/${input.owner}/${input.repo}/${input.resourceKind}/${input.number}`;
}

export interface WorldAccountCredentialsInput {
  appId?: string;
  appSecret?: string;
  token?: string;
  botToken?: string;
  /** GitHub App Installation ID (numeric string). */
  installationId?: string;
  /** Controlled local `.pem` private key file path for GitHub App RS256 signing (never echoed). */
  privateKeyPath?: string;
  /** Raw PEM private key content for GitHub App RS256 signing (never echoed or persisted in SQLite). */
  privateKeyPem?: string;
  /** Target GitHub repositories (`owner/repo`) watched by the GitHub App transport. */
  repos?: string[];
  /** GitHub Webhook HMAC-SHA256 signing secret (persisted ONLY in 0o600 vault, NEVER in SQLite or logs). */
  webhookSecret?: string;
}

export interface WorldMessagePart {
  type: string;
  text?: string;
  target?: string;
  [key: string]: unknown;
}

export interface WorldHistoryPolicy {
  scopeKey: string;
  retain: boolean;
  maxMessages: number;
  ttlMs: number;
  updatedAt?: string;
}

export interface WorldHistoryAttachment {
  kind: "voice" | "image" | "file" | "unsupported";
  label: string;
  text?: string;
  fileName?: string;
  mimeType?: string;
  sizeBytes?: number;
  /** Controlled local staged path (ephemeral when retainHistory is false). */
  localPath?: string;
  /** Sanitized platform media/file reference id (never raw secret tokens). */
  mediaId?: string;
}

export interface WorldHistoryMessage {
  id: number;
  scopeKey: string;
  eventId: string;
  platform: WorldPlatform;
  senderId: string;
  senderLabel?: string;
  direction: "inbound" | "outbound";
  body: string;
  attachments?: WorldHistoryAttachment[];
  createdAtMs: number;
}

export type WorldHistorySource = "remote" | "local_db" | "none";

export interface WorldScopeMessagesResponse {
  source: WorldHistorySource;
  sourceLabel?: string;
  coverage: "remote_recent" | "partial" | "none";
  complete: boolean;
  scopeKey: string;
  retained: boolean;
  count: number;
  /** Total stored message count in this scope (when known separately from returned page size). */
  totalCount?: number;
  /** Exact indicator of whether additional messages exist beyond this page in the queried direction. */
  hasMore?: boolean;
  /** Highest monotonically increasing local sequence ID for this scope (0 if empty). */
  latestSeq?: number;
  messages: WorldHistoryMessage[];
  notice?: string;
  /** Structured remote history failure code when remote fetch failed before falling back to local DB. */
  remoteErrorCode?: string;
  /** Human-readable remote history failure reason (already secret-redacted). */
  remoteErrorMessage?: string;
}

export type WorldOfflineCatchUpMode = "skip_to_now" | "digest_batch" | "replay_recent";

export type WorldOfflineDigestTarget = "owner_dm" | "in_scope";

export interface WorldOfflineCatchUpConfig {
  mode?: WorldOfflineCatchUpMode;
  catchUpGraceMs?: number;
  maxReplayAgeMs?: number;
  maxReplayCount?: number;
  maxPassiveReplyAgeMs?: number;
  digestTarget?: WorldOfflineDigestTarget;
}

/** Normalizes an optional offline catch-up mode, returning undefined when unset or invalid. */
export function normalizeWorldOfflineCatchUpMode(raw: unknown): WorldOfflineCatchUpMode | undefined {
  if (raw === "skip_to_now" || raw === "digest_batch" || raw === "replay_recent") {
    return raw;
  }
  return undefined;
}

/** Normalizes an optional offline digest target (`"owner_dm"` | `"in_scope"`). */
export function normalizeWorldOfflineDigestTarget(raw: unknown): WorldOfflineDigestTarget | undefined {
  if (raw === "owner_dm" || raw === "in_scope") {
    return raw;
  }
  return undefined;
}

export type WorldFilterRevisionStatus = "active" | "history" | "tripped";

export interface WorldFilterRevisionRecord {
  id: number;
  ruleName: string;
  revision: number;
  direction: "inbound" | "outbound";
  contentSha256: string;
  sourceCode: string;
  sourcePath?: string;
  note?: string;
  status: WorldFilterRevisionStatus;
  createdAt: string;
}

export interface WorldFilterTestResult {
  ok: boolean;
  ruleName: string;
  direction: "inbound" | "outbound";
  decision: WorldInboundFilterDecision | WorldOutboundFilterDecision;
  durationMs: number;
  stdout?: string;
  stderr?: string;
  errorCode?: string;
  detail?: string;
  sampleUsed?: Record<string, unknown>;
}

export type WorldWatermarkCursorType =
  | "telegram_update_id"
  | "github_since_iso"
  | "discord_msg_id"
  | "feishu_msg_id"
  | "wechat_sync_buf"
  | "qq_online_at";

export interface WorldTransportWatermarkRecord {
  accountName: string;
  platform: WorldPlatform;
  scopeKey: string;
  cursorType: WorldWatermarkCursorType;
  cursorValue: string;
  seenIds: string[];
  lastOnlineAt: string;
  updatedAt: string;
}

export interface WorldCursorRecord {
  consumer: string;
  scopeKey: string;
  cursorSeq: number;
  metadata?: Record<string, unknown>;
  updatedAt: string;
}

export interface WorldOutboundFilterContext {
  direction: "outbound";
  source: "inbound_reply" | "desktop_sync";
  bindingName: string;
  scopeKey: string;
  platform: WorldPlatform;
  sessionId: string;
  origin: {
    scopeKey: string;
    chatId?: string;
    threadId?: string;
    replyToMessageId?: string;
    senderId?: string;
  };
  text: string;
  markdown: boolean;
  attachments?: WorldHistoryAttachment[];
}

export type WorldOutboundFilterDecision =
  | { action: "drop"; reason?: string }
  | { action: "send"; textOverride?: string; markdown?: boolean; reason?: string };

export type WorldInboundFilterDecision =
  | { action: "drop"; reason?: string }
  | { action: "defer"; delayMs: number; reason?: string }
  | { action: "dispatch"; textOverride?: string; reason?: string };

export interface WorldInboundFilterContext {
  platform: WorldPlatform;
  botId: string;
  scopeKey: string;
  chatKind: WorldChatKind;
  chatLabel: string;
  topicLabel?: string;
  eventId: string;
  senderId: string;
  senderName?: string;
  text: string;
  mentioned: boolean;
  timestampMs: number;
  attachments?: WorldHistoryAttachment[];
  quotedMessage?: WorldQuotedMessage;
  /** Read-only slice of recent local history messages for this scope (if retained). */
  recentMessages: readonly WorldHistoryMessage[];
  /** Buffered deferred messages accumulated before this evaluation (if any). */
  deferredMessages?: ReadonlyArray<{
    eventId: string;
    senderId: string;
    senderName?: string;
    text: string;
    timestampMs: number;
  }>;
  /** True when this frame was recovered during offline cold-start catch-up. */
  isOfflineCatchUp?: boolean;
  /** Milliseconds elapsed between the message timestamp and catch-up processing (when offline catch-up). */
  offlineAgeMs?: number;
}

export type WorldInboundFilterFn = (
  ctx: WorldInboundFilterContext,
) => WorldInboundFilterDecision | Promise<WorldInboundFilterDecision>;

export interface WorldDiscoveredScope {
  scopeKey: string;
  platform: WorldPlatform;
  botId: string;
  chatKind: WorldChatKind;
  chatLabel: string;
  topicLabel?: string;
  senderId?: string;
  firstMessagePreview?: string;
  discoveredAt: string;
  lastSeenAt: string;
  messageCount: number;
  whitelistHint: string;
}

export interface WorldScopeCapabilities {
  mentionOnly: boolean;
  observeAll: boolean;
  proactiveSend: boolean;
  localHistoryEnabled: boolean;
  localHistoryCount: number;
}

export interface WorldScopePlatformPermissions {
  observeAll?: boolean;
  proactiveSend?: boolean;
  receiveScope?: string;
  adminPermissions?: Record<string, boolean>;
}

export interface WorldAccountRecord {
  name: string;
  platform: WorldPlatform;
  botId: string;
  botLabel: string;
  agentId: string;
  autoSession: boolean;
  /** Session granularity: per_channel (default) or per_account (shared single session with origin reply). */
  sessionGranularity?: WorldSessionGranularity;
  /** Shared session ID when sessionGranularity === "per_account". */
  accountSessionId?: string;
  /** Policy for newly encountered unbound groups (`discover_only` prevents unsolicited replies). */
  groupJoinPolicy?: WorldGroupJoinPolicy;
  /** Turn progress feedback mode (`off` | `reaction` | `live_edit`, default `reaction`). */
  turnProgressMode?: WorldTurnProgressMode;
  /** Account-level default offline catch-up strategy (`skip_to_now` | `digest_batch` | `replay_recent`). */
  offlineCatchUp?: WorldOfflineCatchUpMode;
  defaultOn: WorldOnMode;
  defaultBack: WorldBackMode;
  retainHistory: boolean;
  enabled: boolean;
  config: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface WorldAccountTestRequest {
  platform: WorldPlatform;
  botId: string;
  botLabel?: string;
  agentId?: string;
  credentials?: WorldAccountCredentialsInput;
  /** When true, performs lightweight real protocol probe against platform API (or configured apiBaseUrl). */
  liveProbe?: boolean;
  /** Optional custom REST API base URL (defaults to official platform API; tests point to local mock gateway). */
  apiBaseUrl?: string;
  /** Optional custom WebSocket/Gateway URL (defaults to official platform gateway; tests point to local mock gateway). */
  gatewayUrl?: string;
}
