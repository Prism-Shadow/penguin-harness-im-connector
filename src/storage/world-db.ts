/**
 * Standalone SQLite database for `@penguinharness/world` (`world-plugin.db`).
 *
 * Uses Node.js built-in `node:sqlite` (`DatabaseSync`) with WAL mode and provides
 * idempotent, zero-data-loss, read-only migration from a legacy Penguin `web.db`.
 */
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

export const WORLD_DB_FILENAME = "world-plugin.db";
export const LEGACY_WEB_DB_FILENAME = "web.db";
export const WORLD_MIGRATION_META_KEY = "migrated_from_web_db";
export const WORLD_META_DEFAULT_MEMBER_TOOL_POLICY = "setting.default_member_tool_policy";
export const WORLD_META_MAX_CONCURRENT_WORKERS = "setting.max_concurrent_workers";
export const WORLD_META_DEFAULT_OFFLINE_CATCHUP = "setting.default_offline_catchup";
export const WORLD_META_CATCHUP_GRACE_MS = "setting.catchup_grace_ms";
export const WORLD_META_TRUSTED_AUTO_APPROVE = "setting.trusted_auto_approve";
export const DEFAULT_WORLD_MAX_CONCURRENT_WORKERS = 3;
export const MIN_WORLD_MAX_CONCURRENT_WORKERS = 1;
export const MAX_WORLD_MAX_CONCURRENT_WORKERS = 20;
export const DEFAULT_WORLD_CATCHUP_GRACE_MS = 60_000;
export const MIN_WORLD_CATCHUP_GRACE_MS = 1_000;
export const MAX_WORLD_CATCHUP_GRACE_MS = 3_600_000;

export interface WorldDbMigrationReport {
  migrated: boolean;
  alreadyMigrated: boolean;
  legacyDbPath: string | null;
  tablesCopied: Record<string, number>;
  totalRowsCopied: number;
}

export interface WorldDbHandle {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly migration: WorldDbMigrationReport;
  getMeta(key: string): string | null;
  setMeta(key: string, value: string): void;
  close(): void;
}

export interface OpenWorldDbOptions {
  /** Penguin data root directory. Opens `<dataRoot>/world-plugin.db`. */
  dataRoot?: string;
  /** Explicit database path (or `:memory:` for unit tests). */
  dbPath?: string;
  /** Optional explicit path to legacy `web.db` (defaults to `<dataRoot>/web.db`). */
  legacyWebDbPath?: string;
  /** Skip automatic migration check from `web.db` (useful for isolated tests). */
  skipMigration?: boolean;
}

/**
 * Canonical World + Messaging History tables owned by `world-plugin.db`.
 * Legacy `web.db` tables are copied into these targets using shared-column intersection.
 */
const MIGRATION_TABLE_MAP: ReadonlyArray<{ source: string; target: string }> = [
  { source: "world_accounts", target: "world_accounts" },
  { source: "world_bindings", target: "world_bindings" },
  { source: "world_approvals", target: "world_approvals" },
  { source: "world_interaction_receipts", target: "world_interaction_receipts" },
  { source: "world_discovered_scopes", target: "world_discovered_scopes" },
  { source: "world_recent_speakers", target: "world_recent_speakers" },
  { source: "world_cursors", target: "world_cursors" },
  { source: "world_inbound_filters", target: "world_inbound_filters" },
  { source: "world_worker_runs", target: "world_worker_runs" },
  { source: "world_questions", target: "world_questions" },
  { source: "messaging_history_scopes", target: "messaging_history_scopes" },
  { source: "messaging_history_messages", target: "messaging_history_messages" },
  // Legacy alias names supported seamlessly if present in older `web.db` snapshots:
  { source: "messaging_history_policies", target: "messaging_history_scopes" },
  { source: "messaging_history", target: "messaging_history_messages" },
];

