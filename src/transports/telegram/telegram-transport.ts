/**
 * Telegram Bot API Live Transport Orchestrator:
 * - Credential probe (`GET /bot<token>/getMe`) with strict token redaction
 * - Delegates `getUpdates` long-polling & media-group debouncing to `./telegram-polling.ts`
 * - Delegates outbound messages, uploads & REST actions to `./telegram-actions.ts`
 */
import type {
  WorldChatKind,
  WorldHistoryAttachment,
  WorldTransportStatusInfo,
} from "../../shared/vocabulary.js";
import { fetchSafeAvatarImage } from "../avatar-cache.js";
import {
  OFFICIAL_API_BASE_URLS,
  TRANSPORT_STATE_LABELS,
  collectCredentialSecrets,
  guessMimeType,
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
  callTelegramAction,
  sendTelegramMessage,
  sendTelegramTyping,
  type TelegramActionsHost,
  type TelegramEnvelope,
} from "./telegram-actions.js";
import { splitTelegramMessage } from "./telegram-html.js";
import { TelegramPollingController } from "./telegram-polling.js";

export { splitTelegramMessage };

const CALL_TIMEOUT_MS = 15_000;
const TRANSFER_TIMEOUT_MS = 60_000;
const DEFAULT_MEDIA_GROUP_DEBOUNCE_MS = 800;

export class TelegramWorldTransport implements WorldPlatformTransport {
  readonly platform = "telegram" as const;
  readonly botId: string;

  private readonly botToken: string;
  private readonly apiBaseUrl: string;
  private readonly secrets: string[];
  private readonly pollIntervalMs: number;
  private readonly isOfficialApi: boolean;
  private readonly explicitPollInterval: boolean;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly mediaGroupDebounceMs: number;

  private selfId: string | null = null;
  private selfUsername: string | null = null;
  private readonly topicNameCache = new Map<string, string>();
  private readonly polling: TelegramPollingController;
  private readonly actionsHost: TelegramActionsHost;

  private stopped = true;
  private status: WorldTransportStatusInfo;

  constructor(private readonly opts: WorldTransportOptions) {
    this.botId = opts.botId;
    this.botToken = (opts.credentials.botToken ?? opts.credentials.token ?? "").trim();
    this.apiBaseUrl = normalizeBaseUrl(opts.endpoints?.apiBaseUrl, OFFICIAL_API_BASE_URLS.telegram);
    this.isOfficialApi = this.apiBaseUrl === OFFICIAL_API_BASE_URLS.telegram;
    this.explicitPollInterval = typeof opts.endpoints?.pollIntervalMs === "number";
    this.secrets = collectCredentialSecrets(opts.credentials);
    this.pollIntervalMs = Math.max(20, opts.endpoints?.pollIntervalMs ?? 150);
    this.reconnectBaseMs = opts.endpoints?.reconnectBaseMs ?? 200;
    this.reconnectMaxMs = opts.endpoints?.reconnectMaxMs ?? 30_000;
    const rawDebounce = (opts.endpoints as { mediaGroupDebounceMs?: unknown } | undefined)
      ?.mediaGroupDebounceMs;
    this.mediaGroupDebounceMs =
      typeof rawDebounce === "number" && Number.isFinite(rawDebounce) && rawDebounce >= 10
        ? Math.floor(rawDebounce)
        : DEFAULT_MEDIA_GROUP_DEBOUNCE_MS;

    this.status = {
      platform: "telegram",
      botId: this.botId,
      mode: "live",
      state: "disconnected",
      stateLabel: TRANSPORT_STATE_LABELS.disconnected,
      reconnectAttempts: 0,
      apiBaseUrl: this.apiBaseUrl,
    };

    const rawInitUpdateId =
      opts.initialWatermark?.cursorType === "telegram_update_id"
        ? Number(opts.initialWatermark.cursorValue)
        : Number.NaN;
    const initialOffset =
      Number.isFinite(rawInitUpdateId) && rawInitUpdateId >= 0
        ? Math.floor(rawInitUpdateId) + 1
        : undefined;

    this.polling = new TelegramPollingController({
      botId: this.botId,
      secrets: this.secrets,
      pollIntervalMs: this.pollIntervalMs,
      isOfficialApi: this.isOfficialApi,
      explicitPollInterval: this.explicitPollInterval,
      reconnectBaseMs: this.reconnectBaseMs,
      reconnectMaxMs: this.reconnectMaxMs,
      mediaGroupDebounceMs: this.mediaGroupDebounceMs,
      callbacks: this.opts.callbacks,
      mediaStager: this.opts.mediaStager,
      topicNameCache: this.topicNameCache,
      ...(initialOffset !== undefined ? { initialOffset } : {}),
      ...(this.opts.onWatermarkUpdate ? { onWatermarkUpdate: this.opts.onWatermarkUpdate } : {}),
      getSelfId: () => this.selfId,
      getStatus: () => this.status,
      setStatus: (patch) => this.setStatus(patch),
      callMethod: (method, payload, opts) => this.callMethod(method, payload, opts),
      downloadAttachment: (req) => this.downloadAttachment(req),
    });

    this.actionsHost = {
      botId: this.botId,
      botToken: this.botToken,
      secrets: this.secrets,
      topicNameCache: this.topicNameCache,
      getSelfId: () => this.selfId,
      setSelfIdentity: (id, username) => {
        if (id) this.selfId = id;
        if (username) this.selfUsername = username;
      },
      methodUrl: (method) => this.methodUrl(method),
      callMethod: (method, payload, opts) => this.callMethod(method, payload, opts),
    };
  }

