/**
 * SQLite store for World Extensions (`world_extensions`), rolling 20-revision
 * local content snapshots (`world_extension_revisions`), and per-extension
 * per-scope isolated key-value storage (`world_extension_kv`).
 *
 * Strict L1 module: imports only `node:sqlite`, `./world-db.js`, and L0 vocabulary.
 */

import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { parseJsonObject } from "./world-db.js";
import {
  normalizeWorldExtensionConfigSchema,
  type WorldExtensionKvEntry,
  type WorldExtensionManifest,
  type WorldExtensionMode,
  type WorldExtensionPackageKind,
  type WorldExtensionRecord,
  type WorldExtensionRevisionRecord,
  type WorldExtensionRevisionSource,
  type WorldExtensionRevisionStatus,
  type WorldExtensionScheduleSpec,
  type WorldExtensionScopePolicy,
  type WorldExtensionStatus,
} from "../shared/vocabulary.js";

export interface WorldExtensionConfigRecord {
  extName: string;
  scopeKey: string;
  config: Record<string, unknown>;
  updatedAt: string;
}

const MAX_REVISIONS_PER_EXTENSION = 20;

export interface UpsertWorldExtensionInput {
  name: string;
  title?: string;
  description?: string;
  filePath: string;
  scopeKey?: string;
  scopePolicy?: WorldExtensionScopePolicy | null;
  enabled?: boolean;
  mode?: WorldExtensionMode;
  status?: WorldExtensionStatus;
  consecutiveFailures?: number;
  activeRevision?: number;
  manifest?: WorldExtensionManifest;
  packageKind?: WorldExtensionPackageKind;
  lastError?: string | null;
}

export interface PatchWorldExtensionInput {
  title?: string;
  description?: string;
  filePath?: string;
  scopeKey?: string;
  scopePolicy?: WorldExtensionScopePolicy | null;
  enabled?: boolean;
  mode?: WorldExtensionMode;
  status?: WorldExtensionStatus;
  consecutiveFailures?: number;
  activeRevision?: number;
  manifest?: WorldExtensionManifest;
  packageKind?: WorldExtensionPackageKind;
  lastError?: string | null;
}

export interface RecordExtensionRevisionInput {
  extName: string;
  contentSha256: string;
  sourceCode: string;
  version?: string;
  files?: Record<string, string>;
  changedFiles?: string[];
  note?: string;
  source?: WorldExtensionRevisionSource;
  status?: WorldExtensionRevisionStatus;
}

function normalizeMode(raw: unknown): WorldExtensionMode {
  return raw === "restricted" ? "restricted" : "standard";
}

function normalizeStatus(raw: unknown): WorldExtensionStatus {
  if (raw === "tripped" || raw === "error" || raw === "disabled") return raw;
  return "active";
}

function normalizeRevisionSource(raw: unknown): WorldExtensionRevisionSource {
  if (raw === "ai" || raw === "rollback" || raw === "template") return raw;
  return "local";
}

function normalizeRevisionStatus(raw: unknown): WorldExtensionRevisionStatus {
  if (raw === "active" || raw === "tripped") return raw;
  return "history";
}

function parseScopePolicyJson(raw: unknown): WorldExtensionScopePolicy | undefined {
  const obj = typeof raw === "string" ? parseJsonObject(raw) : raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  if (!obj) return undefined;
  const mode = obj.mode;
  if (mode !== "all" && mode !== "only" && mode !== "except") return undefined;
  const rawScopes = Array.isArray(obj.scopes) ? obj.scopes : [];
  const scopes: string[] = [];
  const seen = new Set<string>();
  for (const item of rawScopes) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    scopes.push(trimmed);
  }
  return { mode, scopes };
}

