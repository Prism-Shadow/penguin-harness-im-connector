/**
 * Telegram `getUpdates` Long-Polling, Topic Cache, Media Group Debounce,
 * Attachment Download Dispatch & Callback Query Normalization.
 *
 * ZERO imports from `./telegram-transport.js` or `./telegram-actions.js`.
 */
import type {
  WorldChatKind,
  WorldHistoryAttachment,
  WorldQuotedMessage,
  WorldTransportStatusInfo,
} from "../../shared/vocabulary.js";
import { attachNormalizedButtonMeta } from "../interaction-normalizer.js";
import {
  computeReconnectDelayMs,
  isRecord,
  sanitizeErrorText,
  sleepAbortable,
  type WorldTransportCallbacks,
  type WorldTransportInboundPayload,
  type WorldTransportMediaStager,
  type WorldTransportWatermarkUpdate,
} from "../types.js";

const MAX_QUOTED_TEXT_CHARS = 400;

export const TELEGRAM_ALLOWED_UPDATES = [
  "message",
  "edited_message",
  "edited_channel_post",
  "callback_query",
  "message_reaction",
] as const;

export interface PendingMediaGroup {
  key: string;
  scopeKey: string;
  firstUpdate: Record<string, unknown>;
  firstMessage: Record<string, unknown>;
  topicName?: string;
  quotedMessage?: WorldQuotedMessage;
  attachments: WorldHistoryAttachment[];
  caption?: string;
  captionEntities?: unknown[];
  messageIds: string[];
  timer: ReturnType<typeof setTimeout>;
}

export interface TelegramPollingHost {
  readonly botId: string;
  readonly secrets: string[];
  readonly pollIntervalMs: number;
  readonly isOfficialApi: boolean;
  readonly explicitPollInterval: boolean;
  readonly reconnectBaseMs: number;
  readonly reconnectMaxMs: number;
  readonly mediaGroupDebounceMs: number;
  readonly callbacks: WorldTransportCallbacks;
  readonly mediaStager?: WorldTransportMediaStager;
  readonly topicNameCache: Map<string, string>;
  readonly initialOffset?: number;
  onWatermarkUpdate?(update: WorldTransportWatermarkUpdate): void;
  getSelfId(): string | null;
  getStatus(): WorldTransportStatusInfo;
  setStatus(patch: Partial<WorldTransportStatusInfo>): void;
  callMethod<T>(
    method: string,
    payload?: Record<string, unknown>,
    opts?: { httpMethod?: "GET" | "POST"; signal?: AbortSignal; timeoutMs?: number },
  ): Promise<{ ok: boolean; status: number; result?: T; errorCode?: number; description?: string }>;
  downloadAttachment(req: {
    scopeKey: string;
    mediaId?: string;
    url?: string;
    fileName?: string;
    kind: WorldHistoryAttachment["kind"];
    retain: boolean;
  }): Promise<WorldHistoryAttachment | null>;
}

function hasTelegramReplyMedia(reply: Record<string, unknown>): boolean {
  if (Array.isArray(reply.photo) && reply.photo.length > 0) return true;
  return ["document", "voice", "audio", "video", "sticker", "animation"].some((k) => isRecord(reply[k]));
}

function extractTelegramReplySenderName(reply: Record<string, unknown>): string | undefined {
  const replyFrom = isRecord(reply.from) ? reply.from : null;
  if (!replyFrom) return undefined;
  const firstName = typeof replyFrom.first_name === "string" ? replyFrom.first_name.trim() : "";
  const lastName = typeof replyFrom.last_name === "string" ? replyFrom.last_name.trim() : "";
  const username = typeof replyFrom.username === "string" ? replyFrom.username.trim() : "";
  const fullName = [firstName, lastName].filter(Boolean).join(" ").trim();
  return fullName || username || undefined;
}

