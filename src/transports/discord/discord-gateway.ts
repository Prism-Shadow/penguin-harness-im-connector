/**
 * Discord Gateway v10 WebSocket Lifecycle, Heartbeat, Resume, Channel/Guild Cache
 * & Inbound `MESSAGE_CREATE` / `INTERACTION_CREATE` Normalization.
 *
 * Uses Node.js built-in global `WebSocket` (no external WS dependency).
 * ZERO imports from `./discord-actions.js` or `./discord-transport.js`.
 */
import type {
  WorldHistoryAttachment,
  WorldTransportStatusInfo,
} from "../../shared/vocabulary.js";
import { attachNormalizedButtonMeta } from "../interaction-normalizer.js";
import {
  OFFICIAL_DISCORD_GATEWAY_URL,
  computeReconnectDelayMs,
  isRecord,
  redactSecrets,
  sanitizeErrorText,
  type WorldTransportCallbacks,
  type WorldTransportMediaStager,
} from "../types.js";
import {
  DISCORD_THREAD_TYPES,
  extractDiscordQuotedMessage,
  parsePermissionBits,
  parsePermissionOverwrites,
  type DiscordChannelMeta,
  type DiscordPermissionOverwrite,
} from "./discord-format.js";

export { DISCORD_THREAD_TYPES, parsePermissionBits, parsePermissionOverwrites, type DiscordChannelMeta, type DiscordPermissionOverwrite };

const CALL_TIMEOUT_MS = 15_000;
const INTERACTION_ACK_TIMEOUT_MS = 2_500;
const CHANNEL_FETCH_ERROR_BACKOFF_MS = 60_000;
const MAX_SEEN_MESSAGE_EDITS = 500;

// GUILDS (1<<0) | GUILD_MESSAGES (1<<9) | GUILD_MESSAGE_REACTIONS (1<<10) | DIRECT_MESSAGES (1<<12) | DIRECT_MESSAGE_REACTIONS (1<<13) | MESSAGE_CONTENT (1<<15)
const DEFAULT_DISCORD_INTENTS = (1 << 0) | (1 << 9) | (1 << 10) | (1 << 12) | (1 << 13) | (1 << 15);

const OP = {
  DISPATCH: 0,
  HEARTBEAT: 1,
  IDENTIFY: 2,
  RESUME: 6,
  RECONNECT: 7,
  INVALID_SESSION: 9,
  HELLO: 10,
  HEARTBEAT_ACK: 11,
} as const;

export interface DiscordGatewayHost {
  readonly botId: string;
  readonly botToken: string;
  readonly apiBaseUrl: string;
  readonly configuredGatewayUrl?: string;
  readonly secrets: string[];
  readonly reconnectBaseMs: number;
  readonly reconnectMaxMs: number;
  readonly heartbeatOverrideMs?: number;
  readonly callbacks: WorldTransportCallbacks;
  readonly mediaStager?: WorldTransportMediaStager;
  authHeaders(extra?: Record<string, string>): Record<string, string>;
  getStatus(): WorldTransportStatusInfo;
  setStatus(patch: Partial<WorldTransportStatusInfo>): void;
  getSelfId(): string | null;
  setSelfId(id: string): void;
  getApplicationId(): string | null;
  setApplicationId(id: string): void;
  downloadAttachment(req: {
    scopeKey: string;
    mediaId?: string;
    url?: string;
    fileName?: string;
    kind: WorldHistoryAttachment["kind"];
    retain: boolean;
  }): Promise<WorldHistoryAttachment | null>;
}

/**
 * Manages the Discord Gateway v10 WebSocket session, heartbeat loop, channel/role caches,
 * and inbound event dispatch for a single bot account.
 */
export class DiscordGatewayClient {
  readonly channelCache = new Map<string, DiscordChannelMeta>();
  readonly guildRolesCache = new Map<string, Map<string, bigint>>();
  readonly guildBotRolesCache = new Map<string, string[]>();

  private readonly channelFetchInflight = new Map<string, Promise<DiscordChannelMeta | null>>();
  private readonly channelFetchFailedUntil = new Map<string, number>();
  private readonly seenMessageEdits = new Map<string, string>();

  private resolvedGatewayUrl: string | null = null;
  private sessionId: string | null = null;
  private seq: number | null = null;

  private ws: WebSocket | null = null;
  private stopped = true;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private awaitingHeartbeatAck = false;

