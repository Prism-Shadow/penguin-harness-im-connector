/**
 * Feishu (Lark) Live Transport:
 * - Tenant access token exchange & early refresh (`POST /open-apis/auth/v3/tenant_access_token/internal`)
 * - Live probe (`tenant_access_token` + `GET /open-apis/bot/v3/info`)
 * - Persistent WebSocket long connection (via configured `gatewayUrl` or `POST /callback/ws/endpoint`)
 *   supporting official binary Protobuf `pbbp2.Frame` (ping/pong, chunk reassembly, <3s binary ACK,
 *   `im.message.receive_v1` events, and `card.action.trigger` callbacks) AND JSON mock WS compatibility
 * - Real group name lookup & caching (`GET /open-apis/im/v1/chats/:chat_id`)
 * - Inbound attachment download + delegates outbound send, remote history, and platform actions to `./feishu-api.js`
 */

import type {
  WorldChatKind,
  WorldHistoryAttachment,
  WorldTransportStatusInfo,
} from "../../shared/vocabulary.js";
import { attachNormalizedButtonMeta } from "../interaction-normalizer.js";
import {
  OFFICIAL_API_BASE_URLS,
  TRANSPORT_STATE_LABELS,
  collectCredentialSecrets,
  computeReconnectDelayMs,
  isRecord,
  normalizeBaseUrl,
  redactSecrets,
  sanitizeErrorText,
  type WorldPlatformTransport,
  type WorldTransportActionResult,
  type WorldTransportHistoryResult,
  type WorldTransportOptions,
  type WorldTransportOutboundRequest,
  type WorldTransportOutboundResult,
  type WorldTransportProbeResult,
} from "../types.js";
import {
  callFeishuAction,
  downloadFeishuAttachment,
  sendFeishuMessage,
  type FeishuApiHost,
  type FeishuApiJsonResponse,
} from "./feishu-api.js";
import {
  FeishuInboundEnricher,
  fetchFeishuHistory,
  resolveFeishuAvatar,
  resolveInboundFeishuAttachments,
} from "./feishu-enrichment.js";
import {
  FEISHU_FRAME_METHOD_CONTROL,
  FEISHU_FRAME_METHOD_DATA,
  FeishuChunkAssembler,
  buildFeishuCardActionPayload,
  buildFeishuDataAckFrame,
  buildFeishuPingFrame,
  decodeFeishuFrame,
  encodeFeishuFrame,
  getFrameHeader,
  parseServiceIdFromWsUrl,
  rawWsDataToBytes,
  type FeishuProtoFrame,
} from "./feishu-proto.js";
import {
  discardResponseBody,
  RefreshableTokenCache,
  type AcquiredTokenSnapshot,
} from "../token-refresh-guard.js";

export * from "./feishu-api.js";
export * from "./feishu-enrichment.js";
export * from "./feishu-proto.js";

const CALL_TIMEOUT_MS = 15_000;
const TOKEN_REFRESH_MARGIN_SEC = 60;
const FEISHU_NON_MESSAGE_EVENTS = new Set([
  "im.chat.member.user.added_v1",
  "im.chat.member.user.deleted_v1",
  "im.message.recalled_v1",
  "im.message.updated_v1",
  "im.message.reaction.created_v1",
]);

function firstNonEmpty(...values: unknown[]): string | undefined {
  for (const val of values) {
    if (typeof val === "string" && val.trim() !== "") return val.trim();
  }
  return undefined;
}

/** Live WebSocket + REST transport for a Feishu (Lark) bot account. */
export class FeishuWorldTransport implements WorldPlatformTransport {
  readonly platform = "feishu" as const;
  readonly botId: string;

  private readonly appId: string;
  private readonly appSecret: string;
  private readonly apiBaseUrl: string;
  private readonly configuredGatewayUrl?: string;
  private readonly secrets: string[];
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly explicitHeartbeatMs?: number;
  private effectiveHeartbeatMs: number;

