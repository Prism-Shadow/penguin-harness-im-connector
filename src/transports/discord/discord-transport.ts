/**
 * Discord Bot API v10 Live Transport Orchestrator:
 * - Credential probe (`GET /users/@me`), permission bitfield calculation, and attachment downloads
 * - Delegates Gateway v10 WebSocket lifecycle & inbound normalization to `./discord-gateway.ts`
 * - Delegates outbound sends, remote history & REST actions to `./discord-actions.ts`
 */
import type {
  WorldChatKind,
  WorldHistoryAttachment,
  WorldTransportStatusInfo,
} from "../../shared/vocabulary.js";
import {
  OFFICIAL_API_BASE_URLS,
  TRANSPORT_STATE_LABELS,
  collectCredentialSecrets,
  guessMimeType,
  isRecord,
  normalizeBaseUrl,
  redactSecrets,
  sanitizeErrorText,
  sanitizeFileName,
  type WorldAvatarPayload,
  type WorldPlatformTransport,
  type WorldTransportActionResult,
  type WorldTransportAvatarRequest,
  type WorldTransportCatchUpInput,
  type WorldTransportHistoryResult,
  type WorldTransportInboundPayload,
  type WorldTransportOptions,
  type WorldTransportOutboundRequest,
  type WorldTransportOutboundResult,
  type WorldTransportProbeResult,
  type WorldTransportWatermarkUpdate,
} from "../types.js";
import {
  callDiscordAction,
  DISCORD_MAX_MESSAGE_CHARS,
  fetchDiscordHistory,
  normalizeDiscordEmojiForUrl,
  sendDiscordMessage,
  sendDiscordTyping,
  splitDiscordMessage,
  type DiscordActionsHost,
} from "./discord-actions.js";
import { resolveDiscordAvatar } from "./discord-avatar.js";
import {
  DiscordGatewayClient,
  parsePermissionBits,
  parsePermissionOverwrites,
} from "./discord-gateway.js";

export { normalizeDiscordEmojiForUrl, splitDiscordMessage };

const CALL_TIMEOUT_MS = 15_000;
const TRANSFER_TIMEOUT_MS = 60_000;

// Discord 64-bit permission bitflags
const DISCORD_PERM = {
  ADMINISTRATOR: 1n << 3n,
  ADD_REACTIONS: 1n << 6n,
  SEND_MESSAGES: 1n << 11n,
  EMBED_LINKS: 1n << 14n,
  ATTACH_FILES: 1n << 15n,
  READ_MESSAGE_HISTORY: 1n << 16n,
  CREATE_PUBLIC_THREADS: 1n << 35n,
  SEND_MESSAGES_IN_THREADS: 1n << 38n,
} as const;

const DISCORD_BASELINE_TEXT_PERMS =
  DISCORD_PERM.ADD_REACTIONS |
  DISCORD_PERM.SEND_MESSAGES |
  DISCORD_PERM.EMBED_LINKS |
  DISCORD_PERM.ATTACH_FILES |
  DISCORD_PERM.READ_MESSAGE_HISTORY |
  DISCORD_PERM.CREATE_PUBLIC_THREADS |
  DISCORD_PERM.SEND_MESSAGES_IN_THREADS;

export class DiscordWorldTransport implements WorldPlatformTransport {
  readonly platform = "discord" as const;
  readonly botId: string;

  private readonly botToken: string;
  private readonly apiBaseUrl: string;
  private readonly configuredGatewayUrl?: string;
  private readonly secrets: string[];
  private readonly gateway: DiscordGatewayClient;
  private readonly actionsHost: DiscordActionsHost;

  private selfId: string | null = null;
  private applicationId: string | null = null;
  private status: WorldTransportStatusInfo;
  private readonly latestMsgIdByScope = new Map<string, string>();