const WORLD_CORE_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS world_meta (
    key        TEXT PRIMARY KEY,
    value      TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS world_bindings (
    name                 TEXT PRIMARY KEY,
    scope_key            TEXT NOT NULL,
    session_id           TEXT NOT NULL,
    bot_id               TEXT NOT NULL,
    platform             TEXT NOT NULL,
    chat_kind            TEXT NOT NULL DEFAULT 'group',
    chat_label           TEXT NOT NULL,
    topic_label          TEXT,
    on_mode              TEXT NOT NULL DEFAULT 'mention',
    observe              INTEGER NOT NULL DEFAULT 0,
    back_mode            TEXT NOT NULL DEFAULT 'reply',
    emit_mode            TEXT NOT NULL DEFAULT 'final',
    split_lines          INTEGER NOT NULL DEFAULT 0,
    render_markdown      INTEGER NOT NULL DEFAULT 1,
    retain_history       INTEGER NOT NULL DEFAULT 0,
    allow_proactive_tool INTEGER NOT NULL DEFAULT 1,
    sync_desktop_output  INTEGER NOT NULL DEFAULT 0,
    inbound_filter       TEXT,
    outbound_filter      TEXT,
    offline_catchup      TEXT,
    enabled              INTEGER NOT NULL DEFAULT 1,
    created_at           TEXT NOT NULL,
    updated_at           TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_world_bindings_session ON world_bindings(session_id);
  CREATE INDEX IF NOT EXISTS idx_world_bindings_scope ON world_bindings(scope_key);

  CREATE TABLE IF NOT EXISTS world_accounts (
    name            TEXT PRIMARY KEY,
    platform        TEXT NOT NULL,
    bot_id          TEXT NOT NULL,
    bot_label       TEXT NOT NULL,
    agent_id        TEXT NOT NULL,
    auto_session    INTEGER NOT NULL DEFAULT 1,
    default_on_mode TEXT NOT NULL DEFAULT 'mention',
    default_back    TEXT NOT NULL DEFAULT 'reply',
    retain_history  INTEGER NOT NULL DEFAULT 0,
    enabled         INTEGER NOT NULL DEFAULT 1,
    config_json     TEXT NOT NULL DEFAULT '{}',
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_world_accounts_bot ON world_accounts(platform, bot_id);

  CREATE TABLE IF NOT EXISTS world_discovered_scopes (
    scope_key             TEXT PRIMARY KEY,
    platform              TEXT NOT NULL,
    bot_id                TEXT NOT NULL,
    chat_kind             TEXT NOT NULL,
    chat_label            TEXT NOT NULL,
    topic_label           TEXT,
    sender_id             TEXT,
    first_message_preview TEXT,
    whitelist_hint        TEXT NOT NULL,
    message_count         INTEGER NOT NULL DEFAULT 1,
    discovered_at         TEXT NOT NULL,
    last_seen_at          TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_world_discovered_scopes_seen ON world_discovered_scopes(last_seen_at DESC);

  CREATE TABLE IF NOT EXISTS world_recent_speakers (
    platform      TEXT NOT NULL,
    bot_id        TEXT NOT NULL,
    sender_id     TEXT NOT NULL,
    sender_label  TEXT,
    scope_key     TEXT NOT NULL,
    chat_label    TEXT NOT NULL,
    message_count INTEGER NOT NULL DEFAULT 1,
    last_seen_at  TEXT NOT NULL,
    PRIMARY KEY (platform, bot_id, sender_id)
  );
  CREATE INDEX IF NOT EXISTS idx_world_recent_speakers_seen
    ON world_recent_speakers(platform, bot_id, last_seen_at DESC);
`;

const WORLD_GOVERNANCE_AND_AUTOMATION_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS world_approvals (
    id               TEXT PRIMARY KEY,
    kind             TEXT NOT NULL,
    status           TEXT NOT NULL DEFAULT 'pending',
    title            TEXT NOT NULL,
    summary          TEXT NOT NULL,
    impact           TEXT NOT NULL,
    source_scope_key TEXT,
    target_scope_key TEXT,
    session_id       TEXT,
    requested_by     TEXT,
    payload_json     TEXT NOT NULL DEFAULT '{}',
    view_version     INTEGER NOT NULL DEFAULT 1,
    created_at       TEXT NOT NULL,
    resolved_at      TEXT,
    resolved_by      TEXT,
    resolution_note  TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_world_approvals_status ON world_approvals(status, created_at DESC);

  CREATE TABLE IF NOT EXISTS world_interaction_receipts (
    interaction_id TEXT PRIMARY KEY,
    approval_id    TEXT NOT NULL,
    decision       TEXT NOT NULL,
    response_json  TEXT NOT NULL DEFAULT '{}',
    created_at     TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_world_interaction_approval ON world_interaction_receipts(approval_id);

  CREATE TABLE IF NOT EXISTS world_cursors (
    consumer      TEXT NOT NULL,
    scope_key     TEXT NOT NULL,
    cursor_seq    INTEGER NOT NULL DEFAULT 0,
    metadata_json TEXT NOT NULL DEFAULT '{}',
    updated_at    TEXT NOT NULL,
    PRIMARY KEY (consumer, scope_key)
  );
  CREATE INDEX IF NOT EXISTS idx_world_cursors_scope ON world_cursors(scope_key);

  CREATE TABLE IF NOT EXISTS world_inbound_filters (
    name         TEXT PRIMARY KEY,
    scope_key    TEXT NOT NULL,
    direction    TEXT NOT NULL DEFAULT 'inbound',
    binding_name TEXT,
    kind         TEXT NOT NULL,
    config_json  TEXT NOT NULL DEFAULT '{}',
    on_error     TEXT,
    enabled      INTEGER NOT NULL DEFAULT 1,
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_world_inbound_filters_scope ON world_inbound_filters(scope_key);

  CREATE TABLE IF NOT EXISTS world_worker_runs (
    session_id        TEXT PRIMARY KEY,
    scope_key         TEXT NOT NULL,
    parent_session_id TEXT,
    notify_scope_key  TEXT,
    repo_path         TEXT,
    worktree_path     TEXT,
    branch            TEXT,
    prompt_preview    TEXT,
    status            TEXT NOT NULL DEFAULT 'running',
    summary           TEXT,
    pr_url            TEXT,
    started_at        TEXT NOT NULL,
    updated_at        TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_world_worker_runs_scope
    ON world_worker_runs(scope_key, updated_at DESC);

  CREATE TABLE IF NOT EXISTS world_questions (
    id                   TEXT PRIMARY KEY,
    scope_key            TEXT NOT NULL,
    session_id           TEXT,
    question             TEXT NOT NULL,
    options_json         TEXT NOT NULL DEFAULT '[]',
    allowed_senders_json TEXT,
    status               TEXT NOT NULL DEFAULT 'pending',
    selected_option_id   TEXT,
    answer_text          TEXT,
    answered_by          TEXT,
    message_id           TEXT,
    render_mode          TEXT,
    expires_at           TEXT NOT NULL,
    created_at           TEXT NOT NULL,
    updated_at           TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_world_questions_scope
    ON world_questions(scope_key, updated_at DESC);

  CREATE TABLE IF NOT EXISTS world_filter_revisions (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    rule_name      TEXT NOT NULL,
    revision       INTEGER NOT NULL,
    direction      TEXT NOT NULL DEFAULT 'inbound',
    content_sha256 TEXT NOT NULL,
    source_code    TEXT NOT NULL,
    source_path    TEXT,
    note           TEXT,
    status         TEXT NOT NULL DEFAULT 'active',
    created_at     TEXT NOT NULL,
    UNIQUE(rule_name, revision)
  );
  CREATE INDEX IF NOT EXISTS idx_world_filter_revisions_rule
    ON world_filter_revisions(rule_name, revision DESC);

  CREATE TABLE IF NOT EXISTS world_transport_watermarks (
    account_name   TEXT NOT NULL,
    platform       TEXT NOT NULL,
    scope_key      TEXT NOT NULL,
    cursor_type    TEXT NOT NULL,
    cursor_value   TEXT NOT NULL,
    seen_ids_json  TEXT NOT NULL DEFAULT '[]',
    last_online_at TEXT NOT NULL,
    updated_at     TEXT NOT NULL,
    PRIMARY KEY (account_name, scope_key)
  );
  CREATE INDEX IF NOT EXISTS idx_world_watermarks_platform
    ON world_transport_watermarks(platform, updated_at DESC);

  CREATE TABLE IF NOT EXISTS world_extensions (
    name                 TEXT PRIMARY KEY,
    title                TEXT NOT NULL,
    description          TEXT NOT NULL DEFAULT '',
    file_path            TEXT NOT NULL,
    scope_key            TEXT NOT NULL DEFAULT '*',
    scope_policy_json    TEXT,
    enabled              INTEGER NOT NULL DEFAULT 1,
    mode                 TEXT NOT NULL DEFAULT 'standard',
    status               TEXT NOT NULL DEFAULT 'active',
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    active_revision      INTEGER NOT NULL DEFAULT 1,
    manifest_json        TEXT NOT NULL DEFAULT '{}',
    last_error           TEXT,
    created_at           TEXT NOT NULL,
    updated_at           TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_world_extensions_scope
    ON world_extensions(scope_key, enabled);

  CREATE TABLE IF NOT EXISTS world_extension_revisions (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    ext_name         TEXT NOT NULL,
    revision         INTEGER NOT NULL,
    manifest_version TEXT,
    content_sha256   TEXT NOT NULL,
    source_code      TEXT NOT NULL,
    files_json       TEXT,
    changed_files_json TEXT,
    note             TEXT,
    source           TEXT NOT NULL DEFAULT 'local',
    status           TEXT NOT NULL DEFAULT 'active',
    created_at       TEXT NOT NULL,
    UNIQUE(ext_name, revision)
  );
  CREATE INDEX IF NOT EXISTS idx_world_ext_revisions_name
    ON world_extension_revisions(ext_name, revision DESC);

  CREATE TABLE IF NOT EXISTS world_extension_kv (
    ext_name   TEXT NOT NULL,
    scope_key  TEXT NOT NULL,
    k          TEXT NOT NULL,
    v_json     TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (ext_name, scope_key, k)
  );
  CREATE INDEX IF NOT EXISTS idx_world_ext_kv_scope
    ON world_extension_kv(ext_name, scope_key);

  CREATE TABLE IF NOT EXISTS world_extension_configs (
    ext_name    TEXT NOT NULL,
    scope_key   TEXT NOT NULL DEFAULT '*',
    config_json TEXT NOT NULL DEFAULT '{}',
    updated_at  TEXT NOT NULL,
    PRIMARY KEY (ext_name, scope_key)
  );
  CREATE INDEX IF NOT EXISTS idx_world_ext_configs_name
    ON world_extension_configs(ext_name);

  CREATE TABLE IF NOT EXISTS world_extension_logs (
    id           TEXT PRIMARY KEY,
    ext_name     TEXT NOT NULL,
    hook         TEXT NOT NULL,
    scope_key    TEXT NOT NULL,
    action       TEXT NOT NULL,
    duration_ms  INTEGER NOT NULL DEFAULT 0,
    session_runs INTEGER NOT NULL DEFAULT 0,
    ok           INTEGER NOT NULL DEFAULT 1,
    logs_json    TEXT,
    error        TEXT,
    detail       TEXT,
    created_at   TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_world_ext_logs_name_created
    ON world_extension_logs(ext_name, created_at DESC);

  CREATE TABLE IF NOT EXISTS world_extension_schedule_runs (
    ext_name          TEXT NOT NULL,
    schedule_id       TEXT NOT NULL,
    window_key        TEXT NOT NULL,
    last_triggered_at TEXT NOT NULL,
    updated_at        TEXT NOT NULL,
    PRIMARY KEY (ext_name, schedule_id)
  );
`;

const WORLD_HISTORY_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS messaging_history_scopes (
    scope_key    TEXT PRIMARY KEY,
    retain       INTEGER NOT NULL DEFAULT 0,
    max_messages INTEGER NOT NULL DEFAULT 200,
    ttl_ms       INTEGER NOT NULL DEFAULT 604800000,
    updated_at   TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS messaging_history_messages (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    scope_key        TEXT NOT NULL,
    event_id         TEXT NOT NULL,
    platform         TEXT NOT NULL,
    sender_id        TEXT NOT NULL,
    sender_label     TEXT,
    direction        TEXT NOT NULL DEFAULT 'inbound',
    body             TEXT NOT NULL,
    attachments_json TEXT,
    created_at_ms    INTEGER NOT NULL,
    UNIQUE(scope_key, event_id)
  );
  CREATE INDEX IF NOT EXISTS idx_messaging_history_scope_time
    ON messaging_history_messages(scope_key, created_at_ms DESC, id DESC);
`;

const ADDITIVE_COLUMN_UPGRADES: ReadonlyArray<readonly [string, string, string]> = [
  ["world_approvals", "view_version", "INTEGER NOT NULL DEFAULT 1"],
  ["world_bindings", "allow_proactive_tool", "INTEGER NOT NULL DEFAULT 1"],
  ["world_bindings", "sync_desktop_output", "INTEGER NOT NULL DEFAULT 0"],
  ["world_bindings", "inbound_filter", "TEXT"],
  ["world_bindings", "outbound_filter", "TEXT"],
  ["world_bindings", "offline_catchup", "TEXT"],
  ["world_inbound_filters", "direction", "TEXT NOT NULL DEFAULT 'inbound'"],
  ["world_inbound_filters", "binding_name", "TEXT"],
  ["world_inbound_filters", "on_error", "TEXT"],
  ["world_extensions", "scope_policy_json", "TEXT"],
  ["world_extension_revisions", "manifest_version", "TEXT"],
  ["world_extension_revisions", "files_json", "TEXT"],
  ["world_extension_revisions", "changed_files_json", "TEXT"],
];

/** Safely parses a JSON text column into a plain object, returning `{}` on invalid input. */
export function parseJsonObject(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "string" || raw === "") return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/**
 * Creates all World plugin tables and additive columns idempotently.
 */
export function ensureWorldSchema(db: DatabaseSync): void {
  db.exec(WORLD_CORE_TABLES_SQL);
  db.exec(WORLD_GOVERNANCE_AND_AUTOMATION_TABLES_SQL);
  db.exec(WORLD_HISTORY_TABLES_SQL);
  for (const [table, column, definition] of ADDITIVE_COLUMN_UPGRADES) {
    ensureColumn(db, table, column, definition);
  }
}

function ensureColumn(
  db: DatabaseSync,
  table: string,
  column: string,
  definition: string,
): void {
  try {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>;
    if (!cols.some((c) => c.name === column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  } catch {
    // Column already exists or not needed.
  }
}

function listTableColumns(db: DatabaseSync, table: string): string[] {
  const rows = db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name?: string }>;
  return rows
    .map((r) => (typeof r.name === "string" ? r.name : ""))
    .filter((name) => name.length > 0);
}

function listTables(db: DatabaseSync): Set<string> {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all() as Array<{ name?: string }>;
  return new Set(rows.map((r) => String(r.name ?? "")).filter(Boolean));
}

export function getWorldMeta(db: DatabaseSync, key: string): string | null {
  const row = db
    .prepare("SELECT value FROM world_meta WHERE key = ?")
    .get(key) as { value?: unknown } | undefined;
  return typeof row?.value === "string" ? row.value : null;
}

export function setWorldMeta(db: DatabaseSync, key: string, value: string): void {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO world_meta (key, value, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(key, value, now);
}

/**
 * Idempotent, zero-data-loss migration from a legacy Penguin `web.db`.
 *
 * Opens `legacyDbPath` strictly read-only (`{ readOnly: true }`), copies all rows
 * from every existing `world_*` and `messaging_history*` table into `db` inside a
 * single transaction using `INSERT OR IGNORE`, and records `migrated_from_web_db = "1"`
 * in `world_meta`. Never mutates `web.db`.
 */
export function migrateFromLegacyWebDb(
  db: DatabaseSync,
  legacyDbPath: string,
): WorldDbMigrationReport {
  ensureWorldSchema(db);

  if (getWorldMeta(db, WORLD_MIGRATION_META_KEY) === "1") {
    return {
      migrated: false,
      alreadyMigrated: true,
      legacyDbPath,
      tablesCopied: {},
      totalRowsCopied: 0,
    };
  }

  if (!legacyDbPath || !fs.existsSync(legacyDbPath)) {
    return {
      migrated: false,
      alreadyMigrated: false,
      legacyDbPath: legacyDbPath || null,
      tablesCopied: {},
      totalRowsCopied: 0,
    };
  }

  const tablesCopied: Record<string, number> = {};
  let totalRowsCopied = 0;
  const legacyDb = new DatabaseSync(legacyDbPath, { readOnly: true });

  try {
    const sourceTables = listTables(legacyDb);
    const targetTables = listTables(db);

    db.exec("BEGIN IMMEDIATE");
    try {
      for (const { source, target } of MIGRATION_TABLE_MAP) {
        if (!sourceTables.has(source) || !targetTables.has(target)) continue;

        const sourceCols = listTableColumns(legacyDb, source);
        const targetColsSet = new Set(listTableColumns(db, target));
        const sharedCols = sourceCols.filter((col) => targetColsSet.has(col));
        if (sharedCols.length === 0) continue;

        const quotedCols = sharedCols.map((c) => `"${c}"`).join(", ");
        const placeholders = sharedCols.map(() => "?").join(", ");
        const selectStmt = legacyDb.prepare(`SELECT ${quotedCols} FROM "${source}"`);
        const insertStmt = db.prepare(
          `INSERT OR IGNORE INTO "${target}" (${quotedCols}) VALUES (${placeholders})`,
        );

        const rows = selectStmt.all() as Array<Record<string, unknown>>;
        let copied = 0;
        for (const row of rows) {
          const values: SQLInputValue[] = sharedCols.map((col) => {
            const val = row[col];
            if (
              val === null ||
              val === undefined ||
              typeof val === "string" ||
              typeof val === "number" ||
              typeof val === "bigint" ||
              val instanceof Uint8Array
            ) {
              return (val ?? null) as SQLInputValue;
            }
            return String(val);
          });
          const res = insertStmt.run(...values);
          copied += Number(res.changes ?? 0);
        }
        tablesCopied[source] = copied;
        totalRowsCopied += copied;
      }

      setWorldMeta(db, WORLD_MIGRATION_META_KEY, "1");
      db.exec("COMMIT");
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure.
      }
      throw err;
    }
  } finally {
    legacyDb.close();
  }

  return {
    migrated: true,
    alreadyMigrated: false,
    legacyDbPath,
    tablesCopied,
    totalRowsCopied,
  };
}

/**
 * Opens (and initializes) the standalone World plugin SQLite database.
 *
 * - Pass a `dataRoot` string to open `<dataRoot>/world-plugin.db` and automatically
 *   run idempotent migration from `<dataRoot>/web.db` if present.
 * - Pass `":memory:"` for an isolated in-memory database (unit tests).
 */
export function openWorldDb(dataRootOrOpts: string | OpenWorldDbOptions): WorldDbHandle {
  const opts: OpenWorldDbOptions =
    typeof dataRootOrOpts === "string"
      ? dataRootOrOpts === ":memory:"
        ? { dbPath: ":memory:", skipMigration: true }
        : { dataRoot: dataRootOrOpts }
      : dataRootOrOpts;

  const isMemory = opts.dbPath === ":memory:";
  const dbPath = isMemory
    ? ":memory:"
    : opts.dbPath
      ? path.resolve(opts.dbPath)
      : path.resolve(opts.dataRoot ?? ".", WORLD_DB_FILENAME);

  if (!isMemory) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  if (!isMemory) {
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA synchronous = NORMAL;");
  }
  db.exec("PRAGMA foreign_keys = ON;");
  ensureWorldSchema(db);

  const legacyPath =
    opts.legacyWebDbPath ??
    (!isMemory && opts.dataRoot
      ? path.join(path.resolve(opts.dataRoot), LEGACY_WEB_DB_FILENAME)
      : !isMemory
        ? path.join(path.dirname(dbPath), LEGACY_WEB_DB_FILENAME)
        : "");

  const migration: WorldDbMigrationReport =
    opts.skipMigration || isMemory
      ? {
          migrated: false,
          alreadyMigrated: false,
          legacyDbPath: null,
          tablesCopied: {},
          totalRowsCopied: 0,
        }
      : migrateFromLegacyWebDb(db, legacyPath);

  return {
    db,
    dbPath,
    migration,
    getMeta: (key: string) => getWorldMeta(db, key),
    setMeta: (key: string, value: string) => setWorldMeta(db, key, value),
    close: () => {
      db.close();
    },
  };
}
