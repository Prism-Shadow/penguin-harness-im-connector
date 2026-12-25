/**
 * Governance, trust, approval, interactive question, auth challenge,
 * owner-claim, and isolated worker run vocabulary for the IM connector.
 */

import type { WorldChatKind, WorldPlatform } from "./vocabulary-core.js";

export interface WorldQuestionOption {
  id: string;
  label: string;
  description?: string;
}

export type WorldQuestionStatus = "pending" | "answered" | "expired" | "cancelled";

export interface WorldQuestionRecord {
  id: string;
  scopeKey: string;
  sessionId?: string;
  question: string;
  options: WorldQuestionOption[];
  allowedSenderIds?: string[];
  status: WorldQuestionStatus;
  selectedOptionId?: string;
  answerText?: string;
  answeredBy?: string;
  messageId?: string;
  renderMode?: "buttons" | "text";
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface WorldRelaySessionResult {
  ok: boolean;
  fromScopeKey: string;
  toScopeKey: string;
  sessionId: string;
  removedBindingNames: string[];
  createdBindingName: string;
  notifiedScopes: Array<{ scopeKey: string; delivered: boolean; reason?: string }>;
  summary: string;
}

export interface WorldStopTurnResult {
  ok: boolean;
  scopeKey: string;
  sessionId?: string;
  aborted: boolean;
  clearedQueued?: number;
  summary: string;
}

export type WorldWorkerRunStatus = "running" | "completed" | "failed" | "awaiting_human";

export interface WorldWorkerRunRecord {
  sessionId: string;
  scopeKey: string;
  parentSessionId?: string;
  notifyScopeKey?: string;
  repoPath?: string;
  worktreePath?: string;
  branch?: string;
  promptPreview?: string;
  status: WorldWorkerRunStatus;
  summary?: string;
  prUrl?: string;
  startedAt: string;
  updatedAt: string;
}

export interface WorldOneTimeAuthSubmit {
  code: string;
  platform: WorldPlatform;
  platformLabel: string;
  url: string;
  expiresAt: string;
  securityNotice: string;
}

export type WorldApprovalKind =
  | "cross_group_share"
  | "group_reopen"
  | "file_send"
  | "github_pr_merge"
  | "extension_write";

export type WorldApprovalStatus = "pending" | "approved" | "rejected";

export interface WorldApprovalRecord {
  id: string;
  kind: WorldApprovalKind;
  kindLabel: string;
  status: WorldApprovalStatus;
  title: string;
  summary: string;
  impact: string;
  sourceScopeKey?: string;
  targetScopeKey?: string;
  sessionId?: string;
  requestedBy?: string;
  payload: Record<string, unknown>;
  /** Optimistic concurrency revision (starts at 1, increments on resolution). */
  viewVersion?: number;
  createdAt: string;
  resolvedAt?: string;
  resolvedBy?: string;
  resolutionNote?: string;
}

export interface WorldApprovalDeliveryResult {
  scopeKey: string;
  chatLabel: string;
  delivered: boolean;
  reason?: string;
  receiptId?: string;
}

export interface WorldApprovalEffect {
  applied: boolean;
  kind: WorldApprovalKind;
  summary: string;
  newSessionId?: string;
  updatedBindings?: string[];
  receiptId?: string;
  /** Honest per-group notification outcome (e.g. when one group lacks QQ proactive-message permission). */
  deliveryResults?: WorldApprovalDeliveryResult[];
  /** True when a GitHub PR merge failed due to HTTP 405/409 merge conflict / dirty state. */
  conflict?: boolean;
  /** Structured recovery action hint (e.g. `"reopen_worker_rebase"`). */
  suggestedAction?: string;
  /** Associated Worker Session ID that received or should receive rebase-fix dispatch on merge conflict. */
  reopenedWorkerSessionId?: string;
}

export interface WorldResolveApprovalResponse {
  approval: WorldApprovalRecord;
  effect?: WorldApprovalEffect;
  duplicate?: boolean;
  guardStatus?: "accepted" | "duplicate";
}

export type WorldAuthChallengeKind = "qr_scan" | "credential_input" | "app_key";

export interface WorldAuthChallenge {
  platform: WorldPlatform;
  platformLabel: string;
  kind: WorldAuthChallengeKind;
  title: string;
  summary: string;
  steps: string[];
  cliCommand: string;
  webUrl?: string;
  /** Optional 5-minute single-use local secure submit URL (for zero-redirect chat cards & pure-IM fallback). */
  oneTimeUrl?: string;
  qrSupported: boolean;
  qrEndpoint?: string;
  fields: Array<{
    key: string;
    label: string;
    required: boolean;
    secret?: boolean;
    hint?: string;
  }>;
  securityNotice: string;
}

export interface WorldPendingOwnerClaim {
  platform: WorldPlatform;
  platformLabel: string;
  botId: string;
  accountName: string;
  botLabel: string;
  senderId: string;
  senderLabel?: string;
  scopeKey: string;
  chatKind: WorldChatKind;
  chatLabel: string;
  firstMessagePreview?: string;
  messageCount: number;
  lastSeenAt: string;
}

export type WorldSenderTrustTier = "local_desktop" | "trusted_controller" | "untrusted_member";

export type WorldMemberToolPolicy = "chat_only" | "web_readonly" | "workspace_readonly" | "inherit";

/** Normalizes untrusted-member local tool access policy, defaulting to `"chat_only"`. */
export function normalizeWorldMemberToolPolicy(raw: unknown): WorldMemberToolPolicy {
  if (
    raw === "web_readonly" ||
    raw === "workspace_readonly" ||
    raw === "inherit" ||
    raw === "chat_only"
  ) {
    return raw;
  }
  return "chat_only";
}

export interface WorldTrustedControllerRecord {
  senderId: string;
  label?: string;
  sourceScopeKey?: string;
  sourceChatLabel?: string;
  grantedAt: string;
}

export interface WorldRecentSpeakerRecord {
  senderId: string;
  senderLabel?: string;
  /** Populated on the single upsert where an existing speaker's display name changed. */
  previousSenderLabel?: string;
  platform: WorldPlatform;
  botId: string;
  scopeKey: string;
  chatLabel: string;
  messageCount: number;
  lastSeenAt: string;
  isTrusted?: boolean;
}

export interface WorldSessionTriggerOrigin {
  tier: WorldSenderTrustTier;
  platform?: WorldPlatform;
  botId?: string;
  scopeKey?: string;
  chatKind?: WorldChatKind;
  chatLabel?: string;
  senderId?: string;
  senderLabel?: string;
  eventId?: string;
  startedAtMs: number;
}

/**
 * Normalizes `account.config.controllers` (supports both legacy `string[]` and rich
 * `WorldTrustedControllerRecord[]` entries without losing backwards compatibility).
 */
export function normalizeWorldControllers(raw: unknown): WorldTrustedControllerRecord[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: WorldTrustedControllerRecord[] = [];
  for (const item of raw) {
    if (typeof item === "string") {
      const id = item.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push({ senderId: id, grantedAt: "" });
      continue;
    }
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const id = typeof obj.senderId === "string" ? obj.senderId.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = typeof obj.label === "string" && obj.label.trim() ? obj.label.trim() : undefined;
    const sourceScopeKey =
      typeof obj.sourceScopeKey === "string" && obj.sourceScopeKey.trim()
        ? obj.sourceScopeKey.trim()
        : undefined;
    const sourceChatLabel =
      typeof obj.sourceChatLabel === "string" && obj.sourceChatLabel.trim()
        ? obj.sourceChatLabel.trim()
        : undefined;
    const grantedAt = typeof obj.grantedAt === "string" ? obj.grantedAt : "";
    out.push({
      senderId: id,
      ...(label ? { label } : {}),
      ...(sourceScopeKey ? { sourceScopeKey } : {}),
      ...(sourceChatLabel ? { sourceChatLabel } : {}),
      grantedAt,
    });
  }
  return out;
}