export function extractTelegramQuotedMessage(
  message: Record<string, unknown>,
): WorldQuotedMessage | undefined {
  const reply = isRecord(message.reply_to_message) ? message.reply_to_message : null;
  if (!reply) return undefined;
  const textField = typeof reply.text === "string" ? reply.text.trim() : "";
  const captionField = typeof reply.caption === "string" ? reply.caption.trim() : "";
  const rawText = textField || captionField;
  // Telegram forum topic messages carry a synthetic reply_to_message pointing at forum_topic_created.
  if (reply.forum_topic_created && !rawText) return undefined;
  const resolvedText = rawText || (hasTelegramReplyMedia(reply) ? "[附件]" : "");
  if (!resolvedText) return undefined;
  const id = reply.message_id != null ? String(reply.message_id) : undefined;
  const senderName = extractTelegramReplySenderName(reply);
  const clipped =
    resolvedText.length > MAX_QUOTED_TEXT_CHARS
      ? `${resolvedText.slice(0, MAX_QUOTED_TEXT_CHARS)}…`
      : resolvedText;
  return {
    ...(id ? { id } : {}),
    ...(senderName ? { senderName } : {}),
    text: clipped,
  };
}

export class TelegramPollingController {
  private readonly mediaGroupBuffers = new Map<string, PendingMediaGroup>();
  private stopped = true;
  private pollAbort: AbortController | null = null;
  private pollLoopPromise: Promise<void> | null = null;
  private nextOffset: number | undefined;

  constructor(private readonly host: TelegramPollingHost) {
    if (
      typeof host.initialOffset === "number" &&
      Number.isFinite(host.initialOffset) &&
      host.initialOffset > 0
    ) {
      this.nextOffset = Math.floor(host.initialOffset);
    }
  }

  getNextOffset(): number | undefined {
    return this.nextOffset;
  }

  getLastUpdateId(): number | undefined {
    return this.nextOffset !== undefined && this.nextOffset > 0 ? this.nextOffset - 1 : undefined;
  }

  private emitOffsetWatermark(): void {
    const lastId = this.getLastUpdateId();
    if (lastId === undefined) return;
    this.host.onWatermarkUpdate?.({
      scopeKey: "*",
      cursorType: "telegram_update_id",
      cursorValue: String(lastId),
    });
  }

  private buildCatchUpPayload(
    item: Record<string, unknown>,
    fallbackAgeMs: number,
  ): WorldTransportInboundPayload | null {
    if (isRecord(item.message)) {
      const message = item.message;
      const from = isRecord(message.from) ? message.from : {};
      const fromId = from.id != null ? String(from.id) : "";
      const selfId = this.host.getSelfId();
      if (from.is_bot === true || (selfId !== null && fromId === selfId)) return null;
      const { chatId, threadId, scopeKey } = this.resolveMessageScope(message);
      const topicName = this.extractAndCacheTopicName(chatId, threadId, message);
      const quotedMessage = extractTelegramQuotedMessage(message);
      const msgDateSec = typeof message.date === "number" && Number.isFinite(message.date) ? message.date : null;
      const offlineAgeMs = msgDateSec !== null ? Math.max(0, Date.now() - msgDateSec * 1000) : fallbackAgeMs;
      const enrichedUpdate: Record<string, unknown> = {
        ...item,
        ...(topicName ? { message: { ...message, _world_topic_name: topicName } } : {}),
        ...(quotedMessage ? { quotedMessage } : {}),
      };
      return {
        platform: "telegram",
        botId: this.host.botId,
        scopeKey,
        frame: enrichedUpdate,
        ...(quotedMessage ? { quotedMessage } : {}),
        isOfflineCatchUp: true,
        offlineAgeMs,
      };
    }
    return null;
  }

  /**
   * Drains pending `getUpdates` (`timeout: 0`, up to `maxUpdates`) into a catch-up batch
   * BEFORE live polling begins, advancing `nextOffset` and emitting the updated watermark.
   */
  async drainPendingUpdates(opts?: {
    maxUpdates?: number;
    offlineDurationMs?: number;
    signal?: AbortSignal;
  }): Promise<WorldTransportInboundPayload[]> {
    const maxUpdates = Math.max(1, Math.min(100, Math.floor(opts?.maxUpdates ?? 100)));
    const fallbackAgeMs = Math.max(0, opts?.offlineDurationMs ?? 0);
    const collected: WorldTransportInboundPayload[] = [];
    let drainedCount = 0;

    while (drainedCount < maxUpdates) {
      const remaining = maxUpdates - drainedCount;
      const res = await this.host
        .callMethod<unknown[]>(
          "getUpdates",
          {
            timeout: 0,
            limit: remaining,
            allowed_updates: [...TELEGRAM_ALLOWED_UPDATES],
            ...(this.nextOffset !== undefined ? { offset: this.nextOffset } : {}),
          },
          { signal: opts?.signal, timeoutMs: 10_000 },
        )
        .catch(() => null);
      if (!res?.ok) break;
      const updates = Array.isArray(res.result) ? res.result : [];
      if (updates.length === 0) break;

      for (const item of updates) {
        if (!isRecord(item)) continue;
        const updateId = typeof item.update_id === "number" ? item.update_id : undefined;
        if (updateId !== undefined) {
          this.nextOffset =
            this.nextOffset === undefined ? updateId + 1 : Math.max(this.nextOffset, updateId + 1);
        }
        const payload = this.buildCatchUpPayload(item, fallbackAgeMs);
        if (payload) collected.push(payload);
        drainedCount += 1;
        if (drainedCount >= maxUpdates) break;
      }
      if (updates.length < remaining) break;
    }

    this.emitOffsetWatermark();
    return collected;
  }

