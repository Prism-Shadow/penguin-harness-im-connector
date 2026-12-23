/**
 * SQLite store for local-first hook filter revision snapshots (`world_filter_revisions`)
 * and persistent cross-restart platform watermarks (`world_transport_watermarks`).
 *
 * Works 100% locally with zero Git dependency; optional Git repo syncs feed into this
 * same local revision ledger so rollback & circuit-breaker recovery stay uniform.
 */

import type { DatabaseSync } from "node:sqlite";
import {
  normalizeWorldHookFilterDirection,
  type WorldFilterRevisionRecord,
  type WorldFilterRevisionStatus,
  type WorldHookFilterDirection,
  type WorldPlatform,
  type WorldTransportWatermarkRecord,
  type WorldWatermarkCursorType,
} from "../shared/vocabulary.js";

const MAX_SEEN_IDS = 200;

export interface RecordFilterRevisionInput {
  ruleName: string;
  direction?: WorldHookFilterDirection;
  contentSha256: string;
  sourceCode: string;
  sourcePath?: string;
  note?: string;
  status?: WorldFilterRevisionStatus;
}

export interface UpsertTransportWatermarkInput {
  accountName: string;
  platform: WorldPlatform;
  scopeKey: string;
  cursorType: WorldWatermarkCursorType;
  cursorValue: string;
  seenIds?: string[];
  lastOnlineAt?: string;
  updatedAt?: string;
}

function normalizeRevisionStatus(raw: unknown): WorldFilterRevisionStatus {
  if (raw === "active" || raw === "tripped" || raw === "history") return raw;
  return "history";
}

function mapRevisionRow(row: Record<string, unknown>): WorldFilterRevisionRecord {
  const sourcePath =
    typeof row.source_path === "string" && row.source_path.trim() !== ""
      ? row.source_path.trim()
      : undefined;
  const note =
    typeof row.note === "string" && row.note.trim() !== "" ? row.note.trim() : undefined;
  return {
    id: Number(row.id ?? 0),
    ruleName: row.rule_name as string,
    revision: Number(row.revision ?? 1),
    direction: normalizeWorldHookFilterDirection(row.direction),
    contentSha256: row.content_sha256 as string,
    sourceCode: row.source_code as string,
    ...(sourcePath ? { sourcePath } : {}),
    ...(note ? { note } : {}),
    status: normalizeRevisionStatus(row.status),
    createdAt: row.created_at as string,
  };
}

function parseSeenIds(raw: unknown): string[] {
  if (typeof raw !== "string" || !raw.trim()) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is string => typeof item === "string" && item.trim() !== "")
      .slice(-MAX_SEEN_IDS);
  } catch {
    return [];
  }
}

function mapWatermarkRow(row: Record<string, unknown>): WorldTransportWatermarkRecord {
  return {
    accountName: row.account_name as string,
    platform: row.platform as WorldPlatform,
    scopeKey: row.scope_key as string,
    cursorType: row.cursor_type as WorldWatermarkCursorType,
    cursorValue: row.cursor_value as string,
    seenIds: parseSeenIds(row.seen_ids_json),
    lastOnlineAt: row.last_online_at as string,
    updatedAt: row.updated_at as string,
  };
}