  constructor(private readonly host: DiscordGatewayHost) {}

  /** Opens the Gateway WebSocket connection if the client is currently stopped. */
  async start(): Promise<void> {
    if (!this.stopped) return;
    this.stopped = false;
    this.host.setStatus({ state: "connecting", lastError: undefined });
    await this.connectSocket();
  }

  /** Gracefully stops heartbeats, cancels pending reconnects, and closes the active socket. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.clearTimers();
    const socket = this.ws;
    this.ws = null;
    try { socket?.close(1000, "transport_stop"); } catch { /* ignore */ }
    this.host.setStatus({ state: "disconnected" });
  }

  /** Stops both the heartbeat interval and reconnect backoff timer. */
  private clearTimers(): void {
    if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null; }
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
  }

  /** Resolves the WebSocket URL via `/gateway/bot`, falling back to the official v10 endpoint. */
  private async resolveGatewayUrl(): Promise<string> {
    if (this.host.configuredGatewayUrl) return this.host.configuredGatewayUrl;
    if (this.resolvedGatewayUrl) return this.resolvedGatewayUrl;
    try {
      const res = await fetch(`${this.host.apiBaseUrl}/gateway/bot`, {
        method: "GET",
        headers: this.host.authHeaders(),
        signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
      });
      const parsed = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      const base = typeof parsed?.url === "string" ? parsed.url.trim() : "";
      if (res.ok && base) {
        const parsedUrl = new URL(base);
        if (!parsedUrl.searchParams.has("v")) parsedUrl.searchParams.set("v", "10");
        if (!parsedUrl.searchParams.has("encoding")) parsedUrl.searchParams.set("encoding", "json");
        const wsUrl = parsedUrl.toString();
        this.resolvedGatewayUrl = wsUrl;
        this.host.setStatus({ gatewayUrl: wsUrl });
        return wsUrl;
      }
    } catch {
      // fall through to default
    }
    this.resolvedGatewayUrl = OFFICIAL_DISCORD_GATEWAY_URL;
    return OFFICIAL_DISCORD_GATEWAY_URL;
  }

  /** Opens a new WebSocket instance and binds message, error, and close handlers. */
  private async connectSocket(): Promise<void> {
    if (this.stopped) return;
    this.clearTimers();
    this.awaitingHeartbeatAck = false;

    let wsUrl: string;
    try {
      wsUrl = await this.resolveGatewayUrl();
    } catch (err) {
      this.handleDisconnect(1006, sanitizeErrorText(err, this.host.secrets));
      return;
    }
    if (this.stopped) return;

    const socket = new WebSocket(wsUrl);
    this.ws = socket;

    socket.addEventListener("message", (evt) => {
      if (this.ws !== socket || this.stopped) return;
      void this.handleGatewayMessage(socket, evt.data);
    });

    socket.addEventListener("error", () => {
      if (this.ws !== socket || this.stopped) return;
      this.host.callbacks.log?.(`[world-transport:discord:${this.host.botId}] websocket error`);
    });

    socket.addEventListener("close", (evt) => {
      if (this.ws !== socket) return;
      this.ws = null;
      if (this.stopped) return;
      const code = typeof evt.code === "number" ? evt.code : 1006;
      if (code === 4004 || code === 4007 || code === 4009) {
        this.sessionId = null;
        this.seq = null;
      }
      this.handleDisconnect(code, `Discord Gateway 连接断开 (code=${code})`);
    });
  }

  /** Starts periodic OP 1 heartbeats and forces reconnect if a previous ACK was missed. */
  private startHeartbeat(socket: WebSocket, intervalMs: number): void {
    if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null; }
    const effectiveMs = Math.max(50, this.host.heartbeatOverrideMs ?? intervalMs);
    this.awaitingHeartbeatAck = false;
    this.heartbeatTimer = setInterval(() => {
      if (this.ws !== socket || this.stopped) return;
      if (this.awaitingHeartbeatAck) {
        try { socket.close(4009, "heartbeat_timeout"); } catch { /* ignore */ }
        if (this.ws === socket) {
          this.ws = null;
          this.handleDisconnect(4009, "Discord Gateway 心跳超时，正在自动重连");
        }
        return;
      }
      this.awaitingHeartbeatAck = true;
      try { socket.send(JSON.stringify({ op: OP.HEARTBEAT, d: this.seq })); } catch { /* close handles reconnect */ }
    }, effectiveMs);
  }

  /** Records disconnect diagnostics and schedules an exponential-backoff reconnect. */
  private handleDisconnect(code: number, reason: string): void {
    this.clearTimers();
    if (this.stopped) return;
    const attempts = this.host.getStatus().reconnectAttempts + 1;
    this.host.setStatus({
      state: "reconnecting",
      reconnectAttempts: attempts,
      lastError: redactSecrets(reason, this.host.secrets),
    });
    const delayMs = computeReconnectDelayMs(
      attempts,
      this.host.reconnectBaseMs,
      this.host.reconnectMaxMs,
    );
    this.host.callbacks.log?.(
      `[world-transport:discord:${this.host.botId}] disconnected (code=${code}), reconnecting in ${delayMs}ms (attempt=${attempts})`,
    );
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectSocket();
    }, delayMs);
  }

  /** Merges channel or thread metadata (name, type, parent, guild, overwrites) into the local cache. */
  cacheChannelRecord(raw: unknown, fallbackGuildId?: string, forceThreadType?: boolean): void {
    if (!isRecord(raw)) return;
    const id = raw.id !== undefined && raw.id !== null ? String(raw.id).trim() : "";
    if (!id) return;
    const prev = this.channelCache.get(id);
    const name =
      typeof raw.name === "string" && raw.name.trim() !== "" ? raw.name.trim() : prev?.name;
    const type =
      typeof raw.type === "number"
        ? raw.type
        : forceThreadType
          ? (prev?.type ?? 11)
          : prev?.type;
    const parentId =
      raw.parent_id !== undefined && raw.parent_id !== null && String(raw.parent_id).trim() !== ""
        ? String(raw.parent_id).trim()
        : prev?.parentId;
    const guildId =
      raw.guild_id !== undefined && raw.guild_id !== null && String(raw.guild_id).trim() !== ""
        ? String(raw.guild_id).trim()
        : (fallbackGuildId ?? prev?.guildId);
    const permissionOverwrites =
      parsePermissionOverwrites(raw.permission_overwrites) ?? prev?.permissionOverwrites;
    this.channelCache.set(id, {
      id,
      ...(name ? { name } : {}),
      ...(type !== undefined ? { type } : {}),
      ...(parentId ? { parentId } : {}),
      ...(guildId ? { guildId } : {}),
      ...(permissionOverwrites ? { permissionOverwrites } : {}),
    });
  }

  async fetchChannelMeta(channelId: string): Promise<DiscordChannelMeta | null> {
    const cached = this.channelCache.get(channelId);
    if (cached) return cached;
    if (!this.host.botToken || !channelId) return null;
    const failedUntil = this.channelFetchFailedUntil.get(channelId);
    if (failedUntil && Date.now() < failedUntil) return null;

    const inflight = this.channelFetchInflight.get(channelId);
    if (inflight) return inflight;

    const task = (async (): Promise<DiscordChannelMeta | null> => {
      try {
        const res = await fetch(
          `${this.host.apiBaseUrl}/channels/${encodeURIComponent(channelId)}`,
          {
            method: "GET",
            headers: this.host.authHeaders(),
            signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
          },
        );
        if (!res.ok) {
          this.channelFetchFailedUntil.set(channelId, Date.now() + CHANNEL_FETCH_ERROR_BACKOFF_MS);
          return null;
        }
        const body: unknown = await res.json().catch(() => null);
        if (!isRecord(body) || body.id === undefined || body.id === null) {
          this.channelFetchFailedUntil.set(channelId, Date.now() + CHANNEL_FETCH_ERROR_BACKOFF_MS);
          return null;
        }
        this.cacheChannelRecord(body);
        this.channelFetchFailedUntil.delete(channelId);
        return this.channelCache.get(channelId) ?? null;
      } catch {
        this.channelFetchFailedUntil.set(channelId, Date.now() + CHANNEL_FETCH_ERROR_BACKOFF_MS);
        return null;
      } finally {
        this.channelFetchInflight.delete(channelId);
      }
    })();

    this.channelFetchInflight.set(channelId, task);
    return task;
  }

  private async resolveChannelContext(args: {
    rawChannelId: string;
    guildId?: string;
    explicitThreadId?: string;
    explicitChannelName?: string;
    explicitThreadName?: string;
  }): Promise<{
    chatId: string;
    threadId?: string;
    channelName?: string;
    threadName?: string;
  }> {
    const { rawChannelId, explicitThreadId, explicitChannelName, explicitThreadName } = args;

    if (explicitThreadId) {
      const parentMeta = this.channelCache.get(rawChannelId);
      const threadMeta = this.channelCache.get(explicitThreadId);
      return {
        chatId: rawChannelId,
        threadId: explicitThreadId,
        ...(explicitChannelName || parentMeta?.name
          ? { channelName: explicitChannelName || parentMeta?.name }
          : {}),
        ...(explicitThreadName || threadMeta?.name
          ? { threadName: explicitThreadName || threadMeta?.name }
          : {}),
      };
    }

    const meta = (await this.fetchChannelMeta(rawChannelId)) ?? this.channelCache.get(rawChannelId);
    const isThread =
      meta !== undefined &&
      meta.type !== undefined &&
      DISCORD_THREAD_TYPES.has(meta.type) &&
      Boolean(meta.parentId);

    if (isThread && meta?.parentId) {
      const parentMeta =
        this.channelCache.get(meta.parentId) ?? (await this.fetchChannelMeta(meta.parentId));
      return {
        chatId: meta.parentId,
        threadId: rawChannelId,
        ...(explicitChannelName || parentMeta?.name
          ? { channelName: explicitChannelName || parentMeta?.name }
          : {}),
        ...(explicitThreadName || meta.name
          ? { threadName: explicitThreadName || meta.name }
          : {}),
      };
    }

    const channelName = explicitChannelName || meta?.name;
    return {
      chatId: rawChannelId,
      ...(channelName ? { channelName } : {}),
    };
  }

  private async deferInteractionImmediate(
    interactionId: string,
    interactionToken: string,
    interactionType?: unknown,
  ): Promise<void> {
    // MESSAGE_COMPONENT (type=3, buttons) should use DEFERRED_UPDATE_MESSAGE (6) so Discord
    // does not spawn an orphaned "thinking..." reply bubble when we edit the card in place.
    const callbackType = interactionType === 3 ? 6 : 5;
    try {
      await fetch(
        `${this.host.apiBaseUrl}/interactions/${encodeURIComponent(interactionId)}/${encodeURIComponent(interactionToken)}/callback`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ type: callbackType }),
          signal: AbortSignal.timeout(INTERACTION_ACK_TIMEOUT_MS),
        },
      );
    } catch (err) {
      this.host.callbacks.log?.(
        `[world-transport:discord:${this.host.botId}] interaction ACK failed: ${sanitizeErrorText(err, this.host.secrets)}`,
      );
    }
  }

  private async handleGatewayMessage(socket: WebSocket, rawData: unknown): Promise<void> {
    const text =
      typeof rawData === "string"
        ? rawData
        : rawData instanceof ArrayBuffer
          ? Buffer.from(rawData).toString("utf8")
          : Buffer.isBuffer(rawData)
            ? rawData.toString("utf8")
            : String(rawData);

    let payload: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(text);
      if (!isRecord(parsed)) return;
      payload = parsed;
    } catch {
      return;
    }

    const op = typeof payload.op === "number" ? payload.op : -1;
    if (typeof payload.s === "number") {
      this.seq = payload.s;
    }

    if (op === OP.HELLO) {
      const d = isRecord(payload.d) ? payload.d : {};
      const hbMs =
        typeof d.heartbeat_interval === "number" && d.heartbeat_interval > 0
          ? d.heartbeat_interval
          : 41_250;
      this.startHeartbeat(socket, hbMs);
      if (this.sessionId && this.seq !== null) {
        socket.send(
          JSON.stringify({
            op: OP.RESUME,
            d: { token: this.host.botToken, session_id: this.sessionId, seq: this.seq },
          }),
        );
      } else {
        socket.send(
          JSON.stringify({
            op: OP.IDENTIFY,
            d: {
              token: this.host.botToken,
              intents: DEFAULT_DISCORD_INTENTS,
              properties: {
                os: process.platform,
                browser: "penguin-world",
                device: "penguin-world",
              },
            },
          }),
        );
      }
      return;
    }

    if (op === OP.HEARTBEAT_ACK) {
      this.awaitingHeartbeatAck = false;
      return;
    }

    if (op === OP.RECONNECT) {
      try { socket.close(4009, "server_reconnect"); } catch { /* ignore */ }
      return;
    }

    if (op === OP.INVALID_SESSION) {
      this.sessionId = null;
      this.seq = null;
      try { socket.close(4007, "invalid_session"); } catch { /* ignore */ }
      return;
    }

    if (op === OP.DISPATCH) {
      await this.handleDispatchEvent(payload);
    }
  }

  private handleGuildCreate(d: Record<string, unknown>): void {
    const guildId = d.id !== undefined && d.id !== null ? String(d.id) : undefined;
    if (guildId && Array.isArray(d.roles)) {
      const rolesMap = new Map<string, bigint>();
      for (const role of d.roles) {
        if (!isRecord(role) || role.id === undefined || role.id === null) continue;
        rolesMap.set(String(role.id), parsePermissionBits(role.permissions));
      }
      this.guildRolesCache.set(guildId, rolesMap);
    }
    if (guildId && Array.isArray(d.members)) {
      const selfIds = new Set(
        [this.host.getSelfId(), this.host.getApplicationId(), this.host.botId].filter(Boolean),
      );
      for (const mem of d.members) {
        if (!isRecord(mem)) continue;
        const u = isRecord(mem.user) ? mem.user : null;
        const uid = u?.id !== undefined && u?.id !== null ? String(u.id) : "";
        if (uid && selfIds.has(uid) && Array.isArray(mem.roles)) {
          this.guildBotRolesCache.set(
            guildId,
            mem.roles.map((r) => String(r)).filter(Boolean),
          );
        }
      }
    }
    if (Array.isArray(d.channels)) {
      for (const ch of d.channels) this.cacheChannelRecord(ch, guildId);
    }
    if (Array.isArray(d.threads)) {
      for (const th of d.threads) this.cacheChannelRecord(th, guildId, true);
    }
  }

  private handleGuildRoleUpsert(d: Record<string, unknown>): void {
    const guildId = d.guild_id != null ? String(d.guild_id) : "";
    const role = isRecord(d.role) ? d.role : null;
    const roleId = role?.id != null ? String(role.id) : "";
    if (!guildId || !role || !roleId) return;
    // Only patch role maps already seeded by GUILD_CREATE (avoid partial map missing @everyone)
    const rolesMap = this.guildRolesCache.get(guildId);
    if (!rolesMap) return;
    rolesMap.set(roleId, parsePermissionBits(role.permissions));
  }

  private handleGuildRoleDelete(d: Record<string, unknown>): void {
    const guildId = d.guild_id != null ? String(d.guild_id) : "";
    const roleId = d.role_id != null ? String(d.role_id) : "";
    if (!guildId || !roleId) return;
    this.guildRolesCache.get(guildId)?.delete(roleId);
    const botRoles = this.guildBotRolesCache.get(guildId);
    if (botRoles) {
      this.guildBotRolesCache.set(guildId, botRoles.filter((id) => id !== roleId));
    }
  }

  private handleGuildMemberUpdate(d: Record<string, unknown>): void {
    const guildId = d.guild_id != null ? String(d.guild_id) : "";
    const u = isRecord(d.user) ? d.user : null;
    const uid = u?.id != null ? String(u.id) : "";
    if (!guildId || !uid || !Array.isArray(d.roles)) return;
    const selfIds = new Set(
      [this.host.getSelfId(), this.host.getApplicationId(), this.host.botId].filter(Boolean),
    );
    if (!selfIds.has(uid)) return;
    this.guildBotRolesCache.set(guildId, d.roles.map((r) => String(r)).filter(Boolean));
  }

  /** Handles `READY` dispatch: persists session ID, bot identity, and marks transport connected. */
  private handleReadyEvent(d: Record<string, unknown>): void {
    if (typeof d.session_id === "string") this.sessionId = d.session_id;
    const user = isRecord(d.user) ? d.user : {};
    if (typeof user.id === "string") this.host.setSelfId(user.id);
    const appObj = isRecord(d.application) ? d.application : {};
    if (typeof appObj.id === "string" && appObj.id.trim()) {
      this.host.setApplicationId(appObj.id.trim());
    } else if (!this.host.getApplicationId() && this.host.getSelfId()) {
      this.host.setApplicationId(this.host.getSelfId()!);
    }
    const username = typeof user.username === "string" ? user.username.trim() : "";
    const selfId = this.host.getSelfId();
    this.host.setStatus({
      state: "connected",
      reconnectAttempts: 0,
      lastConnectedAt: new Date().toISOString(),
      lastError: undefined,
      identityLabel: username
        ? `${username}${selfId ? ` (${selfId})` : ""}`
        : `Discord Bot (${selfId ?? this.host.botId})`,
    });
  }

  /** Routes Gateway OP 0 dispatch events to lifecycle, cache, interaction, or message handlers. */
  private async handleDispatchEvent(payload: Record<string, unknown>): Promise<void> {
    const t = typeof payload.t === "string" ? payload.t : "";
    const d = isRecord(payload.d) ? payload.d : {};

    switch (t) {
      case "READY":
        this.handleReadyEvent(d);
        return;
      case "RESUMED":
        this.host.setStatus({
          state: "connected",
          reconnectAttempts: 0,
          lastConnectedAt: new Date().toISOString(),
          lastError: undefined,
        });
        return;
      case "GUILD_CREATE":
        this.handleGuildCreate(d);
        return;
      case "GUILD_ROLE_CREATE":
      case "GUILD_ROLE_UPDATE":
        this.handleGuildRoleUpsert(d);
        return;
      case "GUILD_ROLE_DELETE":
        this.handleGuildRoleDelete(d);
        return;
      case "GUILD_MEMBER_UPDATE":
        this.handleGuildMemberUpdate(d);
        return;
      case "CHANNEL_CREATE":
      case "CHANNEL_UPDATE":
        this.cacheChannelRecord(d);
        return;
      case "THREAD_CREATE":
      case "THREAD_UPDATE":
        this.cacheChannelRecord(d, undefined, true);
        return;
      case "THREAD_LIST_SYNC": {
        const guildId = d.guild_id != null ? String(d.guild_id) : undefined;
        if (Array.isArray(d.threads)) {
          for (const th of d.threads) this.cacheChannelRecord(th, guildId, true);
        }
        return;
      }
      case "INTERACTION_CREATE":
        await this.handleInteractionCreate(payload, d);
        return;
      case "MESSAGE_CREATE":
        await this.handleMessageCreate(payload, d);
        return;
      case "MESSAGE_UPDATE":
        await this.handleMessageUpdate(payload, d);
        return;
      case "GUILD_MEMBER_ADD":
      case "GUILD_MEMBER_REMOVE":
      case "MESSAGE_REACTION_ADD":
      case "MESSAGE_DELETE":
        await this.handleNonMessageDispatch(t, payload, d);
        return;
      default:
        return;
    }
  }

  /** Filters Discord embed unfurls & duplicate/self edits, forwarding genuine `MESSAGE_UPDATE` edits. */
  private async handleMessageUpdate(
    payload: Record<string, unknown>,
    d: Record<string, unknown>,
  ): Promise<void> {
    const editedTs = typeof d.edited_timestamp === "string" ? d.edited_timestamp.trim() : "";
    if (!editedTs || typeof d.content !== "string") return;

    const author = isRecord(d.author) ? d.author : {};
    const authorId = author.id != null ? String(author.id) : "";
    const selfId = this.host.getSelfId();
    if (
      author.bot === true ||
      author.system === true ||
      (selfId !== null && authorId === selfId) ||
      (authorId !== "" && authorId === this.host.botId)
    ) {
      return;
    }

    const messageId = d.id != null ? String(d.id).trim() : "";
    if (!messageId) return;
    const editedKey = `${editedTs}::${d.content}`;
    if (this.seenMessageEdits.get(messageId) === editedKey) return;
    if (this.seenMessageEdits.has(messageId)) {
      this.seenMessageEdits.delete(messageId);
    } else if (this.seenMessageEdits.size >= MAX_SEEN_MESSAGE_EDITS) {
      const oldestKey = this.seenMessageEdits.keys().next().value;
      if (oldestKey !== undefined) this.seenMessageEdits.delete(oldestKey);
    }
    this.seenMessageEdits.set(messageId, editedKey);

    await this.handleNonMessageDispatch("MESSAGE_UPDATE", payload, d);
  }

  /** Forwards non-message guild/reaction/delete dispatches to `onInbound` without altering message paths. */
  private async handleNonMessageDispatch(
    t: string,
    payload: Record<string, unknown>,
    d: Record<string, unknown>,
  ): Promise<void> {
    if (d.channel_id != null) {
      const resolved = await this.resolveInboundScope(d);
      const enrichedD: Record<string, unknown> = {
        ...d,
        channel_id: resolved.chatId,
        ...(resolved.threadId ? { thread_id: resolved.threadId } : {}),
        ...(resolved.channelName ? { channel_name: resolved.channelName } : {}),
        ...(resolved.threadName ? { thread_name: resolved.threadName } : {}),
      };
      await this.host.callbacks.onInbound({
        platform: "discord",
        botId: this.host.botId,
        scopeKey: resolved.scopeKey,
        frame: { t, d: enrichedD, ...(payload.s !== undefined ? { s: payload.s } : {}) },
      });
      return;
    }
    const guildId = d.guild_id != null ? String(d.guild_id) : "dc_guild";
    const scopeKey = `discord/${this.host.botId}/group/${guildId}`;
    await this.host.callbacks.onInbound({
      platform: "discord",
      botId: this.host.botId,
      scopeKey,
      frame: { t, d, ...(payload.s !== undefined ? { s: payload.s } : {}) },
    });
  }

  /** Resolves canonical scope key, channel/thread IDs, and display names for an inbound event. */
  private async resolveInboundScope(d: Record<string, unknown>): Promise<{
    isGroup: boolean;
    guildId?: string;
    chatId: string;
    threadId?: string;
    channelName?: string;
    threadName?: string;
    scopeKey: string;
  }> {
    const isGroup = d.guild_id !== undefined && d.guild_id !== null;
    const guildId = isGroup ? String(d.guild_id) : undefined;
    const rawChannelId = d.channel_id != null ? String(d.channel_id) : "dc_channel";
    const explicitThreadId = d.thread_id != null ? String(d.thread_id) : undefined;
    const resolved = await this.resolveChannelContext({
      rawChannelId,
      ...(guildId ? { guildId } : {}),
      ...(explicitThreadId ? { explicitThreadId } : {}),
      ...(typeof d.channel_name === "string" ? { explicitChannelName: d.channel_name } : {}),
      ...(typeof d.thread_name === "string" ? { explicitThreadName: d.thread_name } : {}),
    });
    const scopeKey = resolved.threadId
      ? `discord/${this.host.botId}/${isGroup ? "group" : "private"}/${resolved.chatId}/thread/${resolved.threadId}`
      : `discord/${this.host.botId}/${isGroup ? "group" : "private"}/${resolved.chatId}`;
    return { isGroup, ...(guildId ? { guildId } : {}), ...resolved, scopeKey };
  }

  /** Extracts application slash-command metadata from a Discord `INTERACTION_CREATE` payload. */
  private extractSlashCommandFrameExtras(
    d: Record<string, unknown>,
    interactionToken: string,
    interactionAppId: string,
    chatId: string,
    guildId?: string,
  ): Record<string, unknown> {
    if (d.type !== 2) return {};
    const dataObj = isRecord(d.data) ? d.data : {};
    const commandName = typeof dataObj.name === "string" ? dataObj.name.trim().toLowerCase() : "";
    if (!commandName) return {};

    const commandOptions: Record<string, unknown> = {};
    if (Array.isArray(dataObj.options)) {
      for (const opt of dataObj.options) {
        if (isRecord(opt) && typeof opt.name === "string") commandOptions[opt.name] = opt.value;
      }
    }
    const actor = isRecord(d.member) && isRecord(d.member.user) ? d.member.user : isRecord(d.user) ? d.user : {};
    const senderId = actor.id != null ? String(actor.id) : undefined;
    return {
      commandName,
      options: commandOptions,
      interactionToken,
      applicationId: interactionAppId,
      ...(senderId ? { senderId } : {}),
      channelId: chatId,
      ...(guildId ? { guildId } : {}),
    };
  }

  /** Defers Discord interaction ACK within the 3s window and forwards the enriched event inbound. */
  private async handleInteractionCreate(
    payload: Record<string, unknown>,
    d: Record<string, unknown>,
  ): Promise<void> {
    const interactionId = d.id != null ? String(d.id) : "";
    const interactionToken = typeof d.token === "string" ? d.token : "";
    const rawAppId = typeof d.application_id === "string" ? d.application_id.trim() : "";
    const interactionAppId = rawAppId || (this.host.getApplicationId() ?? this.host.getSelfId() ?? this.host.botId);
    if (rawAppId) this.host.setApplicationId(rawAppId);
    if (interactionId && interactionToken) {
      await this.deferInteractionImmediate(interactionId, interactionToken, d.type);
    }

    const guildIdHint = d.guild_id != null ? String(d.guild_id) : undefined;
    if (isRecord(d.channel)) this.cacheChannelRecord(d.channel, guildIdHint);
    const resolved = await this.resolveInboundScope(d);
    const slashExtras = this.extractSlashCommandFrameExtras(
      d, interactionToken, interactionAppId, resolved.chatId, resolved.guildId,
    );
    const enrichedD: Record<string, unknown> = {
      ...d,
      application_id: interactionAppId,
      channel_id: resolved.chatId,
      ...(resolved.threadId ? { thread_id: resolved.threadId } : {}),
      ...(resolved.channelName ? { channel_name: resolved.channelName } : {}),
      ...(resolved.threadName ? { thread_name: resolved.threadName } : {}),
    };

    const baseFrame: Record<string, unknown> = {
      t: "INTERACTION_CREATE",
      d: enrichedD,
      ...(payload.s !== undefined ? { s: payload.s } : {}),
      ...slashExtras,
    };
    const frame = attachNormalizedButtonMeta("discord", this.host.botId, baseFrame, {
      scopeKey: resolved.scopeKey,
      ...(interactionId ? { interactionId } : {}),
    });

    await this.host.callbacks.onInbound({
      platform: "discord",
      botId: this.host.botId,
      scopeKey: resolved.scopeKey,
      ...(interactionId ? { interactionId } : {}),
      frame,
    });
  }

  /** Downloads and stages inbound Discord message attachments under the scope's media policy. */
  private async collectMessageAttachments(
    scopeKey: string,
    rawAttachments: unknown,
  ): Promise<WorldHistoryAttachment[]> {
    if (!Array.isArray(rawAttachments) || rawAttachments.length === 0) return [];
    const attachments: WorldHistoryAttachment[] = [];
    const retain = this.host.mediaStager?.shouldRetainScopeMedia(scopeKey) ?? true;
    for (const item of rawAttachments) {
      if (!isRecord(item)) continue;
      const url = typeof item.url === "string" ? item.url.trim() : "";
      if (!url) continue;
      const contentType = typeof item.content_type === "string" ? item.content_type : "";
      const kind: WorldHistoryAttachment["kind"] = contentType.startsWith("image/")
        ? "image"
        : contentType.startsWith("audio/")
          ? "voice"
          : "file";
      const staged = await this.host
        .downloadAttachment({
          scopeKey,
          mediaId: typeof item.id === "string" ? item.id : undefined,
          url,
          fileName: typeof item.filename === "string" ? item.filename : undefined,
          kind,
          retain,
        })
        .catch(() => null);
      if (staged) attachments.push(staged);
    }
    return attachments;
  }

  /** Filters bot/self echoes, resolves channel context & attachments, and dispatches `MESSAGE_CREATE`. */
  private async handleMessageCreate(
    payload: Record<string, unknown>,
    d: Record<string, unknown>,
  ): Promise<void> {
    const author = isRecord(d.author) ? d.author : {};
    const authorId = author.id != null ? String(author.id) : "";
    const selfId = this.host.getSelfId();
    if (
      author.bot === true ||
      author.system === true ||
      (selfId !== null && authorId === selfId) ||
      (authorId !== "" && authorId === this.host.botId)
    ) {
      return;
    }

    const resolved = await this.resolveInboundScope(d);
    const attachments = await this.collectMessageAttachments(resolved.scopeKey, d.attachments);
    const quotedMessage = extractDiscordQuotedMessage(d);
    const enrichedD: Record<string, unknown> = {
      ...d,
      channel_id: resolved.chatId,
      ...(resolved.threadId ? { thread_id: resolved.threadId } : {}),
      ...(resolved.channelName ? { channel_name: resolved.channelName } : {}),
      ...(resolved.threadName ? { thread_name: resolved.threadName } : {}),
    };

    await this.host.callbacks.onInbound({
      platform: "discord",
      botId: this.host.botId,
      scopeKey: resolved.scopeKey,
      frame: {
        t: "MESSAGE_CREATE",
        d: enrichedD,
        ...(payload.s !== undefined ? { s: payload.s } : {}),
        ...(quotedMessage ? { quotedMessage } : {}),
      },
      ...(quotedMessage ? { quotedMessage } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
    });
  }
}