  isStopped(): boolean {
    return this.stopped;
  }

  beginPolling(abortController: AbortController): void {
    this.stopped = false;
    this.pollAbort = abortController;
    this.pollLoopPromise = this.runPollLoop();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const pending of this.mediaGroupBuffers.values()) {
      clearTimeout(pending.timer);
    }
    this.mediaGroupBuffers.clear();
    this.pollAbort?.abort();
    this.pollAbort = null;
    if (this.pollLoopPromise) {
      await this.pollLoopPromise.catch(() => {});
      this.pollLoopPromise = null;
    }
  }

  private async processUpdateItem(item: unknown): Promise<void> {
    if (!isRecord(item)) return;
    const updateId = typeof item.update_id === "number" ? item.update_id : undefined;
    if (updateId !== undefined) {
      this.nextOffset =
        this.nextOffset === undefined ? updateId + 1 : Math.max(this.nextOffset, updateId + 1);
    }
    if (isRecord(item.message)) {
      await this.dispatchInboundUpdate(item, item.message);
      return;
    }
    if (isRecord(item.edited_message)) {
      await this.dispatchEditedMessage(item, item.edited_message);
      return;
    }
    if (isRecord(item.edited_channel_post)) {
      await this.dispatchEditedMessage(item, item.edited_channel_post);
      return;
    }
    if (isRecord(item.callback_query)) {
      await this.dispatchCallbackQuery(item, item.callback_query);
      return;
    }
    if (isRecord(item.message_reaction)) {
      await this.dispatchMessageReaction(item, item.message_reaction);
    }
  }

  private async runPollLoop(): Promise<void> {
    const pollTimeoutSec =
      this.host.isOfficialApi && !this.host.explicitPollInterval
        ? 20
        : Math.max(1, Math.min(25, Math.ceil(this.host.pollIntervalMs / 1000)));
    while (!this.stopped) {
      const signal = this.pollAbort?.signal;
      if (!signal || signal.aborted) break;
      try {
        const res = await this.host.callMethod<unknown[]>(
          "getUpdates",
          {
            timeout: pollTimeoutSec,
            allowed_updates: [...TELEGRAM_ALLOWED_UPDATES],
            ...(this.nextOffset !== undefined ? { offset: this.nextOffset } : {}),
          },
          { signal, timeoutMs: (pollTimeoutSec + 10) * 1000 },
        );

        if (this.stopped) break;
        if (!res.ok) {
          throw new Error(res.description ?? `HTTP ${res.status}`);
        }

        const current = this.host.getStatus();
        if (current.state !== "connected" || current.reconnectAttempts > 0) {
          this.host.setStatus({
            state: "connected",
            reconnectAttempts: 0,
            lastConnectedAt: new Date().toISOString(),
            lastError: undefined,
          });
        }

        const updates = Array.isArray(res.result) ? res.result : [];
        for (const item of updates) {
          await this.processUpdateItem(item);
        }
        if (updates.length > 0) {
          this.emitOffsetWatermark();
        }

        if (updates.length === 0) {
          await sleepAbortable(this.host.pollIntervalMs, signal);
        }
      } catch (err) {
        if (this.stopped || signal.aborted) break;
        const attempts = this.host.getStatus().reconnectAttempts + 1;
        this.host.setStatus({
          state: "reconnecting",
          reconnectAttempts: attempts,
          lastError: sanitizeErrorText(err, this.host.secrets),
        });
        const delayMs = computeReconnectDelayMs(
          attempts,
          this.host.reconnectBaseMs,
          this.host.reconnectMaxMs,
        );
        await sleepAbortable(delayMs, signal);
      }
    }
  }

  private extractAndCacheTopicName(
    chatId: string,
    threadId: string | undefined,
    message: Record<string, unknown>,
  ): string | undefined {
    if (!threadId) return undefined;
    const key = `${chatId}:${threadId}`;
    const created = isRecord(message.forum_topic_created) ? message.forum_topic_created : null;
    const edited = isRecord(message.forum_topic_edited) ? message.forum_topic_edited : null;
    const replyMsg = isRecord(message.reply_to_message) ? message.reply_to_message : null;
    const replyCreated =
      replyMsg && isRecord(replyMsg.forum_topic_created) ? replyMsg.forum_topic_created : null;
    const replyEdited =
      replyMsg && isRecord(replyMsg.forum_topic_edited) ? replyMsg.forum_topic_edited : null;
    const candidate =
      (typeof edited?.name === "string" && edited.name.trim()) ||
      (typeof created?.name === "string" && created.name.trim()) ||
      (typeof replyEdited?.name === "string" && replyEdited.name.trim()) ||
      (typeof replyCreated?.name === "string" && replyCreated.name.trim()) ||
      "";
    if (candidate) {
      this.host.topicNameCache.set(key, candidate);
      return candidate;
    }
    return this.host.topicNameCache.get(key);
  }

  private async dispatchCallbackQuery(
    update: Record<string, unknown>,
    cq: Record<string, unknown>,
  ): Promise<void> {
    const cqId = cq.id !== undefined && cq.id !== null ? String(cq.id) : "";
    const msg = isRecord(cq.message) ? cq.message : {};
    const chat = isRecord(msg.chat) ? msg.chat : {};
    const chatType = typeof chat.type === "string" ? chat.type : "group";
    const chatKind: WorldChatKind = chatType === "private" ? "private" : "group";
    const chatId = chat.id !== undefined && chat.id !== null ? String(chat.id) : "0";
    const threadRaw = msg.message_thread_id;
    const threadId = threadRaw !== undefined && threadRaw !== null ? String(threadRaw) : undefined;
    const scopeKey = threadId
      ? `telegram/${this.host.botId}/${chatKind}/${chatId}/topic/${threadId}`
      : `telegram/${this.host.botId}/${chatKind}/${chatId}`;

    if (cqId) {
      void this.host
        .callMethod("answerCallbackQuery", { callback_query_id: cqId }, { timeoutMs: 5_000 })
        .catch(() => {});
    }

    const enrichedFrame = attachNormalizedButtonMeta("telegram", this.host.botId, update, {
      scopeKey,
      ...(cqId ? { interactionId: cqId } : {}),
    });

    await this.host.callbacks.onInbound({
      platform: "telegram",
      botId: this.host.botId,
      scopeKey,
      ...(cqId ? { interactionId: cqId } : {}),
      frame: enrichedFrame,
    });
  }

  private async collectAttachments(
    scopeKey: string,
    message: Record<string, unknown>,
    retain: boolean,
  ): Promise<WorldHistoryAttachment[]> {
    const attachments: WorldHistoryAttachment[] = [];

    if (Array.isArray(message.photo) && message.photo.length > 0) {
      const photos = message.photo.filter(isRecord);
      const largest = photos.sort(
        (a, b) =>
          (Number(b.file_size ?? 0) || Number(b.width ?? 0) * Number(b.height ?? 0)) -
          (Number(a.file_size ?? 0) || Number(a.width ?? 0) * Number(a.height ?? 0)),
      )[0];
      if (largest && typeof largest.file_id === "string") {
        const staged = await this.host
          .downloadAttachment({
            scopeKey,
            mediaId: largest.file_id,
            fileName: `photo_${largest.file_id.slice(-8)}.jpg`,
            kind: "image",
            retain,
          })
          .catch(() => null);
        if (staged) attachments.push(staged);
      }
    }

    if (isRecord(message.document) && typeof message.document.file_id === "string") {
      const docName =
        typeof message.document.file_name === "string"
          ? message.document.file_name
          : "document.bin";
      const staged = await this.host
        .downloadAttachment({
          scopeKey,
          mediaId: message.document.file_id,
          fileName: docName,
          kind: "file",
          retain,
        })
        .catch(() => null);
      if (staged) attachments.push(staged);
    }

    if (isRecord(message.voice) && typeof message.voice.file_id === "string") {
      const staged = await this.host
        .downloadAttachment({
          scopeKey,
          mediaId: message.voice.file_id,
          fileName: `voice_${message.voice.file_id.slice(-8)}.ogg`,
          kind: "voice",
          retain,
        })
        .catch(() => null);
      if (staged) attachments.push(staged);
    }

    if (isRecord(message.audio) && typeof message.audio.file_id === "string") {
      const audioName =
        typeof message.audio.file_name === "string"
          ? message.audio.file_name
          : `audio_${message.audio.file_id.slice(-8)}.mp3`;
      const staged = await this.host
        .downloadAttachment({
          scopeKey,
          mediaId: message.audio.file_id,
          fileName: audioName,
          kind: "voice",
          retain,
        })
        .catch(() => null);
      if (staged) attachments.push(staged);
    }

    return attachments;
  }

  private resolveMessageScope(message: Record<string, unknown>): {
    chatKind: WorldChatKind;
    chatId: string;
    threadId?: string;
    scopeKey: string;
  } {
    const chat = isRecord(message.chat) ? message.chat : {};
    const chatKind: WorldChatKind = chat.type === "private" ? "private" : "group";
    const chatId = chat.id != null ? String(chat.id) : "0";
    const threadId = message.message_thread_id != null ? String(message.message_thread_id) : undefined;
    const scopeKey = threadId
      ? `telegram/${this.host.botId}/${chatKind}/${chatId}/topic/${threadId}`
      : `telegram/${this.host.botId}/${chatKind}/${chatId}`;
    return { chatKind, chatId, threadId, scopeKey };
  }

  private bufferMediaGroupMessage(params: {
    groupKey: string;
    scopeKey: string;
    update: Record<string, unknown>;
    message: Record<string, unknown>;
    topicName?: string;
    quotedMessage?: WorldQuotedMessage;
    attachments: WorldHistoryAttachment[];
  }): void {
    const { groupKey, scopeKey, update, message, topicName, quotedMessage, attachments } = params;
    const msgCaption =
      typeof message.caption === "string" && message.caption.trim() !== ""
        ? message.caption
        : typeof message.text === "string" && message.text.trim() !== ""
          ? message.text
          : undefined;
    const msgCaptionEntities = Array.isArray(message.caption_entities)
      ? message.caption_entities
      : Array.isArray(message.entities)
        ? message.entities
        : undefined;
    const msgId = message.message_id != null ? String(message.message_id) : "";

    const existing = this.mediaGroupBuffers.get(groupKey);
    const scheduleFlush = () =>
      setTimeout(() => {
        void this.flushMediaGroup(groupKey);
      }, this.host.mediaGroupDebounceMs);

    if (existing) {
      clearTimeout(existing.timer);
      if (attachments.length > 0) existing.attachments.push(...attachments);
      if (!existing.caption && msgCaption) {
        existing.caption = msgCaption;
        if (msgCaptionEntities) existing.captionEntities = msgCaptionEntities;
      }
      if (!existing.quotedMessage && quotedMessage) existing.quotedMessage = quotedMessage;
      if (!existing.topicName && topicName) existing.topicName = topicName;
      if (msgId) existing.messageIds.push(msgId);
      existing.timer = scheduleFlush();
      return;
    }

    this.mediaGroupBuffers.set(groupKey, {
      key: groupKey,
      scopeKey,
      firstUpdate: update,
      firstMessage: message,
      ...(topicName ? { topicName } : {}),
      ...(quotedMessage ? { quotedMessage } : {}),
      attachments: [...attachments],
      ...(msgCaption ? { caption: msgCaption } : {}),
      ...(msgCaptionEntities ? { captionEntities: msgCaptionEntities } : {}),
      messageIds: msgId ? [msgId] : [],
      timer: scheduleFlush(),
    });
  }

  private async dispatchEditedMessage(
    update: Record<string, unknown>,
    editedMessage: Record<string, unknown>,
  ): Promise<void> {
    const from = isRecord(editedMessage.from) ? editedMessage.from : {};
    const fromId = from.id != null ? String(from.id) : "";
    const selfId = this.host.getSelfId();
    if (from.is_bot === true || (selfId !== null && fromId !== "" && fromId === selfId)) return;

    const { scopeKey } = this.resolveMessageScope(editedMessage);
    await this.host.callbacks.onInbound({
      platform: "telegram",
      botId: this.host.botId,
      scopeKey,
      frame: update,
    });
  }

  private async dispatchMessageReaction(
    update: Record<string, unknown>,
    reaction: Record<string, unknown>,
  ): Promise<void> {
    const chat = isRecord(reaction.chat) ? reaction.chat : {};
    const chatKind: WorldChatKind = chat.type === "private" ? "private" : "group";
    const chatId = chat.id !== undefined && chat.id !== null ? String(chat.id) : "0";
    const scopeKey = `telegram/${this.host.botId}/${chatKind}/${chatId}`;
    await this.host.callbacks.onInbound({
      platform: "telegram",
      botId: this.host.botId,
      scopeKey,
      frame: update,
    });
  }

  private async dispatchInboundUpdate(
    update: Record<string, unknown>,
    message: Record<string, unknown>,
  ): Promise<void> {
    const isMemberNotice =
      (Array.isArray(message.new_chat_members) && message.new_chat_members.length > 0) ||
      isRecord(message.left_chat_member);
    if (isMemberNotice) {
      const { scopeKey } = this.resolveMessageScope(message);
      await this.host.callbacks.onInbound({
        platform: "telegram",
        botId: this.host.botId,
        scopeKey,
        frame: update,
      });
      return;
    }
    const from = isRecord(message.from) ? message.from : {};
    const fromId = from.id != null ? String(from.id) : "";
    const selfId = this.host.getSelfId();
    if (from.is_bot === true || (selfId !== null && fromId === selfId)) return;

    const { chatId, threadId, scopeKey } = this.resolveMessageScope(message);
    const topicName = this.extractAndCacheTopicName(chatId, threadId, message);
    const retain = this.host.mediaStager?.shouldRetainScopeMedia(scopeKey) ?? true;
    const attachments = await this.collectAttachments(scopeKey, message, retain);
    const quotedMessage = extractTelegramQuotedMessage(message);
    const mediaGroupId = typeof message.media_group_id === "string" ? message.media_group_id.trim() : "";

    if (mediaGroupId) {
      this.bufferMediaGroupMessage({
        groupKey: `${chatId}:${threadId ?? ""}:${mediaGroupId}`,
        scopeKey,
        update,
        message,
        topicName,
        quotedMessage,
        attachments,
      });
      return;
    }

    const enrichedUpdate: Record<string, unknown> = {
      ...update,
      ...(topicName ? { message: { ...message, _world_topic_name: topicName } } : {}),
      ...(quotedMessage ? { quotedMessage } : {}),
    };

    await this.host.callbacks.onInbound({
      platform: "telegram",
      botId: this.host.botId,
      scopeKey,
      frame: enrichedUpdate,
      ...(quotedMessage ? { quotedMessage } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
    });
  }

  private async flushMediaGroup(groupKey: string): Promise<void> {
    const entry = this.mediaGroupBuffers.get(groupKey);
    if (!entry) return;
    this.mediaGroupBuffers.delete(groupKey);
    if (this.stopped) return;

    const mergedMessage: Record<string, unknown> = {
      ...entry.firstMessage,
      ...(entry.caption !== undefined ? { caption: entry.caption } : {}),
      ...(entry.captionEntities ? { caption_entities: entry.captionEntities } : {}),
      ...(entry.topicName ? { _world_topic_name: entry.topicName } : {}),
      ...(entry.messageIds.length > 0 ? { _world_media_group_ids: entry.messageIds } : {}),
    };
    const mergedFrame: Record<string, unknown> = {
      ...entry.firstUpdate,
      message: mergedMessage,
      ...(entry.quotedMessage ? { quotedMessage: entry.quotedMessage } : {}),
    };

    try {
      await this.host.callbacks.onInbound({
        platform: "telegram",
        botId: this.host.botId,
        scopeKey: entry.scopeKey,
        frame: mergedFrame,
        ...(entry.quotedMessage ? { quotedMessage: entry.quotedMessage } : {}),
        ...(entry.attachments.length > 0 ? { attachments: entry.attachments } : {}),
      });
    } catch (err) {
      this.host.callbacks.log?.(
        `[world-transport:telegram:${this.host.botId}] media_group flush error: ${sanitizeErrorText(err, this.host.secrets)}`,
      );
    }
  }
}
