/**
 * QQ Open Platform v2 Live Transport:
 * - AppAccessToken exchange & early refresh (`POST /app/getAppAccessToken`)
 * - Gateway lookup (`GET /gateway`) + WebSocket lifecycle delegated to `./qq-gateway.js`
 * - Markdown normalization & chunking delegated to `./qq-markdown.js`
 * - Outbound reply/proactive send (`POST /v2/groups/:id/messages`, `/v2/users/:id/messages`) + media upload (`/files`)
 * - Platform actions: `qq.group.info`, `qq.group.state`, `reaction.add`
 */

import fs from "node:fs/promises";
import path from "node:path";
import type {
  WorldChatKind,
  WorldHistoryAttachment,
  WorldTransportStatusInfo,
} from "../../shared/vocabulary.js";
import {
  discardResponseBody,
  RefreshableTokenCache,
  type AcquiredTokenSnapshot,
} from "../token-refresh-guard.js";
import {
  OFFICIAL_API_BASE_URLS,
  TRANSPORT_STATE_LABELS,
  collectCredentialSecrets,
  guessMimeType,
  isAbortError,
  isRecord,
  normalizeBaseUrl,
  redactSecrets,
  sanitizeErrorText,
  sanitizeFileName,
  type WorldAvatarPayload,
  type WorldPlatformTransport,
  type WorldTransportActionResult,
  type WorldTransportAvatarRequest,
  type WorldTransportHistoryResult,
  type WorldTransportOptions,
  type WorldTransportOutboundMessageRef,
  type WorldTransportOutboundRequest,
  type WorldTransportOutboundResult,
  type WorldTransportProbeResult,
  type WorldTransportWatermarkUpdate,
} from "../types.js";

type QQOutboundAttachment = NonNullable<WorldTransportOutboundRequest["attachments"]>[number];
import { normalizeQQNativeMarkdown, splitQQMessageChunks } from "./qq-markdown.js";
import { resolveQQAvatar } from "./qq-avatar.js";
import { QQGatewayClient, type QQGroupBotState } from "./qq-gateway.js";

export { normalizeQQNativeMarkdown, splitQQMessageChunks } from "./qq-markdown.js";

const CALL_TIMEOUT_MS = 15_000;
const DOWNLOAD_TIMEOUT_MS = 60_000;
const TOKEN_REFRESH_MARGIN_SEC = 60;
const GROUP_INFO_POSITIVE_TTL_MS = 30 * 60_000;
const GROUP_INFO_NEGATIVE_TTL_MS = 10 * 60_000;

interface QQSendResponseData {
  id?: string;
  msg_idx?: string;
  ext_info?: {
    ref_idx?: string;
    msg_idx?: string;
  };
  message?: string;
  code?: number;
  err_code?: number;
}

function extractQQSendIds(data: QQSendResponseData | null | undefined): {
  messageId?: string;
  msgIdx?: string;
} {
  if (!data) return {};
  const messageId =
    typeof data.id === "string" && data.id.trim() !== "" ? data.id.trim() : undefined;
  const extInfo = isRecord(data.ext_info) ? data.ext_info : undefined;
  const rawIdx =
    typeof data.msg_idx === "string"
      ? data.msg_idx
      : typeof extInfo?.msg_idx === "string"
        ? extInfo.msg_idx
        : typeof extInfo?.ref_idx === "string"
          ? extInfo.ref_idx
          : "";
  const msgIdx = rawIdx.trim() !== "" ? rawIdx.trim() : undefined;
  return {
    ...(messageId ? { messageId } : {}),
    ...(msgIdx ? { msgIdx } : {}),
  };
}

function isQQDisallowedUrlError(errMsg: string, errCode: number | undefined): boolean {
  return (
    errCode === 40054005 ||
    /不允许发送\s*url|禁止发送\s*url|url\s*not\s*allowed|不允许携带链接/i.test(errMsg)
  );
}

/**
 * Replaces raw `http(s)://domain/...` URLs with QQ-safe readable text (`domain` dots -> `[.]`)
 * so QQ Open Platform error 40054005 ("不允许发送 URL") does not silently drop replies.
 */
