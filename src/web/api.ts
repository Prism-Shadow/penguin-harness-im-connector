/**
 * Typed HTTP client for the World Management API (`/api/world/...`).
 * Uses `@prismshadow/penguin-web-plugin`'s `apiFetch` exclusively.
 */
import { apiFetch } from "@prismshadow/penguin-web-plugin";
import type {
  WorldAccountCredentialsInput,
  WorldActivityEntry,
  WorldApprovalRecord,
  WorldBackMode,
  WorldBindingRecord,
  WorldChatKind,
  WorldCompatibilityResult,
  WorldCursorRecord,
  WorldDeliveryRecord,
  WorldDeliveryState,
  WorldEmitMode,
  WorldExplainRequest,
  WorldExplainResponse,
  WorldGroupJoinPolicy,
  WorldHistoryPolicy,
  WorldHookFilterDirection,
  WorldHookFilterOnError,
  WorldHookFilterRule,
  WorldInboundFilterKind,
  WorldInboundFilterRule,
  WorldOfflineCatchUpMode,
  WorldOnMode,
  WorldOverviewResponse,
  WorldPendingOwnerClaim,
  WorldPlatform,
  WorldQuestionOption,
  WorldQuestionRecord,
  WorldQuestionStatus,
  WorldRelaySessionResult,
  WorldRuntimeStatus,
  WorldScopeMessagesResponse,
  WorldSessionGranularity,
  WorldStopTurnResult,
  WorldTurnProgressMode,
  WorldWorkerRunRecord,
  WorldWorkerRunStatus,
} from "../shared/vocabulary.js";

export * from "./api-accounts";
export * from "./api-extensions";
export * from "./api-filters";
export {
  listWorldFilterPresets,
  createWorldFilterFromPreset,
  getWorldGlobalSettings,
  patchWorldGlobalSettings,
  rotateWorldWebhookSecret,
  type WorldFilterPresetItem,
  type ListWorldFilterPresetsResponse,
  type CreateWorldFilterFromPresetInput,
  type CreateWorldFilterFromPresetResponse,
  type WorldGitHubWebhookAccountStatus,
  type WorldGlobalSettings,
  type WorldGlobalSettingsResponse,
  type WorldSettingsResponse,
  type PatchWorldGlobalSettingsInput,
  type PatchWorldSettingsPayload,
  type RotateWorldWebhookSecretInput,
  type RotateWorldWebhookSecretResponse,
} from "./api-meta";

export type {
  WorldAccountCredentialsInput,
  WorldCursorRecord,
  WorldGroupJoinPolicy,
  WorldHookFilterDirection,
  WorldHookFilterOnError,
  WorldHookFilterRule,
  WorldInboundFilterKind,
  WorldInboundFilterRule,
  WorldOfflineCatchUpMode,
  WorldPendingOwnerClaim,
  WorldQuestionOption,
  WorldQuestionRecord,
  WorldQuestionStatus,
  WorldRelaySessionResult,
  WorldSessionGranularity,
  WorldStopTurnResult,
  WorldTurnProgressMode,
  WorldWorkerRunRecord,
  WorldWorkerRunStatus,
};