  constructor(private readonly opts: WorldTransportOptions) {
    this.botId = opts.botId;
    this.botToken = (opts.credentials.botToken ?? opts.credentials.token ?? "").trim();
    this.apiBaseUrl = normalizeBaseUrl(opts.endpoints?.apiBaseUrl, OFFICIAL_API_BASE_URLS.discord);
    this.configuredGatewayUrl = opts.endpoints?.gatewayUrl?.trim() || undefined;
    this.secrets = collectCredentialSecrets(opts.credentials);

    for (const wm of opts.initialWatermarks ?? []) {
      if (wm.cursorType === "discord_msg_id" && wm.scopeKey !== "*" && wm.cursorValue.trim()) {
        this.latestMsgIdByScope.set(wm.scopeKey, wm.cursorValue.trim());
      }
    }

    this.status = {
      platform: "discord",
      botId: this.botId,
      mode: "live",
      state: "disconnected",
      stateLabel: TRANSPORT_STATE_LABELS.disconnected,
      reconnectAttempts: 0,
      apiBaseUrl: this.apiBaseUrl,
      ...(this.configuredGatewayUrl ? { gatewayUrl: this.configuredGatewayUrl } : {}),
    };

    const wrappedCallbacks = {
      ...this.opts.callbacks,
      onInbound: async (payload: WorldTransportInboundPayload) => {
        this.trackDiscordInboundWatermark(payload);
        await this.opts.callbacks.onInbound(payload);
      },
    };

    this.gateway = new DiscordGatewayClient({
      botId: this.botId,
      botToken: this.botToken,
      apiBaseUrl: this.apiBaseUrl,
      ...(this.configuredGatewayUrl ? { configuredGatewayUrl: this.configuredGatewayUrl } : {}),
      secrets: this.secrets,
      reconnectBaseMs: opts.endpoints?.reconnectBaseMs ?? 200,
      reconnectMaxMs: opts.endpoints?.reconnectMaxMs ?? 30_000,
      ...(opts.endpoints?.heartbeatMs !== undefined
        ? { heartbeatOverrideMs: opts.endpoints.heartbeatMs }
        : {}),
      callbacks: wrappedCallbacks,
      mediaStager: this.opts.mediaStager,
      authHeaders: (extra) => this.authHeaders(extra),
      getStatus: () => this.status,
      setStatus: (patch) => this.setStatus(patch),
      getSelfId: () => this.selfId,
      setSelfId: (id) => {
        this.selfId = id;
      },
      getApplicationId: () => this.applicationId,
      setApplicationId: (id) => {
        this.applicationId = id;
      },
      downloadAttachment: (req) => this.downloadAttachment(req),
    });

    this.actionsHost = {
      botId: this.botId,
      botToken: this.botToken,
      apiBaseUrl: this.apiBaseUrl,
      secrets: this.secrets,
      channelCache: this.gateway.channelCache,
      authHeaders: (extra) => this.authHeaders(extra),
      getSelfId: () => this.selfId,
      resolveApplicationId: () => this.resolveApplicationId(),
      cacheChannelRecord: (raw, fallbackGuildId, forceThreadType) =>
        this.gateway.cacheChannelRecord(raw, fallbackGuildId, forceThreadType),
      fetchChannelMeta: (channelId) => this.gateway.fetchChannelMeta(channelId),
      computeChannelPermissions: (args) => this.computeChannelPermissions(args),
      editInteractionOriginalResponse: (appId, token, content) =>
        this.editInteractionOriginalResponse(appId, token, content),
    };
  }

  getStatus(): WorldTransportStatusInfo {
    return { ...this.status };
  }

  private trackDiscordInboundWatermark(payload: WorldTransportInboundPayload): void {
    const scopeKey = payload.scopeKey?.trim();
    if (!scopeKey) return;
    const d = isRecord(payload.frame.d) ? payload.frame.d : payload.frame;
    const msgId = typeof d.id === "string" && d.id.trim() !== "" ? d.id.trim() : undefined;
    if (!msgId) return;
    this.latestMsgIdByScope.set(scopeKey, msgId);
    this.opts.onWatermarkUpdate?.({
      scopeKey,
      cursorType: "discord_msg_id",
      cursorValue: msgId,
    });
  }