export function defangQQUrlsForSend(raw: string): string {
  const withoutProto = raw.replace(
    /https?:\/\/([a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+)(\/[^\s)\]>'"`]*|)/g,
    (_m, host: string, rest: string) => `${host.replace(/\./g, "[.]")}${rest}`,
  );
  return withoutProto.replace(
    /(?<![a-zA-Z0-9_[\].])([a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*\.(?:com|org|net|io|ai|dev|app|cn|me|gg|co|edu|gov|tv|cc|xyz|top|site|wiki|docs))(\/[^\s)\]>'"`]*|\b)/gi,
    (_m, host: string, rest: string) => `${host.replace(/\./g, "[.]")}${rest}`,
  );
}

function isNonMarkdownQQError(errMsg: string, errCode: number | undefined): boolean {
  return (
    /主动消息|主动在群聊内发言|proactive|频率|限流|rate\s*limit|too\s*many|msg_id|msg_seq|过期|expired/i.test(
      errMsg,
    ) ||
    errCode === 22009 ||
    errCode === 304023 ||
    errCode === 304024 ||
    errCode === 40054005
  );
}

/** Live WebSocket + REST transport for a QQ Open Platform v2 bot account. */
export class QQWorldTransport implements WorldPlatformTransport {
  readonly platform = "qq" as const;
  readonly botId: string;

  private readonly appId: string;
  private readonly appSecret: string;
  private readonly apiBaseUrl: string;
  private readonly configuredGatewayUrl?: string;
  private readonly secrets: string[];

  private readonly tokenCache = new RefreshableTokenCache();
  private resolvedGatewayUrl: string | null = null;

  private readonly replySeqByMsgId = new Map<string, number>();
  private readonly groupNameCache = new Map<string, { name: string | null; expiresAtMs: number }>();
  private readonly groupBotStateCache = new Map<string, QQGroupBotState & { expiresAtMs: number }>();
  private markdownRejectedByPlatform = false;

  private status: WorldTransportStatusInfo;
  private readonly gateway: QQGatewayClient;
  private lastOnlineAt: string;

  constructor(private readonly opts: WorldTransportOptions) {
    this.botId = opts.botId;
    this.appId = (opts.credentials.appId ?? opts.botId ?? "").trim();
    this.appSecret = (opts.credentials.appSecret ?? "").trim();
    this.apiBaseUrl = normalizeBaseUrl(opts.endpoints?.apiBaseUrl, OFFICIAL_API_BASE_URLS.qq);
    this.configuredGatewayUrl = opts.endpoints?.gatewayUrl?.trim() || undefined;
    this.secrets = collectCredentialSecrets(opts.credentials);
    this.lastOnlineAt =
      opts.initialWatermark?.cursorType === "qq_online_at" && opts.initialWatermark.cursorValue.trim()
        ? opts.initialWatermark.cursorValue.trim()
        : new Date().toISOString();

    this.status = {
      platform: "qq",
      botId: this.botId,
      mode: "live",
      state: "disconnected",
      stateLabel: TRANSPORT_STATE_LABELS.disconnected,
      reconnectAttempts: 0,
      apiBaseUrl: this.apiBaseUrl,
      ...(this.configuredGatewayUrl ? { gatewayUrl: this.configuredGatewayUrl } : {}),
    };

    const wrappedCallbacks = {
      ...opts.callbacks,
      onInbound: async (payload: Parameters<WorldTransportOptions["callbacks"]["onInbound"]>[0]) => {
        this.touchOnlineWatermark();
        await opts.callbacks.onInbound(payload);
      },
    };

    this.gateway = new QQGatewayClient({
      botId: this.botId,
      appId: this.appId,
      secrets: this.secrets,
      reconnectBaseMs: opts.endpoints?.reconnectBaseMs ?? 200,
      reconnectMaxMs: opts.endpoints?.reconnectMaxMs ?? 30_000,
      heartbeatOverrideMs: opts.endpoints?.heartbeatMs,
      callbacks: wrappedCallbacks,
      mediaStager: opts.mediaStager,
      getStatus: () => this.getStatus(),
      setStatus: (patch) => this.setStatus(patch),
      getAccessToken: (forceRefresh) => this.getAccessToken(forceRefresh),
      resolveGatewayUrl: () => this.resolveGatewayUrl(),
      clearGroupBotStateCache: (gid) => {
        this.groupBotStateCache.delete(gid);
      },
      fetchGroupName: (gid) => this.fetchGroupName(gid),
      fetchGroupBotState: (gid) => this.fetchGroupBotState(gid),
      downloadAttachment: (req) => this.downloadAttachment(req),
    });
  }

  getStatus(): WorldTransportStatusInfo {
    return { ...this.status };
  }

  private touchOnlineWatermark(): void {
    this.lastOnlineAt = new Date().toISOString();
    this.opts.onWatermarkUpdate?.({
      scopeKey: "*",
      cursorType: "qq_online_at",
      cursorValue: this.lastOnlineAt,
    });
  }

  getWatermarkSnapshot(): WorldTransportWatermarkUpdate {
    return {
      scopeKey: "*",
      cursorType: "qq_online_at",
      cursorValue: this.lastOnlineAt,
    };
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

  private async acquireAccessToken(forceRefresh = false): Promise<AcquiredTokenSnapshot> {
    if (!this.appId || !this.appSecret) {
      throw new Error("缺少 QQ 机器人的 App ID 或 App Secret");
    }
    return this.tokenCache.acquire(
      async () => {
        const res = await fetch(`${this.apiBaseUrl}/app/getAppAccessToken`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ appId: this.appId, clientSecret: this.appSecret }),
          signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
        });
        const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        const accessToken = typeof body?.access_token === "string" ? body.access_token : "";
        if (!res.ok || accessToken === "") {
          const msg = typeof body?.message === "string" ? body.message : `HTTP ${res.status}`;
          const err = new Error(`QQ 凭证校验失败：${redactSecrets(msg, this.secrets)}`);
          (err as { httpStatus?: number }).httpStatus = res.status;
          throw err;
        }
        const ttl = Number(body?.expires_in);
        const seconds = Number.isFinite(ttl) && ttl > 0 ? Math.min(ttl, 7200) : 7200;
        return {
          token: accessToken,
          expiresAtMs: Date.now() + Math.max(seconds - TOKEN_REFRESH_MARGIN_SEC, 1) * 1000,
        };
      },
      { forceRefresh },
    );
  }

  private async getAccessToken(forceRefresh = false): Promise<string> {
    return (await this.acquireAccessToken(forceRefresh)).token;
  }

  invalidateAuthCache(): void {
    this.tokenCache.invalidate();
  }

  private async apiRequest<T = Record<string, unknown>>(
    method: "GET" | "POST" | "PUT",
    pathStr: string,
    body?: Record<string, unknown>,
    retried = false,
    forceRefreshToken = false,
  ): Promise<{ ok: boolean; status: number; data: T | null; rawText?: string }> {
    const acquired = await this.acquireAccessToken(forceRefreshToken);
    const res = await fetch(`${this.apiBaseUrl}${pathStr}`, {
      method,
      headers: {
        authorization: `QQBot ${acquired.token}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
    const isMarkdownPayload = body?.msg_type === 2;
    if (!retried && (res.status === 401 || (res.status === 403 && !isMarkdownPayload))) {
      const action = this.tokenCache.decideRetry(
        acquired,
        res.status === 401 ? "expired" : "permission",
      );
      if (action !== "none") {
        discardResponseBody(res);
        return this.apiRequest<T>(method, pathStr, body, true, action === "refresh");
      }
    }
    const rawText = await res.text().catch(() => "");
    let data: T | null = null;
    if (rawText) {
      try {
        data = JSON.parse(rawText) as T;
      } catch {
        data = null;
      }
    }
    return { ok: res.ok, status: res.status, data, rawText };
  }

  private async resolveGatewayUrl(): Promise<string> {
    if (this.configuredGatewayUrl) return this.configuredGatewayUrl;
    if (this.resolvedGatewayUrl) return this.resolvedGatewayUrl;
    const gw = await this.apiRequest<{ url?: string }>("GET", "/gateway");
    if (!gw.ok || !gw.data?.url) {
      const err = new Error(`获取 QQ Gateway 地址失败 (HTTP ${gw.status})`);
      (err as { httpStatus?: number }).httpStatus = gw.status;
      throw err;
    }
    this.resolvedGatewayUrl = gw.data.url;
    this.setStatus({ gatewayUrl: gw.data.url });
    return gw.data.url;
  }

  async probe(): Promise<WorldTransportProbeResult> {
    if (!this.appId || !this.appSecret) {
      return {
        ok: false,
        stage: "credential.verify",
        detail: "缺少 QQ 机器人的 App ID 或 App Secret，请先在配置中补全。",
        fixHint: "前往 QQ 开放平台复制完整的 App ID 和 App Secret 后重试。",
      };
    }

    try {
      await this.getAccessToken(true);
    } catch (err) {
      const httpStatus = (err as { httpStatus?: number }).httpStatus;
      return {
        ok: false,
        stage: "credential.verify",
        detail: sanitizeErrorText(err, this.secrets),
        fixHint: "请检查 QQ App ID 与 App Secret 是否匹配，以及机器人是否在 QQ 开放平台处于启用状态。",
        ...(httpStatus !== undefined ? { httpStatus } : {}),
      };
    }

    try {
      const gwUrl = this.configuredGatewayUrl ?? (await this.resolveGatewayUrl());
      return {
        ok: true,
        stage: "connection.start",
        identityLabel: `QQ Bot (${this.appId})`,
        detail: `QQ 开放平台凭证有效，已获取网关地址（${redactSecrets(gwUrl, this.secrets)}）。`,
        httpStatus: 200,
      };
    } catch (err) {
      const httpStatus = (err as { httpStatus?: number }).httpStatus;
      return {
        ok: false,
        stage: "connection.start",
        detail: `QQ 凭证已通过，但获取网关连接地址失败：${sanitizeErrorText(err, this.secrets)}`,
        fixHint: "请检查本机网络或代理设置是否可访问 QQ 开放平台网关。",
        ...(httpStatus !== undefined ? { httpStatus } : {}),
      };
    }
  }

  async start(): Promise<void> {
    this.touchOnlineWatermark();
    await this.gateway.start();
  }

  async stop(): Promise<void> {
    this.touchOnlineWatermark();
    await this.gateway.stop();
  }

  /**
   * Resolves a human-readable QQ group name via `GET /v2/groups/{group_openid}/info`
   * with positive (30m) and negative (10m) TTL caching. Never throws.
   */
  async fetchGroupName(groupOpenid: string): Promise<string | null> {
    const key = groupOpenid.trim();
    if (!key) return null;
    const now = Date.now();
    const cached = this.groupNameCache.get(key);
    if (cached && now < cached.expiresAtMs) return cached.name;

    try {
      const res = await this.apiRequest<{ group_name?: string; name?: string }>(
        "GET",
        `/v2/groups/${encodeURIComponent(key)}/info`,
      );
      const rawName =
        res.ok && res.data
          ? typeof res.data.group_name === "string"
            ? res.data.group_name.trim()
            : typeof res.data.name === "string"
              ? res.data.name.trim()
              : ""
          : "";
      const name = rawName !== "" ? rawName : null;
      this.groupNameCache.set(key, {
        name,
        expiresAtMs: now + (name ? GROUP_INFO_POSITIVE_TTL_MS : GROUP_INFO_NEGATIVE_TTL_MS),
      });
      if (this.groupNameCache.size > 500) {
        const oldest = this.groupNameCache.keys().next().value;
        if (oldest !== undefined) this.groupNameCache.delete(oldest);
      }
      return name;
    } catch {
      this.groupNameCache.set(key, { name: null, expiresAtMs: now + GROUP_INFO_NEGATIVE_TTL_MS });
      return null;
    }
  }

  private parseQQGroupBotState(d: Record<string, unknown>): QQGroupBotState {
    const scopeKeys = ["recv_msg_setting", "receive_mode", "recv_scope", "receive_scope"] as const;
    const receiveScope = scopeKeys.map((k) => d[k]).find((v): v is string => typeof v === "string");

    const observeAll =
      receiveScope === "all" ||
      receiveScope === "mention_and_context" ||
      d.receive_all === true ||
      d.all_messages === true
        ? true
        : receiveScope === "only_mention" || receiveScope === "mention"
          ? false
          : undefined;

    const proactiveTrueKeys = [
      "allow_proactive_msg",
      "push_enabled",
      "proactive_msg",
      "proactive_enabled",
      "active_msg_enabled",
    ] as const;
    const proactiveFalseKeys = ["allow_proactive_msg", "push_enabled", "proactive_msg"] as const;
    let proactiveSend: boolean | undefined;
    if (proactiveTrueKeys.some((k) => d[k] === true) || d.allow_proactive_msg === 1) {
      proactiveSend = true;
    } else if (proactiveFalseKeys.some((k) => d[k] === false) || d.allow_proactive_msg === 0) {
      proactiveSend = false;
    }

    const rawAdmin = isRecord(d.admin_permissions) ? d.admin_permissions : null;
    const adminEntries = rawAdmin
      ? (Object.entries(rawAdmin).filter(([, v]) => typeof v === "boolean") as Array<[string, boolean]>)
      : [];
    const state: QQGroupBotState = {};
    if (observeAll !== undefined) state.observeAll = observeAll;
    if (proactiveSend !== undefined) state.proactiveSend = proactiveSend;
    if (receiveScope) state.receiveScope = receiveScope;
    if (adminEntries.length > 0) state.adminPermissions = Object.fromEntries(adminEntries);
    return state;
  }

  /**
   * Queries `GET /v2/groups/{group_openid}/bot_state` with a 10-minute TTL cache
   * to discover real QQ platform permissions (full-message receive scope & proactive push).
   */
  async fetchGroupBotState(groupOpenid: string): Promise<QQGroupBotState | null> {
    const key = groupOpenid.trim();
    if (!key) return null;
    const now = Date.now();
    const cached = this.groupBotStateCache.get(key);
    if (cached && now < cached.expiresAtMs) {
      const { expiresAtMs: _exp, ...rest } = cached;
      return rest;
    }

    try {
      const res = await this.apiRequest<Record<string, unknown>>(
        "GET",
        `/v2/groups/${encodeURIComponent(key)}/bot_state`,
      );
      if (!res.ok || !res.data) {
        this.groupBotStateCache.set(key, { expiresAtMs: now + GROUP_INFO_NEGATIVE_TTL_MS });
        return null;
      }
      const state = this.parseQQGroupBotState(res.data);
      this.groupBotStateCache.set(key, { ...state, expiresAtMs: now + GROUP_INFO_NEGATIVE_TTL_MS });
      if (this.groupBotStateCache.size > 500) {
        const oldest = this.groupBotStateCache.keys().next().value;
        if (oldest !== undefined) this.groupBotStateCache.delete(oldest);
      }
      return state;
    } catch {
      this.groupBotStateCache.set(key, { expiresAtMs: now + GROUP_INFO_NEGATIVE_TTL_MS });
      return null;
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
    const res = await fetch(req.url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
    if (!res.ok) return null;
    const data = Buffer.from(await res.arrayBuffer());
    const mimeType =
      res.headers.get("content-type")?.split(";")[0]?.trim() ||
      guessMimeType(req.fileName, req.kind);
    const fileName = sanitizeFileName(
      req.fileName,
      req.kind === "image" ? "qq_image.png" : "qq_file.bin",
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

  private nextReplySeq(replyToMessageId: string): number {
    const next = (this.replySeqByMsgId.get(replyToMessageId) ?? 0) + 1;
    this.replySeqByMsgId.set(replyToMessageId, next);
    if (this.replySeqByMsgId.size > 2000) {
      const oldest = this.replySeqByMsgId.keys().next().value;
      if (oldest !== undefined) this.replySeqByMsgId.delete(oldest);
    }
    return next;
  }

  private replyFields(req: WorldTransportOutboundRequest): Record<string, unknown> {
    if (req.mode !== "reply" || !req.replyToMessageId) return {};
    return {
      msg_id: req.replyToMessageId,
      msg_seq: this.nextReplySeq(req.replyToMessageId),
    };
  }

  private async uploadAndSendAttachment(
    scenePrefix: string,
    req: WorldTransportOutboundRequest,
    att: QQOutboundAttachment,
  ): Promise<
    | { ok: true; messageId?: string; msgIdx?: string; attachment: WorldHistoryAttachment }
    | { ok: false; errorCode: string; errorMessage: string }
  > {
    const bytes = await fs.readFile(att.filePath);
    const fileName = sanitizeFileName(att.fileName ?? path.basename(att.filePath), "upload.bin");
    const fileType = att.kind === "image" ? 1 : att.kind === "voice" ? 3 : 4;
    const uploadRes = await this.apiRequest<{ file_info?: string; message?: string }>(
      "POST",
      `${scenePrefix}/files`,
      {
        file_type: fileType,
        file_name: fileName,
        file_data: bytes.toString("base64"),
        srv_send_msg: false,
      },
    );
    if (!uploadRes.ok || !uploadRes.data?.file_info) {
      return {
        ok: false,
        errorCode: `qq_upload_${uploadRes.status}`,
        errorMessage: redactSecrets(
          uploadRes.data?.message ?? `QQ 附件上传失败 (HTTP ${uploadRes.status})`,
          this.secrets,
        ),
      };
    }

    const mediaSend = await this.apiRequest<QQSendResponseData>(
      "POST",
      `${scenePrefix}/messages`,
      {
        msg_type: 7,
        media: { file_info: uploadRes.data.file_info },
        ...this.replyFields(req),
      },
    );
    if (!mediaSend.ok) {
      return {
        ok: false,
        errorCode: `qq_send_${mediaSend.status}`,
        errorMessage: redactSecrets(
          mediaSend.data?.message ?? `QQ 附件发送失败 (HTTP ${mediaSend.status})`,
          this.secrets,
        ),
      };
    }

    const { messageId, msgIdx } = extractQQSendIds(mediaSend.data);
    return {
      ok: true,
      ...(messageId ? { messageId } : {}),
      ...(msgIdx ? { msgIdx } : {}),
      attachment: {
        kind: att.kind,
        label: fileName,
        fileName,
        mimeType: att.mimeType ?? guessMimeType(fileName, att.kind),
        sizeBytes: bytes.length,
        mediaId: uploadRes.data.file_info,
      },
    };
  }

  private async sendSingleTextChunk(
    scenePrefix: string,
    req: WorldTransportOutboundRequest,
    chunkText: string,
  ): Promise<
    | { ok: true; messageId?: string; msgIdx?: string }
    | { ok: false; errorCode: string; errorMessage: string }
  > {
    const useMarkdown = req.markdown === true && !this.markdownRejectedByPlatform;
    const buildPayload = (asMarkdown: boolean): Record<string, unknown> => ({
      content: asMarkdown ? "" : chunkText,
      msg_type: asMarkdown ? 2 : 0,
      ...(asMarkdown ? { markdown: { content: chunkText } } : {}),
      ...this.replyFields(req),
    });

    let res = await this.apiRequest<QQSendResponseData>(
      "POST",
      `${scenePrefix}/messages`,
      buildPayload(useMarkdown),
    );

    // Only fall back to msg_type:0 plain text when the 4xx error is not an unrelated
    // group/business error (proactive disabled, rate limit, or expired msg_id).
    const canRetryPlain = useMarkdown && !res.ok && res.status >= 400 && res.status < 500;
    if (canRetryPlain) {
      const errMsg = String(res.data?.message ?? "");
      const errCode = res.data?.code ?? res.data?.err_code;
      if (!isNonMarkdownQQError(errMsg, errCode)) {
        const plainRetry = await this.apiRequest<QQSendResponseData>(
          "POST",
          `${scenePrefix}/messages`,
          buildPayload(false),
        );
        const isExplicitMdErr = /markdown|msg_type|富文本|模板消息/i.test(errMsg);
        if (plainRetry.ok || isExplicitMdErr) {
          this.markdownRejectedByPlatform = true;
          res = plainRetry;
        }
      }
    }

    if (!res.ok) {
      const errMsg = String(res.data?.message ?? "");
      const errCode = res.data?.code ?? res.data?.err_code;
      const defanged = isQQDisallowedUrlError(errMsg, errCode) ? defangQQUrlsForSend(chunkText) : chunkText;
      if (defanged !== chunkText) {
        res = await this.apiRequest<QQSendResponseData>(
          "POST",
          `${scenePrefix}/messages`,
          {
            content: defanged,
            msg_type: 0,
            ...this.replyFields(req),
          },
        );
      }
    }

    if (!res.ok) {
      return {
        ok: false,
        errorCode: `qq_send_${res.status}`,
        errorMessage: redactSecrets(
          res.data?.message ?? `QQ 消息发送失败 (HTTP ${res.status})`,
          this.secrets,
        ),
      };
    }

    const { messageId, msgIdx } = extractQQSendIds(res.data);
    return {
      ok: true,
      ...(messageId ? { messageId } : {}),
      ...(msgIdx ? { msgIdx } : {}),
    };
  }

  async sendMessage(req: WorldTransportOutboundRequest): Promise<WorldTransportOutboundResult> {
    const scenePrefix =
      req.chatKind === "group"
        ? `/v2/groups/${encodeURIComponent(req.chatId)}`
        : `/v2/users/${encodeURIComponent(req.chatId)}`;
    const sentAttachments: WorldHistoryAttachment[] = [];
    const platformMessageIds: WorldTransportOutboundMessageRef[] = [];
    let lastMessageId: string | undefined;
    let lastMsgIdx: string | undefined;

    try {
      for (const att of req.attachments ?? []) {
        const res = await this.uploadAndSendAttachment(scenePrefix, req, att);
        if (!res.ok) return res;
        if (res.messageId) lastMessageId = res.messageId;
        if (res.msgIdx) lastMsgIdx = res.msgIdx;
        const refId = res.messageId ?? res.msgIdx;
        if (refId) {
          platformMessageIds.push({
            messageId: refId,
            ...(res.msgIdx ? { msgIdx: res.msgIdx } : {}),
            ...(res.attachment.fileName ? { fileName: res.attachment.fileName } : {}),
            kind: att.kind,
          });
        }
        sentAttachments.push(res.attachment);
      }

      if (req.text.trim() !== "") {
        const wantMarkdown = req.markdown === true && !this.markdownRejectedByPlatform;
        const preparedText = wantMarkdown ? normalizeQQNativeMarkdown(req.text) : req.text;
        for (const chunkText of splitQQMessageChunks(preparedText)) {
          const res = await this.sendSingleTextChunk(scenePrefix, req, chunkText);
          if (!res.ok) return res;
          if (res.messageId) lastMessageId = res.messageId;
          if (res.msgIdx) lastMsgIdx = res.msgIdx;
          const refId = res.messageId ?? res.msgIdx;
          if (refId) {
            platformMessageIds.push({
              messageId: refId,
              ...(res.msgIdx ? { msgIdx: res.msgIdx } : {}),
              kind: "text",
            });
          }
        }
      }

      return {
        ok: true,
        ...(lastMessageId ? { remoteMessageId: lastMessageId } : {}),
        ...(lastMsgIdx ? { msgIdx: lastMsgIdx } : {}),
        ...(platformMessageIds.length > 0 ? { platformMessageIds } : {}),
        ...(sentAttachments.length > 0 ? { attachments: sentAttachments } : {}),
      };
    } catch (err) {
      return {
        ok: false,
        errorCode: isAbortError(err) ? "transport_timeout" : "transport_error",
        errorMessage: sanitizeErrorText(err, this.secrets),
        uncertain: isAbortError(err),
      };
    }
  }

  async fetchHistory(_req: {
    scopeKey: string;
    chatId: string;
    chatKind: WorldChatKind;
    threadId?: string;
    limit: number;
  }): Promise<WorldTransportHistoryResult> {
    return {
      ok: true,
      supported: false,
      source: "none",
      messages: [],
      notice: "QQ 开放平台暂不支持通过机器人接口拉取远端历史消息，请开启本机聊天记录。",
    };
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
    try {
      if (req.action === "qq.group.info") {
        const res = await this.apiRequest<Record<string, unknown>>(
          "GET",
          `/v2/groups/${encodeURIComponent(req.chatId)}/info`,
        );
        if (!res.ok) {
          return {
            ok: false,
            action: req.action,
            errorCode: `qq_group_info_${res.status}`,
            errorMessage: redactSecrets(
              `查询 QQ 群信息失败 (HTTP ${res.status})；若返回 11253 表示该机器人暂未开通群信息查询白名单，可在面板直接设置备注名。`,
              this.secrets,
            ),
          };
        }
        return { ok: true, action: req.action, result: res.data ?? { group_openid: req.chatId } };
      }

      if (req.action === "qq.group.state") {
        const res = await this.apiRequest<Record<string, unknown>>(
          "GET",
          `/v2/groups/${encodeURIComponent(req.chatId)}/bot_state`,
        );
        if (!res.ok) {
          return {
            ok: false,
            action: req.action,
            errorCode: `qq_action_${res.status}`,
            errorMessage: redactSecrets(`查询 QQ 群状态失败 (HTTP ${res.status})`, this.secrets),
          };
        }
        return { ok: true, action: req.action, result: res.data ?? { group_openid: req.chatId } };
      }

      if (req.action === "reaction.add") {
        const msgId = String(req.args?.messageId ?? req.eventId ?? "").trim();
        const emoji = String(req.args?.emoji ?? req.args?.emojiType ?? "1").trim();
        if (!msgId) {
          return {
            ok: false,
            action: req.action,
            errorCode: "missing_message_id",
            errorMessage: "缺少目标消息 ID，无法添加 QQ 表情回应。",
          };
        }
        const prefix =
          req.chatKind === "group"
            ? `/v2/groups/${encodeURIComponent(req.chatId)}`
            : `/v2/users/${encodeURIComponent(req.chatId)}`;
        const res = await this.apiRequest<Record<string, unknown>>(
          "PUT",
          `${prefix}/messages/${encodeURIComponent(msgId)}/reactions/1/${encodeURIComponent(emoji)}`,
        );
        if (!res.ok) {
          return {
            ok: false,
            action: req.action,
            errorCode: `qq_reaction_${res.status}`,
            errorMessage: redactSecrets(`QQ 表情回应失败 (HTTP ${res.status})`, this.secrets),
          };
        }
        return { ok: true, action: req.action, result: { messageId: msgId, emoji, ...(res.data ?? {}) } };
      }

      return {
        ok: false,
        action: req.action,
        errorCode: "unsupported_action",
        errorMessage: `QQ 平台暂不支持动作 ${req.action}`,
      };
    } catch (err) {
      return {
        ok: false,
        action: req.action,
        errorCode: "transport_error",
        errorMessage: sanitizeErrorText(err, this.secrets),
      };
    }
  }

  resolveAvatar(req: WorldTransportAvatarRequest): Promise<WorldAvatarPayload | null> {
    return resolveQQAvatar({ appId: this.appId, botId: this.botId, fetchBotAvatarUrl: async () => (await this.apiRequest<{ avatar?: string }>("GET", "/users/@me")).data?.avatar ?? null }, req);
  }
}