/** Fetches the aggregated World workspace snapshot (bots, scopes, bindings, approvals, filters, runtime). */
export async function getWorldOverview(): Promise<WorldOverviewResponse> {
  const raw = await apiFetch<Partial<WorldOverviewResponse> | null>("/api/world/overview", {
    server: null,
  });
  return {
    ...(raw ?? {}),
    bots: Array.isArray(raw?.bots) ? raw.bots : [],
    scopes: Array.isArray(raw?.scopes) ? raw.scopes : [],
    bindings: Array.isArray(raw?.bindings) ? raw.bindings : [],
    accounts: Array.isArray(raw?.accounts) ? raw.accounts : [],
    approvals: Array.isArray(raw?.approvals) ? raw.approvals : [],
    ...(Array.isArray(raw?.deliveries) ? { deliveries: raw.deliveries } : {}),
    ...(Array.isArray(raw?.discoveredScopes) ? { discoveredScopes: raw.discoveredScopes } : {}),
    ...(Array.isArray(raw?.cursors) ? { cursors: raw.cursors } : {}),
    ...(Array.isArray(raw?.pendingOwners) ? { pendingOwners: raw.pendingOwners } : {}),
    ...(Array.isArray(raw?.filters) ? { filters: raw.filters } : {}),
    ...(Array.isArray(raw?.extensions) ? { extensions: raw.extensions } : {}),
    ...(Array.isArray(raw?.commands) ? { commands: raw.commands } : {}),
    ...(Array.isArray(raw?.workers) ? { workers: raw.workers } : {}),
    ...(Array.isArray(raw?.questions) ? { questions: raw.questions } : {}),
    recentActivity: Array.isArray(raw?.recentActivity) ? raw.recentActivity : [],
  };
}

/** Query filters accepted by `listWorldFilters`. */
export interface ListWorldFiltersQuery {
  direction?: WorldHookFilterDirection;
  scopeKey?: string;
  bindingName?: string;
}

/** Lists passive inbound/outbound hook filter rules with optional direction/scope/binding filters. */
export function listWorldFilters(
  filter: ListWorldFiltersQuery = {},
): Promise<{ filters: WorldHookFilterRule[]; count?: number }> {
  return apiFetch("/api/world/filters", {
    query: {
      ...(filter.direction ? { direction: filter.direction } : {}),
      ...(filter.scopeKey ? { scopeKey: filter.scopeKey } : {}),
      ...(filter.bindingName ? { bindingName: filter.bindingName } : {}),
    },
    server: null,
  });
}

export {
  upsertWorldFilter as upsertWorldInboundFilter,
  type UpsertWorldFilterInput as UpsertWorldInboundFilterInput,
} from "./api-filters";

/** Removes a passive hook filter rule by unique name. */
export function deleteWorldFilter(
  name: string,
): Promise<{ ok: true; name: string; removed?: boolean }> {
  return apiFetch(`/api/world/filters/${encodeURIComponent(name)}`, {
    method: "DELETE",
    server: null,
  });
}

export const deleteWorldInboundFilter = deleteWorldFilter;

/** Lists active and recent background worker runs tracked by World runtime. */
export function getWorldWorkers(): Promise<{ workers: WorldWorkerRunRecord[]; count?: number }> {
  return apiFetch("/api/world/runtime/workers", { server: null });
}

/** Fetches recent World runtime activity log entries, optionally filtered by scope. */
export function getWorldActivity(
  opts: { scopeKey?: string; limit?: number } = {},
): Promise<{ activities: WorldActivityEntry[]; count: number }> {
  return apiFetch("/api/world/runtime/activity", {
    query: {
      ...(opts.scopeKey ? { scopeKey: opts.scopeKey } : {}),
      ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
    },
    server: null,
  });
}

/** Splits a shared-session scope into its own dedicated independent host session. */
export function splitScopeIndependent(scopeKey: string): Promise<{
  binding: WorldBindingRecord;
  newSessionId: string;
  previousSessionId?: string;
  summary: string;
}> {
  return apiFetch(`/api/world/scopes/${encodeURIComponent(scopeKey)}/split-independent`, {
    method: "POST",
    server: null,
  });
}

/** Opens a local approval request to authorize cross-group context sharing. */
export function requestCrossGroupShare(
  scopeKey: string,
  targetScopeKey?: string,
): Promise<{ approval: WorldApprovalRecord }> {
  return apiFetch(`/api/world/scopes/${encodeURIComponent(scopeKey)}/request-share`, {
    method: "POST",
    body: targetScopeKey ? { targetScopeKey } : {},
    server: null,
  });
}

