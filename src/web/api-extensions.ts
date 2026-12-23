/**
 * Typed HTTP client wrappers for the World Extension Runtime API
 * (`/api/world/extensions/...` and `/api/world/commands`).
 * Re-exported by `src/web/api.ts`.
 */
import { apiFetch } from "@prismshadow/penguin-web-plugin";
import type {
  WorldExtensionBundle,
  WorldExtensionDryRunInput,
  WorldExtensionDryRunResult,
  WorldExtensionDryRunStepResult,
  WorldExtensionImportInspection,
  WorldExtensionKvEntry,
  WorldExtensionMode,
  WorldExtensionRecord,
  WorldExtensionRestrictedIsolationInfo,
  WorldExtensionRevisionRecord,
  WorldExtensionRevisionSource,
  WorldExtensionScopePolicy,
  WorldExtensionScopePolicyMode,
  WorldExtensionSecurityFinding,
  WorldExtensionTemplateInfo,
  WorldRegisteredCommandInfo,
} from "../shared/vocabulary.js";

export * from "./api-extensions-pkg";

export type {
  WorldExtensionBundle,
  WorldExtensionDryRunInput,
  WorldExtensionDryRunResult,
  WorldExtensionDryRunStepResult,
  WorldExtensionImportInspection,
  WorldExtensionKvEntry,
  WorldExtensionMode,
  WorldExtensionRecord,
  WorldExtensionRestrictedIsolationInfo,
  WorldExtensionRevisionRecord,
  WorldExtensionScopePolicy,
  WorldExtensionScopePolicyMode,
  WorldExtensionSecurityFinding,
  WorldExtensionTemplateInfo,
  WorldRegisteredCommandInfo,
};

/** Response envelope for `GET /api/world/extensions`. */
export interface ListWorldExtensionsResponse {
  ok?: boolean;
  extensions: WorldExtensionRecord[];
  commands: WorldRegisteredCommandInfo[];
  templates: WorldExtensionTemplateInfo[];
  restrictedIsolation?: WorldExtensionRestrictedIsolationInfo;
}

/** Request payload for `POST /api/world/extensions`. */
export interface CreateWorldExtensionInput {
  name: string;
  sourceCode?: string;
  templateId?: string;
  scopeKey?: string;
  title?: string;
  description?: string;
  mode?: WorldExtensionMode;
  enabled?: boolean;
  note?: string;
  source?: WorldExtensionRevisionSource;
}

/** Response envelope for `POST /api/world/extensions`. */
export interface CreateWorldExtensionResponse {
  extension: WorldExtensionRecord;
  revision: WorldExtensionRevisionRecord;
}

/** Response envelope for `GET /api/world/extensions/:name/source`. */
export interface WorldExtensionSourceRecord {
  name: string;
  filePath: string;
  content: string;
  sha256: string;
  activeRevision: number;
  updatedAt: string;
}

/** Request payload for `PUT /api/world/extensions/:name/source`. */
export interface SaveWorldExtensionSourceInput {
  content: string;
  note?: string;
  scopeKey?: string;
  mode?: WorldExtensionMode;
  enabled?: boolean;
  title?: string;
  description?: string;
}

/** Response envelope for `PUT /api/world/extensions/:name/source`. */
export interface SaveWorldExtensionSourceResponse {
  extension: WorldExtensionRecord;
  revision: WorldExtensionRevisionRecord;
  source: WorldExtensionSourceRecord;
}

/** Request payload for `PATCH /api/world/extensions/:name`. */
export interface PatchWorldExtensionInput {
  enabled?: boolean;
  mode?: WorldExtensionMode;
  scopeKey?: string;
  scopePolicy?: WorldExtensionScopePolicy | null;
}

/** Lists all persisted World extensions, registered commands, and starter templates. */
export function listWorldExtensions(): Promise<ListWorldExtensionsResponse> {
  return apiFetch<ListWorldExtensionsResponse>("/api/world/extensions", { server: null });
}

/** Creates a new World extension from a starter template or custom source code. */
export function createWorldExtension(
  input: CreateWorldExtensionInput,
): Promise<CreateWorldExtensionResponse> {
  return apiFetch<CreateWorldExtensionResponse>("/api/world/extensions", {
    method: "POST",
    body: {
      name: input.name,
      ...(input.sourceCode !== undefined ? { sourceCode: input.sourceCode } : {}),
      ...(input.templateId !== undefined ? { templateId: input.templateId } : {}),
      ...(input.scopeKey !== undefined ? { scopeKey: input.scopeKey } : {}),
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.mode !== undefined ? { mode: input.mode } : {}),
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      ...(input.note !== undefined ? { note: input.note } : {}),
      ...(input.source !== undefined ? { source: input.source } : {}),
    },
    server: null,
  });
}

/** Reads the current UTF-8 source code and revision metadata for a World extension. */
export function fetchWorldExtensionSource(name: string): Promise<WorldExtensionSourceRecord> {
  return apiFetch<WorldExtensionSourceRecord>(
    `/api/world/extensions/${encodeURIComponent(name)}/source`,
    { server: null },
  );
}

