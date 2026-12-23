/**
 * QQ Open Platform v2 WebSocket Gateway client:
 * Hello / Identify / Resume / Heartbeat ACK / half-open drop detection,
 * exponential backoff reconnect, and inbound dispatch normalization.
 */

import type {
  WorldHistoryAttachment,
  WorldTransportStatusInfo,
} from "../../shared/vocabulary.js";
import {
  computeReconnectDelayMs,
  isRecord,
  redactSecrets,
  sanitizeErrorText,
  type WorldTransportCallbacks,
  type WorldTransportMediaStager,
} from "../types.js";

const QQ_INTENT_GROUP_AND_C2C = 1 << 25;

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

const INBOUND_DISPATCH_TYPES = new Set([
  "GROUP_AT_MESSAGE_CREATE",
  "GROUP_MESSAGE_CREATE",
  "C2C_MESSAGE_CREATE",
]);

const NON_MESSAGE_DISPATCH_TYPES = new Set([
  "GROUP_ADD_ROBOT",
  "GROUP_DEL_ROBOT",
  "GROUP_MSG_REJECT",
  "GROUP_MSG_RECEIVE",
  "GROUP_MEMBER_ADD",
  "GROUP_MEMBER_REMOVE",
  "GROUP_MSG_RECALL",
]);

function closeCodeInvalidatesSession(code: number): boolean {
  return code === 4006 || code === 4007 || (code >= 4900 && code <= 4913);
}

export interface QQGroupBotState {
  observeAll?: boolean;
  proactiveSend?: boolean;
  receiveScope?: string;
  adminPermissions?: Record<string, boolean>;
}

export interface QQGatewayHost {
  readonly botId: string;
  readonly appId: string;
  readonly secrets: readonly string[];
  readonly reconnectBaseMs: number;
  readonly reconnectMaxMs: number;
  readonly heartbeatOverrideMs?: number;
  readonly callbacks: WorldTransportCallbacks;
  readonly mediaStager?: WorldTransportMediaStager;
  getStatus(): WorldTransportStatusInfo;
  setStatus(patch: Partial<WorldTransportStatusInfo>): void;
  getAccessToken(forceRefresh?: boolean): Promise<string>;
  resolveGatewayUrl(): Promise<string>;
  clearGroupBotStateCache(groupOpenid: string): void;
  fetchGroupName(groupOpenid: string): Promise<string | null>;
  fetchGroupBotState(groupOpenid: string): Promise<QQGroupBotState | null>;
  downloadAttachment(req: {
    scopeKey: string;
    mediaId?: string;
    url?: string;
    fileName?: string;
    kind: WorldHistoryAttachment["kind"];
    retain: boolean;
  }): Promise<WorldHistoryAttachment | null>;
}

