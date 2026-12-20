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
  type PatchWorldGlobalSettingsInput,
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
    ...(Array.isArray(raw?.workers) ? { workers: raw.workers } : {}),
    ...(Array.isArray(raw?.questions) ? { questions: raw.questions } : {}),
    recentActivity: Array.isArray(raw?.recentActivity) ? raw.recentActivity : [],
  };
}

export interface ListWorldFiltersQuery {
  direction?: WorldHookFilterDirection;
  scopeKey?: string;
  bindingName?: string;
}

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

export interface UpsertWorldFilterInput {
  name: string;
  scopeKey: string;
  direction?: WorldHookFilterDirection;
  bindingName?: string;
  kind: WorldInboundFilterKind;
  config?: Record<string, unknown>;
  onError?: WorldHookFilterOnError;
  enabled?: boolean;
}

export type UpsertWorldInboundFilterInput = UpsertWorldFilterInput;

export function upsertWorldFilter(
  input: UpsertWorldFilterInput,
): Promise<{ filter: WorldHookFilterRule; filters?: WorldHookFilterRule[] }> {
  return apiFetch("/api/world/filters", {
    method: "POST",
    body: {
      name: input.name,
      scopeKey: input.scopeKey,
      ...(input.direction !== undefined ? { direction: input.direction } : {}),
      ...(input.bindingName ? { bindingName: input.bindingName } : {}),
      kind: input.kind,
      ...(input.config !== undefined ? { config: input.config } : {}),
      ...(input.onError !== undefined ? { onError: input.onError } : {}),
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
    },
    server: null,
  });
}

export const upsertWorldInboundFilter = upsertWorldFilter;

export function deleteWorldFilter(
  name: string,
): Promise<{ ok: true; name: string; removed?: boolean }> {
  return apiFetch(`/api/world/filters/${encodeURIComponent(name)}`, {
    method: "DELETE",
    server: null,
  });
}

export const deleteWorldInboundFilter = deleteWorldFilter;

export function getWorldWorkers(): Promise<{ workers: WorldWorkerRunRecord[]; count?: number }> {
  return apiFetch("/api/world/runtime/workers", { server: null });
}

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

export function getWorldRuntimeStatus(): Promise<WorldRuntimeStatus> {
  return apiFetch<WorldRuntimeStatus>("/api/world/runtime/status", { server: null });
}

export function explainWorldRouting(body: WorldExplainRequest): Promise<WorldExplainResponse> {
  return apiFetch<WorldExplainResponse>("/api/world/runtime/explain", {
    method: "POST",
    body,
    server: null,
  });
}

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

export function purgeScopeMessages(
  scopeKey: string,
): Promise<{ ok: true; scopeKey: string; deleted: number }> {
  return apiFetch(`/api/world/scopes/${encodeURIComponent(scopeKey)}/messages`, {
    method: "DELETE",
    server: null,
  });
}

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
  enabled?: boolean;
}

export function createWorldBinding(
  body: CreateWorldBindingPayload,
): Promise<{ binding: WorldBindingRecord; compatibility?: WorldCompatibilityResult }> {
  return apiFetch("/api/world/bindings", { method: "POST", body, server: null });
}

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
  enabled?: boolean;
}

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