  getStatus(): WorldTransportStatusInfo {
    return { ...this.status };
  }

  /** Exposed for observability & testing monotonic offset progression. */
  getNextOffset(): number | undefined {
    return this.polling.getNextOffset();
  }

  getWatermarkSnapshot(): WorldTransportWatermarkUpdate | null {
    const lastId = this.polling.getLastUpdateId();
    if (lastId === undefined) return null;
    return {
      scopeKey: "*",
      cursorType: "telegram_update_id",
      cursorValue: String(lastId),
    };
  }

  async fetchOfflineCatchUp(
    input: WorldTransportCatchUpInput,
  ): Promise<WorldTransportInboundPayload[]> {
    if (this.selfId === null) {
      const me = await this.callMethod<{ id?: number; username?: string }>("getMe", undefined, {
        httpMethod: "GET",
      }).catch(() => null);
      if (me?.ok && me.result) {
        if (me.result.id !== undefined) this.selfId = String(me.result.id);
        if (typeof me.result.username === "string" && me.result.username.trim()) {
          this.selfUsername = me.result.username.trim();
        }
      }
    }
    return await this.polling.drainPendingUpdates({
      maxUpdates: 100,
      offlineDurationMs: input.offlineDurationMs,
    });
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

  private methodUrl(method: string): string {
    return `${this.apiBaseUrl}/bot${this.botToken}/${method}`;
  }

  private async callMethod<T>(
    method: string,
    payload?: Record<string, unknown>,
    opts?: { httpMethod?: "GET" | "POST"; signal?: AbortSignal; timeoutMs?: number },
  ): Promise<{ ok: boolean; status: number; result?: T; errorCode?: number; description?: string }> {
    const timeoutSignal = AbortSignal.timeout(opts?.timeoutMs ?? CALL_TIMEOUT_MS);
    const signal = opts?.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;
    const httpMethod = opts?.httpMethod ?? "POST";
    const res = await fetch(this.methodUrl(method), {
      method: httpMethod,
      ...(httpMethod === "POST"
        ? {
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload ?? {}),
          }
        : {}),
      signal,
    });
    const parsed = (await res.json().catch(() => null)) as TelegramEnvelope<T> | null;
    if (!res.ok || !parsed || parsed.ok !== true) {
      return {
        ok: false,
        status: res.status,
        errorCode: parsed?.error_code ?? res.status,
        description: redactSecrets(parsed?.description ?? `HTTP ${res.status}`, this.secrets),
      };
    }
    return { ok: true, status: res.status, result: parsed.result };
  }