/** Fetches live runtime status counters and protocol capabilities. */
export function getWorldRuntimeStatus(): Promise<WorldRuntimeStatus> {
  return apiFetch<WorldRuntimeStatus>("/api/world/runtime/status", { server: null });
}

/** Dry-runs message routing and explains which rule, filter, or guard would fire. */
export function explainWorldRouting(body: WorldExplainRequest): Promise<WorldExplainResponse> {
  return apiFetch<WorldExplainResponse>("/api/world/runtime/explain", {
    method: "POST",
    body,
    server: null,
  });
}

/** Lists recent outbound delivery receipts and state summary counters. */
export function getWorldDeliveries(
  opts: { scopeKey?: string; bindingName?: string; state?: WorldDeliveryState; limit?: number } = {},
): Promise<{
  deliveries: WorldDeliveryRecord[];
  count: number;
  summary: Record<WorldDeliveryState, number>;
}> {
  return apiFetch("/api/world/runtime/deliveries", {
    query: {
      ...(opts.scopeKey ? { scopeKey: opts.scopeKey } : {}),
      ...(opts.bindingName ? { bindingName: opts.bindingName } : {}),
      ...(opts.state ? { state: opts.state } : {}),
      ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
    },
    server: null,
  });
}

/** Reads locally cached message history for a specific chat scope. */
export function getScopeMessages(
  scopeKey: string,
  opts: { limit?: number; since?: number } = {},
): Promise<WorldScopeMessagesResponse> {
  return apiFetch<WorldScopeMessagesResponse>(
    `/api/world/scopes/${encodeURIComponent(scopeKey)}/messages`,
    {
      query: {
        limit: opts.limit ?? 30,
        ...(opts.since !== undefined ? { since: opts.since } : {}),
      },
      server: null,
    },
  );
}

/** Purges all locally cached messages stored for a specific chat scope. */
export function purgeScopeMessages(
  scopeKey: string,
): Promise<{ ok: true; scopeKey: string; deleted: number }> {
  return apiFetch(`/api/world/scopes/${encodeURIComponent(scopeKey)}/messages`, {
    method: "DELETE",
    server: null,
  });
}

/** Updates local history retention settings (enable, max messages, TTL) for a scope. */
export function setScopeHistoryPolicy(
  scopeKey: string,
  body: { retain: boolean; maxMessages?: number; ttlMs?: number; purgeOnDisable?: boolean },
): Promise<{ policy: WorldHistoryPolicy }> {
  return apiFetch(`/api/world/scopes/${encodeURIComponent(scopeKey)}/history-policy`, {
    method: "POST",
    body,
    server: null,
  });
}

/** Request payload for creating a new scope-to-session binding rule. */
export interface CreateWorldBindingPayload {
  name?: string;
  scopeKey: string;
  sessionId: string;
  botId: string;
  platform: WorldPlatform;
  chatKind?: WorldChatKind;
  chatLabel: string;
  topicLabel?: string;
  on?: WorldOnMode;
  observe?: boolean;
  back?: WorldBackMode;
  emit?: WorldEmitMode;
  split?: boolean;
  markdown?: boolean;
  retainHistory?: boolean;
  allowProactiveTool?: boolean;
  syncDesktopOutput?: boolean;
  inboundFilter?: string;
  outboundFilter?: string;
  offlineCatchUp?: WorldOfflineCatchUpMode;
  enabled?: boolean;
}

/** Creates a new scope-to-session binding rule and returns compatibility diagnostics. */
export function createWorldBinding(
  body: CreateWorldBindingPayload,
): Promise<{ binding: WorldBindingRecord; compatibility?: WorldCompatibilityResult }> {
  return apiFetch("/api/world/bindings", { method: "POST", body, server: null });
}

/** Partial update payload for patching an existing binding rule. */
export interface PatchWorldBindingPayload {
  sessionId?: string;
  chatLabel?: string;
  topicLabel?: string | null;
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
  enabled?: boolean;
}