function parseManifestSchedules(raw: unknown): WorldExtensionScheduleSpec[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: WorldExtensionScheduleSpec[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    if (!id) continue;
    const spec: WorldExtensionScheduleSpec = { id };
    if (typeof rec.intervalMs === "number" && Number.isFinite(rec.intervalMs) && rec.intervalMs > 0) {
      spec.intervalMs = Math.floor(rec.intervalMs);
    }
    if (typeof rec.cron === "string" && rec.cron.trim()) {
      spec.cron = rec.cron.trim();
    }
    if (typeof rec.timezone === "string" && rec.timezone.trim()) {
      spec.timezone = rec.timezone.trim();
    }
    if (typeof rec.catchUpWindowMs === "number" && Number.isFinite(rec.catchUpWindowMs) && rec.catchUpWindowMs >= 0) {
      spec.catchUpWindowMs = Math.floor(rec.catchUpWindowMs);
    }
    if (typeof rec.description === "string" && rec.description.trim()) {
      spec.description = rec.description.trim();
    }
    out.push(spec);
  }
  return out.length > 0 ? out : undefined;
}

function parseManifest(raw: unknown, fallbackName: string, fallbackTitle: string): WorldExtensionManifest {
  const obj = parseJsonObject(raw);
  const hooks = Array.isArray(obj.hooks)
    ? obj.hooks.filter((h): h is WorldExtensionManifest["hooks"][number] => typeof h === "string")
    : [];
  const commands = Array.isArray(obj.commands) ? obj.commands : undefined;
  const schedules = parseManifestSchedules(obj.schedules);
  const entry = typeof obj.entry === "string" && obj.entry.trim() ? obj.entry.trim() : undefined;
  const packageKind: WorldExtensionPackageKind | undefined =
    obj.packageKind === "directory" || obj.packageKind === "single_file" ? obj.packageKind : undefined;
  const configSchema = normalizeWorldExtensionConfigSchema(obj.configSchema);
  const priority =
    typeof obj.priority === "number" && Number.isFinite(obj.priority) ? obj.priority : undefined;
  const observe = obj.observe === true ? true : undefined;
  return {
    name: typeof obj.name === "string" && obj.name.trim() ? obj.name : fallbackName,
    title: typeof obj.title === "string" && obj.title.trim() ? obj.title : fallbackTitle,
    version: typeof obj.version === "string" && obj.version.trim() ? obj.version : "1.0.0",
    description: typeof obj.description === "string" ? obj.description : "",
    hooks,
    ...(commands ? { commands: commands as WorldExtensionManifest["commands"] } : {}),
    ...(schedules ? { schedules: schedules as WorldExtensionManifest["schedules"] } : {}),
    ...(entry ? { entry } : {}),
    ...(packageKind ? { packageKind } : {}),
    ...(configSchema ? { configSchema } : {}),
    ...(priority !== undefined ? { priority } : {}),
    ...(observe ? { observe } : {}),
  };
}

function mapExtensionRow(row: Record<string, unknown>): WorldExtensionRecord {
  const name = String(row.name ?? "");
  const title = String(row.title ?? name);
  const filePath = String(row.file_path ?? "");
  const manifest = parseManifest(row.manifest_json, name, title);
  const packageKind: WorldExtensionPackageKind = manifest.packageKind ?? "single_file";
  const packageDir = packageKind === "directory" && filePath ? path.dirname(filePath) : undefined;
  const lastError =
    typeof row.last_error === "string" && row.last_error.trim() !== ""
      ? row.last_error.trim()
      : undefined;
  const scopePolicy = parseScopePolicyJson(row.scope_policy_json);
  return {
    name,
    title,
    description: String(row.description ?? ""),
    filePath,
    scopeKey: String(row.scope_key ?? "*"),
    ...(scopePolicy ? { scopePolicy } : {}),
    enabled: Number(row.enabled ?? 1) !== 0,
    mode: normalizeMode(row.mode),
    status: normalizeStatus(row.status),
    consecutiveFailures: Number(row.consecutive_failures ?? 0),
    activeRevision: Number(row.active_revision ?? 1),
    manifest,
    packageKind,
    ...(packageDir ? { packageDir } : {}),
    ...(lastError ? { lastError } : {}),
    createdAt: String(row.created_at ?? ""),
    updatedAt: String(row.updated_at ?? ""),
  };
}

function parseRevisionFilesJson(raw: unknown): Record<string, string> | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string") out[k] = v;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  } catch {
    return undefined;
  }
}

