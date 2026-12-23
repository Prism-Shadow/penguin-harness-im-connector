/**
 * SQLite store for automation & runtime orchestration state: consumer cursors,
 * inbound/outbound hook filter rules, isolated worker runs, and global settings.
 */

import type { DatabaseSync } from "node:sqlite";
import {
  DEFAULT_WORLD_CATCHUP_GRACE_MS,
  DEFAULT_WORLD_MAX_CONCURRENT_WORKERS,
  MAX_WORLD_CATCHUP_GRACE_MS,
  MAX_WORLD_MAX_CONCURRENT_WORKERS,
  MIN_WORLD_CATCHUP_GRACE_MS,
  MIN_WORLD_MAX_CONCURRENT_WORKERS,
  WORLD_META_CATCHUP_GRACE_MS,
  WORLD_META_DEFAULT_MEMBER_TOOL_POLICY,
  WORLD_META_DEFAULT_OFFLINE_CATCHUP,
  WORLD_META_MAX_CONCURRENT_WORKERS,
  WORLD_META_TRUSTED_AUTO_APPROVE,
  getWorldMeta,
  parseJsonObject,
  setWorldMeta,
} from "./world-db.js";
import {
  normalizeWorldHookFilterDirection,
  normalizeWorldHookFilterOnError,
  normalizeWorldMemberToolPolicy,
  normalizeWorldOfflineCatchUpMode,
  type WorldCursorRecord,
  type WorldHookFilterDirection,
  type WorldHookFilterOnError,
  type WorldHookFilterRule,
  type WorldInboundFilterKind,
  type WorldInboundFilterRule,
  type WorldMemberToolPolicy,
  type WorldOfflineCatchUpMode,
  type WorldWorkerRunRecord,
  type WorldWorkerRunStatus,
} from "../shared/vocabulary.js";

export interface UpsertWorldCursorInput {
  consumer: string;
  scopeKey: string;
  cursorSeq: number;
  metadata?: Record<string, unknown>;
  updatedAt?: string;
}

export interface UpsertWorldInboundFilterInput {
  name: string;
  scopeKey: string;
  direction?: WorldHookFilterDirection;
  bindingName?: string;
  kind: WorldInboundFilterKind;
  config?: Record<string, unknown>;
  onError?: WorldHookFilterOnError;
  enabled?: boolean;
}

export interface UpsertWorldWorkerRunInput {
  sessionId: string;
  scopeKey: string;
  parentSessionId?: string;
  notifyScopeKey?: string;
  repoPath?: string;
  worktreePath?: string;
  branch?: string;
  promptPreview?: string;
  status?: WorldWorkerRunStatus;
  summary?: string;
  prUrl?: string;
  startedAt?: string;
  updatedAt?: string;
}

export interface WorldGlobalSettings {
  defaultMemberToolPolicy: WorldMemberToolPolicy;
  maxConcurrentWorkers: number;
  defaultOfflineCatchUp: WorldOfflineCatchUpMode;
  catchUpGraceMs: number;
  trustedAutoApprove: boolean;
}

export interface PatchWorldGlobalSettingsInput {
  defaultMemberToolPolicy?: WorldMemberToolPolicy;
  maxConcurrentWorkers?: number;
  defaultOfflineCatchUp?: WorldOfflineCatchUpMode;
  catchUpGraceMs?: number;
  trustedAutoApprove?: boolean;
}

function mapCursorRow(row: Record<string, unknown>): WorldCursorRecord {
  const metadata = parseJsonObject(row.metadata_json);
  return {
    consumer: row.consumer as string,
    scopeKey: row.scope_key as string,
    cursorSeq: Math.max(0, Math.floor(Number(row.cursor_seq ?? 0))),
    ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
    updatedAt: row.updated_at as string,
  };
}

function mapHookFilterRow(row: Record<string, unknown>): WorldHookFilterRule {
  const direction = normalizeWorldHookFilterDirection(row.direction);
  const bindingName =
    typeof row.binding_name === "string" && row.binding_name.trim() !== ""
      ? row.binding_name.trim()
      : undefined;
  const onError =
    typeof row.on_error === "string" && row.on_error.trim() !== ""
      ? normalizeWorldHookFilterOnError(row.on_error.trim(), direction)
      : undefined;
  return {
    name: row.name as string,
    scopeKey: row.scope_key as string,
    direction,
    ...(bindingName ? { bindingName } : {}),
    kind: (row.kind === "command" ? "command" : "debounce") as WorldInboundFilterKind,
    config: parseJsonObject(row.config_json),
    ...(onError ? { onError } : {}),
    enabled: Number(row.enabled) === 1,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
  };
}

