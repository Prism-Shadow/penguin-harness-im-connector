import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  LEGACY_WEB_DB_FILENAME,
  MessagingHistoryRepo,
  WORLD_DB_FILENAME,
  WORLD_MIGRATION_META_KEY,
  WorldStateRepo,
  getWebhookSecret,
  hasWebhookSecret,
  loadCredentialVaultFile,
  maskSecretValue,
  mergeLegacyCredentials,
  openWorldDb,
  redactCredentialRecord,
  saveCredentialVaultFile,
  saveWebhookSecret,
} from "../src/storage/index.js";

function sha256File(filePath: string): string {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

describe("World Standalone SQLite DB & Zero-Data-Loss Legacy Migration", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "penguin-world-db-test-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("creates a fresh world-plugin.db with WAL mode, all tables, and working repos", () => {
    const handle = openWorldDb(tmpDir);
    try {
      expect(handle.dbPath).toBe(path.join(tmpDir, WORLD_DB_FILENAME));
      expect(fs.existsSync(handle.dbPath)).toBe(true);
      expect(handle.migration.migrated).toBe(false);
      expect(handle.migration.alreadyMigrated).toBe(false);
      expect(handle.migration.totalRowsCopied).toBe(0);

      const modeRow = handle.db.prepare("PRAGMA journal_mode").get() as { journal_mode?: string };
      expect(String(modeRow?.journal_mode ?? "").toLowerCase()).toBe("wal");

      const tables = (
        handle.db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all() as Array<{ name: string }>
      ).map((r) => r.name);

      for (const expectedTable of [
        "world_meta",
        "world_accounts",
        "world_bindings",
        "world_approvals",
        "world_interaction_receipts",
        "world_discovered_scopes",
        "world_recent_speakers",
        "world_cursors",
        "world_inbound_filters",
        "world_worker_runs",
        "world_questions",
        "messaging_history_scopes",
        "messaging_history_messages",
      ]) {
        expect(tables).toContain(expectedTable);
      }

      const stateRepo = new WorldStateRepo(handle.db);
      const historyRepo = new MessagingHistoryRepo(handle.db);

      const account = stateRepo.upsertAccount({
        name: "tg-main",
        platform: "telegram",
        botId: "1001",
        botLabel: "Main TG Bot",
        agentId: "agent-default",
      });
      expect(account.botId).toBe("1001");

      const binding = stateRepo.upsertBinding({
        name: "tg-dev-group",
        scopeKey: "telegram/1001/group/-100999",
        sessionId: "sess_fresh_1",
        botId: "1001",
        platform: "telegram",
        chatKind: "group",
        chatLabel: "Dev Group",
        retainHistory: true,
      });
      expect(binding.sessionId).toBe("sess_fresh_1");

      // Default OFF retention performs zero writes until opted in.
      expect(
        historyRepo.append({
          scopeKey: binding.scopeKey,
          eventId: "ev_ignored",
          platform: "telegram",
          senderId: "u1",
          body: "should not store",
        }),
      ).toBe(false);

      historyRepo.setPolicy(binding.scopeKey, { retain: true, maxMessages: 50 });
      expect(
        historyRepo.append({
          scopeKey: binding.scopeKey,
          eventId: "ev_stored",
          platform: "telegram",
          senderId: "u1",
          senderLabel: "Alice",
          body: "hello world",
        }),
      ).toBe(true);

      const queried = historyRepo.query(binding.scopeKey);
      expect(queried.source).toBe("local_db");
      expect(queried.retained).toBe(true);
      expect(queried.messages).toHaveLength(1);
      expect(queried.messages[0]?.body).toBe("hello world");
    } finally {
      handle.close();
    }
  });

  it("migrates all populated legacy web.db tables idempotently without mutating web.db", () => {
    const legacyPath = path.join(tmpDir, LEGACY_WEB_DB_FILENAME);
    const legacyDb = new DatabaseSync(legacyPath);
    try {
      // Populate a realistic legacy web.db (including an older schema missing newer optional columns
      // to verify column-intersection compatibility!).
      legacyDb.exec(`
        CREATE TABLE world_accounts (
          name TEXT PRIMARY KEY,
          platform TEXT NOT NULL,
          bot_id TEXT NOT NULL,
          bot_label TEXT NOT NULL,
          agent_id TEXT NOT NULL,
          auto_session INTEGER NOT NULL DEFAULT 1,
          default_on_mode TEXT NOT NULL DEFAULT 'mention',
          default_back TEXT NOT NULL DEFAULT 'reply',
          retain_history INTEGER NOT NULL DEFAULT 0,
          enabled INTEGER NOT NULL DEFAULT 1,
          config_json TEXT NOT NULL DEFAULT '{}',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE world_bindings (
          name TEXT PRIMARY KEY,
          scope_key TEXT NOT NULL,
          session_id TEXT NOT NULL,
          bot_id TEXT NOT NULL,
          platform TEXT NOT NULL,
          chat_kind TEXT NOT NULL DEFAULT 'group',
          chat_label TEXT NOT NULL,
          topic_label TEXT,
          on_mode TEXT NOT NULL DEFAULT 'mention',
          observe INTEGER NOT NULL DEFAULT 0,
          back_mode TEXT NOT NULL DEFAULT 'reply',
          emit_mode TEXT NOT NULL DEFAULT 'final',
          split_lines INTEGER NOT NULL DEFAULT 0,
          render_markdown INTEGER NOT NULL DEFAULT 1,
          retain_history INTEGER NOT NULL DEFAULT 0,
          enabled INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE world_approvals (
          id TEXT PRIMARY KEY,
          kind TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending',
          title TEXT NOT NULL,
          summary TEXT NOT NULL,
          impact TEXT NOT NULL,
          source_scope_key TEXT,
          target_scope_key TEXT,
          session_id TEXT,
          requested_by TEXT,
          payload_json TEXT NOT NULL DEFAULT '{}',
          view_version INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL,
          resolved_at TEXT,
          resolved_by TEXT,
          resolution_note TEXT
        );
        CREATE TABLE world_cursors (
          consumer TEXT NOT NULL,
          scope_key TEXT NOT NULL,
          cursor_seq INTEGER NOT NULL DEFAULT 0,
          metadata_json TEXT NOT NULL DEFAULT '{}',
          updated_at TEXT NOT NULL,
          PRIMARY KEY (consumer, scope_key)
        );
        CREATE TABLE world_inbound_filters (
          name TEXT PRIMARY KEY,
          scope_key TEXT NOT NULL,
          direction TEXT NOT NULL DEFAULT 'inbound',
          binding_name TEXT,
          kind TEXT NOT NULL,
          config_json TEXT NOT NULL DEFAULT '{}',
          on_error TEXT,
          enabled INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE messaging_history_scopes (
          scope_key TEXT PRIMARY KEY,
          retain INTEGER NOT NULL DEFAULT 0,
          max_messages INTEGER NOT NULL DEFAULT 200,
          ttl_ms INTEGER NOT NULL DEFAULT 604800000,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE messaging_history_messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          scope_key TEXT NOT NULL,
          event_id TEXT NOT NULL,
          platform TEXT NOT NULL,
          sender_id TEXT NOT NULL,
          sender_label TEXT,
          direction TEXT NOT NULL DEFAULT 'inbound',
          body TEXT NOT NULL,
          attachments_json TEXT,
          created_at_ms INTEGER NOT NULL,
          UNIQUE(scope_key, event_id)
        );
        -- Unrelated Penguin host table must remain untouched in web.db
        CREATE TABLE host_sessions (id TEXT PRIMARY KEY, title TEXT);
      `);

      const ts = "2026-12-20T10:00:00.000Z";
      legacyDb
        .prepare(
          `INSERT INTO world_accounts VALUES (?, ?, ?, ?, ?, 1, 'mention', 'reply', 1, 1, ?, ?, ?)`,
        )
        .run("dc-main", "discord", "99001", "Discord Main", "agent-1", '{"sessionGranularity":"per_channel"}', ts, ts);

      legacyDb
        .prepare(
          `INSERT INTO world_bindings VALUES (?, ?, ?, ?, ?, 'group', ?, NULL, 'all', 1, 'reply', 'final', 0, 1, 1, 1, ?, ?)`,
        )
        .run("dc-eng", "discord/99001/group/chan-1", "sess_legacy_42", "99001", "discord", "#eng", ts, ts);

      legacyDb
        .prepare(
          `INSERT INTO world_approvals VALUES (?, 'github_pr_merge', 'pending', ?, ?, ?, ?, NULL, ?, 'agent', '{}', 1, ?, NULL, NULL, NULL)`,
        )
        .run(
          "apr_legacy_1",
          "Merge PR #7",
          "Merge feature branch",
          "Updates main branch",
          "github/bot1/repo/acme/app/pr/7",
          "sess_legacy_42",
          ts,
        );

      legacyDb
        .prepare(`INSERT INTO world_cursors VALUES (?, ?, ?, ?, ?)`)
        .run("digest-bot", "discord/99001/group/chan-1", 12, '{"lastRun":"ok"}', ts);

      legacyDb
        .prepare(`INSERT INTO world_inbound_filters VALUES (?, ?, 'inbound', ?, 'debounce', ?, 'drop', 1, ?, ?)`)
        .run("flt-debounce", "discord/99001/group/chan-1", "dc-eng", '{"windowMs":1500}', ts, ts);

      legacyDb
        .prepare(`INSERT INTO messaging_history_scopes VALUES (?, 1, 150, 86400000, ?)`)
        .run("discord/99001/group/chan-1", ts);

      const nowMs = Date.now();
      legacyDb
        .prepare(
          `INSERT INTO messaging_history_messages (scope_key, event_id, platform, sender_id, sender_label, direction, body, attachments_json, created_at_ms)
           VALUES (?, ?, 'discord', 'u_42', 'Bob', 'inbound', ?, NULL, ?)`,
        )
        .run("discord/99001/group/chan-1", "evt_legacy_1", "Legacy message 1", nowMs - 2_000);
      legacyDb
        .prepare(
          `INSERT INTO messaging_history_messages (scope_key, event_id, platform, sender_id, sender_label, direction, body, attachments_json, created_at_ms)
           VALUES (?, ?, 'discord', 'bot_1', 'Bot', 'outbound', ?, NULL, ?)`,
        )
        .run("discord/99001/group/chan-1", "evt_legacy_2", "Legacy reply 2", nowMs - 1_000);

      legacyDb.prepare("INSERT INTO host_sessions VALUES ('s1', 'Keep Me')").run();
    } finally {
      legacyDb.close();
    }

    const legacyHashBefore = sha256File(legacyPath);
    const legacyStatBefore = fs.statSync(legacyPath);

    // 1. First open: performs automatic zero-data-loss migration.
    const first = openWorldDb(tmpDir);
    try {
      expect(first.migration.migrated).toBe(true);
      expect(first.migration.alreadyMigrated).toBe(false);
      expect(first.migration.totalRowsCopied).toBe(8);
      expect(first.getMeta(WORLD_MIGRATION_META_KEY)).toBe("1");

      const stateRepo = new WorldStateRepo(first.db);
      const historyRepo = new MessagingHistoryRepo(first.db);

      expect(stateRepo.listAccounts()).toHaveLength(1);
      expect(stateRepo.findAccount("dc-main")?.botLabel).toBe("Discord Main");

      expect(stateRepo.listBindings()).toHaveLength(1);
      const migratedBinding = stateRepo.findBinding("dc-eng");
      expect(migratedBinding?.sessionId).toBe("sess_legacy_42");
      expect(migratedBinding?.allowProactiveTool).toBe(true);

      expect(stateRepo.listApprovals()).toHaveLength(1);
      expect(stateRepo.findApproval("apr_legacy_1")?.kind).toBe("github_pr_merge");

      expect(stateRepo.getCursor("digest-bot", "discord/99001/group/chan-1")?.cursorSeq).toBe(12);
      expect(stateRepo.findInboundFilter("flt-debounce")?.config).toEqual({ windowMs: 1500 });

      const policy = historyRepo.getPolicy("discord/99001/group/chan-1");
      expect(policy.retain).toBe(true);
      expect(policy.maxMessages).toBe(150);

      const hist = historyRepo.query("discord/99001/group/chan-1");
      expect(hist.messages).toHaveLength(2);
      expect(hist.messages.map((m) => m.body)).toEqual(["Legacy message 1", "Legacy reply 2"]);
    } finally {
      first.close();
    }

    // Legacy web.db MUST remain completely untouched (byte-for-byte identical).
    expect(sha256File(legacyPath)).toBe(legacyHashBefore);
    expect(fs.statSync(legacyPath).size).toBe(legacyStatBefore.size);

    // 2. Second open: strictly idempotent, skips re-copying, zero duplicates.
    const second = openWorldDb(tmpDir);
    try {
      expect(second.migration.migrated).toBe(false);
      expect(second.migration.alreadyMigrated).toBe(true);
      expect(second.migration.totalRowsCopied).toBe(0);

      const stateRepo = new WorldStateRepo(second.db);
      const historyRepo = new MessagingHistoryRepo(second.db);

      expect(stateRepo.listAccounts()).toHaveLength(1);
      expect(stateRepo.listBindings()).toHaveLength(1);
      expect(stateRepo.listApprovals()).toHaveLength(1);
      expect(stateRepo.listCursors()).toHaveLength(1);
      expect(stateRepo.listInboundFilters()).toHaveLength(1);
      expect(historyRepo.query("discord/99001/group/chan-1").messages).toHaveLength(2);
    } finally {
      second.close();
    }

    expect(sha256File(legacyPath)).toBe(legacyHashBefore);
  });

  it("also migrates legacy alias tables messaging_history_policies and messaging_history", () => {
    const legacyPath = path.join(tmpDir, LEGACY_WEB_DB_FILENAME);
    const legacyDb = new DatabaseSync(legacyPath);
    try {
      legacyDb.exec(`
        CREATE TABLE messaging_history_policies (
          scope_key TEXT PRIMARY KEY,
          retain INTEGER NOT NULL DEFAULT 1,
          max_messages INTEGER NOT NULL DEFAULT 100,
          ttl_ms INTEGER NOT NULL DEFAULT 86400000,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE messaging_history (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          scope_key TEXT NOT NULL,
          event_id TEXT NOT NULL,
          platform TEXT NOT NULL,
          sender_id TEXT NOT NULL,
          direction TEXT NOT NULL DEFAULT 'inbound',
          body TEXT NOT NULL,
          created_at_ms INTEGER NOT NULL,
          UNIQUE(scope_key, event_id)
        );
      `);
      legacyDb
        .prepare("INSERT INTO messaging_history_policies VALUES (?, 1, 100, 86400000, ?)")
        .run("telegram/7/private/55", "2026-12-20T00:00:00.000Z");
      legacyDb
        .prepare(
          "INSERT INTO messaging_history (scope_key, event_id, platform, sender_id, direction, body, created_at_ms) VALUES (?, ?, 'telegram', '55', 'inbound', ?, ?)",
        )
        .run("telegram/7/private/55", "ev_alias_1", "from alias table", Date.now() - 500);
    } finally {
      legacyDb.close();
    }

    const handle = openWorldDb(tmpDir);
    try {
      expect(handle.migration.migrated).toBe(true);
      expect(handle.migration.totalRowsCopied).toBe(2);
      const historyRepo = new MessagingHistoryRepo(handle.db);
      expect(historyRepo.getPolicy("telegram/7/private/55").retain).toBe(true);
      const res = historyRepo.query("telegram/7/private/55");
      expect(res.messages).toHaveLength(1);
      expect(res.messages[0]?.body).toBe("from alias table");
    } finally {
      handle.close();
    }
  });

  it("persists credential and webhook vaults atomically with secret redaction", () => {
    const vaultPath = path.join(tmpDir, "world-credentials.json");
    const creds = new Map([
      ["telegram:1001", { botToken: "123456789:ABCDEF_SECRET_TOKEN" }],
      ["github:app1", { appId: "app1", privateKeyPem: ["-----BEGIN", "RSA", "PRIVATE", "KEY-----"].join(" ") + "\nSECRET" }],
    ]);
    saveCredentialVaultFile(vaultPath, creds);

    const loaded = loadCredentialVaultFile(vaultPath);
    expect(loaded.get("telegram:1001")?.botToken).toBe("123456789:ABCDEF_SECRET_TOKEN");

    const merged = mergeLegacyCredentials(
      loaded,
      new Map([
        ["discord:d1", { botToken: "legacy_discord_token" }],
        ["telegram:1001", { botToken: "older_token_should_not_override" }],
      ]),
    );
    expect(merged.get("discord:d1")?.botToken).toBe("legacy_discord_token");
    expect(merged.get("telegram:1001")?.botToken).toBe("123456789:ABCDEF_SECRET_TOKEN");

    const redacted = redactCredentialRecord(loaded.get("github:app1"));
    expect(redacted.privateKeyPem).toBe("[REDACTED_PEM]");
    expect(maskSecretValue("123456789:ABCDEF")).toBe("123***DEF");

    const owner = {};
    saveWebhookSecret(owner, {
      platform: "github",
      botId: "app1",
      webhookSecret: "whsec_super_secret_value",
      credentialStorePath: vaultPath,
    });
    expect(hasWebhookSecret(owner, { platform: "github", botId: "app1" })).toBe(true);
    expect(getWebhookSecret(owner, { platform: "github", botId: "app1" })).toBe(
      "whsec_super_secret_value",
    );

    // Reading from a fresh owner object loads from the 0o600 sibling vault file.
    const freshOwner = {};
    expect(
      getWebhookSecret(freshOwner, {
        platform: "github",
        botId: "app1",
        credentialStorePath: vaultPath,
      }),
    ).toBe("whsec_super_secret_value");
  });
});