  async probe(): Promise<WorldTransportProbeResult> {
    if (!this.botToken) {
      return {
        ok: false,
        stage: "credential.verify",
        detail: "缺少 Telegram Bot Token，请先从 @BotFather 获取后填入。",
        fixHint: "向 @BotFather 发送 /mybots 复制完整的 Bot Token（形如 123456:ABC...）。",
      };
    }

    try {
      const me = await this.callMethod<{
        id?: number;
        username?: string;
        first_name?: string;
        can_read_all_group_messages?: boolean;
      }>("getMe", undefined, { httpMethod: "GET" });

      if (!me.ok || !me.result) {
        return {
          ok: false,
          stage: "credential.verify",
          detail: `Telegram Bot Token 校验失败：${redactSecrets(me.description ?? `HTTP ${me.status}`, this.secrets)}`,
          fixHint: "请核对 @BotFather 颁发的完整 Token（不要漏掉数字前缀或冒号）。",
          httpStatus: me.status,
        };
      }

      if (me.result.id !== undefined) this.selfId = String(me.result.id);
      if (typeof me.result.username === "string" && me.result.username.trim()) {
        this.selfUsername = me.result.username.trim();
      }
      const identityLabel = me.result.username
        ? `@${me.result.username}`
        : `Telegram Bot #${me.result.id ?? this.botId}`;
      const permissionWarnings: string[] = [];
      if (me.result.can_read_all_group_messages === false) {
        permissionWarnings.push(
          "当前 Bot 开启了群组隐私模式（Privacy Mode），如需监听非 @ 群消息请在 @BotFather 中关闭。",
        );
      }

      return {
        ok: true,
        stage: "connection.start",
        identityLabel,
        detail: `Telegram 机器人 ${identityLabel} 凭证校验通过。`,
        httpStatus: 200,
        ...(permissionWarnings.length > 0 ? { permissionWarnings } : {}),
      };
    } catch (err) {
      return {
        ok: false,
        stage: "connection.start",
        detail: `无法连接到 Telegram API：${sanitizeErrorText(err, this.secrets)}`,
        fixHint: "请检查本机网络或代理配置是否可以访问 Telegram 接口。",
      };
    }
  }

  async start(): Promise<void> {
    if (!this.stopped) return;
    this.stopped = false;
    const abortController = new AbortController();
    this.setStatus({ state: "connecting", lastError: undefined });

    const me = await this.callMethod<{ id?: number; username?: string }>("getMe", undefined, {
      httpMethod: "GET",
      signal: abortController.signal,
    }).catch(() => null);
    if (this.stopped) return;

    if (me?.ok && me.result) {
      if (me.result.id !== undefined) this.selfId = String(me.result.id);
      if (typeof me.result.username === "string" && me.result.username.trim()) {
        this.selfUsername = me.result.username.trim();
      }
      const identityLabel = me.result.username
        ? `@${me.result.username}`
        : `Telegram Bot #${me.result.id ?? this.botId}`;
      this.setStatus({
        state: "connected",
        reconnectAttempts: 0,
        lastConnectedAt: new Date().toISOString(),
        identityLabel,
        lastError: undefined,
      });
    } else {
      this.setStatus({
        state: "connected",
        reconnectAttempts: 0,
        lastConnectedAt: new Date().toISOString(),
      });
    }

    this.polling.beginPolling(abortController);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await this.polling.stop();
    const snap = this.getWatermarkSnapshot();
    if (snap) this.opts.onWatermarkUpdate?.(snap);
    this.setStatus({ state: "disconnected" });
  }