  getWatermarkSnapshot(): WorldTransportWatermarkUpdate[] | null {
    if (this.latestMsgIdByScope.size === 0) return null;
    const out: WorldTransportWatermarkUpdate[] = [];
    for (const [scopeKey, cursorValue] of this.latestMsgIdByScope.entries()) {
      out.push({ scopeKey, cursorType: "discord_msg_id", cursorValue });
    }
    return out;
  }

  private parseDiscordChannelFromScope(scopeKey: string): string | null {
    const parts = scopeKey.split("/");
    if (parts[0] !== "discord") return null;
    if ((parts[4] === "thread" || parts[4] === "topic") && parts[5]?.trim()) {
      return parts[5].trim();
    }
    return parts[3]?.trim() || null;
  }

  async fetchOfflineCatchUp(
    input: WorldTransportCatchUpInput,
  ): Promise<WorldTransportInboundPayload[]> {
    if (!this.botToken) return [];
    if (!this.selfId) {
      await this.resolveApplicationId().catch(() => {});
    }
    const wmByScope = new Map<string, string>();
    for (const [sk, id] of this.latestMsgIdByScope.entries()) wmByScope.set(sk, id);
    for (const wm of input.watermarks) {
      if (wm.cursorType === "discord_msg_id" && wm.scopeKey !== "*" && wm.cursorValue.trim()) {
        wmByScope.set(wm.scopeKey, wm.cursorValue.trim());
      }
    }

    const collected: WorldTransportInboundPayload[] = [];
    for (const scope of input.boundScopes) {
      const lastId = wmByScope.get(scope.scopeKey);
      const targetChannel = this.parseDiscordChannelFromScope(scope.scopeKey);
      if (!lastId || !targetChannel) continue;
      const items = await this.fetchDiscordMissedMessages(
        scope.scopeKey,
        targetChannel,
        lastId,
        input.offlineDurationMs,
      );
      collected.push(...items);
    }
    return collected;
  }

  private async fetchDiscordMissedMessages(
    scopeKey: string,
    channelId: string,
    afterId: string,
    fallbackAgeMs: number,
  ): Promise<WorldTransportInboundPayload[]> {
    try {
      const res = await fetch(
        `${this.apiBaseUrl}/channels/${encodeURIComponent(channelId)}/messages?after=${encodeURIComponent(afterId)}&limit=50`,
        {
          method: "GET",
          headers: this.authHeaders(),
          signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
        },
      );
      if (!res.ok) return [];
      const raw = (await res.json().catch(() => null)) as unknown;
      if (!Array.isArray(raw) || raw.length === 0) return [];

      const records = raw.filter(isRecord).sort((a, b) => {
        const ta = typeof a.timestamp === "string" ? Date.parse(a.timestamp) : 0;
        const tb = typeof b.timestamp === "string" ? Date.parse(b.timestamp) : 0;
        return ta - tb;
      });
      const out: WorldTransportInboundPayload[] = [];
      let newestId: string | undefined;
      for (const msg of records) {
        const msgId = typeof msg.id === "string" ? msg.id.trim() : "";
        if (msgId) newestId = msgId;
        const author = isRecord(msg.author) ? msg.author : {};
        if (author.bot === true || (this.selfId && String(author.id ?? "") === this.selfId)) continue;
        const tsMs = typeof msg.timestamp === "string" ? Date.parse(msg.timestamp) : Number.NaN;
        const offlineAgeMs = Number.isFinite(tsMs) ? Math.max(0, Date.now() - tsMs) : fallbackAgeMs;
        out.push({
          platform: "discord",
          botId: this.botId,
          scopeKey,
          frame: { ...msg, channel_id: channelId },
          isOfflineCatchUp: true,
          offlineAgeMs,
        });
      }
      if (newestId) {
        this.latestMsgIdByScope.set(scopeKey, newestId);
        this.opts.onWatermarkUpdate?.({
          scopeKey,
          cursorType: "discord_msg_id",
          cursorValue: newestId,
        });
      }
      return out;
    } catch {
      return [];
    }
  }

