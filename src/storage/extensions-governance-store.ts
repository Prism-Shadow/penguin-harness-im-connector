/**
 * SQLite governance persistence for World Extensions:
 * - Rolling 50-row persistent runtime invocation logs (`world_extension_logs`)
 * - Aggregated invocation/session/error statistics
 * - Idempotent cron schedule run windows (`world_extension_schedule_runs`)
 *
 * Strict L1 module: imports only `node:sqlite` and L0 vocabulary.
 */

import type { DatabaseSync } from "node:sqlite";
import type {
  WorldExtensionDecision,
  WorldExtensionHookName,
  WorldExtensionRuntimeLogEntry,
  WorldExtensionRuntimeLogStats,
} from "../shared/vocabulary.js";

export const MAX_EXTENSION_LOG_ENTRIES = 50;

export interface WorldExtensionScheduleRunRecord {
  windowKey: string;
  lastTriggeredAt: string;
}

const VALID_HOOKS = new Set<WorldExtensionHookName>([
  "onEvent",
  "onCommand",
  "onBeforeAgent",
  "onBeforeSend",
  "onAfterSend",
  "onSchedule",
]);

const VALID_ACTIONS = new Set<WorldExtensionDecision["action"] | "error">([
  "next",
  "modify",
  "reply",
  "handoff",
  "drop",
  "defer",
  "error",
]);

function parseLogsArray(raw: unknown): string[] | undefined {
  if (typeof raw !== "string" || raw === "") return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) return undefined;
    return parsed.map((item) => String(item));
  } catch {
    return undefined;
  }
}

function mapLogRow(row: Record<string, unknown>): WorldExtensionRuntimeLogEntry {
  const hook =
    typeof row.hook === "string" && VALID_HOOKS.has(row.hook as WorldExtensionHookName)
      ? (row.hook as WorldExtensionHookName)
      : "onEvent";
  const action =
    typeof row.action === "string" &&
    VALID_ACTIONS.has(row.action as WorldExtensionDecision["action"] | "error")
      ? (row.action as WorldExtensionDecision["action"] | "error")
      : "next";
  const logs = parseLogsArray(row.logs_json);
  const error = typeof row.error === "string" && row.error !== "" ? row.error : undefined;
  const detail = typeof row.detail === "string" && row.detail !== "" ? row.detail : undefined;
  return {
    id: String(row.id ?? ""),
    extName: String(row.ext_name ?? ""),
    hook,
    scopeKey: String(row.scope_key ?? "*"),
    action,
    durationMs: Math.max(0, Math.floor(Number(row.duration_ms ?? 0))),
    sessionRuns: Math.max(0, Math.floor(Number(row.session_runs ?? 0))),
    ok: Number(row.ok ?? 1) !== 0,
    timestamp: String(row.created_at ?? ""),
    ...(logs ? { logs } : {}),
    ...(error ? { error } : {}),
    ...(detail ? { detail } : {}),
  };
}

