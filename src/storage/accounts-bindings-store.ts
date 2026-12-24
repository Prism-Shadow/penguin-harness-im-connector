/**
 * SQLite store for IM bindings, bot accounts, auto-discovered unbound scopes,
 * and recently observed speakers.
 */

import type { DatabaseSync } from "node:sqlite";
import { parseJsonObject } from "./world-db.js";
import {
  normalizeWorldGroupJoinPolicy,
  normalizeWorldOfflineCatchUpMode,
  normalizeWorldSessionGranularity,
  normalizeWorldTurnProgressMode,
  type WorldAccountRecord,
  type WorldBackMode,
  type WorldBindingRecord,
  type WorldChatKind,
  type WorldDiscoveredScope,
  type WorldEmitMode,
  type WorldOfflineCatchUpMode,
  type WorldOnMode,
  type WorldPlatform,
  type WorldRecentSpeakerRecord,
} from "../shared/vocabulary.js";

export interface UpsertWorldBindingInput {
  name: string;
  scopeKey: string;
  sessionId: string;
  botId: string;
  platform: WorldPlatform;
  chatKind?: WorldChatKind;
  chatLabel: string;
  topicLabel?: string;
  on?: WorldOnMode;
  observe?: boolean;
  back?: WorldBackMode;
  emit?: WorldEmitMode;
  split?: boolean;
  markdown?: boolean;
  retainHistory?: boolean;
  allowProactiveTool?: boolean;
  syncDesktopOutput?: boolean;
  inboundFilter?: string;
  outboundFilter?: string;
  offlineCatchUp?: WorldOfflineCatchUpMode;
  enabled?: boolean;
}

export interface PatchWorldBindingInput {
  sessionId?: string;
  chatLabel?: string;
  topicLabel?: string | null;
  on?: WorldOnMode;
  observe?: boolean;
  back?: WorldBackMode;
  emit?: WorldEmitMode;
  split?: boolean;
  markdown?: boolean;
  retainHistory?: boolean;
  allowProactiveTool?: boolean;
  syncDesktopOutput?: boolean;
  inboundFilter?: string | null;
  outboundFilter?: string | null;
  offlineCatchUp?: WorldOfflineCatchUpMode | null;
  enabled?: boolean;
}

export interface UpsertWorldAccountInput {
  name: string;
  platform: WorldPlatform;
  botId: string;
  botLabel: string;
  agentId: string;
  autoSession?: boolean;
  defaultOn?: WorldOnMode;
  defaultBack?: WorldBackMode;
  retainHistory?: boolean;
  enabled?: boolean;
  config?: Record<string, unknown>;
}

export interface UpsertWorldDiscoveredScopeInput {
  scopeKey: string;
  platform: WorldPlatform;
  botId: string;
  chatKind: WorldChatKind;
  chatLabel: string;
  topicLabel?: string;
  senderId?: string;
  firstMessagePreview?: string;
  whitelistHint: string;
  seenAt?: string;
}

export interface UpsertWorldRecentSpeakerInput {
  platform: WorldPlatform;
  botId: string;
  senderId: string;
  senderLabel?: string;
  scopeKey: string;
  chatLabel: string;
  seenAt?: string;
}

function mapBindingRow(r: Record<string, unknown>): WorldBindingRecord {
  const topicLabel =
    typeof r.topic_label === "string" && r.topic_label !== "" ? r.topic_label : undefined;
  return {
    name: r.name as string,
    scopeKey: r.scope_key as string,
    sessionId: r.session_id as string,
    botId: r.bot_id as string,
    platform: r.platform as WorldPlatform,
    chatKind: (r.chat_kind === "private" ? "private" : "group") as WorldChatKind,
    chatLabel: r.chat_label as string,
    ...(topicLabel ? { topicLabel } : {}),
    on: (r.on_mode === "off" || r.on_mode === "all" ? r.on_mode : "mention") as WorldOnMode,
    observe: Number(r.observe) === 1,
    back: (r.back_mode === "off" || r.back_mode === "send"
      ? r.back_mode
      : "reply") as WorldBackMode,
    emit: (r.emit_mode === "each" ? "each" : "final") as WorldEmitMode,
    split: Number(r.split_lines) === 1,
    markdown: Number(r.render_markdown) === 1,
    retainHistory: Number(r.retain_history) === 1,
    allowProactiveTool:
      r.allow_proactive_tool === undefined ? true : Number(r.allow_proactive_tool) === 1,
    syncDesktopOutput:
      r.sync_desktop_output === undefined ? false : Number(r.sync_desktop_output) === 1,
    ...(typeof r.inbound_filter === "string" && r.inbound_filter.trim() !== ""
      ? { inboundFilter: r.inbound_filter.trim() }
      : {}),
    ...(typeof r.outbound_filter === "string" && r.outbound_filter.trim() !== ""
      ? { outboundFilter: r.outbound_filter.trim() }
      : {}),
    ...(normalizeWorldOfflineCatchUpMode(r.offline_catchup)
      ? { offlineCatchUp: normalizeWorldOfflineCatchUpMode(r.offline_catchup)! }
      : {}),
    enabled: Number(r.enabled) === 1,
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
  };
}