  private setStatus(patch: Partial<WorldTransportStatusInfo>): void {
    const nextState = patch.state ?? this.status.state;
    const nextError =
      patch.lastError !== undefined
        ? redactSecrets(patch.lastError, this.secrets)
        : this.status.lastError;
    this.status = {
      ...this.status,
      ...patch,
      state: nextState,
      stateLabel: patch.stateLabel ?? TRANSPORT_STATE_LABELS[nextState],
      ...(nextError !== undefined ? { lastError: nextError } : {}),
    };
    if ("lastError" in patch && patch.lastError === undefined) {
      delete this.status.lastError;
    }
    this.opts.callbacks.onStatusChange?.(this.getStatus());
  }

  private authHeaders(extra?: Record<string, string>): Record<string, string> {
    return { authorization: `Bot ${this.botToken}`, ...extra };
  }

  async probe(): Promise<WorldTransportProbeResult> {
    if (!this.botToken) {
      return {
        ok: false,
        stage: "credential.verify",
        detail: "缺少 Discord Bot Token，请先在配置中填入。",
        fixHint: "前往 Discord Developer Portal → Bot 页面重置或复制 Bot Token。",
      };
    }

    try {
      const res = await fetch(`${this.apiBaseUrl}/users/@me`, {
        method: "GET",
        headers: this.authHeaders(),
        signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
      });
      const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (!res.ok || !body || typeof body.id !== "string") {
        const msg = typeof body?.message === "string" ? body.message : `HTTP ${res.status}`;
        return {
          ok: false,
          stage: "credential.verify",
          detail: `Discord Bot Token 校验失败：${redactSecrets(msg, this.secrets)}`,
          fixHint: "请核对 Bot Token 是否有效且未被重置，并确认已授予必要的机器人权限。",
          httpStatus: res.status,
        };
      }
      this.selfId = body.id;
      if (!this.applicationId) this.applicationId = body.id;
      const username = typeof body.username === "string" ? body.username.trim() : "";
      const disc =
        typeof body.discriminator === "string" && body.discriminator !== "0"
          ? `#${body.discriminator}`
          : "";
      const identityLabel = username ? `${username}${disc} (${body.id})` : `Discord Bot (${body.id})`;
      return {
        ok: true,
        stage: "connection.start",
        identityLabel,
        detail: `Discord 机器人 ${identityLabel} 凭证校验通过。`,
        httpStatus: 200,
      };
    } catch (err) {
      return {
        ok: false,
        stage: "connection.start",
        detail: `无法连接到 Discord API：${sanitizeErrorText(err, this.secrets)}`,
        fixHint: "请检查本机网络或代理配置是否可访问 Discord API。",
      };
    }
  }

  async start(): Promise<void> {
    return this.gateway.start();
  }

  async stop(): Promise<void> {
    return this.gateway.stop();
  }

  private async resolveApplicationId(): Promise<string> {
    if (this.applicationId) return this.applicationId;
    if (this.selfId) return this.selfId;
    if (this.botToken) {
      try {
        const res = await fetch(`${this.apiBaseUrl}/users/@me`, {
          method: "GET",
          headers: this.authHeaders(),
          signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
        });
        const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        if (res.ok && body && typeof body.id === "string" && body.id.trim()) {
          this.selfId = body.id.trim();
          this.applicationId = body.id.trim();
          return this.applicationId;
        }
      } catch {
        // fall through to botId
      }
    }
    return this.botId;
  }