/** Updates an existing binding rule by name. */
export function patchWorldBinding(
  name: string,
  body: PatchWorldBindingPayload,
): Promise<{ binding: WorldBindingRecord; compatibility?: WorldCompatibilityResult }> {
  return apiFetch(`/api/world/bindings/${encodeURIComponent(name)}`, {
    method: "PATCH",
    body,
    server: null,
  });
}

/** Deletes a binding rule by name, optionally purging cached scope history. */
export function deleteWorldBinding(
  name: string,
  opts: { purgeHistory?: boolean } = {},
): Promise<{ ok: true; name: string }> {
  return apiFetch(`/api/world/bindings/${encodeURIComponent(name)}`, {
    method: "DELETE",
    query: opts.purgeHistory ? { purgeHistory: "true" } : undefined,
    server: null,
  });
}

/** Requests cancellation of the currently running AI turn in a chat scope. */
export function stopWorldScopeTurn(
  scopeKey: string,
  sessionId?: string,
  reason?: string,
): Promise<WorldStopTurnResult> {
  return apiFetch<WorldStopTurnResult>("/api/world/runtime/stop", {
    method: "POST",
    body: {
      scopeKey,
      ...(sessionId ? { sessionId } : {}),
      ...(reason ? { reason } : {}),
    },
    server: null,
  });
}

/** Hands over an active AI session from one chat scope to another. */
export function relayWorldSession(
  fromScopeKey: string,
  toScopeKey: string,
  force?: boolean,
): Promise<WorldRelaySessionResult> {
  return apiFetch<WorldRelaySessionResult>("/api/world/runtime/relay", {
    method: "POST",
    body: {
      fromScopeKey,
      toScopeKey,
      ...(force !== undefined ? { force } : {}),
    },
    server: null,
  });
}

export interface AnswerWorldQuestionResponse {
  ok: boolean;
  duplicate?: boolean;
  question: WorldQuestionRecord;
  summary: string;
}

/** Submits a desktop user's chosen option for a pending World interactive question. */
export function answerWorldQuestion(
  questionId: string,
  optionId: string,
): Promise<AnswerWorldQuestionResponse> {
  return apiFetch<AnswerWorldQuestionResponse>(
    `/api/world/runtime/questions/${encodeURIComponent(questionId)}/answer`,
    {
      method: "POST",
      body: { optionId, answeredBy: "local_desktop" },
      server: null,
    },
  );
}

const WORLD_MEDIA_UPLOAD_MAX_BYTES = 20 * 1024 * 1024;

export interface WorldUploadedMedia {
  filePath: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  kind: "image" | "file";
}

async function encodeFileToBase64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const chunks: string[] = [];
  for (let i = 0; i < bytes.length; i += 0x8000) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, Math.min(i + 0x8000, bytes.length))));
  }
  return btoa(chunks.join(""));
}

/** Uploads an image or document attachment to local World staging storage (<= 20 MB). */
export async function uploadWorldMedia(file: File): Promise<WorldUploadedMedia> {
  if (file.size <= 0) throw new Error("上传文件内容为空。");
  if (file.size > WORLD_MEDIA_UPLOAD_MAX_BYTES) throw new Error("单个上传文件大小不能超过 20 MB。");
  const dataBase64 = await encodeFileToBase64(file);
  const res = await apiFetch<{ ok: boolean; upload: WorldUploadedMedia }>("/api/world/runtime/upload", {
    method: "POST",
    body: { fileName: file.name, ...(file.type ? { mimeType: file.type } : {}), dataBase64 },
    server: null,
  });
  return res.upload;
}

/** Dismisses an unbound discovered scope entry from the World discovery list. */
export function deleteDiscoveredWorldScope(
  scopeKey: string,
): Promise<{ ok: boolean; scopeKey: string; deleted: boolean }> {
  return apiFetch("/api/world/discovered-scopes", { method: "DELETE", query: { scopeKey }, server: null });
}