function decodeWsPayload(rawData: unknown): Record<string, unknown> | null {
  const text =
    typeof rawData === "string"
      ? rawData
      : rawData instanceof ArrayBuffer
        ? Buffer.from(rawData).toString("utf8")
        : Buffer.isBuffer(rawData)
          ? rawData.toString("utf8")
          : String(rawData);
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Manages the persistent QQ Open Platform WebSocket connection & dispatch loop. */
export class QQGatewayClient {
  private ws: WebSocket | null = null;
  private stopped = true;
  private sessionId: string | null = null;
  private seq: number | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private awaitingHeartbeatAck = false;

  constructor(private readonly host: QQGatewayHost) {}

  async start(): Promise<void> {
    if (!this.stopped) return;
    this.stopped = false;
    this.host.setStatus({ state: "connecting", lastError: undefined });
    await this.connectSocket();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.clearTimers();
    const socket = this.ws;
    this.ws = null;
    if (socket) {
      try {
        socket.close(1000, "transport_stop");
      } catch {
        // ignore close errors
      }
    }
    this.host.setStatus({ state: "disconnected" });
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
    this.awaitingHeartbeatAck = false;

    let token: string;
    let wsUrl: string;
    try {
      token = await this.host.getAccessToken();
      wsUrl = await this.host.resolveGatewayUrl();
    } catch (err) {
      this.handleDisconnect(1006, sanitizeErrorText(err, this.host.secrets));
      return;
    }
    if (this.stopped) return;

    const socket = new WebSocket(wsUrl);
    this.ws = socket;

    socket.addEventListener("message", (evt) => {
      if (this.ws !== socket || this.stopped) return;
      void this.handleGatewayMessage(socket, token, evt.data);
    });

    socket.addEventListener("error", () => {
      if (this.ws !== socket || this.stopped) return;
      this.host.callbacks.log?.(`[world-transport:qq:${this.host.botId}] websocket error`);
    });

    socket.addEventListener("close", (evt) => {
      if (this.ws !== socket) return;
      this.ws = null;
      if (this.stopped) return;
      const code = typeof evt.code === "number" ? evt.code : 1006;
      if (closeCodeInvalidatesSession(code)) {
        this.sessionId = null;
        this.seq = null;
      }
      this.handleDisconnect(code, `QQ 网关连接断开 (code=${code})`);
    });
  }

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
      `[world-transport:qq:${this.host.botId}] disconnected (code=${code}), reconnecting in ${delayMs}ms (attempt=${attempts})`,
    );
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectSocket();
    }, delayMs);
  }

  private startHeartbeat(socket: WebSocket, intervalMs: number): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    const effectiveMs = Math.max(50, this.host.heartbeatOverrideMs ?? intervalMs);
    this.awaitingHeartbeatAck = false;
    this.heartbeatTimer = setInterval(() => {
      if (this.ws !== socket || this.stopped) return;
      if (this.awaitingHeartbeatAck) {
        this.host.callbacks.log?.(
          `[world-transport:qq:${this.host.botId}] heartbeat ACK missed, triggering reconnect`,
        );
        try {
          socket.close(4009, "heartbeat_timeout");
        } catch {
          // ignore
        }
        if (this.ws === socket) {
          this.ws = null;
          this.handleDisconnect(4009, "QQ 网关核心心跳超时，正在自动重连");
        }
        return;
      }
      this.awaitingHeartbeatAck = true;
      try {
        socket.send(JSON.stringify({ op: OP.HEARTBEAT, d: this.seq }));
      } catch {
        // close event will handle reconnect
      }
    }, effectiveMs);
  }

  private async handleGatewayMessage(
    socket: WebSocket,
    token: string,
    rawData: unknown,
  ): Promise<void> {
    const payload = decodeWsPayload(rawData);
    if (!payload) return;

    const op = typeof payload.op === "number" ? payload.op : -1;
    if (typeof payload.s === "number") {
      this.seq = payload.s;
    }

    if (op === OP.HELLO) {
      const d = isRecord(payload.d) ? payload.d : {};
      const hbMs =
        typeof d.heartbeat_interval === "number" && d.heartbeat_interval > 0
          ? d.heartbeat_interval
          : 30_000;
      this.startHeartbeat(socket, hbMs);
      const authFrame =
        this.sessionId && this.seq !== null
          ? {
              op: OP.RESUME,
              d: { token: `QQBot ${token}`, session_id: this.sessionId, seq: this.seq },
            }
          : {
              op: OP.IDENTIFY,
              d: { token: `QQBot ${token}`, intents: QQ_INTENT_GROUP_AND_C2C, shard: [0, 1] },
            };
      socket.send(JSON.stringify(authFrame));
      return;
    }

    if (op === OP.HEARTBEAT_ACK) {
      this.awaitingHeartbeatAck = false;
      return;
    }

    if (op === OP.RECONNECT) {
      try {
        socket.close(4009, "server_reconnect");
      } catch {
        // ignore
      }
      return;
    }

    if (op === OP.INVALID_SESSION) {
      this.sessionId = null;
      this.seq = null;
      try {
        socket.close(4006, "invalid_session");
      } catch {
        // ignore
      }
      return;
    }

    if (op === OP.DISPATCH) {
      await this.handleDispatchEvent(payload);
    }
  }

  private async handleDispatchEvent(payload: Record<string, unknown>): Promise<void> {
    const t = typeof payload.t === "string" ? payload.t : "";
    const d = isRecord(payload.d) ? payload.d : {};

    if (t === "READY") {
      if (typeof d.session_id === "string") this.sessionId = d.session_id;
      const user = isRecord(d.user) ? d.user : {};
      const username =
        typeof user.username === "string" && user.username.trim()
          ? user.username.trim()
          : undefined;
      this.host.setStatus({
        state: "connected",
        reconnectAttempts: 0,
        lastConnectedAt: new Date().toISOString(),
        lastError: undefined,
        identityLabel: username
          ? `${username} (${this.host.appId})`
          : `QQ Bot (${this.host.appId})`,
      });
      return;
    }

    if (t === "RESUMED") {
      this.host.setStatus({
        state: "connected",
        reconnectAttempts: 0,
        lastConnectedAt: new Date().toISOString(),
        lastError: undefined,
      });
      return;
    }

    if (t === "GROUP_BOT_RECV_SCOPE_CHANGE" || t === "GROUP_BOT_PROACTIVE_MSG_CHANGE") {
      const gid = typeof d.group_openid === "string" ? d.group_openid.trim() : "";
      if (gid) this.host.clearGroupBotStateCache(gid);
      return;
    }

    if (INBOUND_DISPATCH_TYPES.has(t)) {
      await this.handleInboundMessageEvent(t, d, payload.s);
      return;
    }

    if (NON_MESSAGE_DISPATCH_TYPES.has(t) || typeof payload.notice_type === "string") {
      await this.handleNonMessageEvent(t, payload, d);
    }
  }

  private async handleNonMessageEvent(
    t: string,
    payload: Record<string, unknown>,
    d: Record<string, unknown>,
  ): Promise<void> {
    const chatId = String(d.group_openid ?? d.group_id ?? payload.group_id ?? "qq_group");
    const scopeKey = `qq/${this.host.botId}/group/${chatId}`;
    const groupName =
      typeof d.group_name === "string" && d.group_name.trim() !== ""
        ? d.group_name.trim()
        : undefined;
    await this.host.callbacks.onInbound({
      platform: "qq",
      botId: this.host.botId,
      scopeKey,
      ...(groupName ? { chatLabel: groupName } : {}),
      frame: t
        ? { t, d, ...(payload.s !== undefined ? { s: payload.s } : {}) }
        : payload,
    });
  }

  private async downloadInboundAttachments(
    rawAtts: readonly unknown[],
    scopeKey: string,
  ): Promise<WorldHistoryAttachment[]> {
    const downloaded: WorldHistoryAttachment[] = [];
    const retain = this.host.mediaStager?.shouldRetainScopeMedia(scopeKey) ?? true;
    for (const item of rawAtts) {
      if (!isRecord(item)) continue;
      const rawUrl = typeof item.url === "string" ? item.url.trim() : "";
      if (!rawUrl) continue;
      const url =
        rawUrl.startsWith("http://") || rawUrl.startsWith("https://")
          ? rawUrl
          : `https://${rawUrl}`;
      const contentType = typeof item.content_type === "string" ? item.content_type : "";
      const kind: WorldHistoryAttachment["kind"] = contentType.startsWith("image/")
        ? "image"
        : contentType === "voice" || contentType.startsWith("audio/")
          ? "voice"
          : "file";
      const staged = await this.host
        .downloadAttachment({
          scopeKey,
          url,
          fileName: typeof item.filename === "string" ? item.filename : undefined,
          kind,
          retain,
        })
        .catch(() => null);
      if (staged) downloaded.push(staged);
    }
    return downloaded;
  }

  private async handleInboundMessageEvent(
    t: string,
    d: Record<string, unknown>,
    seq: unknown,
  ): Promise<void> {
    const isPrivate = t === "C2C_MESSAGE_CREATE";
    const author = isRecord(d.author) ? d.author : {};
    const chatId = isPrivate
      ? String(author.user_openid ?? author.id ?? "qq_user")
      : String(d.group_openid ?? d.group_id ?? "qq_group");
    const scopeKey = `qq/${this.host.botId}/${isPrivate ? "private" : "group"}/${chatId}`;

    const rawAtts = Array.isArray(d.attachments) ? d.attachments : [];
    const downloaded = await this.downloadInboundAttachments(rawAtts, scopeKey);

    const existingGroupName =
      !isPrivate && typeof d.group_name === "string" && d.group_name.trim() !== ""
        ? d.group_name.trim()
        : undefined;
    const resolvedGroupName =
      existingGroupName ??
      (!isPrivate ? ((await this.host.fetchGroupName(chatId)) ?? undefined) : undefined);
    const enrichedD =
      resolvedGroupName && !existingGroupName ? { ...d, group_name: resolvedGroupName } : d;
    const botState = !isPrivate ? await this.host.fetchGroupBotState(chatId) : null;
    const platformPermissions = !isPrivate
      ? {
          ...(t === "GROUP_MESSAGE_CREATE" || botState?.observeAll
            ? { observeAll: true }
            : botState?.observeAll === false
              ? { observeAll: false }
              : {}),
          ...(botState?.proactiveSend !== undefined
            ? { proactiveSend: botState.proactiveSend }
            : {}),
          ...(botState?.receiveScope ? { receiveScope: botState.receiveScope } : {}),
          ...(botState?.adminPermissions ? { adminPermissions: botState.adminPermissions } : {}),
        }
      : undefined;

    await this.host.callbacks.onInbound({
      platform: "qq",
      botId: this.host.botId,
      scopeKey,
      ...(resolvedGroupName ? { chatLabel: resolvedGroupName } : {}),
      ...(platformPermissions && Object.keys(platformPermissions).length > 0
        ? { platformPermissions }
        : {}),
      frame: { t, d: enrichedD, ...(seq !== undefined ? { s: seq } : {}) },
      ...(downloaded.length > 0 ? { attachments: downloaded } : {}),
    });
  }
}