  private computeChannelPermissions(args: {
    channelBody: Record<string, unknown>;
    chatKind: WorldChatKind;
    isThread: boolean;
  }): {
    sendMessages: boolean;
    createPublicThreads: boolean;
    addReactions: boolean;
    readMessageHistory: boolean;
    embedLinks: boolean;
    attachFiles: boolean;
    source: string;
  } {
    const { channelBody, chatKind, isThread } = args;
    const typeNum = typeof channelBody.type === "number" ? channelBody.type : undefined;
    if (chatKind === "private" || typeNum === 1 || typeNum === 3) {
      return {
        sendMessages: true,
        createPublicThreads: false,
        addReactions: true,
        readMessageHistory: true,
        embedLinks: true,
        attachFiles: true,
        source: "dm_default",
      };
    }

    const parentId =
      channelBody.parent_id !== undefined && channelBody.parent_id !== null
        ? String(channelBody.parent_id).trim()
        : undefined;
    const parentCached = parentId ? this.gateway.channelCache.get(parentId) : undefined;
    const guildId =
      channelBody.guild_id !== undefined && channelBody.guild_id !== null
        ? String(channelBody.guild_id).trim()
        : parentCached?.guildId;
    const overwrites =
      parsePermissionOverwrites(channelBody.permission_overwrites) ??
      parentCached?.permissionOverwrites ??
      [];

    const rolesMap = guildId ? this.gateway.guildRolesCache.get(guildId) : undefined;
    const botRoleIds = guildId ? (this.gateway.guildBotRolesCache.get(guildId) ?? []) : [];
    const botMemberId = this.selfId ?? this.applicationId ?? this.botId;

    const toFlags = (bits: bigint, source: string) => {
      const has = (bit: bigint) => (bits & bit) === bit;
      return {
        sendMessages: isThread
          ? has(DISCORD_PERM.SEND_MESSAGES_IN_THREADS) || has(DISCORD_PERM.SEND_MESSAGES)
          : has(DISCORD_PERM.SEND_MESSAGES),
        createPublicThreads: has(DISCORD_PERM.CREATE_PUBLIC_THREADS),
        addReactions: has(DISCORD_PERM.ADD_REACTIONS),
        readMessageHistory: has(DISCORD_PERM.READ_MESSAGE_HISTORY),
        embedLinks: has(DISCORD_PERM.EMBED_LINKS),
        attachFiles: has(DISCORD_PERM.ATTACH_FILES),
        source,
      };
    };

    if (rolesMap && guildId) {
      let base = rolesMap.get(guildId) ?? 0n;
      for (const roleId of botRoleIds) {
        base |= rolesMap.get(roleId) ?? 0n;
      }
      if ((base & DISCORD_PERM.ADMINISTRATOR) === DISCORD_PERM.ADMINISTRATOR) {
        return {
          sendMessages: true,
          createPublicThreads: true,
          addReactions: true,
          readMessageHistory: true,
          embedLinks: true,
          attachFiles: true,
          source: "guild_roles_administrator",
        };
      }
      let perms = base;
      const everyoneOw = overwrites.find((o) => o.id === guildId);
      if (everyoneOw) {
        perms = (perms & ~parsePermissionBits(everyoneOw.deny)) | parsePermissionBits(everyoneOw.allow);
      }
      let roleAllow = 0n;
      let roleDeny = 0n;
      for (const ow of overwrites) {
        if (ow.type === 0 && botRoleIds.includes(ow.id)) {
          roleAllow |= parsePermissionBits(ow.allow);
          roleDeny |= parsePermissionBits(ow.deny);
        }
      }
      perms = (perms & ~roleDeny) | roleAllow;
      const memberOw = overwrites.find((o) => o.type === 1 && o.id === botMemberId);
      if (memberOw) {
        perms = (perms & ~parsePermissionBits(memberOw.deny)) | parsePermissionBits(memberOw.allow);
      }
      return toFlags(
        perms,
        overwrites.length > 0 ? "guild_roles_and_overwrites" : "guild_roles",
      );
    }

    if (overwrites.length > 0) {
      let perms = DISCORD_BASELINE_TEXT_PERMS;
      const everyoneOw = guildId ? overwrites.find((o) => o.id === guildId) : undefined;
      if (everyoneOw) {
        perms = (perms & ~parsePermissionBits(everyoneOw.deny)) | parsePermissionBits(everyoneOw.allow);
      }
      const memberOw = overwrites.find(
        (o) => o.type === 1 && (o.id === botMemberId || o.id === this.botId),
      );
      if (memberOw) {
        perms = (perms & ~parsePermissionBits(memberOw.deny)) | parsePermissionBits(memberOw.allow);
      }
      return toFlags(perms, "channel_overwrites_partial");
    }

    return toFlags(DISCORD_BASELINE_TEXT_PERMS, "channel_metadata_only");
  }