/** Manages local filter revision history and cross-restart platform watermarks. */
export class RevisionsWatermarksStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly ensureSchema: () => void,
  ) {}

  // ---- Local Filter Revisions (Zero-Git Snapshots) ----

  listFilterRevisions(ruleName: string, limit = 30): WorldFilterRevisionRecord[] {
    this.ensureSchema();
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `SELECT * FROM world_filter_revisions
          WHERE rule_name = ?
          ORDER BY revision DESC
          LIMIT ?`,
      )
      .all(ruleName.trim(), safeLimit) as Record<string, unknown>[];
    return rows.map(mapRevisionRow);
  }

  getFilterRevision(ruleName: string, revision: number): WorldFilterRevisionRecord | null {
    this.ensureSchema();
    const row = this.db
      .prepare(
        `SELECT * FROM world_filter_revisions
          WHERE rule_name = ? AND revision = ?`,
      )
      .get(ruleName.trim(), Math.floor(revision)) as Record<string, unknown> | undefined;
    return row ? mapRevisionRow(row) : null;
  }

  getActiveFilterRevision(ruleName: string): WorldFilterRevisionRecord | null {
    this.ensureSchema();
    const row = this.db
      .prepare(
        `SELECT * FROM world_filter_revisions
          WHERE rule_name = ? AND status = 'active'
          ORDER BY revision DESC
          LIMIT 1`,
      )
      .get(ruleName.trim()) as Record<string, unknown> | undefined;
    return row ? mapRevisionRow(row) : null;
  }

  /**
   * Records a new local revision snapshot when content SHA-256 differs from the active revision.
   * Returns the active revision (deduplicating identical consecutive snapshots).
   */
  recordFilterRevision(input: RecordFilterRevisionInput): WorldFilterRevisionRecord {
    this.ensureSchema();
    const ruleName = input.ruleName.trim();
    const sha = input.contentSha256.trim();
    const active = this.getActiveFilterRevision(ruleName);
    if (active && active.contentSha256 === sha && (input.status ?? "active") === "active") {
      return active;
    }

    const maxRow = this.db
      .prepare("SELECT MAX(revision) AS max_rev FROM world_filter_revisions WHERE rule_name = ?")
      .get(ruleName) as { max_rev?: number | null } | undefined;
    const nextRevision = Number(maxRow?.max_rev ?? 0) + 1;
    const status = input.status ?? "active";
    const now = new Date().toISOString();

    if (status === "active") {
      this.db
        .prepare(
          `UPDATE world_filter_revisions
              SET status = 'history'
            WHERE rule_name = ? AND status = 'active'`,
        )
        .run(ruleName);
    }

    this.db
      .prepare(
        `INSERT INTO world_filter_revisions
           (rule_name, revision, direction, content_sha256, source_code, source_path, note, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        ruleName,
        nextRevision,
        normalizeWorldHookFilterDirection(input.direction),
        sha,
        input.sourceCode,
        input.sourcePath?.trim() || null,
        input.note?.trim() || null,
        status,
        now,
      );
    return this.getFilterRevision(ruleName, nextRevision)!;
  }

  markFilterRevisionStatus(
    ruleName: string,
    revision: number,
    status: WorldFilterRevisionStatus,
  ): WorldFilterRevisionRecord | null {
    this.ensureSchema();
    const trimmed = ruleName.trim();
    const rev = Math.floor(revision);
    if (status === "active") {
      this.db
        .prepare(
          `UPDATE world_filter_revisions
              SET status = 'history'
            WHERE rule_name = ? AND status = 'active'`,
        )
        .run(trimmed);
    }
    const res = this.db
      .prepare(
        `UPDATE world_filter_revisions
            SET status = ?
          WHERE rule_name = ? AND revision = ?`,
      )
      .run(status, trimmed, rev);
    if (Number(res.changes ?? 0) === 0) return null;
    return this.getFilterRevision(trimmed, rev);
  }

  /** Finds the most recent non-tripped revision older than `excludeRevision` for circuit-breaker rollback. */
  findLastHealthyFilterRevision(
    ruleName: string,
    excludeRevision?: number,
  ): WorldFilterRevisionRecord | null {
    this.ensureSchema();
    const row = (
      excludeRevision !== undefined
        ? this.db
            .prepare(
              `SELECT * FROM world_filter_revisions
                WHERE rule_name = ? AND status != 'tripped' AND revision != ?
                ORDER BY revision DESC
                LIMIT 1`,
            )
            .get(ruleName.trim(), Math.floor(excludeRevision))
        : this.db
            .prepare(
              `SELECT * FROM world_filter_revisions
                WHERE rule_name = ? AND status != 'tripped'
                ORDER BY revision DESC
                LIMIT 1`,
            )
            .get(ruleName.trim())
    ) as Record<string, unknown> | undefined;
    return row ? mapRevisionRow(row) : null;
  }

  // ---- Persistent Transport Watermarks (Offline Catch-Up) ----

  getTransportWatermark(
    accountName: string,
    scopeKey = "*",
  ): WorldTransportWatermarkRecord | null {
    this.ensureSchema();
    const row = this.db
      .prepare(
        `SELECT * FROM world_transport_watermarks
          WHERE account_name = ? AND scope_key = ?`,
      )
      .get(accountName.trim(), scopeKey.trim() || "*") as Record<string, unknown> | undefined;
    return row ? mapWatermarkRow(row) : null;
  }

  listTransportWatermarks(filter?: {
    accountName?: string;
    platform?: WorldPlatform;
  }): WorldTransportWatermarkRecord[] {
    this.ensureSchema();
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter?.accountName) {
      clauses.push("account_name = ?");
      params.push(filter.accountName.trim());
    }
    if (filter?.platform) {
      clauses.push("platform = ?");
      params.push(filter.platform);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM world_transport_watermarks ${where} ORDER BY updated_at DESC`)
      .all(...params) as Record<string, unknown>[];
    return rows.map(mapWatermarkRow);
  }

  upsertTransportWatermark(input: UpsertTransportWatermarkInput): WorldTransportWatermarkRecord {
    this.ensureSchema();
    const accountName = input.accountName.trim();
    const scopeKey = input.scopeKey.trim() || "*";
    const existing = this.getTransportWatermark(accountName, scopeKey);
    const now = input.updatedAt ?? new Date().toISOString();
    const lastOnlineAt = input.lastOnlineAt ?? now;
    const mergedSeen = this.mergeSeenIds(existing?.seenIds ?? [], input.seenIds ?? []);

    this.db
      .prepare(
        `INSERT INTO world_transport_watermarks
           (account_name, platform, scope_key, cursor_type, cursor_value, seen_ids_json, last_online_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(account_name, scope_key) DO UPDATE SET
           platform = excluded.platform,
           cursor_type = excluded.cursor_type,
           cursor_value = excluded.cursor_value,
           seen_ids_json = excluded.seen_ids_json,
           last_online_at = excluded.last_online_at,
           updated_at = excluded.updated_at`,
      )
      .run(
        accountName,
        input.platform,
        scopeKey,
        input.cursorType,
        input.cursorValue,
        JSON.stringify(mergedSeen),
        lastOnlineAt,
        now,
      );
    return this.getTransportWatermark(accountName, scopeKey)!;
  }

  private mergeSeenIds(existing: string[], incoming: string[]): string[] {
    if (incoming.length === 0) return existing.slice(-MAX_SEEN_IDS);
    const seen = new Set(existing);
    const merged = [...existing];
    for (const raw of incoming) {
      const id = raw.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      merged.push(id);
    }
    return merged.slice(-MAX_SEEN_IDS);
  }
}