  private readonly tokenCache = new RefreshableTokenCache();
  private resolvedGatewayUrl: string | null = null;
  private botOpenId: string | null = null;
  private selfBotName: string | null = null;
  private botInfoFetched = false;
  private botInfoAttemptedAtMs = 0;
  private botInfoInFlight: Promise<void> | null = null;
  private serviceId = 0;
  private pingSeq = 0n;

  private readonly chunkAssembler = new FeishuChunkAssembler();

  private ws: WebSocket | null = null;
  private stopped = true;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private awaitingPong = false;

  private status: WorldTransportStatusInfo;
  private readonly apiHost: FeishuApiHost;
  private readonly enricher: FeishuInboundEnricher;

  constructor(private readonly opts: WorldTransportOptions) {
    this.botId = opts.botId;
    this.appId = (opts.credentials.appId ?? opts.botId ?? "").trim();
    this.appSecret = (opts.credentials.appSecret ?? "").trim();
    this.apiBaseUrl = normalizeBaseUrl(opts.endpoints?.apiBaseUrl, OFFICIAL_API_BASE_URLS.feishu);
    this.configuredGatewayUrl = opts.endpoints?.gatewayUrl?.trim() || undefined;
    this.secrets = collectCredentialSecrets(opts.credentials);
    this.reconnectBaseMs = opts.endpoints?.reconnectBaseMs ?? 200;
    this.reconnectMaxMs = opts.endpoints?.reconnectMaxMs ?? 30_000;
    this.explicitHeartbeatMs = opts.endpoints?.heartbeatMs;
    this.effectiveHeartbeatMs = opts.endpoints?.heartbeatMs ?? 15_000;

    this.status = {
      platform: "feishu",
      botId: this.botId,
      mode: "live",
      state: "disconnected",
      stateLabel: TRANSPORT_STATE_LABELS.disconnected,
      reconnectAttempts: 0,
      apiBaseUrl: this.apiBaseUrl,
      ...(this.configuredGatewayUrl ? { gatewayUrl: this.configuredGatewayUrl } : {}),
    };

    this.apiHost = {
      apiBaseUrl: this.apiBaseUrl,
      secrets: this.secrets,
      appId: this.appId,
      getBotOpenId: () => this.botOpenId,
      getSelfOpenId: () => this.botOpenId ?? undefined,
      getSelfBotName: () => this.selfBotName ?? undefined,
      ensureBotInfo: () => this.ensureBotInfo(),
      resolveChatMemberNames: (chatId) => this.enricher.resolveChatMemberNames(chatId),
      getTenantAccessToken: (forceRefresh) => this.getTenantAccessToken(forceRefresh),
      apiJson: (method, pathStr, body, timeoutMs) => this.apiJson(method, pathStr, body, timeoutMs),
    };
    this.enricher = new FeishuInboundEnricher(this.apiHost);
  }