  async downloadAttachment(req: {
    scopeKey: string;
    mediaId?: string;
    url?: string;
    fileName?: string;
    kind: WorldHistoryAttachment["kind"];
    retain: boolean;
  }): Promise<WorldHistoryAttachment | null> {
    let filePath = req.url;
    if (!filePath && req.mediaId) {
      const info = await this.callMethod<{ file_path?: string }>("getFile", {
        file_id: req.mediaId,
      });
      if (!info.ok || !info.result?.file_path) return null;
      filePath = `${this.apiBaseUrl}/file/bot${this.botToken}/${info.result.file_path.replace(/^\/+/, "")}`;
    }
    if (!filePath) return null;

    const res = await fetch(filePath, { signal: AbortSignal.timeout(TRANSFER_TIMEOUT_MS) });
    if (!res.ok) return null;
    const data = Buffer.from(await res.arrayBuffer());
    const mimeType =
      res.headers.get("content-type")?.split(";")[0]?.trim() ||
      guessMimeType(req.fileName, req.kind);
    const fileName = sanitizeFileName(
      req.fileName,
      req.kind === "image" ? "telegram_photo.jpg" : "telegram_file.bin",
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
    return sendTelegramTyping(this.actionsHost, req);
  }

  async sendMessage(req: WorldTransportOutboundRequest): Promise<WorldTransportOutboundResult> {
    return sendTelegramMessage(this.actionsHost, req);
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
      notice: "Telegram Bot API 不支持拉取远端聊天历史，请开启本机聊天记录。",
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
    return callTelegramAction(this.actionsHost, req);
  }

  private async downloadTelegramAvatarFile(
    fileId: string,
    source: string,
  ): Promise<WorldAvatarPayload | null> {
    if (!fileId || !this.botToken) return null;
    const fileRes = await this.callMethod<{ file_path?: string }>(
      "getFile",
      { file_id: fileId },
      { timeoutMs: 8_000 },
    );
    const filePath = typeof fileRes.result?.file_path === "string" ? fileRes.result.file_path.trim() : "";
    if (!fileRes.ok || !filePath) return null;
    // Bot token stays strictly server-side; only verified raster bytes are returned.
    return fetchSafeAvatarImage(`${this.apiBaseUrl}/file/bot${this.botToken}/${filePath}`, {
      source,
    });
  }

  private async resolveTelegramUserAvatar(
    rawUserId: string,
    source: string,
  ): Promise<WorldAvatarPayload | null> {
    const numId = Number(rawUserId);
    if (!Number.isSafeInteger(numId) || numId <= 0) return null;
    const photos = await this.callMethod<{
      photos?: Array<Array<{ file_id?: string; width?: number }>>;
    }>("getUserProfilePhotos", { user_id: numId, limit: 1 }, { timeoutMs: 8_000 });
    const sizes = photos.ok ? photos.result?.photos?.[0] : undefined;
    if (!Array.isArray(sizes) || sizes.length === 0) return null;
    const chosen = sizes.find((s) => (s.width ?? 0) >= 80) ?? sizes[0];
    const fileId = typeof chosen?.file_id === "string" ? chosen.file_id.trim() : "";
    return fileId ? this.downloadTelegramAvatarFile(fileId, source) : null;
  }

  async resolveAvatar(req: WorldTransportAvatarRequest): Promise<WorldAvatarPayload | null> {
    if (!this.botToken) return null;
    if (req.kind === "bot") {
      if (!this.selfId) {
        const me = await this.callMethod<{ id?: number }>("getMe", undefined, {
          httpMethod: "GET",
          timeoutMs: 8_000,
        }).catch(() => null);
        if (me?.ok && me.result?.id !== undefined) this.selfId = String(me.result.id);
      }
      return this.selfId ? this.resolveTelegramUserAvatar(this.selfId, "telegram.bot") : null;
    }
    if (req.kind === "user") {
      return this.resolveTelegramUserAvatar(req.targetId.trim(), "telegram.user");
    }
    const chatId = req.targetId.trim();
    if (!chatId) return null;
    const chat = await this.callMethod<{
      photo?: { small_file_id?: string; big_file_id?: string };
    }>("getChat", { chat_id: chatId }, { timeoutMs: 8_000 });
    const fileId = chat.ok
      ? (chat.result?.photo?.small_file_id ?? chat.result?.photo?.big_file_id ?? "").trim()
      : "";
    return fileId ? this.downloadTelegramAvatarFile(fileId, "telegram.chat") : null;
  }
}