function mapAccountRow(r: Record<string, unknown>): WorldAccountRecord {
  const config = parseJsonObject(r.config_json);
  const sessionGranularity = normalizeWorldSessionGranularity(config.sessionGranularity);
  const groupJoinPolicy = normalizeWorldGroupJoinPolicy(config.groupJoinPolicy);
  const turnProgressMode = normalizeWorldTurnProgressMode(config.turnProgressMode);
  const offlineCatchUp = normalizeWorldOfflineCatchUpMode(config.offlineCatchUp);
  const accountSessionId =
    typeof config.accountSessionId === "string" && config.accountSessionId.trim() !== ""
      ? config.accountSessionId.trim()
      : undefined;
  return {
    name: r.name as string,
    platform: r.platform as WorldPlatform,
    botId: r.bot_id as string,
    botLabel: r.bot_label as string,
    agentId: r.agent_id as string,
    autoSession: Number(r.auto_session) === 1,
    sessionGranularity,
    groupJoinPolicy,
    turnProgressMode,
    ...(offlineCatchUp ? { offlineCatchUp } : {}),
    ...(accountSessionId ? { accountSessionId } : {}),
    defaultOn: (r.default_on_mode === "off" || r.default_on_mode === "all"
      ? r.default_on_mode
      : "mention") as WorldOnMode,
    defaultBack: (r.default_back === "off" || r.default_back === "send"
      ? r.default_back
      : "reply") as WorldBackMode,
    retainHistory: Number(r.retain_history) === 1,
    enabled: Number(r.enabled) === 1,
    config,
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
  };
}

function mapDiscoveredScopeRow(r: Record<string, unknown>): WorldDiscoveredScope {
  const topicLabel =
    typeof r.topic_label === "string" && r.topic_label !== "" ? r.topic_label : undefined;
  const senderId =
    typeof r.sender_id === "string" && r.sender_id !== "" ? r.sender_id : undefined;
  const firstMessagePreview =
    typeof r.first_message_preview === "string" && r.first_message_preview !== ""
      ? r.first_message_preview
      : undefined;
  const rawCount = Number(r.message_count);
  return {
    scopeKey: r.scope_key as string,
    platform: r.platform as WorldPlatform,
    botId: r.bot_id as string,
    chatKind: (r.chat_kind === "private" ? "private" : "group") as WorldChatKind,
    chatLabel: r.chat_label as string,
    ...(topicLabel ? { topicLabel } : {}),
    ...(senderId ? { senderId } : {}),
    ...(firstMessagePreview ? { firstMessagePreview } : {}),
    whitelistHint: r.whitelist_hint as string,
    messageCount: Number.isFinite(rawCount) && rawCount >= 1 ? Math.floor(rawCount) : 1,
    discoveredAt: r.discovered_at as string,
    lastSeenAt: r.last_seen_at as string,
  };
}

function mapRecentSpeakerRow(row: Record<string, unknown>): WorldRecentSpeakerRecord {
  return {
    platform: row.platform as WorldPlatform,
    botId: row.bot_id as string,
    senderId: row.sender_id as string,
    ...(typeof row.sender_label === "string" && row.sender_label.trim()
      ? { senderLabel: row.sender_label.trim() }
      : {}),
    scopeKey: row.scope_key as string,
    chatLabel: row.chat_label as string,
    messageCount: Math.max(1, Number(row.message_count ?? 1)),
    lastSeenAt: row.last_seen_at as string,
  };
}

