/**
 * Dry-run test, revision history, and rollback API wrappers for World hook filters
 * (`/api/world/filters/:name/...`). Re-exported by `src/web/api.ts`.
 */
import { apiFetch } from "@prismshadow/penguin-web-plugin";
import type {
  WorldFilterRevisionRecord,
  WorldFilterRevisionStatus,
  WorldFilterSourceRecord,
  WorldFilterTestResult,
  WorldHookFilterDirection,
  WorldHookFilterOnError,
  WorldHookFilterRule,
  WorldInboundFilterKind,
} from "../shared/vocabulary.js";

export type {
  WorldFilterRevisionRecord,
  WorldFilterRevisionStatus,
  WorldFilterSourceRecord,
  WorldFilterTestResult,
};

/** Payload for creating or updating a passive hook filter rule (with optional local script scaffolding). */
export interface UpsertWorldFilterInput {
  name: string;
  scopeKey: string;
  direction?: WorldHookFilterDirection;
  bindingName?: string;
  kind?: WorldInboundFilterKind;
  config?: Record<string, unknown>;
  onError?: WorldHookFilterOnError;
  enabled?: boolean;
  scaffold?: boolean;
}

/** Response envelope returned by `POST /api/world/filters`. */
export interface UpsertWorldFilterResponse {
  ok?: boolean;
  filter: WorldHookFilterRule;
  filters?: WorldHookFilterRule[];
  scriptPath?: string;
}

/** Creates or updates a passive inbound/outbound hook filter rule. */
export function upsertWorldFilter(
  input: UpsertWorldFilterInput,
): Promise<UpsertWorldFilterResponse> {
  return apiFetch<UpsertWorldFilterResponse>("/api/world/filters", {
    method: "POST",
    body: {
      name: input.name,
      scopeKey: input.scopeKey,
      ...(input.direction !== undefined ? { direction: input.direction } : {}),
      ...(input.bindingName ? { bindingName: input.bindingName } : {}),
      ...(input.kind !== undefined ? { kind: input.kind } : {}),
      ...(input.config !== undefined ? { config: input.config } : {}),
      ...(input.onError !== undefined ? { onError: input.onError } : {}),
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      ...(input.scaffold !== undefined ? { scaffold: input.scaffold } : {}),
    },
    server: null,
  });
}

/** Request body for dry-running a persisted filter rule without side effects. */
export interface TestWorldFilterPayload {
  eventId?: string;
  scopeKey?: string;
  sample?: Record<string, unknown>;
}

/** Response envelope returned by `POST /api/world/filters/:name/test`. */
export interface TestWorldFilterResponse {
  ok: boolean;
  result: WorldFilterTestResult;
}

/** Response envelope returned by `GET /api/world/filters/:name/revisions`. */
export interface WorldFilterRevisionsResponse {
  ruleName: string;
  revisions: WorldFilterRevisionRecord[];
}

/** Response envelope returned by `POST /api/world/filters/:name/rollback`. */
export interface RollbackWorldFilterResponse {
  ok: boolean;
  ruleName: string;
  restoredRevision?: number;
  detail?: string;
}

/** Response envelope returned by `GET /api/world/filters/:name/source`. */
export interface WorldFilterSourceResponse {
  ok: boolean;
  source: WorldFilterSourceRecord;
}

/** Response envelope returned by `PUT /api/world/filters/:name/source`. */
export interface SaveWorldFilterSourceResponse {
  ok: boolean;
  source: WorldFilterSourceRecord & { revision: WorldFilterRevisionRecord };
}

/** Dry-runs a persisted filter rule against a sample payload without sending to any chat. */
export function testWorldFilter(
  name: string,
  payload: TestWorldFilterPayload = {},
): Promise<TestWorldFilterResponse> {
  return apiFetch<TestWorldFilterResponse>(
    `/api/world/filters/${encodeURIComponent(name)}/test`,
    {
      method: "POST",
      body: {
        ...(payload.eventId ? { eventId: payload.eventId } : {}),
        ...(payload.scopeKey ? { scopeKey: payload.scopeKey } : {}),
        ...(payload.sample ? { sample: payload.sample } : {}),
      },
      server: null,
    },
  );
}

/** Lists persisted script revisions for a filter rule (newest first). */
export function listWorldFilterRevisions(
  name: string,
  limit = 20,
): Promise<WorldFilterRevisionsResponse> {
  return apiFetch<WorldFilterRevisionsResponse>(
    `/api/world/filters/${encodeURIComponent(name)}/revisions`,
    {
      query: { limit },
      server: null,
    },
  );
}

/** Rolls a persisted filter rule back to the specified historical revision number. */
export function rollbackWorldFilterRevision(
  name: string,
  revision: number,
): Promise<RollbackWorldFilterResponse> {
  return apiFetch<RollbackWorldFilterResponse>(
    `/api/world/filters/${encodeURIComponent(name)}/rollback`,
    {
      method: "POST",
      body: { revision },
      server: null,
    },
  );
}

/** Reads the local UTF-8 script source of a persisted `command` hook filter rule. */
export function fetchWorldFilterSource(name: string): Promise<WorldFilterSourceResponse> {
  return apiFetch<WorldFilterSourceResponse>(
    `/api/world/filters/${encodeURIComponent(name)}/source`,
    { server: null },
  );
}

/** Syntax-checks and atomically saves edited script source for a persisted `command` filter rule. */
export function saveWorldFilterSource(
  name: string,
  content: string,
  note?: string,
): Promise<SaveWorldFilterSourceResponse> {
  return apiFetch<SaveWorldFilterSourceResponse>(
    `/api/world/filters/${encodeURIComponent(name)}/source`,
    {
      method: "PUT",
      body: {
        content,
        ...(note ? { note } : {}),
      },
      server: null,
    },
  );
}