function parseChangedFilesJson(raw: unknown): string[] | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return undefined;
    const out = parsed.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
    return out.length > 0 ? out : undefined;
  } catch {
    return undefined;
  }
}

function computeChangedFilesBetweenMaps(
  prevFiles: Record<string, string> | undefined,
  nextFiles: Record<string, string> | undefined,
): string[] | undefined {
  if (!nextFiles) return undefined;
  const allKeys = new Set<string>([
    ...Object.keys(prevFiles ?? {}),
    ...Object.keys(nextFiles),
  ]);
  const changed: string[] = [];
  for (const key of allKeys) {
    if ((prevFiles?.[key] ?? undefined) !== (nextFiles[key] ?? undefined)) {
      changed.push(key);
    }
  }
  changed.sort((a, b) => a.localeCompare(b));
  return changed.length > 0 ? changed : undefined;
}

function mapRevisionRow(row: Record<string, unknown>): WorldExtensionRevisionRecord {
  const note =
    typeof row.note === "string" && row.note.trim() !== "" ? row.note.trim() : undefined;
  const version =
    typeof row.manifest_version === "string" && row.manifest_version.trim() !== ""
      ? row.manifest_version.trim()
      : undefined;
  const files = parseRevisionFilesJson(row.files_json);
  const changedFiles = parseChangedFilesJson(row.changed_files_json);
  return {
    id: Number(row.id ?? 0),
    extName: String(row.ext_name ?? ""),
    revision: Number(row.revision ?? 1),
    ...(version ? { version } : {}),
    contentSha256: String(row.content_sha256 ?? ""),
    sourceCode: String(row.source_code ?? ""),
    ...(files ? { files } : {}),
    ...(changedFiles ? { changedFiles } : {}),
    ...(note ? { note } : {}),
    source: normalizeRevisionSource(row.source),
    status: normalizeRevisionStatus(row.status),
    createdAt: String(row.created_at ?? ""),
  };
}