  getStatus(): WorldTransportStatusInfo {
    return { ...this.status };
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

  private async acquireTenantAccessToken(forceRefresh = false): Promise<AcquiredTokenSnapshot> {
    if (!this.appId || !this.appSecret) {
      throw new Error("缺少飞书应用的 App ID 或 App Secret");
    }
    return this.tokenCache.acquire(
      async () => {
        const res = await fetch(
          `${this.apiBaseUrl}/open-apis/auth/v3/tenant_access_token/internal`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ app_id: this.appId, app_secret: this.appSecret }),
            signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
          },
        );
        const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        const code = typeof body?.code === "number" ? body.code : undefined;
        const token = typeof body?.tenant_access_token === "string" ? body.tenant_access_token : "";
        if (!res.ok || (code !== undefined && code !== 0) || token === "") {
          const msg = typeof body?.msg === "string" ? body.msg : `HTTP ${res.status}`;
          const err = new Error(`飞书应用凭证校验失败：${redactSecrets(msg, this.secrets)}`);
          (err as { httpStatus?: number }).httpStatus = res.status;
          throw err;
        }
        const expire = Number(body?.expire);
        const seconds = Number.isFinite(expire) && expire > 0 ? Math.min(expire, 7200) : 7200;
        return {
          token,
          expiresAtMs: Date.now() + Math.max(seconds - TOKEN_REFRESH_MARGIN_SEC, 1) * 1000,
        };
      },
      { forceRefresh },
    );
  }

  private async getTenantAccessToken(forceRefresh = false): Promise<string> {
    return (await this.acquireTenantAccessToken(forceRefresh)).token;
  }

  invalidateAuthCache(): void {
    this.tokenCache.invalidate();
  }

  private async apiJson<T = Record<string, unknown>>(
    method: "GET" | "POST" | "PATCH" | "DELETE",
    pathStr: string,
    body?: Record<string, unknown>,
    timeoutMs = CALL_TIMEOUT_MS,
    retried = false,
    forceRefreshToken = false,
  ): Promise<FeishuApiJsonResponse<T>> {
    const acquired = await this.acquireTenantAccessToken(forceRefreshToken);
    const res = await fetch(`${this.apiBaseUrl}${pathStr}`, {
      method,
      headers: {
        authorization: `Bearer ${acquired.token}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 401 && !retried) {
      const action = this.tokenCache.decideRetry(acquired, "expired");
      if (action !== "none") {
        discardResponseBody(res);
        return this.apiJson<T>(method, pathStr, body, timeoutMs, true, action === "refresh");
      }
    }
    const parsed = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    const code = typeof parsed?.code === "number" ? parsed.code : undefined;
    if (!retried && (code === 99991663 || res.status === 403 || code === 99991672)) {
      const action = this.tokenCache.decideRetry(
        acquired,
        code === 99991663 ? "expired" : "permission",
      );
      if (action !== "none") {
        return this.apiJson<T>(method, pathStr, body, timeoutMs, true, action === "refresh");
      }
    }
    const msg = typeof parsed?.msg === "string" ? parsed.msg : undefined;
    const ok = res.ok && (code === undefined || code === 0);
    return {
      ok,
      status: res.status,
      ...(code !== undefined ? { code } : {}),
      ...(msg !== undefined ? { msg } : {}),
      data: parsed?.data as T | undefined,
      ...(parsed ? { raw: parsed } : {}),
    };
  }

  private updatePingIntervalSec(pingIntervalSec: unknown, socket?: WebSocket): void {
    const sec = Number(pingIntervalSec);
    if (!Number.isFinite(sec) || sec <= 0) return;
    const nextMs = Math.max(50, Math.round(sec * 1000));
    if (nextMs === this.effectiveHeartbeatMs) return;
    this.effectiveHeartbeatMs = nextMs;
    if (socket && this.ws === socket && !this.stopped && this.heartbeatTimer) {
      this.startHeartbeat(socket);
    }
  }

  private async resolveGatewayUrl(): Promise<string> {
    if (this.configuredGatewayUrl) {
      this.serviceId = parseServiceIdFromWsUrl(this.configuredGatewayUrl);
      return this.configuredGatewayUrl;
    }
    if (this.resolvedGatewayUrl) {
      this.serviceId = parseServiceIdFromWsUrl(this.resolvedGatewayUrl);
      return this.resolvedGatewayUrl;
    }
    const res = await fetch(`${this.apiBaseUrl}/callback/ws/endpoint`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ AppID: this.appId, AppSecret: this.appSecret }),
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
    const parsed = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    const data = isRecord(parsed?.data) ? parsed.data : {};
    const wsUrl = firstNonEmpty(data.URL, data.url) ?? "";
    if (!res.ok || !wsUrl) {
      throw new Error(`获取飞书长连接地址失败 (HTTP ${res.status})`);
    }
    const clientCfg = isRecord(data.ClientConfig) ? data.ClientConfig : null;
    if (clientCfg && this.explicitHeartbeatMs === undefined) {
      this.updatePingIntervalSec(clientCfg.PingInterval);
    }
    this.serviceId = parseServiceIdFromWsUrl(wsUrl);
    this.resolvedGatewayUrl = wsUrl;
    this.setStatus({ gatewayUrl: wsUrl });
    return wsUrl;
  }

  private applyBotInfoPayload(info: FeishuApiJsonResponse): { appName: string; openId: string } {
    const bot = isRecord(info.raw?.bot)
      ? info.raw.bot
      : isRecord(info.data) && isRecord(info.data.bot)
        ? info.data.bot
        : {};
    const appName = typeof bot.app_name === "string" ? bot.app_name.trim() : "";
    const openId = typeof bot.open_id === "string" ? bot.open_id.trim() : "";
    if (openId) this.botOpenId = openId;
    if (appName) this.selfBotName = appName;
    this.botInfoFetched = true;
    return { appName, openId };
  }

  private async ensureBotInfo(): Promise<void> {
    if (this.botInfoFetched || Date.now() - this.botInfoAttemptedAtMs < 60_000) return;
    if (!this.botInfoInFlight) {
      this.botInfoInFlight = (async () => {
        try {
          const info = await this.apiJson("GET", "/open-apis/bot/v3/info", undefined, 5_000);
          if (info.ok) {
            this.applyBotInfoPayload(info);
          } else {
            this.botInfoAttemptedAtMs = Date.now();
          }
        } catch {
          this.botInfoAttemptedAtMs = Date.now();
        }
      })().finally(() => {
        this.botInfoInFlight = null;
      });
    }
    await this.botInfoInFlight;
  }

  async probe(): Promise<WorldTransportProbeResult> {
    if (!this.appId || !this.appSecret) {
      return {
        ok: false,
        stage: "credential.verify",
        detail: "缺少飞书应用的 App ID 或 App Secret，请先补全。",
        fixHint: "前往飞书开放平台 → 凭证与基础信息 复制 App ID 与 App Secret。",
      };
    }

    try {
      await this.getTenantAccessToken(true);
    } catch (err) {
      const httpStatus = (err as { httpStatus?: number }).httpStatus;
      return {
        ok: false,
        stage: "credential.verify",
        detail: sanitizeErrorText(err, this.secrets),
        fixHint: "请确认飞书 App ID、App Secret 正确无误，且应用已在开放平台启用。",
        ...(httpStatus !== undefined ? { httpStatus } : {}),
      };
    }

    try {
      const info = await this.apiJson("GET", "/open-apis/bot/v3/info");
      if (!info.ok) {
        return {
          ok: false,
          stage: "permission.check",
          detail: redactSecrets(
            `飞书凭证有效，但查询机器人信息失败：${info.msg ?? `HTTP ${info.status}`}`,
            this.secrets,
          ),
          fixHint: "请在飞书开放平台为应用开启「机器人」能力并发布应用版本。",
          httpStatus: info.status,
        };
      }
      const { appName, openId } = this.applyBotInfoPayload(info);
      const identityLabel = appName
        ? openId
          ? `${appName} (${openId})`
          : appName
        : `飞书应用 (${this.appId})`;
      return {
        ok: true,
        stage: "connection.start",
        identityLabel,
        detail: "飞书 tenant_access_token 与机器人信息校验通过。",
        httpStatus: 200,
      };
    } catch (err) {
      return {
        ok: false,
        stage: "connection.start",
        detail: `飞书连接探测失败：${sanitizeErrorText(err, this.secrets)}`,
        fixHint: "请检查本机是否可以访问飞书开放平台接口。",
      };
    }
  }

  async start(): Promise<void> {
    if (!this.stopped) return;
    this.stopped = false;
    this.setStatus({ state: "connecting", lastError: undefined });
    await this.connectSocket();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.clearTimers();
    this.chunkAssembler.clear();
    const socket = this.ws;
    this.ws = null;
    if (socket) {
      try {
        socket.close(1000, "transport_stop");
      } catch {
        // ignore
      }
    }
    this.setStatus({ state: "disconnected" });
  }

  private clearTimers(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private async connectSocket(): Promise<void> {
    if (this.stopped) return;
    this.clearTimers();
    this.awaitingPong = false;

    let wsUrl: string;
    try {
      await this.getTenantAccessToken();
      const info = await this.apiJson("GET", "/open-apis/bot/v3/info").catch(() => null);
      const { appName } = info?.ok ? this.applyBotInfoPayload(info) : { appName: "" };
      if (appName) {
        this.setStatus({
          identityLabel: this.botOpenId ? `${appName} (${this.botOpenId})` : appName,
        });
      }
      wsUrl = await this.resolveGatewayUrl();
    } catch (err) {
      this.handleDisconnect(1006, sanitizeErrorText(err, this.secrets));
      return;
    }
    if (this.stopped) return;

    const socket = new WebSocket(wsUrl);
    socket.binaryType = "arraybuffer";
    this.ws = socket;

    socket.addEventListener("open", () => {
      if (this.ws !== socket || this.stopped) return;
      this.setStatus({
        state: "connected",
        reconnectAttempts: 0,
        lastConnectedAt: new Date().toISOString(),
        lastError: undefined,
      });
      this.startHeartbeat(socket);
    });

    socket.addEventListener("message", (evt) => {
      if (this.ws !== socket || this.stopped) return;
      void this.handleWsMessage(socket, evt.data);
    });

    socket.addEventListener("error", () => {
      if (this.ws !== socket || this.stopped) return;
      this.opts.callbacks.log?.(`[world-transport:feishu:${this.botId}] websocket error`);
    });

    socket.addEventListener("close", (evt) => {
      if (this.ws !== socket) return;
      this.ws = null;
      if (this.stopped) return;
      const code = typeof evt.code === "number" ? evt.code : 1006;
      this.handleDisconnect(code, `飞书长连接断开 (code=${code})`);
    });
  }

  private sendHeartbeatPing(socket: WebSocket): void {
    try {
      if (this.serviceId > 0) {
        socket.send(buildFeishuPingFrame(this.serviceId, ++this.pingSeq));
      } else {
        socket.send(JSON.stringify({ type: "ping", ts: Date.now() }));
      }
    } catch {
      // close event will handle reconnect
    }
  }

  private startHeartbeat(socket: WebSocket): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    const effectiveMs = Math.max(50, this.effectiveHeartbeatMs);
    this.awaitingPong = false;
    this.heartbeatTimer = setInterval(() => {
      if (this.ws !== socket || this.stopped) return;
      if (this.awaitingPong) {
        try {
          socket.close(4009, "heartbeat_timeout");
        } catch {
          // ignore
        }
        if (this.ws === socket) {
          this.ws = null;
          this.handleDisconnect(4009, "飞书长连接心跳超时，正在自动重连");
        }
        return;
      }
      this.awaitingPong = true;
      this.sendHeartbeatPing(socket);
    }, effectiveMs);
  }

  private handleDisconnect(code: number, reason: string): void {
    this.clearTimers();
    this.chunkAssembler.clear();
    if (!this.configuredGatewayUrl) {
      this.resolvedGatewayUrl = null;
    }
    if (this.stopped) return;
    const attempts = this.status.reconnectAttempts + 1;
    this.setStatus({
      state: "reconnecting",
      reconnectAttempts: attempts,
      lastError: redactSecrets(reason, this.secrets),
    });
    const delayMs = computeReconnectDelayMs(attempts, this.reconnectBaseMs, this.reconnectMaxMs);
    this.opts.callbacks.log?.(
      `[world-transport:feishu:${this.botId}] disconnected (code=${code}), reconnecting in ${delayMs}ms (attempt=${attempts})`,
    );
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectSocket();
    }, delayMs);
  }

  private applyPongPayload(socket: WebSocket, payload: Uint8Array | undefined): void {
    if (!payload || payload.length === 0) return;
    try {
      const parsed: unknown = JSON.parse(Buffer.from(payload).toString("utf8"));
      if (isRecord(parsed)) {
        this.updatePingIntervalSec(parsed.PingInterval, socket);
      }
    } catch {
      // ignore non-JSON pong payload
    }
  }

  private async handleBinaryProtoFrame(
    socket: WebSocket,
    protoFrame: FeishuProtoFrame,
  ): Promise<void> {
    const frameType = (getFrameHeader(protoFrame.headers, "type") ?? "").toLowerCase();
    if (protoFrame.method === FEISHU_FRAME_METHOD_CONTROL) {
      if (frameType === "pong") {
        this.awaitingPong = false;
        this.applyPongPayload(socket, protoFrame.payload);
      } else if (frameType === "ping") {
        const pong = encodeFeishuFrame({
          seqId: protoFrame.seqId,
          logId: protoFrame.logId,
          service: protoFrame.service || this.serviceId,
          method: FEISHU_FRAME_METHOD_CONTROL,
          headers: [{ key: "type", value: "pong" }],
        });
        try {
          socket.send(pong);
        } catch {
          // ignore
        }
      }
      return;
    }

    if (protoFrame.method !== FEISHU_FRAME_METHOD_DATA) return;
    const startedAt = Date.now();
    const assembled = this.chunkAssembler.push(protoFrame, startedAt);
    if (!assembled) return;

    let parsed: Record<string, unknown> | null = null;
    try {
      const raw: unknown = JSON.parse(Buffer.from(assembled).toString("utf8"));
      if (isRecord(raw)) parsed = raw;
    } catch {
      parsed = null;
    }

    // Immediately ACK within Feishu's 3-second deadline before dispatching handlers.
    try {
      socket.send(buildFeishuDataAckFrame(protoFrame, { code: 200 }, Date.now() - startedAt));
    } catch {
      // ignore
    }

    if (!parsed) return;
    await this.dispatchFeishuPayload(parsed, frameType);
  }

  private async handleJsonWsText(socket: WebSocket, text: string): Promise<void> {
    let frame: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(text);
      if (!isRecord(parsed)) return;
      frame = parsed;
    } catch {
      return;
    }

    if (frame.type === "pong") {
      this.awaitingPong = false;
      return;
    }
    if (frame.type === "ping") {
      try {
        socket.send(JSON.stringify({ type: "pong", ts: Date.now() }));
      } catch {
        // ignore
      }
      return;
    }

    const header = isRecord(frame.header) ? frame.header : {};
    const eventId = firstNonEmpty(header.event_id);
    if (eventId) {
      try {
        socket.send(JSON.stringify({ type: "ack", event_id: eventId }));
      } catch {
        // ignore
      }
    }
    await this.dispatchFeishuPayload(frame);
  }

  private async handleWsMessage(socket: WebSocket, rawData: unknown): Promise<void> {
    if (typeof rawData === "string") {
      await this.handleJsonWsText(socket, rawData);
      return;
    }
    const bytes = await rawWsDataToBytes(rawData);
    if (!bytes || bytes.length === 0) return;
    if (bytes[0] === 0x7b) {
      await this.handleJsonWsText(socket, Buffer.from(bytes).toString("utf8"));
      return;
    }
    let protoFrame: FeishuProtoFrame;
    try {
      protoFrame = decodeFeishuFrame(bytes);
    } catch {
      return;
    }
    await this.handleBinaryProtoFrame(socket, protoFrame);
  }

  private async dispatchFeishuPayload(
    frame: Record<string, unknown>,
    hintType = "",
  ): Promise<void> {
    const header = isRecord(frame.header) ? frame.header : {};
    const eventType = firstNonEmpty(header.event_type, frame.event_type) ?? "";
    const event = isRecord(frame.event) ? frame.event : frame;
    if (hintType === "card" || eventType === "card.action.trigger") {
      await this.dispatchCardAction(header, event);
      return;
    }
    if (FEISHU_NON_MESSAGE_EVENTS.has(eventType)) {
      await this.dispatchNonMessageEvent(eventType, header, event);
      return;
    }
    const message = isRecord(event.message) ? event.message : null;
    if (!message || (eventType && eventType !== "im.message.receive_v1")) return;
    await this.dispatchMessageEvent(header, event, message);
  }

  private async dispatchNonMessageEvent(
    eventType: string,
    header: Record<string, unknown>,
    event: Record<string, unknown>,
  ): Promise<void> {
    const nestedMsg = isRecord(event.message) ? event.message : null;
    const chatId = firstNonEmpty(event.chat_id, event.open_chat_id, nestedMsg?.chat_id) ?? "fs_chat";
    const chatType = firstNonEmpty(event.chat_type, nestedMsg?.chat_type) ?? "group";
    const chatKind: WorldChatKind = chatType === "p2p" ? "private" : "group";
    const topicId =
      eventType === "im.message.updated_v1" && chatKind === "group"
        ? firstNonEmpty(event.thread_id, nestedMsg?.thread_id, event.root_id, nestedMsg?.root_id)
        : undefined;
    const scopeKey = topicId
      ? `feishu/${this.botId}/${chatKind}/${chatId}/topic/${topicId}`
      : `feishu/${this.botId}/${chatKind}/${chatId}`;
    const chatName =
      firstNonEmpty(event.chat_name, event.name, nestedMsg?.chat_name) ??
      (chatKind === "group" && chatId !== "fs_chat"
        ? ((await this.enricher.resolveGroupName(chatId)) ?? undefined)
        : undefined);
    await this.opts.callbacks.onInbound({
      platform: "feishu",
      botId: this.botId,
      scopeKey,
      ...(chatName ? { chatLabel: chatName } : {}),
      frame: {
        header: {
          ...header,
          app_id: firstNonEmpty(header.app_id) ?? this.appId,
          event_type: eventType,
        },
        event,
      },
    });
  }

  private async dispatchCardAction(
    header: Record<string, unknown>,
    event: Record<string, unknown>,
  ): Promise<void> {
    const built = buildFeishuCardActionPayload({
      botId: this.botId,
      appId: this.appId,
      header,
      event,
    });
    const chatName =
      built.openChatId && built.chatKind === "group"
        ? await this.enricher.resolveGroupName(built.openChatId)
        : null;

    const frame = attachNormalizedButtonMeta("feishu", this.botId, built.frame, {
      scopeKey: built.scopeKey,
      ...(built.interactionId ? { interactionId: built.interactionId } : {}),
    });

    await this.opts.callbacks.onInbound({
      platform: "feishu",
      botId: this.botId,
      scopeKey: built.scopeKey,
      ...(chatName ? { chatLabel: chatName } : {}),
      ...(built.interactionId ? { interactionId: built.interactionId } : {}),
      frame,
    });
  }

  private async dispatchMessageEvent(
    header: Record<string, unknown>,
    event: Record<string, unknown>,
    message: Record<string, unknown>,
  ): Promise<void> {
    const chatType = typeof message.chat_type === "string" ? message.chat_type : "group";
    const chatKind: WorldChatKind = chatType === "p2p" ? "private" : "group";
    const chatId = firstNonEmpty(message.chat_id) ?? "fs_chat";
    const rootId = firstNonEmpty(message.root_id);
    const threadId = firstNonEmpty(message.thread_id);
    const topicId = chatKind === "group" ? (threadId ?? rootId) : undefined;
    const messageId = typeof message.message_id === "string" ? message.message_id : "";
    const parentId = firstNonEmpty(message.parent_id);
    const messageType = typeof message.message_type === "string" ? message.message_type : "text";
    const scopeKey = topicId
      ? `feishu/${this.botId}/${chatKind}/${chatId}/topic/${topicId}`
      : `feishu/${this.botId}/${chatKind}/${chatId}`;

    let chatName = firstNonEmpty(message.chat_name);
    if (chatName && chatKind === "group") {
      this.enricher.cacheGroupName(chatId, chatName);
    } else if (chatKind === "group") {
      chatName = (await this.enricher.resolveGroupName(chatId)) ?? undefined;
    }

    const sender = isRecord(event.sender) ? event.sender : null;
    const senderIdObj = sender && isRecord(sender.sender_id) ? sender.sender_id : null;
    const senderOpenId = firstNonEmpty(senderIdObj?.open_id);
    const needsSenderName =
      chatKind === "group" && sender !== null && !firstNonEmpty(sender.name) && Boolean(senderOpenId);
    const topicRootMsgId = topicId
      ? (rootId ?? (threadId?.startsWith("om_") ? threadId : undefined))
      : undefined;
    const inlineTopicTitle =
      topicId && !topicRootMsgId
        ? this.enricher.extractTopicTitleFromContent(message.content, messageType)
        : null;
    const groupChatId = chatKind === "group" ? chatId : undefined;

    const [attachments, memberName, quotedMessage, resolvedTopicLabel, mergeForwardText] = await Promise.all([
      resolveInboundFeishuAttachments(
        this.apiHost,
        this.opts.mediaStager,
        message,
        messageId,
        messageType,
        scopeKey,
      ),
      needsSenderName ? this.enricher.resolveMemberName(chatId, senderOpenId!) : Promise.resolve(null),
      parentId && parentId !== messageId
        ? this.enricher.resolveQuotedMessage(parentId, groupChatId)
        : Promise.resolve(null),
      topicRootMsgId ? this.enricher.resolveTopicTitle(topicRootMsgId) : Promise.resolve(null),
      messageType === "merge_forward" && messageId
        ? this.enricher.expandMergeForwardMessage(messageId, groupChatId)
        : Promise.resolve(null),
    ]);
    const topicLabel = resolvedTopicLabel ?? inlineTopicTitle;

    const enrichedMessage: Record<string, unknown> = {
      ...message,
      ...(chatName ? { chat_name: chatName } : {}),
      ...(quotedMessage ? { _world_quoted_message: quotedMessage } : {}),
      ...(topicLabel ? { _world_topic_label: topicLabel } : {}),
      ...(mergeForwardText ? { _world_merge_forward_text: mergeForwardText } : {}),
    };
    const enrichedEvent: Record<string, unknown> = {
      ...event,
      message: enrichedMessage,
      ...(memberName && sender ? { sender: { ...sender, name: memberName } } : {}),
    };

    await this.opts.callbacks.onInbound({
      platform: "feishu",
      botId: this.botId,
      scopeKey,
      ...(chatName ? { chatLabel: chatName } : {}),
      ...(quotedMessage ? { quotedMessage } : {}),
      frame: {
        header: {
          ...header,
          app_id: firstNonEmpty(header.app_id) ?? this.appId,
          event_type: "im.message.receive_v1",
        },
        event: enrichedEvent,
      },
      ...(attachments.length > 0 ? { attachments } : {}),
    });
  }

  async downloadAttachment(req: {
    scopeKey: string;
    mediaId?: string;
    url?: string;
    fileName?: string;
    kind: WorldHistoryAttachment["kind"];
    retain: boolean;
  }): Promise<WorldHistoryAttachment | null> {
    return downloadFeishuAttachment(this.apiHost, this.opts.mediaStager, req);
  }

  async sendMessage(req: WorldTransportOutboundRequest): Promise<WorldTransportOutboundResult> {
    return sendFeishuMessage(this.apiHost, req);
  }

  async fetchHistory(req: {
    scopeKey: string;
    chatId: string;
    chatKind: WorldChatKind;
    threadId?: string;
    limit: number;
    afterMessageId?: string;
  }): Promise<WorldTransportHistoryResult> {
    return fetchFeishuHistory(this.apiHost, req);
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
    return callFeishuAction(this.apiHost, req);
  }
  resolveAvatar(req: Parameters<NonNullable<WorldPlatformTransport["resolveAvatar"]>>[0]) { return resolveFeishuAvatar(this.apiHost, req); }
}