  /** Edits the original deferred Discord Interaction response (`@original`). */
  async editInteractionOriginalResponse(
    applicationId: string,
    interactionToken: string,
    content: string,
  ): Promise<{ ok: boolean; status: number; errorMessage?: string }> {
    try {
      const res = await fetch(
        `${this.apiBaseUrl}/webhooks/${encodeURIComponent(applicationId)}/${encodeURIComponent(interactionToken)}/messages/@original`,
        {
          method: "PATCH",
          headers: this.authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({ content: content.slice(0, DISCORD_MAX_MESSAGE_CHARS) }),
          signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
        },
      );
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        const msg = typeof body?.message === "string" ? body.message : `HTTP ${res.status}`;
        return { ok: false, status: res.status, errorMessage: redactSecrets(msg, this.secrets) };
      }
      return { ok: true, status: res.status };
    } catch (err) {
      return {
        ok: false,
        status: 0,
        errorMessage: sanitizeErrorText(err, this.secrets),
      };
    }
  }

  async downloadAttachment(req: {
    scopeKey: string;
    mediaId?: string;
    url?: string;
    fileName?: string;
    kind: WorldHistoryAttachment["kind"];
    retain: boolean;
  }): Promise<WorldHistoryAttachment | null> {
    if (!req.url) return null;
    const res = await fetch(req.url, { signal: AbortSignal.timeout(TRANSFER_TIMEOUT_MS) });
    if (!res.ok) return null;
    const data = Buffer.from(await res.arrayBuffer());
    const mimeType =
      res.headers.get("content-type")?.split(";")[0]?.trim() ||
      guessMimeType(req.fileName, req.kind);
    const fileName = sanitizeFileName(
      req.fileName,
      req.kind === "image" ? "discord_image.png" : "discord_file.bin",
    );
    if (this.opts.mediaStager) {
      return this.opts.mediaStager.stageInboundMedia({
        scopeKey: req.scopeKey,
        kind: req.kind,
        data,
        fileName,
        mimeType,
        mediaId: req.mediaId,
        retain: req.retain,
      });
    }
    return {
      kind: req.kind,
      label: fileName,
      fileName,
      mimeType,
      sizeBytes: data.length,
      ...(req.mediaId ? { mediaId: req.mediaId } : {}),
    };
  }

  async sendTyping(req: {
    scopeKey: string;
    chatId: string;
    chatKind: WorldChatKind;
    threadId?: string;
  }): Promise<void> {
    return sendDiscordTyping(this.actionsHost, req);
  }

  async sendMessage(req: WorldTransportOutboundRequest): Promise<WorldTransportOutboundResult> {
    return sendDiscordMessage(this.actionsHost, req);
  }

  async fetchHistory(req: {
    scopeKey: string;
    chatId: string;
    chatKind: WorldChatKind;
    threadId?: string;
    limit: number;
  }): Promise<WorldTransportHistoryResult> {
    return fetchDiscordHistory(this.actionsHost, req);
  }

  async callAction(req: {
    scopeKey: string;
    chatId: string;
    chatKind: WorldChatKind;
    threadId?: string;
    action: string;
    args?: Record<string, unknown>;
    eventId?: string;
  }): Promise<WorldTransportActionResult> {
    return callDiscordAction(this.actionsHost, req);
  }

  resolveAvatar(req: WorldTransportAvatarRequest): Promise<WorldAvatarPayload | null> {
    return resolveDiscordAvatar(
      {
        apiBaseUrl: this.apiBaseUrl,
        authHeaders: (extra) => this.authHeaders(extra),
        fetchChannelMeta: (channelId) => this.gateway.fetchChannelMeta(channelId),
      },
      req,
    );
  }
}