/** SQLite store for persistent extension runtime logs and idempotent cron schedule runs. */
export class ExtensionsGovernanceStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly ensureSchema: () => void,
  ) {}

  appendExtensionLog(entry: WorldExtensionRuntimeLogEntry): void {
    this.ensureSchema();
    const extName = entry.extName.trim();
    const scopeKey = entry.scopeKey.trim() || "*";
    const durationMs = Number.isFinite(entry.durationMs) ? Math.max(0, Math.floor(entry.durationMs)) : 0;
    const sessionRuns =
      typeof entry.sessionRuns === "number" && Number.isFinite(entry.sessionRuns)
        ? Math.max(0, Math.floor(entry.sessionRuns))
        : 0;
    const logsJson =
      Array.isArray(entry.logs) && entry.logs.length > 0 ? JSON.stringify(entry.logs) : null;
    const createdAt = entry.timestamp?.trim() || new Date().toISOString();

    this.db
      .prepare(
        `INSERT OR REPLACE INTO world_extension_logs
         (id, ext_name, hook, scope_key, action, duration_ms, session_runs, ok, logs_json, error, detail, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.id.trim(),
        extName,
        entry.hook,
        scopeKey,
        entry.action,
        durationMs,
        sessionRuns,
        entry.ok ? 1 : 0,
        logsJson,
        entry.error ?? null,
        entry.detail ?? null,
        createdAt,
      );

    this.db
      .prepare(
        `DELETE FROM world_extension_logs
          WHERE ext_name = ?
            AND rowid NOT IN (
              SELECT rowid FROM world_extension_logs
               WHERE ext_name = ?
               ORDER BY created_at DESC, rowid DESC
               LIMIT ?
            )`,
      )
      .run(extName, extName, MAX_EXTENSION_LOG_ENTRIES);
  }

  listExtensionLogs(
    extName: string,
    limit = MAX_EXTENSION_LOG_ENTRIES,
  ): WorldExtensionRuntimeLogEntry[] {
    this.ensureSchema();
    const safeLimit = Math.max(1, Math.min(MAX_EXTENSION_LOG_ENTRIES, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `SELECT * FROM world_extension_logs
          WHERE ext_name = ?
          ORDER BY created_at DESC, rowid DESC
          LIMIT ?`,
      )
      .all(extName.trim(), safeLimit) as Record<string, unknown>[];
    return rows.map(mapLogRow);
  }

  getExtensionLogStats(extName: string): WorldExtensionRuntimeLogStats {
    this.ensureSchema();
    const row = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total_runs,
           COALESCE(SUM(session_runs), 0) AS total_session_runs,
           COALESCE(SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END), 0) AS error_runs,
           COALESCE(AVG(duration_ms), 0) AS avg_duration_ms,
           MAX(created_at) AS last_run_at
          FROM world_extension_logs
         WHERE ext_name = ?`,
      )
      .get(extName.trim()) as Record<string, unknown> | undefined;
    const lastRunAt =
      typeof row?.last_run_at === "string" && row.last_run_at.trim() !== ""
        ? row.last_run_at.trim()
        : undefined;
    return {
      totalRuns: Number(row?.total_runs ?? 0),
      totalSessionRuns: Number(row?.total_session_runs ?? 0),
      errorRuns: Number(row?.error_runs ?? 0),
      avgDurationMs: Math.round(Number(row?.avg_duration_ms ?? 0)),
      ...(lastRunAt ? { lastRunAt } : {}),
    };
  }

  clearExtensionLogs(extName: string): void {
    this.ensureSchema();
    this.db.prepare("DELETE FROM world_extension_logs WHERE ext_name = ?").run(extName.trim());
  }

  getExtensionScheduleRun(
    extName: string,
    scheduleId: string,
  ): WorldExtensionScheduleRunRecord | null {
    this.ensureSchema();
    const row = this.db
      .prepare(
        `SELECT window_key, last_triggered_at FROM world_extension_schedule_runs
          WHERE ext_name = ? AND schedule_id = ?`,
      )
      .get(extName.trim(), scheduleId.trim()) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      windowKey: String(row.window_key ?? ""),
      lastTriggeredAt: String(row.last_triggered_at ?? ""),
    };
  }

  recordExtensionScheduleRun(
    extName: string,
    scheduleId: string,
    windowKey: string,
    triggeredAt?: string,
  ): void {
    this.ensureSchema();
    const now = new Date().toISOString();
    const triggerTs = triggeredAt?.trim() || now;
    this.db
      .prepare(
        `INSERT INTO world_extension_schedule_runs
         (ext_name, schedule_id, window_key, last_triggered_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(ext_name, schedule_id) DO UPDATE SET
           window_key = excluded.window_key,
           last_triggered_at = excluded.last_triggered_at,
           updated_at = excluded.updated_at`,
      )
      .run(extName.trim(), scheduleId.trim(), windowKey.trim(), triggerTs, now);
  }

  deleteExtensionGovernanceData(extName: string): void {
    this.ensureSchema();
    const trimmed = extName.trim();
    this.db.prepare("DELETE FROM world_extension_logs WHERE ext_name = ?").run(trimmed);
    this.db.prepare("DELETE FROM world_extension_schedule_runs WHERE ext_name = ?").run(trimmed);
  }
}
