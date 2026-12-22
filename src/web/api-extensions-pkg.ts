/**
 * Typed HTTP client wrappers for Level 2 World Extension Packages,
 * declarative per-scope config, and extension-generated data files.
 * Re-exported by `src/web/api-extensions.ts` and `src/web/api.ts`.
 */
import { apiFetch } from "@prismshadow/penguin-web-plugin";
import type {
  WorldExtensionConfigField,
  WorldExtensionDataFileInfo,
  WorldExtensionPackInfo,
  WorldExtensionPackageFileInfo,
  WorldExtensionPackageKind,
  WorldExtensionRecord,
  WorldExtensionRevisionRecord,
  WorldExtensionRuntimeLogEntry,
  WorldExtensionRuntimeLogStats,
} from "../shared/vocabulary.js";

export type {
  WorldExtensionConfigField,
  WorldExtensionDataFileInfo,
  WorldExtensionPackInfo,
  WorldExtensionPackageFileInfo,
  WorldExtensionPackageKind,
  WorldExtensionRuntimeLogEntry,
  WorldExtensionRuntimeLogStats,
};

/** Response envelope for `GET /api/world/extensions/:name/files-source`. */
export interface WorldExtensionPackageFilesResponse {
  name: string;
  packageKind: WorldExtensionPackageKind;
  files: WorldExtensionPackageFileInfo[];
}

/** Response envelope for `GET /api/world/extensions/:name/files-source?relPath=...`. */
export interface WorldExtensionPackageFileSource {
  name: string;
  packageKind: WorldExtensionPackageKind;
  relPath: string;
  content: string;
  sha256: string;
  updatedAt: string;
}

/** Request payload for `PUT /api/world/extensions/:name/files-source`. */
export interface SaveWorldExtensionPackageFileInput {
  relPath: string;
  content: string;
  note?: string;
}

/** Response envelope for `PUT /api/world/extensions/:name/files-source`. */
export interface SaveWorldExtensionPackageFileResponse {
  extension: WorldExtensionRecord;
  relPath: string;
  sha256: string;
  revision?: WorldExtensionRevisionRecord;
}

/** One persisted scope override entry (object or scopeKey string) returned by `GET .../config`. */
export interface WorldExtensionConfigScopeEntry {
  scopeKey: string;
  config: Record<string, unknown>;
  updatedAt: string;
}

export type WorldExtensionConfigScopeItem = string | WorldExtensionConfigScopeEntry;

/** Response envelope for `GET /api/world/extensions/:name/config?scopeKey=...`. */
export interface WorldExtensionConfigResponse {
  name: string;
  scopeKey: string;
  schema: WorldExtensionConfigField[];
  effective: Record<string, unknown>;
  persisted: Record<string, unknown>;
  scopes: WorldExtensionConfigScopeItem[];
}

/** Request payload for `PATCH /api/world/extensions/:name/config`. */
export interface PatchWorldExtensionConfigInput {
  scopeKey?: string;
  config: Record<string, unknown>;
}

/** Response envelope for `PATCH /api/world/extensions/:name/config`. */
export interface PatchWorldExtensionConfigResponse {
  name: string;
  scopeKey: string;
  effective: Record<string, unknown>;
  persisted: Record<string, unknown>;
}

/** Response envelope for `GET /api/world/extensions/:name/data-files`. */
export interface WorldExtensionDataFilesResponse {
  name: string;
  files: WorldExtensionDataFileInfo[];
}

/** Builds the raw HTTP URL for an extension data file relative path. */
export function buildWorldExtensionDataFileUrl(name: string, relPath: string): string {
  const encodedPath = relPath
    .split("/")
    .filter((seg) => seg.length > 0)
    .map((seg) => encodeURIComponent(seg))
    .join("/");
  return `/api/world/extensions/${encodeURIComponent(name)}/data-files/${encodedPath}`;
}

/** Lists all files inside a World extension package (single-file or directory package). */
export function listWorldExtensionPackageFiles(
  name: string,
): Promise<WorldExtensionPackageFilesResponse> {
  return apiFetch<WorldExtensionPackageFilesResponse>(
    `/api/world/extensions/${encodeURIComponent(name)}/files-source`,
    { server: null },
  );
}

/** Reads the UTF-8 source content of a single file inside a World extension package. */
export function fetchWorldExtensionPackageFile(
  name: string,
  relPath: string,
): Promise<WorldExtensionPackageFileSource> {
  return apiFetch<WorldExtensionPackageFileSource>(
    `/api/world/extensions/${encodeURIComponent(name)}/files-source`,
    {
      query: { relPath },
      server: null,
    },
  );
}