/**
 * Cohesive persistence store for `world_bindings`, `world_accounts`,
 * `world_discovered_scopes`, and `world_recent_speakers`.
 */
export class AccountsBindingsStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly ensureSchema: () => void,
  ) {}

  listBindings(): WorldBindingRecord[] {
    this.ensureSchema();
    const rows = this.db
      .prepare("SELECT * FROM world_bindings ORDER BY updated_at DESC, name ASC")
      .all() as Record<string, unknown>[];
    return rows.map(mapBindingRow);
  }

  findBinding(name: string): WorldBindingRecord | null {
    this.ensureSchema();
    const row = this.db
      .prepare("SELECT * FROM world_bindings WHERE name = ?")
      .get(name) as Record<string, unknown> | undefined;
    return row ? mapBindingRow(row) : null;
  }

  upsertBinding(input: UpsertWorldBindingInput): WorldBindingRecord {
    this.ensureSchema();
    const now = new Date().toISOString();
    const existing = this.findBinding(input.name);
    if (!existing) {
      this.insertBinding(input, now);
    } else {
      this.updateBinding(existing, input, now);
    }
    return this.findBinding(input.name)!;
  }

  private insertBinding(input: UpsertWorldBindingInput, now: string): void {
    const resolvedOn = input.on ?? "mention";
    const resolvedObserve = input.observe === true;
    const resolvedBack = input.back ?? "reply";
    const resolvedAllowProactiveTool =
      input.allowProactiveTool !== undefined
        ? input.allowProactiveTool === true
          ? 1
          : 0
        : resolvedBack === "off"
          ? 0
          : 1;
    // Only pure-output broadcast bindings (`on: "off", back: "send"`) default syncDesktopOutput=true.
    // Normal interactive groups ALWAYS default syncDesktopOutput=false so private desktop chats never leak.
    const resolvedSyncDesktopOutput =
      input.syncDesktopOutput !== undefined
        ? input.syncDesktopOutput === true
          ? 1
          : 0
        : resolvedOn === "off" && !resolvedObserve && resolvedBack === "send"
          ? 1
          : 0;
    this.db
      .prepare(
        `INSERT INTO world_bindings
           (name, scope_key, session_id, bot_id, platform, chat_kind, chat_label, topic_label,
            on_mode, observe, back_mode, emit_mode, split_lines, render_markdown, retain_history,
            allow_proactive_tool, sync_desktop_output, inbound_filter, outbound_filter, offline_catchup, enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.name,
        input.scopeKey,
        input.sessionId,
        input.botId,
        input.platform,
        input.chatKind ?? "group",
        input.chatLabel,
        input.topicLabel ?? null,
        resolvedOn,
        resolvedObserve ? 1 : 0,
        resolvedBack,
        input.emit ?? "final",
        input.split === true ? 1 : 0,
        input.markdown === false ? 0 : 1,
        input.retainHistory === true ? 1 : 0,
        resolvedAllowProactiveTool,
        resolvedSyncDesktopOutput,
        input.inboundFilter?.trim() || null,
        input.outboundFilter?.trim() || null,
        normalizeWorldOfflineCatchUpMode(input.offlineCatchUp) ?? null,
        input.enabled === false ? 0 : 1,
        now,
        now,
      );
  }

  private updateBinding(
    existing: WorldBindingRecord,
    input: UpsertWorldBindingInput,
    now: string,
  ): void {
    const nextAllowProactiveTool =
      input.allowProactiveTool !== undefined
        ? input.allowProactiveTool
        : (existing.allowProactiveTool ?? true);
    const nextSyncDesktopOutput =
      input.syncDesktopOutput !== undefined
        ? input.syncDesktopOutput
        : (existing.syncDesktopOutput ?? false);
    const nextInboundFilter =
      input.inboundFilter !== undefined
        ? input.inboundFilter.trim() || null
        : (existing.inboundFilter ?? null);
    const nextOutboundFilter =
      input.outboundFilter !== undefined
        ? input.outboundFilter.trim() || null
        : (existing.outboundFilter ?? null);
    const nextOfflineCatchUp =
      input.offlineCatchUp !== undefined
        ? (normalizeWorldOfflineCatchUpMode(input.offlineCatchUp) ?? null)
        : (existing.offlineCatchUp ?? null);
    this.db
      .prepare(
        `UPDATE world_bindings
           SET scope_key = ?, session_id = ?, bot_id = ?, platform = ?, chat_kind = ?,
               chat_label = ?, topic_label = ?, on_mode = ?, observe = ?, back_mode = ?,
               emit_mode = ?, split_lines = ?, render_markdown = ?, retain_history = ?,
               allow_proactive_tool = ?, sync_desktop_output = ?, inbound_filter = ?, outbound_filter = ?,
               offline_catchup = ?, enabled = ?, updated_at = ?
         WHERE name = ?`,
      )
      .run(
        input.scopeKey,
        input.sessionId,
        input.botId,
        input.platform,
        input.chatKind ?? existing.chatKind,
        input.chatLabel,
        input.topicLabel !== undefined ? input.topicLabel : (existing.topicLabel ?? null),
        input.on ?? existing.on,
        (input.observe ?? existing.observe) ? 1 : 0,
        input.back ?? existing.back,
        input.emit ?? existing.emit,
        (input.split ?? existing.split) ? 1 : 0,
        (input.markdown ?? existing.markdown) ? 1 : 0,
        (input.retainHistory ?? existing.retainHistory) ? 1 : 0,
        nextAllowProactiveTool ? 1 : 0,
        nextSyncDesktopOutput ? 1 : 0,
        nextInboundFilter,
        nextOutboundFilter,
        nextOfflineCatchUp,
        (input.enabled ?? existing.enabled) ? 1 : 0,
        now,
        input.name,
      );
  }

  patchBinding(name: string, patch: PatchWorldBindingInput): WorldBindingRecord | null {
    this.ensureSchema();
    const existing = this.findBinding(name);
    if (!existing) return null;
    const now = new Date().toISOString();
    const nextAllowProactiveTool =
      patch.allowProactiveTool !== undefined
        ? patch.allowProactiveTool
        : (existing.allowProactiveTool ?? true);
    const nextSyncDesktopOutput =
      patch.syncDesktopOutput !== undefined
        ? patch.syncDesktopOutput
        : (existing.syncDesktopOutput ?? false);
    const nextInboundFilter =
      patch.inboundFilter === null
        ? null
        : patch.inboundFilter !== undefined
          ? patch.inboundFilter.trim() || null
          : (existing.inboundFilter ?? null);
    const nextOutboundFilter =
      patch.outboundFilter === null
        ? null
        : patch.outboundFilter !== undefined
          ? patch.outboundFilter.trim() || null
          : (existing.outboundFilter ?? null);
    const nextOfflineCatchUp =
      patch.offlineCatchUp === null
        ? null
        : patch.offlineCatchUp !== undefined
          ? (normalizeWorldOfflineCatchUpMode(patch.offlineCatchUp) ?? null)
          : (existing.offlineCatchUp ?? null);
    this.db
      .prepare(
        `UPDATE world_bindings
           SET session_id = ?, chat_label = ?, topic_label = ?, on_mode = ?, observe = ?,
               back_mode = ?, emit_mode = ?, split_lines = ?, render_markdown = ?,
               retain_history = ?, allow_proactive_tool = ?, sync_desktop_output = ?,
               inbound_filter = ?, outbound_filter = ?, offline_catchup = ?,
               enabled = ?, updated_at = ?
         WHERE name = ?`,
      )
      .run(
        patch.sessionId ?? existing.sessionId,
        patch.chatLabel ?? existing.chatLabel,
        patch.topicLabel === null ? null : (patch.topicLabel ?? existing.topicLabel ?? null),
        patch.on ?? existing.on,
        (patch.observe ?? existing.observe) ? 1 : 0,
        patch.back ?? existing.back,
        patch.emit ?? existing.emit,
        (patch.split ?? existing.split) ? 1 : 0,
        (patch.markdown ?? existing.markdown) ? 1 : 0,
        (patch.retainHistory ?? existing.retainHistory) ? 1 : 0,
        nextAllowProactiveTool ? 1 : 0,
        nextSyncDesktopOutput ? 1 : 0,
        nextInboundFilter,
        nextOutboundFilter,
        nextOfflineCatchUp,
        (patch.enabled ?? existing.enabled) ? 1 : 0,
        now,
        name,
      );
    return this.findBinding(name);
  }

  deleteBinding(name: string): WorldBindingRecord | null {
    this.ensureSchema();
    const existing = this.findBinding(name);
    if (!existing) return null;
    this.db.prepare("DELETE FROM world_bindings WHERE name = ?").run(name);
    return existing;
  }

  listAccounts(): WorldAccountRecord[] {
    this.ensureSchema();
    const rows = this.db
      .prepare("SELECT * FROM world_accounts ORDER BY updated_at DESC, name ASC")
      .all() as Record<string, unknown>[];
    return rows.map(mapAccountRow);
  }

  findAccount(name: string): WorldAccountRecord | null {
    this.ensureSchema();
    const row = this.db
      .prepare("SELECT * FROM world_accounts WHERE name = ?")
      .get(name) as Record<string, unknown> | undefined;
    return row ? mapAccountRow(row) : null;
  }

  upsertAccount(input: UpsertWorldAccountInput): WorldAccountRecord {
    this.ensureSchema();
    const now = new Date().toISOString();
    const existing = this.findAccount(input.name);
    const configJson = JSON.stringify(input.config ?? existing?.config ?? {});
    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO world_accounts
             (name, platform, bot_id, bot_label, agent_id, auto_session, default_on_mode,
              default_back, retain_history, enabled, config_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.name,
          input.platform,
          input.botId,
          input.botLabel,
          input.agentId,
          input.autoSession === false ? 0 : 1,
          input.defaultOn ?? "mention",
          input.defaultBack ?? "reply",
          input.retainHistory === true ? 1 : 0,
          input.enabled === false ? 0 : 1,
          configJson,
          now,
          now,
        );
    } else {
      this.db
        .prepare(
          `UPDATE world_accounts
             SET platform = ?, bot_id = ?, bot_label = ?, agent_id = ?, auto_session = ?,
                 default_on_mode = ?, default_back = ?, retain_history = ?, enabled = ?,
                 config_json = ?, updated_at = ?
           WHERE name = ?`,
        )
        .run(
          input.platform,
          input.botId,
          input.botLabel,
          input.agentId,
          (input.autoSession ?? existing.autoSession) ? 1 : 0,
          input.defaultOn ?? existing.defaultOn,
          input.defaultBack ?? existing.defaultBack,
          (input.retainHistory ?? existing.retainHistory) ? 1 : 0,
          (input.enabled ?? existing.enabled) ? 1 : 0,
          configJson,
          now,
          input.name,
        );
    }
    return this.findAccount(input.name)!;
  }

  deleteAccount(name: string): boolean {
    this.ensureSchema();
    const res = this.db.prepare("DELETE FROM world_accounts WHERE name = ?").run(name);
    return Number(res.changes ?? 0) > 0;
  }

  upsertDiscoveredScope(input: UpsertWorldDiscoveredScopeInput): WorldDiscoveredScope {
    this.ensureSchema();
    const now = input.seenAt ?? new Date().toISOString();
    const existing = this.db
      .prepare("SELECT * FROM world_discovered_scopes WHERE scope_key = ?")
      .get(input.scopeKey) as Record<string, unknown> | undefined;

    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO world_discovered_scopes
             (scope_key, platform, bot_id, chat_kind, chat_label, topic_label, sender_id,
              first_message_preview, whitelist_hint, message_count, discovered_at, last_seen_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        )
        .run(
          input.scopeKey,
          input.platform,
          input.botId,
          input.chatKind,
          input.chatLabel,
          input.topicLabel ?? null,
          input.senderId ?? null,
          input.firstMessagePreview ?? null,
          input.whitelistHint,
          now,
          now,
        );
    } else {
      const existingPreview =
        typeof existing.first_message_preview === "string" && existing.first_message_preview !== ""
          ? existing.first_message_preview
          : null;
      this.db
        .prepare(
          `UPDATE world_discovered_scopes
             SET platform = ?, bot_id = ?, chat_kind = ?, chat_label = ?,
                 topic_label = COALESCE(?, topic_label),
                 sender_id = COALESCE(?, sender_id),
                 first_message_preview = ?,
                 whitelist_hint = ?,
                 message_count = message_count + 1,
                 last_seen_at = ?
           WHERE scope_key = ?`,
        )
        .run(
          input.platform,
          input.botId,
          input.chatKind,
          input.chatLabel,
          input.topicLabel ?? null,
          input.senderId ?? null,
          existingPreview ?? input.firstMessagePreview ?? null,
          input.whitelistHint,
          now,
          input.scopeKey,
        );
    }

    const row = this.db
      .prepare("SELECT * FROM world_discovered_scopes WHERE scope_key = ?")
      .get(input.scopeKey) as Record<string, unknown>;
    return mapDiscoveredScopeRow(row);
  }

  listDiscoveredScopes(): WorldDiscoveredScope[] {
    this.ensureSchema();
    const rows = this.db
      .prepare("SELECT * FROM world_discovered_scopes ORDER BY last_seen_at DESC, scope_key ASC")
      .all() as Record<string, unknown>[];
    return rows.map(mapDiscoveredScopeRow);
  }

  deleteDiscoveredScope(scopeKey: string): boolean {
    this.ensureSchema();
    const res = this.db
      .prepare("DELETE FROM world_discovered_scopes WHERE scope_key = ?")
      .run(scopeKey);
    return Number(res.changes ?? 0) > 0;
  }

  upsertRecentSpeaker(input: UpsertWorldRecentSpeakerInput): WorldRecentSpeakerRecord {
    this.ensureSchema();
    const senderId = input.senderId.trim();
    const senderLabel = input.senderLabel?.trim() || null;
    const now = input.seenAt ?? new Date().toISOString();
    const existingRow = this.db
      .prepare(
        "SELECT sender_label, scope_key FROM world_recent_speakers WHERE platform = ? AND bot_id = ? AND sender_id = ?",
      )
      .get(input.platform, input.botId, senderId) as
      | { sender_label?: unknown; scope_key?: unknown }
      | undefined;
    const sameScope = typeof existingRow?.scope_key === "string" && existingRow.scope_key === input.scopeKey;
    const prevLabel =
      sameScope && typeof existingRow?.sender_label === "string" && existingRow.sender_label.trim()
        ? existingRow.sender_label.trim()
        : undefined;
    this.db
      .prepare(
        `INSERT INTO world_recent_speakers
           (platform, bot_id, sender_id, sender_label, scope_key, chat_label, message_count, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?)
         ON CONFLICT(platform, bot_id, sender_id) DO UPDATE SET
           sender_label = COALESCE(excluded.sender_label, world_recent_speakers.sender_label),
           scope_key = excluded.scope_key,
           chat_label = excluded.chat_label,
           message_count = world_recent_speakers.message_count + 1,
           last_seen_at = excluded.last_seen_at`,
      )
      .run(
        input.platform,
        input.botId,
        senderId,
        senderLabel,
        input.scopeKey,
        input.chatLabel,
        now,
      );
    const row = this.db
      .prepare(
        "SELECT * FROM world_recent_speakers WHERE platform = ? AND bot_id = ? AND sender_id = ?",
      )
      .get(input.platform, input.botId, senderId) as Record<string, unknown>;
    const mapped = mapRecentSpeakerRow(row);
    return prevLabel && senderLabel && prevLabel !== senderLabel
      ? { ...mapped, previousSenderLabel: prevLabel }
      : mapped;
  }

  listRecentSpeakers(filter?: {
    platform?: WorldPlatform;
    botId?: string;
  }): WorldRecentSpeakerRecord[] {
    this.ensureSchema();
    const rows =
      filter?.platform && filter?.botId
        ? (this.db
            .prepare(
              "SELECT * FROM world_recent_speakers WHERE platform = ? AND bot_id = ? ORDER BY last_seen_at DESC LIMIT 200",
            )
            .all(filter.platform, filter.botId) as Record<string, unknown>[])
        : (this.db
            .prepare("SELECT * FROM world_recent_speakers ORDER BY last_seen_at DESC LIMIT 200")
            .all() as Record<string, unknown>[]);
    return rows.map(mapRecentSpeakerRow);
  }
}