/** Syntax-checks, atomically saves, snapshots, and hot-reloads a World extension's source code. */
export function saveWorldExtensionSource(
  name: string,
  input: SaveWorldExtensionSourceInput,
): Promise<SaveWorldExtensionSourceResponse> {
  return apiFetch<SaveWorldExtensionSourceResponse>(
    `/api/world/extensions/${encodeURIComponent(name)}/source`,
    {
      method: "PUT",
      body: {
        content: input.content,
        ...(input.note ? { note: input.note } : {}),
        ...(input.scopeKey !== undefined ? { scopeKey: input.scopeKey } : {}),
        ...(input.mode !== undefined ? { mode: input.mode } : {}),
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
      },
      server: null,
    },
  );
}

/** Patches operational metadata (`enabled`, `mode`, `scopeKey`, `scopePolicy`) of a World extension. */
export function patchWorldExtension(
  name: string,
  input: PatchWorldExtensionInput,
): Promise<{ extension: WorldExtensionRecord }> {
  return apiFetch<{ extension: WorldExtensionRecord }>(
    `/api/world/extensions/${encodeURIComponent(name)}`,
    {
      method: "PATCH",
      body: {
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        ...(input.mode !== undefined ? { mode: input.mode } : {}),
        ...(input.scopeKey !== undefined ? { scopeKey: input.scopeKey } : {}),
        ...(input.scopePolicy !== undefined ? { scopePolicy: input.scopePolicy } : {}),
      },
      server: null,
    },
  );
}

/** Deletes a World extension by name. */
export function deleteWorldExtension(
  name: string,
): Promise<{ ok: true; deleted: boolean }> {
  return apiFetch<{ ok: true; deleted: boolean }>(
    `/api/world/extensions/${encodeURIComponent(name)}`,
    {
      method: "DELETE",
      server: null,
    },
  );
}

/** Hot-reloads a World extension in the persistent extension host worker. */
export function reloadWorldExtension(
  name: string,
): Promise<{ ok: true; extension: WorldExtensionRecord }> {
  return apiFetch<{ ok: true; extension: WorldExtensionRecord }>(
    `/api/world/extensions/${encodeURIComponent(name)}/reload`,
    {
      method: "POST",
      server: null,
    },
  );
}

/** Lists persisted SQLite revision snapshots for a World extension (newest first). */
export function listWorldExtensionRevisions(
  name: string,
  limit = 20,
): Promise<{ revisions: WorldExtensionRevisionRecord[] }> {
  return apiFetch<{ revisions: WorldExtensionRevisionRecord[] }>(
    `/api/world/extensions/${encodeURIComponent(name)}/revisions`,
    {
      query: { limit },
      server: null,
    },
  );
}

/** Rolls a World extension back to a previous revision snapshot. */
export function rollbackWorldExtensionRevision(
  name: string,
  revision: number,
): Promise<{ extension: WorldExtensionRecord; revision: WorldExtensionRevisionRecord }> {
  return apiFetch<{ extension: WorldExtensionRecord; revision: WorldExtensionRevisionRecord }>(
    `/api/world/extensions/${encodeURIComponent(name)}/rollback`,
    {
      method: "POST",
      body: { revision },
      server: null,
    },
  );
}

/** Dry-runs a World extension against a synthetic or recent event with zero side effects. */
export async function dryRunWorldExtension(
  name: string,
  input: WorldExtensionDryRunInput = {},
): Promise<WorldExtensionDryRunResult> {
  const raw = await apiFetch<
    WorldExtensionDryRunResult | { ok?: boolean; result?: WorldExtensionDryRunResult }
  >(`/api/world/extensions/${encodeURIComponent(name)}/dry-run`, {
    method: "POST",
    body: {
      ...input,
      ...(input.scopeKey !== undefined ? { scopeKey: input.scopeKey } : {}),
      ...(input.mockSessionText !== undefined ? { mockSessionText: input.mockSessionText } : {}),
      ...(input.buttonId !== undefined ? { buttonId: input.buttonId } : {}),
      ...(input.mockAttachment !== undefined ? { mockAttachment: input.mockAttachment } : {}),
      ...(input.steps !== undefined ? { steps: input.steps } : {}),
    },
    server: null,
  });
  if (raw && typeof raw === "object" && "result" in raw && raw.result) {
    return raw.result;
  }
  return raw as WorldExtensionDryRunResult;
}

/** Lists read-only KV state entries persisted by a World extension. */
export function listWorldExtensionKv(
  name: string,
  opts: { scopeKey?: string; prefix?: string } = {},
): Promise<{ entries: WorldExtensionKvEntry[] }> {
  return apiFetch<{ entries: WorldExtensionKvEntry[] }>(
    `/api/world/extensions/${encodeURIComponent(name)}/kv`,
    {
      query: {
        ...(opts.scopeKey ? { scopeKey: opts.scopeKey } : {}),
        ...(opts.prefix ? { prefix: opts.prefix } : {}),
      },
      server: null,
    },
  );
}

/** Lists all registered slash commands (built-in + enabled extensions), optionally filtered by scope. */
export function listWorldCommands(
  scopeKey?: string,
): Promise<{ commands: WorldRegisteredCommandInfo[] }> {
  return apiFetch<{ commands: WorldRegisteredCommandInfo[] }>("/api/world/commands", {
    query: scopeKey ? { scopeKey } : undefined,
    server: null,
  });
}