/** Validates, saves, and hot-reloads a single file inside a World extension package. */
export function saveWorldExtensionPackageFile(
  name: string,
  input: SaveWorldExtensionPackageFileInput,
): Promise<SaveWorldExtensionPackageFileResponse> {
  return apiFetch<SaveWorldExtensionPackageFileResponse>(
    `/api/world/extensions/${encodeURIComponent(name)}/files-source`,
    {
      method: "PUT",
      body: {
        relPath: input.relPath,
        content: input.content,
        ...(input.note ? { note: input.note } : {}),
      },
      server: null,
    },
  );
}

/** Fetches the declarative config schema, effective/persisted values, and scope overrides. */
export function fetchWorldExtensionConfig(
  name: string,
  scopeKey = "*",
): Promise<WorldExtensionConfigResponse> {
  return apiFetch<WorldExtensionConfigResponse>(
    `/api/world/extensions/${encodeURIComponent(name)}/config`,
    {
      query: { scopeKey },
      server: null,
    },
  );
}

/** Updates persisted per-scope configuration values for a World extension. */
export function patchWorldExtensionConfig(
  name: string,
  input: PatchWorldExtensionConfigInput,
): Promise<PatchWorldExtensionConfigResponse> {
  return apiFetch<PatchWorldExtensionConfigResponse>(
    `/api/world/extensions/${encodeURIComponent(name)}/config`,
    {
      method: "PATCH",
      body: {
        ...(input.scopeKey !== undefined ? { scopeKey: input.scopeKey } : {}),
        config: input.config,
      },
      server: null,
    },
  );
}

/** Lists data/artifact files written by a World extension via `ctx.files`. */
export function listWorldExtensionDataFiles(
  name: string,
  prefix = "",
): Promise<WorldExtensionDataFilesResponse> {
  return apiFetch<WorldExtensionDataFilesResponse>(
    `/api/world/extensions/${encodeURIComponent(name)}/data-files`,
    {
      query: { prefix },
      server: null,
    },
  );
}

/** Fetches raw UTF-8 text content of an extension data file for inline preview. */
export async function fetchWorldExtensionDataFileText(
  nameOrUrl: string,
  relPath?: string,
): Promise<string> {
  const url =
    relPath !== undefined
      ? buildWorldExtensionDataFileUrl(nameOrUrl, relPath)
      : nameOrUrl;
  const res = await fetch(url, { credentials: "same-origin" });
  if (!res.ok) {
    throw new Error(`读取文件失败 (HTTP ${res.status})`);
  }
  return res.text();
}

/** Response envelope for `GET /api/world/extensions/packs`. */
export interface WorldExtensionPacksResponse {
  ok?: boolean;
  packs: WorldExtensionPackInfo[];
}

/** Optional install options for `POST /api/world/extensions/packs/:packId/install`. */
export interface InstallWorldExtensionPackInput {
  scopeKey?: string;
  overwrite?: boolean;
}

/** Response envelope for `POST /api/world/extensions/packs/:packId/install`. */
export interface InstallWorldExtensionPackResponse {
  ok: true;
  alreadyInstalled: boolean;
  extension: WorldExtensionRecord;
  pack: WorldExtensionPackInfo;
}

/** Response envelope for `GET /api/world/extensions/:name/logs`. */
export interface WorldExtensionLogsResponse {
  ok?: boolean;
  name: string;
  logs: WorldExtensionRuntimeLogEntry[];
  stats?: WorldExtensionRuntimeLogStats;
}

/** Lists curated ready-to-use World extension packs and their installation status. */
export function fetchWorldExtensionPacks(): Promise<WorldExtensionPacksResponse> {
  return apiFetch<WorldExtensionPacksResponse>("/api/world/extensions/packs", {
    server: null,
  });
}

/** Installs and enables a curated World extension pack in one click. */
export function installWorldExtensionPack(
  packId: string,
  opts: InstallWorldExtensionPackInput = {},
): Promise<InstallWorldExtensionPackResponse> {
  return apiFetch<InstallWorldExtensionPackResponse>(
    `/api/world/extensions/packs/${encodeURIComponent(packId)}/install`,
    {
      method: "POST",
      body: {
        ...(opts.scopeKey !== undefined ? { scopeKey: opts.scopeKey } : {}),
        ...(opts.overwrite !== undefined ? { overwrite: opts.overwrite } : {}),
      },
      server: null,
    },
  );
}

/** Fetches recent runtime invocation logs (decisions, durations, `ctx.log`, errors, stats) for an extension. */
export async function fetchWorldExtensionLogs(
  name: string,
  limit = 50,
): Promise<WorldExtensionLogsResponse> {
  const raw = await apiFetch<Partial<WorldExtensionLogsResponse> | null>(
    `/api/world/extensions/${encodeURIComponent(name)}/logs`,
    {
      query: { limit },
      server: null,
    },
  );
  return {
    ...(raw?.ok !== undefined ? { ok: raw.ok } : {}),
    name: raw?.name ?? name,
    logs: Array.isArray(raw?.logs) ? raw.logs : [],
    ...(raw?.stats ? { stats: raw.stats } : {}),
  };
}