function mapWorkerRunRow(row: Record<string, unknown>): WorldWorkerRunRecord {
  const rawStatus = row.status as string;
  const status: WorldWorkerRunStatus =
    rawStatus === "completed" || rawStatus === "failed" || rawStatus === "awaiting_human"
      ? rawStatus
      : "running";
  return {
    sessionId: row.session_id as string,
    scopeKey: row.scope_key as string,
    ...(typeof row.parent_session_id === "string" && row.parent_session_id.trim()
      ? { parentSessionId: row.parent_session_id.trim() }
      : {}),
    ...(typeof row.notify_scope_key === "string" && row.notify_scope_key.trim()
      ? { notifyScopeKey: row.notify_scope_key.trim() }
      : {}),
    ...(typeof row.repo_path === "string" && row.repo_path.trim()
      ? { repoPath: row.repo_path.trim() }
      : {}),
    ...(typeof row.worktree_path === "string" && row.worktree_path.trim()
      ? { worktreePath: row.worktree_path.trim() }
      : {}),
    ...(typeof row.branch === "string" && row.branch.trim() ? { branch: row.branch.trim() } : {}),
    ...(typeof row.prompt_preview === "string" && row.prompt_preview.trim()
      ? { promptPreview: row.prompt_preview.trim() }
      : {}),
    status,
    ...(typeof row.summary === "string" && row.summary.trim()
      ? { summary: row.summary.trim() }
      : {}),
    ...(typeof row.pr_url === "string" && row.pr_url.trim() ? { prUrl: row.pr_url.trim() } : {}),
    startedAt: row.started_at as string,
    updatedAt: row.updated_at as string,
  };
}

/**
 * Cohesive persistence store for `world_cursors`, `world_inbound_filters`,
 * `world_worker_runs`, and global `world_meta` settings.
 */