function parseKvValue(raw: unknown): unknown {
  if (typeof raw !== "string") return null;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/** SQLite persistence for World extensions, revision snapshots, and isolated KV storage. */
export class ExtensionsStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly ensureSchema: () => void,
  ) {}

  // ---- Extensions Registry ----

  listExtensions(filter?: { enabled?: boolean; scopeKey?: string }): WorldExtensionRecord[] {
    this.ensureSchema();
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter?.enabled !== undefined) {
      clauses.push("enabled = ?");
      params.push(filter.enabled ? 1 : 0);
    }
    if (filter?.scopeKey) {
      clauses.push("scope_key = ?");
      params.push(filter.scopeKey.trim());
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM world_extensions ${where} ORDER BY created_at ASC, name ASC`)
      .all(...params) as Record<string, unknown>[];
    return rows.map(mapExtensionRow);
  }

  findExtension(name: string): WorldExtensionRecord | null {
    this.ensureSchema();
    const row = this.db
      .prepare("SELECT * FROM world_extensions WHERE name = ?")
      .get(name.trim()) as Record<string, unknown> | undefined;
    return row ? mapExtensionRow(row) : null;
  }

  upsertExtension(input: UpsertWorldExtensionInput): WorldExtensionRecord {
    this.ensureSchema();
    const name = input.name.trim();
    const existing = this.findExtension(name);
    const now = new Date().toISOString();
    const title = (input.title ?? existing?.title ?? name).trim() || name;
    const description = input.description ?? existing?.description ?? "";
    const scopeKey = (input.scopeKey ?? existing?.scopeKey ?? "*").trim() || "*";
    const enabled = input.enabled ?? existing?.enabled ?? true;
    const mode = normalizeMode(input.mode ?? existing?.mode);
    const status = normalizeStatus(input.status ?? (enabled ? existing?.status ?? "active" : "disabled"));
    const consecutiveFailures = input.consecutiveFailures ?? existing?.consecutiveFailures ?? 0;
    const activeRevision = input.activeRevision ?? existing?.activeRevision ?? 1;
    const baseManifest: WorldExtensionManifest = input.manifest ?? existing?.manifest ?? {
      name,
      title,
      version: "1.0.0",
      description,
      hooks: [],
    };
    const effectivePkgKind = input.packageKind ?? baseManifest.packageKind ?? existing?.packageKind;
    const manifest: WorldExtensionManifest = effectivePkgKind
      ? { ...baseManifest, packageKind: effectivePkgKind }
      : baseManifest;
    const lastError = input.lastError === undefined ? (existing?.lastError ?? null) : input.lastError;
    const resolvedScopePolicy =
      input.scopePolicy === null
        ? null
        : input.scopePolicy !== undefined
          ? (parseScopePolicyJson(input.scopePolicy) ?? null)
          : (existing?.scopePolicy ?? null);
    const scopePolicyJson = resolvedScopePolicy ? JSON.stringify(resolvedScopePolicy) : null;
    const createdAt = existing?.createdAt || now;

    this.db
      .prepare(
        `INSERT INTO world_extensions (
           name, title, description, file_path, scope_key, scope_policy_json, enabled, mode, status,
           consecutive_failures, active_revision, manifest_json, last_error, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET
           title = excluded.title,
           description = excluded.description,
           file_path = excluded.file_path,
           scope_key = excluded.scope_key,
           scope_policy_json = excluded.scope_policy_json,
           enabled = excluded.enabled,
           mode = excluded.mode,
           status = excluded.status,
           consecutive_failures = excluded.consecutive_failures,
           active_revision = excluded.active_revision,
           manifest_json = excluded.manifest_json,
           last_error = excluded.last_error,
           updated_at = excluded.updated_at`,
      )
      .run(
        name,
        title,
        description,
        input.filePath.trim(),
        scopeKey,
        scopePolicyJson,
        enabled ? 1 : 0,
        mode,
        status,
        Math.max(0, Math.floor(consecutiveFailures)),
        Math.max(1, Math.floor(activeRevision)),
        JSON.stringify(manifest),
        lastError,
        createdAt,
        now,
      );
    return this.findExtension(name)!;
  }

  patchExtension(name: string, patch: PatchWorldExtensionInput): WorldExtensionRecord | null {
    const existing = this.findExtension(name);
    if (!existing) return null;
    return this.upsertExtension({
      name: existing.name,
      title: patch.title ?? existing.title,
      description: patch.description ?? existing.description,
      filePath: patch.filePath ?? existing.filePath,
      scopeKey: patch.scopeKey ?? existing.scopeKey,
      ...(patch.scopePolicy !== undefined
        ? { scopePolicy: patch.scopePolicy }
        : existing.scopePolicy
          ? { scopePolicy: existing.scopePolicy }
          : {}),
      enabled: patch.enabled ?? existing.enabled,
      mode: patch.mode ?? existing.mode,
      status: patch.status ?? existing.status,
      consecutiveFailures: patch.consecutiveFailures ?? existing.consecutiveFailures,
      activeRevision: patch.activeRevision ?? existing.activeRevision,
      manifest: patch.manifest ?? existing.manifest,
      ...(patch.packageKind ?? existing.packageKind
        ? { packageKind: patch.packageKind ?? existing.packageKind }
        : {}),
      lastError: patch.lastError === undefined ? (existing.lastError ?? null) : patch.lastError,
    });
  }

  deleteExtension(name: string): boolean {
    this.ensureSchema();
    const trimmed = name.trim();
    const res = this.db.prepare("DELETE FROM world_extensions WHERE name = ?").run(trimmed);
    this.db.prepare("DELETE FROM world_extension_revisions WHERE ext_name = ?").run(trimmed);
    this.db.prepare("DELETE FROM world_extension_kv WHERE ext_name = ?").run(trimmed);
    this.db.prepare("DELETE FROM world_extension_configs WHERE ext_name = ?").run(trimmed);
    this.db.prepare("DELETE FROM world_extension_logs WHERE ext_name = ?").run(trimmed);
    this.db.prepare("DELETE FROM world_extension_schedule_runs WHERE ext_name = ?").run(trimmed);
    return Number(res.changes ?? 0) > 0;
  }

  // ---- Rolling 20-Revision Local Snapshots ----

  listExtensionRevisions(extName: string, limit = MAX_REVISIONS_PER_EXTENSION): WorldExtensionRevisionRecord[] {
    this.ensureSchema();
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `SELECT * FROM world_extension_revisions
          WHERE ext_name = ?
          ORDER BY revision DESC
          LIMIT ?`,
      )
      .all(extName.trim(), safeLimit) as Record<string, unknown>[];
    return rows.map(mapRevisionRow);
  }

  getExtensionRevision(extName: string, revision: number): WorldExtensionRevisionRecord | null {
    this.ensureSchema();
    const row = this.db
      .prepare(
        `SELECT * FROM world_extension_revisions
          WHERE ext_name = ? AND revision = ?`,
      )
      .get(extName.trim(), Math.floor(revision)) as Record<string, unknown> | undefined;
    return row ? mapRevisionRow(row) : null;
  }

  getActiveExtensionRevision(extName: string): WorldExtensionRevisionRecord | null {
    this.ensureSchema();
    const row = this.db
      .prepare(
        `SELECT * FROM world_extension_revisions
          WHERE ext_name = ? AND status = 'active'
          ORDER BY revision DESC
          LIMIT 1`,
      )
      .get(extName.trim()) as Record<string, unknown> | undefined;
    return row ? mapRevisionRow(row) : null;
  }

  recordExtensionRevision(input: RecordExtensionRevisionInput): WorldExtensionRevisionRecord {
    this.ensureSchema();
    const extName = input.extName.trim();
    const sha = input.contentSha256.trim();
    const status = normalizeRevisionStatus(input.status ?? "active");
    const active = this.getActiveExtensionRevision(extName);
    const trimmedNote = input.note?.trim() || undefined;
    const trimmedVersion = input.version?.trim() || undefined;
    if (active && active.contentSha256 === sha && status === "active") {
      const nextNote = trimmedNote && trimmedNote !== "reload" ? trimmedNote : active.note;
      const nextVer = trimmedVersion || active.version;
      const nextFilesJson = input.files ? JSON.stringify(input.files) : null;
      const shouldUpdateMeta =
        (nextNote && nextNote !== active.note) ||
        (nextVer && nextVer !== active.version) ||
        (nextFilesJson !== null && !active.files);
      if (shouldUpdateMeta) {
        this.db
          .prepare(
            `UPDATE world_extension_revisions
                SET note = COALESCE(?, note),
                    manifest_version = COALESCE(?, manifest_version),
                    files_json = COALESCE(files_json, ?)
              WHERE ext_name = ? AND revision = ?`,
          )
          .run(nextNote ?? null, nextVer ?? null, nextFilesJson, extName, active.revision);
        return this.getExtensionRevision(extName, active.revision) ?? active;
      }
      return active;
    }

    const maxRow = this.db
      .prepare("SELECT MAX(revision) AS max_rev FROM world_extension_revisions WHERE ext_name = ?")
      .get(extName) as { max_rev?: number | null } | undefined;
    const nextRev = Number(maxRow?.max_rev ?? 0) + 1;
    const now = new Date().toISOString();

    if (status === "active") {
      this.db
        .prepare(
          `UPDATE world_extension_revisions
              SET status = 'history'
            WHERE ext_name = ? AND status = 'active'`,
        )
        .run(extName);
    }

    const resolvedChanged =
      input.changedFiles && input.changedFiles.length > 0
        ? [...input.changedFiles]
        : computeChangedFilesBetweenMaps(active?.files, input.files);

    this.db
      .prepare(
        `INSERT INTO world_extension_revisions
           (ext_name, revision, manifest_version, content_sha256, source_code, files_json, changed_files_json, note, source, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        extName,
        nextRev,
        trimmedVersion ?? null,
        sha,
        input.sourceCode,
        input.files ? JSON.stringify(input.files) : null,
        resolvedChanged && resolvedChanged.length > 0 ? JSON.stringify(resolvedChanged) : null,
        trimmedNote ?? null,
        normalizeRevisionSource(input.source),
        status,
        now,
      );

    this.pruneOldRevisions(extName);
    return this.getExtensionRevision(extName, nextRev)!;
  }

  markExtensionRevisionStatus(
    extName: string,
    revision: number,
    status: WorldExtensionRevisionStatus,
  ): WorldExtensionRevisionRecord | null {
    this.ensureSchema();
    const trimmed = extName.trim();
    const rev = Math.floor(revision);
    if (status === "active") {
      this.db
        .prepare(
          `UPDATE world_extension_revisions
              SET status = 'history'
            WHERE ext_name = ? AND status = 'active'`,
        )
        .run(trimmed);
    }
    const res = this.db
      .prepare(
        `UPDATE world_extension_revisions
            SET status = ?
          WHERE ext_name = ? AND revision = ?`,
      )
      .run(status, trimmed, rev);
    if (Number(res.changes ?? 0) === 0) return null;
    return this.getExtensionRevision(trimmed, rev);
  }

  findLastHealthyExtensionRevision(
    extName: string,
    excludeRevision?: number,
  ): WorldExtensionRevisionRecord | null {
    this.ensureSchema();
    const row = (
      excludeRevision !== undefined
        ? this.db
            .prepare(
              `SELECT * FROM world_extension_revisions
                WHERE ext_name = ? AND status != 'tripped' AND revision != ?
                ORDER BY revision DESC
                LIMIT 1`,
            )
            .get(extName.trim(), Math.floor(excludeRevision))
        : this.db
            .prepare(
              `SELECT * FROM world_extension_revisions
                WHERE ext_name = ? AND status != 'tripped'
                ORDER BY revision DESC
                LIMIT 1`,
            )
            .get(extName.trim())
    ) as Record<string, unknown> | undefined;
    return row ? mapRevisionRow(row) : null;
  }

  private pruneOldRevisions(extName: string): void {
    this.db
      .prepare(
        `DELETE FROM world_extension_revisions
          WHERE ext_name = ?
            AND revision NOT IN (
              SELECT revision FROM world_extension_revisions
               WHERE ext_name = ?
               ORDER BY revision DESC
               LIMIT ?
            )`,
      )
      .run(extName, extName, MAX_REVISIONS_PER_EXTENSION);
  }

  // ---- Per-Extension Isolated KV Storage ----

  getExtensionKv(extName: string, scopeKey: string, key: string): unknown {
    this.ensureSchema();
    const row = this.db
      .prepare(
        `SELECT v_json FROM world_extension_kv
          WHERE ext_name = ? AND scope_key = ? AND k = ?`,
      )
      .get(extName.trim(), scopeKey.trim() || "*", key.trim()) as { v_json?: unknown } | undefined;
    return row ? parseKvValue(row.v_json) : undefined;
  }

  setExtensionKv(extName: string, scopeKey: string, key: string, value: unknown): WorldExtensionKvEntry {
    this.ensureSchema();
    const ext = extName.trim();
    const scope = scopeKey.trim() || "*";
    const k = key.trim();
    const now = new Date().toISOString();
    const encoded = JSON.stringify(value === undefined ? null : value);
    this.db
      .prepare(
        `INSERT INTO world_extension_kv (ext_name, scope_key, k, v_json, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(ext_name, scope_key, k) DO UPDATE SET
           v_json = excluded.v_json,
           updated_at = excluded.updated_at`,
      )
      .run(ext, scope, k, encoded, now);
    return { extName: ext, scopeKey: scope, key: k, value: parseKvValue(encoded), updatedAt: now };
  }

  incrExtensionKv(
    extName: string,
    scopeKey: string,
    key: string,
    delta = 1,
  ): WorldExtensionKvEntry {
    this.ensureSchema();
    const ext = extName.trim();
    const scope = scopeKey.trim() || "*";
    const k = key.trim();
    const safeDelta = typeof delta === "number" && Number.isFinite(delta) ? delta : 1;
    const now = new Date().toISOString();
    const row = this.db
      .prepare(
        `INSERT INTO world_extension_kv (ext_name, scope_key, k, v_json, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(ext_name, scope_key, k) DO UPDATE SET
           v_json = CASE
             WHEN json_valid(world_extension_kv.v_json)
              AND json_type(world_extension_kv.v_json) IN ('integer', 'real')
               THEN json(json_extract(world_extension_kv.v_json, '$') + ?)
             ELSE json(?)
           END,
           updated_at = excluded.updated_at
         RETURNING v_json, updated_at`,
      )
      .get(ext, scope, k, JSON.stringify(safeDelta), now, safeDelta, safeDelta) as
      | { v_json?: unknown; updated_at?: unknown }
      | undefined;
    const parsed = row ? Number(parseKvValue(row.v_json)) : safeDelta;
    return {
      extName: ext,
      scopeKey: scope,
      key: k,
      value: Number.isFinite(parsed) ? parsed : safeDelta,
      updatedAt: String(row?.updated_at ?? now),
    };
  }

  deleteExtensionKv(extName: string, scopeKey: string, key: string): boolean {
    this.ensureSchema();
    const res = this.db
      .prepare(
        `DELETE FROM world_extension_kv
          WHERE ext_name = ? AND scope_key = ? AND k = ?`,
      )
      .run(extName.trim(), scopeKey.trim() || "*", key.trim());
    return Number(res.changes ?? 0) > 0;
  }

  listExtensionKv(
    extName: string,
    opts?: { scopeKey?: string; prefix?: string; limit?: number },
  ): WorldExtensionKvEntry[] {
    this.ensureSchema();
    const clauses: string[] = ["ext_name = ?"];
    const params: Array<string | number> = [extName.trim()];
    if (opts?.scopeKey) {
      clauses.push("scope_key = ?");
      params.push(opts.scopeKey.trim());
    }
    if (opts?.prefix) {
      clauses.push("k LIKE ?");
      params.push(`${opts.prefix}%`);
    }
    const safeLimit = Math.max(1, Math.min(500, Math.floor(opts?.limit ?? 200)));
    params.push(safeLimit);
    const rows = this.db
      .prepare(
        `SELECT ext_name, scope_key, k, v_json, updated_at
           FROM world_extension_kv
          WHERE ${clauses.join(" AND ")}
          ORDER BY scope_key ASC, k ASC
          LIMIT ?`,
      )
      .all(...params) as Record<string, unknown>[];
    return rows.map((row) => ({
      extName: String(row.ext_name ?? ""),
      scopeKey: String(row.scope_key ?? "*"),
      key: String(row.k ?? ""),
      value: parseKvValue(row.v_json),
      updatedAt: String(row.updated_at ?? ""),
    }));
  }

  // ---- Per-Extension Per-Scope Configs ----

  getExtensionConfig(extName: string, scopeKey = "*"): Record<string, unknown> {
    this.ensureSchema();
    const row = this.db
      .prepare(
        `SELECT config_json FROM world_extension_configs
          WHERE ext_name = ? AND scope_key = ?`,
      )
      .get(extName.trim(), scopeKey.trim() || "*") as { config_json?: unknown } | undefined;
    return row ? parseJsonObject(row.config_json) : {};
  }

  setExtensionConfig(
    extName: string,
    scopeKey: string,
    config: Record<string, unknown>,
  ): WorldExtensionConfigRecord {
    this.ensureSchema();
    const ext = extName.trim();
    const scope = scopeKey.trim() || "*";
    const now = new Date().toISOString();
    const encoded = JSON.stringify(config ?? {});
    this.db
      .prepare(
        `INSERT INTO world_extension_configs (ext_name, scope_key, config_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(ext_name, scope_key) DO UPDATE SET
           config_json = excluded.config_json,
           updated_at = excluded.updated_at`,
      )
      .run(ext, scope, encoded, now);
    return { extName: ext, scopeKey: scope, config: parseJsonObject(encoded), updatedAt: now };
  }

  listExtensionConfigs(extName: string): WorldExtensionConfigRecord[] {
    this.ensureSchema();
    const rows = this.db
      .prepare(
        `SELECT ext_name, scope_key, config_json, updated_at
           FROM world_extension_configs
          WHERE ext_name = ?
          ORDER BY scope_key ASC`,
      )
      .all(extName.trim()) as Record<string, unknown>[];
    return rows.map((row) => ({
      extName: String(row.ext_name ?? ""),
      scopeKey: String(row.scope_key ?? "*"),
      config: parseJsonObject(row.config_json),
      updatedAt: String(row.updated_at ?? ""),
    }));
  }
}
