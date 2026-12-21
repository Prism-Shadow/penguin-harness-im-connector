/**
 * Dry-run test, revision history, and rollback API wrappers for World hook filters
 * (`/api/world/filters/:name/...`). Re-exported by `src/web/api.ts`.
 */
import { apiFetch } from "@prismshadow/penguin-web-plugin";
import type {
  WorldFilterRevisionRecord,
  WorldFilterRevisionStatus,
  WorldFilterTestResult,
} from "../shared/vocabulary.js";

export type { WorldFilterRevisionRecord, WorldFilterRevisionStatus, WorldFilterTestResult };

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