export class AutomationStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly ensureSchema: () => void,
  ) {}

  getCursor(consumer: string, scopeKey: string): WorldCursorRecord | null {
    this.ensureSchema();
    const c = consumer.trim();
    const s = scopeKey.trim();
    if (!c || !s) return null;
    const row = this.db
      .prepare("SELECT * FROM world_cursors WHERE consumer = ? AND scope_key = ?")
      .get(c, s) as Record<string, unknown> | undefined;
    return row ? mapCursorRow(row) : null;
  }

  upsertCursor(input: UpsertWorldCursorInput): WorldCursorRecord {
    this.ensureSchema();
    const consumer = input.consumer.trim();
    const scopeKey = input.scopeKey.trim();
    const cursorSeq = Math.max(
      0,
      Math.floor(Number.isFinite(input.cursorSeq) ? input.cursorSeq : 0),
    );
    const metadataJson = JSON.stringify(input.metadata ?? {});
    const updatedAt = input.updatedAt ?? new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO world_cursors (consumer, scope_key, cursor_seq, metadata_json, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(consumer, scope_key) DO UPDATE SET
           cursor_seq = excluded.cursor_seq,
           metadata_json = excluded.metadata_json,
           updated_at = excluded.updated_at`,
      )
      .run(consumer, scopeKey, cursorSeq, metadataJson, updatedAt);
    return this.getCursor(consumer, scopeKey)!;
  }

  listCursors(filter?: { consumer?: string; scopeKey?: string }): WorldCursorRecord[] {
    this.ensureSchema();
    const consumer = filter?.consumer?.trim();
    const scopeKey = filter?.scopeKey?.trim();
    let rows: Record<string, unknown>[];
    if (consumer && scopeKey) {
      rows = this.db
        .prepare(
          "SELECT * FROM world_cursors WHERE consumer = ? AND scope_key = ? ORDER BY updated_at DESC",
        )
        .all(consumer, scopeKey) as Record<string, unknown>[];
    } else if (consumer) {
      rows = this.db
        .prepare("SELECT * FROM world_cursors WHERE consumer = ? ORDER BY updated_at DESC LIMIT 200")
        .all(consumer) as Record<string, unknown>[];
    } else if (scopeKey) {
      rows = this.db
        .prepare("SELECT * FROM world_cursors WHERE scope_key = ? ORDER BY updated_at DESC LIMIT 200")
        .all(scopeKey) as Record<string, unknown>[];
    } else {
      rows = this.db
        .prepare("SELECT * FROM world_cursors ORDER BY updated_at DESC LIMIT 200")
        .all() as Record<string, unknown>[];
    }
    return rows.map(mapCursorRow);
  }

  deleteCursor(consumer: string, scopeKey: string): boolean {
    this.ensureSchema();
    const res = this.db
      .prepare("DELETE FROM world_cursors WHERE consumer = ? AND scope_key = ?")
      .run(consumer.trim(), scopeKey.trim());
    return Number(res.changes ?? 0) > 0;
  }

  listInboundFilters(): WorldInboundFilterRule[] {
    return this.listHookFilters();
  }

  listHookFilters(filter?: {
    direction?: WorldHookFilterDirection;
    scopeKey?: string;
    bindingName?: string;
  }): WorldHookFilterRule[] {
    this.ensureSchema();
    const rows = this.db
      .prepare("SELECT * FROM world_inbound_filters ORDER BY created_at ASC, name ASC")
      .all() as Record<string, unknown>[];
    const all = rows.map(mapHookFilterRow);
    return all.filter((rule) => {
      if (filter?.direction && rule.direction !== filter.direction) return false;
      if (filter?.scopeKey?.trim() && rule.scopeKey !== filter.scopeKey.trim()) return false;
      if (filter?.bindingName?.trim() && rule.bindingName !== filter.bindingName.trim()) {
        return false;
      }
      return true;
    });
  }

  findInboundFilter(name: string): WorldInboundFilterRule | null {
    this.ensureSchema();
    const row = this.db
      .prepare("SELECT * FROM world_inbound_filters WHERE name = ?")
      .get(name.trim()) as Record<string, unknown> | undefined;
    return row ? mapHookFilterRow(row) : null;
  }

  upsertInboundFilter(input: UpsertWorldInboundFilterInput): WorldInboundFilterRule {
    this.ensureSchema();
    const name = input.name.trim();
    const scopeKey = input.scopeKey.trim() || "*";
    const direction = normalizeWorldHookFilterDirection(input.direction);
    const bindingName = input.bindingName?.trim() || null;
    const kind: WorldInboundFilterKind = input.kind === "command" ? "command" : "debounce";
    const configJson = JSON.stringify(input.config ?? {});
    const onError =
      input.onError !== undefined
        ? normalizeWorldHookFilterOnError(input.onError, direction)
        : null;
    const enabled = input.enabled === false ? 0 : 1;
    const now = new Date().toISOString();
    const existing = this.findInboundFilter(name);
    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO world_inbound_filters
             (name, scope_key, direction, binding_name, kind, config_json, on_error, enabled, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(name, scopeKey, direction, bindingName, kind, configJson, onError, enabled, now, now);
    } else {
      const nextDirection = input.direction !== undefined ? direction : existing.direction;
      const nextBindingName =
        input.bindingName !== undefined ? bindingName : (existing.bindingName ?? null);
      const nextOnError =
        input.onError !== undefined
          ? normalizeWorldHookFilterOnError(input.onError, nextDirection)
          : (existing.onError ?? null);
      this.db
        .prepare(
          `UPDATE world_inbound_filters
             SET scope_key = ?, direction = ?, binding_name = ?, kind = ?, config_json = ?, on_error = ?, enabled = ?, updated_at = ?
           WHERE name = ?`,
        )
        .run(
          scopeKey,
          nextDirection,
          nextBindingName,
          kind,
          configJson,
          nextOnError,
          enabled,
          now,
          name,
        );
    }
    return this.findInboundFilter(name)!;
  }

  deleteInboundFilter(name: string): boolean {
    this.ensureSchema();
    const res = this.db
      .prepare("DELETE FROM world_inbound_filters WHERE name = ?")
      .run(name.trim());
    return Number(res.changes ?? 0) > 0;
  }

  listWorkerRuns(filter?: { scopeKey?: string; status?: string }): WorldWorkerRunRecord[] {
    this.ensureSchema();
    const scopeKey = filter?.scopeKey?.trim();
    const status = filter?.status?.trim();
    let rows: Record<string, unknown>[];
    if (scopeKey && status) {
      rows = this.db
        .prepare(
          "SELECT * FROM world_worker_runs WHERE scope_key = ? AND status = ? ORDER BY updated_at DESC LIMIT 100",
        )
        .all(scopeKey, status) as Record<string, unknown>[];
    } else if (scopeKey) {
      rows = this.db
        .prepare(
          "SELECT * FROM world_worker_runs WHERE scope_key = ? ORDER BY updated_at DESC LIMIT 100",
        )
        .all(scopeKey) as Record<string, unknown>[];
    } else if (status) {
      rows = this.db
        .prepare("SELECT * FROM world_worker_runs WHERE status = ? ORDER BY updated_at DESC LIMIT 100")
        .all(status) as Record<string, unknown>[];
    } else {
      rows = this.db
        .prepare("SELECT * FROM world_worker_runs ORDER BY updated_at DESC LIMIT 100")
        .all() as Record<string, unknown>[];
    }
    return rows.map(mapWorkerRunRow);
  }

  findWorkerRun(sessionId: string): WorldWorkerRunRecord | null {
    this.ensureSchema();
    const row = this.db
      .prepare("SELECT * FROM world_worker_runs WHERE session_id = ?")
      .get(sessionId.trim()) as Record<string, unknown> | undefined;
    return row ? mapWorkerRunRow(row) : null;
  }

  upsertWorkerRun(input: UpsertWorldWorkerRunInput): WorldWorkerRunRecord {
    this.ensureSchema();
    const sessionId = input.sessionId.trim();
    const existing = this.findWorkerRun(sessionId);
    const now = input.updatedAt ?? new Date().toISOString();
    const startedAt = input.startedAt ?? existing?.startedAt ?? now;
    const scopeKey = input.scopeKey.trim() || existing?.scopeKey || "";
    const parentSessionId = input.parentSessionId ?? existing?.parentSessionId ?? null;
    const notifyScopeKey = input.notifyScopeKey ?? existing?.notifyScopeKey ?? null;
    const repoPath = input.repoPath ?? existing?.repoPath ?? null;
    const worktreePath = input.worktreePath ?? existing?.worktreePath ?? null;
    const branch = input.branch ?? existing?.branch ?? null;
    const promptPreview = input.promptPreview ?? existing?.promptPreview ?? null;
    const status: WorldWorkerRunStatus = input.status ?? existing?.status ?? "running";
    const summary = input.summary ?? existing?.summary ?? null;
    const prUrl = input.prUrl ?? existing?.prUrl ?? null;

    this.db
      .prepare(
        `INSERT INTO world_worker_runs
           (session_id, scope_key, parent_session_id, notify_scope_key, repo_path, worktree_path, branch, prompt_preview, status, summary, pr_url, started_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           scope_key = excluded.scope_key,
           parent_session_id = excluded.parent_session_id,
           notify_scope_key = excluded.notify_scope_key,
           repo_path = excluded.repo_path,
           worktree_path = excluded.worktree_path,
           branch = excluded.branch,
           prompt_preview = excluded.prompt_preview,
           status = excluded.status,
           summary = excluded.summary,
           pr_url = excluded.pr_url,
           updated_at = excluded.updated_at`,
      )
      .run(
        sessionId,
        scopeKey,
        parentSessionId,
        notifyScopeKey,
        repoPath,
        worktreePath,
        branch,
        promptPreview,
        status,
        summary,
        prUrl,
        startedAt,
        now,
      );
    return this.findWorkerRun(sessionId)!;
  }

  deleteWorkerRun(sessionId: string): boolean {
    this.ensureSchema();
    const res = this.db
      .prepare("DELETE FROM world_worker_runs WHERE session_id = ?")
      .run(sessionId.trim());
    return Number(res.changes ?? 0) > 0;
  }

  hasPersistedMaxConcurrentWorkers(): boolean {
    this.ensureSchema();
    const raw = getWorldMeta(this.db, WORLD_META_MAX_CONCURRENT_WORKERS);
    if (raw === null) return false;
    return Number.isFinite(Number(raw));
  }

  getGlobalSettings(fallbackMaxConcurrentWorkers?: number): WorldGlobalSettings {
    this.ensureSchema();
    const rawPolicy = getWorldMeta(this.db, WORLD_META_DEFAULT_MEMBER_TOOL_POLICY);
    const defaultMemberToolPolicy = normalizeWorldMemberToolPolicy(rawPolicy);

    const rawMax = getWorldMeta(this.db, WORLD_META_MAX_CONCURRENT_WORKERS);
    const parsedMax = rawMax !== null ? Number(rawMax) : Number.NaN;
    const fallback =
      typeof fallbackMaxConcurrentWorkers === "number" &&
      Number.isFinite(fallbackMaxConcurrentWorkers)
        ? fallbackMaxConcurrentWorkers
        : DEFAULT_WORLD_MAX_CONCURRENT_WORKERS;
    const effective = Number.isFinite(parsedMax) ? parsedMax : fallback;
    const maxConcurrentWorkers = Math.max(
      MIN_WORLD_MAX_CONCURRENT_WORKERS,
      Math.min(MAX_WORLD_MAX_CONCURRENT_WORKERS, Math.floor(effective)),
    );

    const rawCatchUp = getWorldMeta(this.db, WORLD_META_DEFAULT_OFFLINE_CATCHUP);
    const defaultOfflineCatchUp = normalizeWorldOfflineCatchUpMode(rawCatchUp) ?? "skip_to_now";

    const rawGrace = getWorldMeta(this.db, WORLD_META_CATCHUP_GRACE_MS);
    const parsedGrace = rawGrace !== null ? Number(rawGrace) : Number.NaN;
    const catchUpGraceMs = Number.isFinite(parsedGrace)
      ? Math.max(
          MIN_WORLD_CATCHUP_GRACE_MS,
          Math.min(MAX_WORLD_CATCHUP_GRACE_MS, Math.floor(parsedGrace)),
        )
      : DEFAULT_WORLD_CATCHUP_GRACE_MS;

    const rawAutoApprove = getWorldMeta(this.db, WORLD_META_TRUSTED_AUTO_APPROVE);
    const trustedAutoApprove = rawAutoApprove === "true" || rawAutoApprove === "1";

    return {
      defaultMemberToolPolicy,
      maxConcurrentWorkers,
      defaultOfflineCatchUp,
      catchUpGraceMs,
      trustedAutoApprove,
    };
  }

  patchGlobalSettings(patch: PatchWorldGlobalSettingsInput): WorldGlobalSettings {
    this.ensureSchema();
    if (patch.defaultMemberToolPolicy !== undefined) {
      const normalized = normalizeWorldMemberToolPolicy(patch.defaultMemberToolPolicy);
      setWorldMeta(this.db, WORLD_META_DEFAULT_MEMBER_TOOL_POLICY, normalized);
    }
    if (patch.maxConcurrentWorkers !== undefined && Number.isFinite(patch.maxConcurrentWorkers)) {
      const clamped = Math.max(
        MIN_WORLD_MAX_CONCURRENT_WORKERS,
        Math.min(MAX_WORLD_MAX_CONCURRENT_WORKERS, Math.floor(patch.maxConcurrentWorkers)),
      );
      setWorldMeta(this.db, WORLD_META_MAX_CONCURRENT_WORKERS, String(clamped));
    }
    if (patch.defaultOfflineCatchUp !== undefined) {
      const normalized = normalizeWorldOfflineCatchUpMode(patch.defaultOfflineCatchUp);
      if (normalized) {
        setWorldMeta(this.db, WORLD_META_DEFAULT_OFFLINE_CATCHUP, normalized);
      }
    }
    if (patch.catchUpGraceMs !== undefined && Number.isFinite(patch.catchUpGraceMs)) {
      const clamped = Math.max(
        MIN_WORLD_CATCHUP_GRACE_MS,
        Math.min(MAX_WORLD_CATCHUP_GRACE_MS, Math.floor(patch.catchUpGraceMs)),
      );
      setWorldMeta(this.db, WORLD_META_CATCHUP_GRACE_MS, String(clamped));
    }
    if (typeof patch.trustedAutoApprove === "boolean") {
      setWorldMeta(this.db, WORLD_META_TRUSTED_AUTO_APPROVE, patch.trustedAutoApprove ? "true" : "false");
    }
    return this.getGlobalSettings();
  }
}
