/**
 * World `sendChecked` Delivery Verification, Outbound Delivery & Transport Status — Layer 0b.
 *
 * Responsibilities:
 * - Pre-send `sendChecked` invariant verifier (`verifySendChecked`, `computeAccountFingerprint`)
 * - Delivery state machine (`createInboundDeliveryRecord`, `createProactiveDeliveryRecord`, `transitionDeliveryRecord`)
 * - Narrow `DeliveryPort` & `deliverOutbound` (live transport + outbox receipt + activity + history)
 * - Outbound attachment validation (`validateOutboundAttachments`)
 * - Transport status transitions, QQ live group permission refresh, and inbound history recording
 *
 * ZERO imports from `controller.ts` or `runtime-bridge.ts`.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import type { MessagingHistory, WorldState } from "../storage/index.js";
import { DELIVERY_STATE_LABELS } from "../capabilities/index.js";
import type {
  WorldTransportOutboundMessageRef,
  WorldTransportOutboundRequest,
  WorldTransportSupervisor,
} from "../transports/index.js";
import {
  normalizeWorldSessionGranularity,
  type WorldActivityEntry,
  type WorldActivityKind,
  type WorldBindingRecord,
  type WorldDeliveryRecord,
  type WorldDeliveryState,
  type WorldHistoryAttachment,
  type WorldOutboundButton,
  type WorldOutboxReceipt,
  type WorldPlatform,
  type WorldTransportStatusInfo,
} from "../shared/vocabulary.js";
import {
  asNonEmptyString,
  isRecord,
  PLATFORM_LABELS,
  sha256Hex,
  type NormalizedFrame,
} from "./frame-normalizers.js";
import { recordMessageQuoteRef } from "./message-quote-index.js";
import { resolveBotDisplayName } from "./speaker-labels.js";

// ---- Delivery & Runtime Constants ----

export const MAX_OUTBOX_ENTRIES = 500;
export const MAX_ACTIVITY_ENTRIES = 100;
export const MAX_DEDUPE_ENTRIES = 5_000;
export const WATCHER_SAFETY_TTL_MS = 10 * 60_000;
export const WATCHER_HARD_MAX_TTL_MS = 60 * 60_000;
export const DEFAULT_MAX_PASSIVE_OFFLINE_REPLY_AGE_MS = 15 * 60_000;
export const DEFAULT_WHITELIST_HINT =
  "已收到来自该聊天的新消息，出于安全默认未自动回复。请在「我的机器人与群」中为它关联对话后再开始回复。";

interface OfflinePassiveDeliveryMeta {
  isOfflineCatchUp: boolean;
  offlineAgeMs: number;
  maxPassiveReplyAgeMs: number;
}

const offlinePassiveMetaByDeliveryId = new Map<string, OfflinePassiveDeliveryMeta>();

// ---- Shared Delivery & Receiver Port Types ----

export interface MountedReceiverEntry {
  platform: WorldPlatform;
  botId: string;
  mode: string;
  connection: string;
  scopeCount: number;
  config: {
    appId?: string;
    tenantKey?: string;
    selfOpenId?: string;
    tgBotId?: string;
    selfUsername?: string;
    applicationId?: string;
    guildId?: string;
  };
}

export interface ActivityRecordInput {
  kind: WorldActivityKind;
  status: WorldActivityEntry["status"];
  platform?: WorldPlatform;
  scopeKey?: string;
  chatLabel?: string;
  sessionId?: string;
  summary: string;
  detail?: string;
  at?: string;
}

export interface WorldSessionRecord {
  sessionId: string;
  projectId: string;
  agentId: string;
  provider?: string;
  modelId?: string;
  workspace?: string;
  title?: string | null;
}

export interface WorldSessionLookup {
  findById(sessionId: string): WorldSessionRecord | null;
  listByProject?(projectId: string): WorldSessionRecord[];
  updateTitle?(sessionId: string, title: string): void;
}

export interface WorldCreateSessionArgs {
  projectId: string;
  agentId: string;
  provider?: string;
  modelId?: string;
  workspace?: string;
  title?: string;
}

export interface WorldDefaultProjectAgent {
  projectId: string;
  agentId: string;
  provider?: string;
  modelId?: string;
  workspace?: string;
}

export interface WorldProactiveSendAttachment {
  kind: "image" | "file" | "voice";
  filePath: string;
  fileName?: string;
  mimeType?: string;
}

export interface WorldProactiveSendArgs {
  scopeKey: string;
  text: string;
  sessionId?: string;
  markdown?: boolean;
  /** Optional explicit origin message/event ID for in-place reply (`mode: "reply"`, even when `back: "off"`). */
  replyToMessageId?: string;
  /** Allows desktop/CLI sends to an unbound scope when an enabled account or active live transport exists (default true). */
  allowUnbound?: boolean;
  /** Optional local image/file/voice attachments to send alongside or instead of text. */
  attachments?: WorldProactiveSendAttachment[];
  /** Deterministic pre-send check simulation: target account or scope drift. */
  simulateTargetDrift?: "account" | "scope";
  /** Deterministic pre-send check simulation: ambiguous transport timeout -> `uncertain` (no auto-retry). */
  simulateUncertainError?: boolean;
}

export interface WorldProactiveSendResult {
  ok: boolean;
  code?: string;
  reason: string;
  receipt?: WorldOutboxReceipt;
  delivery?: WorldDeliveryRecord;
}

export interface ScopePlatformPermissionState {
  observeAll?: boolean;
  proactiveSend?: boolean;
  receiveScope?: string;
  adminPermissions?: Record<string, boolean>;
}

// ---- Narrow Ports ----

export interface DeliveryPort {
  worldState?: WorldState;
  messagingHistory: MessagingHistory;
  transportSupervisor: WorldTransportSupervisor;
  mounted: Map<string, MountedReceiverEntry>;
  outbox: WorldOutboxReceipt[];
  wechatContextTokens: Map<string, string>;
  now: () => number;
  log: (line: string) => void;
  bumpOutbound: (deliveredAt: string) => void;
  recordActivity: (input: ActivityRecordInput) => WorldActivityEntry;
  formatActivityPreview?: (text: string) => string | undefined;
}

export interface TransportStatusPort {
  worldState: WorldState;
  transportSupervisor: WorldTransportSupervisor;
  scopePlatformPermissions: Map<string, ScopePlatformPermissionState>;
  lastTransportStatusSig: Map<string, string>;
  liveTransportSeenBots: Set<string>;
  recordActivity: (input: ActivityRecordInput) => WorldActivityEntry;
}

export interface DeliverOutboundArgs {
  binding: WorldBindingRecord;
  chatId: string;
  threadId?: string;
  replyToMessageId?: string;
  text: string;
  markdown: boolean;
  throwOnAmbiguousError?: boolean;
  activitySummary?: string;
  attachments?: WorldTransportOutboundRequest["attachments"];
  buttons?: WorldOutboundButton[][];
  metadata?: Record<string, unknown>;
}

export type SendCheckedOutcome =
  | { ok: true }
  | { ok: false; state: "blocked_target_changed" | "reply_expired"; reason: string };

// ---- Pure Delivery & Attachment Helpers ----

export function defaultPlatformReplyTtlMs(platform: WorldPlatform): number {
  if (platform === "qq") return 5 * 60_000;
  if (platform === "wechat") return 10 * 60_000;
  return 60 * 60_000;
}

export function isAmbiguousTransportError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /ETIMEDOUT|ECONNRESET|EPIPE|EAI_AGAIN|timeout|timed out|uncertain|ambiguous|network/i.test(
    msg,
  );
}

/** Verifies every local outbound attachment exists and is a regular file before dispatch. */
export function validateOutboundAttachments(
  attachments: readonly WorldProactiveSendAttachment[] | undefined,
):
  | { ok: true; attachments: NonNullable<WorldTransportOutboundRequest["attachments"]> }
  | { ok: false; code: "attachment_not_found"; reason: string } {
  const outboundAttachments: NonNullable<WorldTransportOutboundRequest["attachments"]> = [];
  if (!attachments || attachments.length === 0) {
    return { ok: true, attachments: outboundAttachments };
  }
  for (const att of attachments) {
    const filePath = att.filePath.trim();
    if (!filePath || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      return {
        ok: false,
        code: "attachment_not_found",
        reason: `附件路径不存在或不是有效文件：${att.filePath}`,
      };
    }
    outboundAttachments.push({
      kind: att.kind,
      filePath,
      ...(att.fileName?.trim() ? { fileName: att.fileName.trim() } : {}),
      ...(att.mimeType?.trim() ? { mimeType: att.mimeType.trim() } : {}),
    });
  }
  return { ok: true, attachments: outboundAttachments };
}

/** Prefers explicit per-scope pass-through bindings over an account-level shared router session. */
export function prioritizeExactPassThroughBindings(
  worldState: WorldState,
  bindings: WorldBindingRecord[],
): WorldBindingRecord[] {
  if (bindings.length <= 1) return bindings;
  const accounts = worldState.listAccounts();
  const passThrough = bindings.filter((b) => {
    const acc = accounts.find((a) => a.platform === b.platform && a.botId === b.botId);
    if (!acc) return false;
    const granularity = normalizeWorldSessionGranularity(
      acc.sessionGranularity ?? acc.config.sessionGranularity,
    );
    const accSessionId = acc.accountSessionId ?? asNonEmptyString(acc.config.accountSessionId);
    return granularity === "per_account" && Boolean(accSessionId) && b.sessionId !== accSessionId;
  });
  if (passThrough.length > 0 && passThrough.length < bindings.length) {
    return passThrough;
  }
  return bindings;
}

// ---- `sendChecked` Pre-Send Verification & Delivery State Machine ----

export function computeAccountFingerprint(
  worldState: WorldState,
  mounted: Map<string, MountedReceiverEntry>,
  binding: Pick<WorldBindingRecord, "platform" | "botId">,
): string {
  const acc = worldState
    .listAccounts()
    .find((a) => a.platform === binding.platform && a.botId === binding.botId);
  const entry = mounted.get(`${binding.platform}:${binding.botId}`);
  const identityToken =
    entry?.config.appId ??
    entry?.config.tgBotId ??
    entry?.config.applicationId ??
    binding.botId;
  // Notice: chatLabel (display name) is intentionally EXCLUDED so display renames pass!
  return sha256Hex([
    binding.platform,
    binding.botId,
    identityToken,
    acc?.agentId ?? "",
    acc?.enabled ?? true,
  ]).slice(0, 16);
}

export function createInboundDeliveryRecord(args: {
  deliveries: WorldDeliveryRecord[];
  now: () => number;
  binding: WorldBindingRecord;
  eventId: string;
  accountFingerprint: string;
  replyTtlMs?: number;
  isOfflineCatchUp?: boolean;
  offlineAgeMs?: number;
  maxPassiveReplyAgeMs?: number;
}): WorldDeliveryRecord {
  const nowMs = args.now();
  const nowIso = new Date(nowMs).toISOString();
  const ttlMs =
    typeof args.replyTtlMs === "number" && Number.isFinite(args.replyTtlMs)
      ? args.replyTtlMs
      : args.binding.back === "reply"
        ? defaultPlatformReplyTtlMs(args.binding.platform)
        : undefined;
  const record: WorldDeliveryRecord = {
    id: `dlv_${randomUUID().slice(0, 12)}`,
    scopeKey: args.binding.scopeKey,
    bindingName: args.binding.name,
    sessionId: args.binding.sessionId,
    platform: args.binding.platform,
    botId: args.binding.botId,
    accountFingerprint: args.accountFingerprint,
    chatLabel: args.binding.chatLabel,
    eventId: args.eventId,
    state: "waiting",
    stateLabel: DELIVERY_STATE_LABELS.waiting,
    reason: "任务已入队，等待助手生成回复。",
    ...(ttlMs !== undefined ? { replyExpiresAtMs: nowMs + ttlMs } : {}),
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  if (args.isOfflineCatchUp) {
    const rawAge = Number(args.offlineAgeMs);
    const rawMax = Number(args.maxPassiveReplyAgeMs);
    offlinePassiveMetaByDeliveryId.set(record.id, {
      isOfflineCatchUp: true,
      offlineAgeMs: Number.isFinite(rawAge) && rawAge >= 0 ? rawAge : 0,
      maxPassiveReplyAgeMs:
        Number.isFinite(rawMax) && rawMax >= 0 ? rawMax : DEFAULT_MAX_PASSIVE_OFFLINE_REPLY_AGE_MS,
    });
    while (offlinePassiveMetaByDeliveryId.size > MAX_OUTBOX_ENTRIES) {
      const oldestKey = offlinePassiveMetaByDeliveryId.keys().next().value;
      if (oldestKey === undefined) break;
      offlinePassiveMetaByDeliveryId.delete(oldestKey);
    }
  }
  args.deliveries.push(record);
  while (args.deliveries.length > MAX_OUTBOX_ENTRIES) {
    const removed = args.deliveries.shift();
    if (removed) offlinePassiveMetaByDeliveryId.delete(removed.id);
  }
  return record;
}

export function createProactiveDeliveryRecord(args: {
  deliveries: WorldDeliveryRecord[];
  now: () => number;
  binding: Pick<
    WorldBindingRecord,
    "name" | "scopeKey" | "sessionId" | "platform" | "botId" | "chatLabel"
  >;
  eventId: string;
  accountFingerprint: string;
  scopeKey: string;
}): WorldDeliveryRecord {
  const nowMs = args.now();
  const nowIso = new Date(nowMs).toISOString();
  const record: WorldDeliveryRecord = {
    id: `dlv_${randomUUID().slice(0, 12)}`,
    scopeKey: args.scopeKey,
    bindingName: args.binding.name,
    sessionId: args.binding.sessionId,
    platform: args.binding.platform,
    botId: args.binding.botId,
    accountFingerprint: args.accountFingerprint,
    chatLabel: args.binding.chatLabel,
    eventId: args.eventId,
    state: "waiting",
    stateLabel: DELIVERY_STATE_LABELS.waiting,
    reason: "正在执行发送前复核（账号指纹与目标路径校验）。",
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  args.deliveries.push(record);
  while (args.deliveries.length > MAX_OUTBOX_ENTRIES) {
    args.deliveries.shift();
  }
  return record;
}

export function transitionDeliveryRecord(args: {
  record: WorldDeliveryRecord;
  state: WorldDeliveryState;
  reason: string;
  now: () => number;
  recordActivity: (input: ActivityRecordInput) => WorldActivityEntry;
  extra?: { receiptId?: string; chatLabel?: string };
}): void {
  const { record, state, reason, now, recordActivity, extra } = args;
  record.state = state;
  record.stateLabel = DELIVERY_STATE_LABELS[state];
  record.reason = reason;
  record.updatedAt = new Date(now()).toISOString();
  if (extra?.receiptId) record.receiptId = extra.receiptId;
  if (extra?.chatLabel) record.chatLabel = extra.chatLabel;

  if (
    state === "blocked_target_changed" ||
    state === "reply_expired" ||
    state === "uncertain"
  ) {
    recordActivity({
      kind: "delivery",
      status: state === "uncertain" ? "error" : "warning",
      platform: record.platform,
      scopeKey: record.scopeKey,
      chatLabel: record.chatLabel,
      sessionId: record.sessionId,
      summary: `「${record.chatLabel}」投递状态：${DELIVERY_STATE_LABELS[state]}`,
      detail: reason,
    });
  }
}

/**
 * Pure pre-send `sendChecked` invariant verifier:
 * 1. Account fingerprint stability (blocks bot switch / drift);
 * 2. Stable `scopeKey` (display chatLabel renames allowed, scope/topic drift blocked);
 * 3. Reply window TTL when `back === "reply"` (never silently downgrades to proactive send).
 */
export function verifySendChecked(args: {
  fresh: WorldBindingRecord;
  deliveryRecord: WorldDeliveryRecord;
  currentFingerprint: string;
  nowMs: number;
  simulateTargetDrift?: "account" | "scope";
  checkReplyTtl?: boolean;
  source?: "inbound_reply" | "desktop_sync";
  isOfflineCatchUp?: boolean;
  offlineAgeMs?: number;
  maxPassiveReplyAgeMs?: number;
  contextLabel?: string;
}): SendCheckedOutcome {
  const label = args.contextLabel ?? "本次投递";
  if (
    args.simulateTargetDrift === "account" ||
    args.currentFingerprint !== args.deliveryRecord.accountFingerprint
  ) {
    return {
      ok: false,
      state: "blocked_target_changed",
      reason: `目标机器人账号指纹已变更，已拦截${label}以防止错发到其他账号。`,
    };
  }
  if (
    args.simulateTargetDrift === "scope" ||
    args.fresh.scopeKey !== args.deliveryRecord.scopeKey
  ) {
    return {
      ok: false,
      state: "blocked_target_changed",
      reason: `目标群聊或话题路径已漂移（scopeKey 不一致），已拦截${label}。`,
    };
  }
  const isPassiveInboundReply = args.source === "inbound_reply" || args.checkReplyTtl === true;
  if (isPassiveInboundReply && args.fresh.chatKind === "group") {
    const tracked = offlinePassiveMetaByDeliveryId.get(args.deliveryRecord.id);
    const isOffline = args.isOfflineCatchUp ?? tracked?.isOfflineCatchUp ?? false;
    const ageMs = args.offlineAgeMs ?? tracked?.offlineAgeMs ?? 0;
    const maxAgeMs =
      args.maxPassiveReplyAgeMs ??
      tracked?.maxPassiveReplyAgeMs ??
      DEFAULT_MAX_PASSIVE_OFFLINE_REPLY_AGE_MS;
    if (isOffline && ageMs > maxAgeMs) {
      return {
        ok: false,
        state: "reply_expired",
        reason: `stale_offline_reply_blocked: 该群消息来自离线补拉（已滞后 ${Math.round(ageMs / 60_000)} 分钟，超过 ${Math.round(maxAgeMs / 60_000)} 分钟被动回复时效窗口），已禁止群内自动补回复。`,
      };
    }
  }
  if (
    args.checkReplyTtl &&
    args.fresh.back === "reply" &&
    args.deliveryRecord.replyExpiresAtMs !== undefined &&
    args.nowMs > args.deliveryRecord.replyExpiresAtMs
  ) {
    return {
      ok: false,
      state: "reply_expired",
      reason: "原消息回复窗口已过期，已停止投递（绝不静默降级为主动发送）。",
    };
  }
  return { ok: true };
}

// ---- Low-Level Outbound Delivery ----

async function sendViaLiveTransport(
  port: DeliveryPort,
  args: DeliverOutboundArgs,
): Promise<{
  transportDelivered?: boolean;
  transportError?: string;
  remoteMessageId?: string;
  msgIdx?: string;
  platformMessageIds?: WorldTransportOutboundMessageRef[];
  uploadedAttachments?: WorldHistoryAttachment[];
}> {
  const { binding, chatId, threadId, replyToMessageId, text, markdown, attachments, buttons, metadata } =
    args;
  const activeTransport = port.transportSupervisor.getTransport(binding.platform, binding.botId);
  if (!activeTransport) return {};

  const contextToken = port.wechatContextTokens.get(binding.scopeKey);
  const sendRes = await port.transportSupervisor.sendMessage(binding.platform, binding.botId, {
    scopeKey: binding.scopeKey,
    chatKind: binding.chatKind,
    chatId,
    ...(threadId ? { threadId } : {}),
    ...(replyToMessageId ? { replyToMessageId } : {}),
    text,
    markdown,
    mode: replyToMessageId ? "reply" : "send",
    ...(attachments && attachments.length > 0 ? { attachments } : {}),
    ...(buttons && buttons.length > 0 ? { buttons } : {}),
    ...(metadata && Object.keys(metadata).length > 0 ? { metadata } : {}),
    ...(contextToken ? { contextToken } : {}),
  });

  if (sendRes.uncertain) {
    throw new Error(sendRes.errorMessage || "ETIMEDOUT: uncertain transport outcome");
  }
  if (!sendRes.ok) {
    const transportError = sendRes.errorMessage || sendRes.errorCode || "send_failed";
    port.recordActivity({
      kind: "delivery",
      status: "error",
      platform: binding.platform,
      scopeKey: binding.scopeKey,
      chatLabel: binding.chatLabel,
      sessionId: binding.sessionId,
      summary: `「${binding.chatLabel}」实时通道发送失败（${sendRes.errorCode ?? "send_failed"}）`,
      ...(sendRes.errorMessage ? { detail: sendRes.errorMessage } : {}),
    });
    port.log(
      `[world] live transport send failed (${binding.platform}:${binding.botId}): ${sendRes.errorCode ?? "unknown"} ${sendRes.errorMessage ?? ""}`,
    );
    return { transportDelivered: false, transportError };
  }

  return {
    transportDelivered: true,
    ...(sendRes.remoteMessageId ? { remoteMessageId: sendRes.remoteMessageId } : {}),
    ...(sendRes.msgIdx ? { msgIdx: sendRes.msgIdx } : {}),
    ...(sendRes.platformMessageIds && sendRes.platformMessageIds.length > 0
      ? { platformMessageIds: sendRes.platformMessageIds }
      : {}),
    ...(sendRes.attachments && sendRes.attachments.length > 0
      ? { uploadedAttachments: sendRes.attachments }
      : {}),
  };
}

function recordOutboundQuoteRefs(
  messagingHistory: MessagingHistory,
  scopeKey: string,
  fallbackId: string,
  text: string,
  botLabel: string,
  liveRes: {
    remoteMessageId?: string;
    msgIdx?: string;
    platformMessageIds?: WorldTransportOutboundMessageRef[];
    uploadedAttachments?: WorldHistoryAttachment[];
  },
): void {
  const allAttNames = (liveRes.uploadedAttachments ?? [])
    .map((a) => a.fileName?.trim() || a.label?.trim() || "")
    .filter((s) => s.length > 0);
  if (liveRes.platformMessageIds && liveRes.platformMessageIds.length > 0) {
    for (const ref of liveRes.platformMessageIds) {
      const refAtts = ref.fileName ? [ref.fileName] : ref.kind === "text" && allAttNames.length > 0 ? allAttNames : undefined;
      const refText = ref.kind === "text" ? text : "";
      recordMessageQuoteRef(messagingHistory, scopeKey, [ref.messageId, ref.msgIdx], {
        id: ref.messageId,
        senderName: botLabel,
        text: refText,
        ...(refAtts ? { attachments: refAtts } : {}),
      });
    }
  }
  const primaryId = liveRes.remoteMessageId || fallbackId;
  recordMessageQuoteRef(messagingHistory, scopeKey, [liveRes.remoteMessageId, liveRes.msgIdx, fallbackId], {
    id: primaryId,
    senderName: botLabel,
    text,
    ...(allAttNames.length > 0 ? { attachments: allAttNames } : {}),
  });
}

/** Dispatches an outbound message through the active live transport and records receipt/activity/history. */
export async function deliverOutbound(
  port: DeliveryPort,
  args: DeliverOutboundArgs,
): Promise<WorldOutboxReceipt> {
  const { binding, chatId, threadId, replyToMessageId, text, markdown, activitySummary } = args;
  const nowMs = port.now();
  const id = `out_${randomUUID().slice(0, 12)}`;
  const liveRes = await sendViaLiveTransport(port, args);

  const receipt: WorldOutboxReceipt = {
    id,
    scopeKey: binding.scopeKey,
    platform: binding.platform,
    botId: binding.botId,
    chatId,
    ...(threadId ? { threadId } : {}),
    ...(replyToMessageId ? { replyToMessageId } : {}),
    sessionId: binding.sessionId,
    text,
    markdown,
    deliveredAt: new Date(nowMs).toISOString(),
    ...(liveRes.transportDelivered !== undefined ? { transportDelivered: liveRes.transportDelivered } : {}),
    ...(liveRes.transportError ? { transportError: liveRes.transportError } : {}),
    ...(liveRes.remoteMessageId ? { remoteMessageId: liveRes.remoteMessageId } : {}),
    ...(liveRes.uploadedAttachments ? { attachments: liveRes.uploadedAttachments } : {}),
  };

  port.outbox.push(receipt);
  while (port.outbox.length > MAX_OUTBOX_ENTRIES) {
    port.outbox.shift();
  }
  port.bumpOutbound(receipt.deliveredAt);

  const preview = port.formatActivityPreview ? port.formatActivityPreview(text) : undefined;
  port.recordActivity({
    kind: "outbound",
    status: liveRes.transportDelivered === false ? "error" : "ok",
    platform: binding.platform,
    scopeKey: binding.scopeKey,
    chatLabel: binding.chatLabel,
    sessionId: binding.sessionId,
    summary:
      activitySummary ?? `已向 ${PLATFORM_LABELS[binding.platform]}「${binding.chatLabel}」送达回复`,
    ...(preview ? { detail: preview } : {}),
    at: receipt.deliveredAt,
  });

  const botLabel = resolveBotDisplayName(port.worldState, binding.platform, binding.botId);
  recordOutboundQuoteRefs(port.messagingHistory, binding.scopeKey, id, text, botLabel, liveRes);

  if (port.messagingHistory.getPolicy(binding.scopeKey).retain) {
    port.messagingHistory.append(
      {
        scopeKey: binding.scopeKey,
        eventId: liveRes.remoteMessageId || id,
        platform: binding.platform,
        senderId: `bot:${binding.botId}`,
        senderLabel: botLabel,
        direction: "outbound",
        body: text,
        ...(liveRes.uploadedAttachments ? { attachments: liveRes.uploadedAttachments } : {}),
        createdAtMs: nowMs,
      },
      nowMs,
    );
  }

  return receipt;
}

// ---- Transport Status, QQ Permissions & Inbound History ----

export function recordQQBotStatePermissionsInMap(
  scopePlatformPermissions: Map<string, ScopePlatformPermissionState>,
  scopeKey: string,
  d: Record<string, unknown>,
): void {
  const receiveScope =
    typeof d.recv_msg_setting === "string"
      ? d.recv_msg_setting
      : typeof d.receive_mode === "string"
        ? d.receive_mode
        : typeof d.recv_scope === "string"
          ? d.recv_scope
          : typeof d.receive_scope === "string"
            ? d.receive_scope
            : undefined;
  const observeAll =
    receiveScope === "all" ||
    receiveScope === "mention_and_context" ||
    d.receive_all === true ||
    d.all_messages === true
      ? true
      : receiveScope === "only_mention" || receiveScope === "mention"
        ? false
        : undefined;
  const proactiveSend =
    d.allow_proactive_msg === true ||
    d.allow_proactive_msg === 1 ||
    d.push_enabled === true ||
    d.proactive_msg === true ||
    d.proactive_enabled === true ||
    d.active_msg_enabled === true
      ? true
      : d.allow_proactive_msg === false ||
          d.allow_proactive_msg === 0 ||
          d.push_enabled === false ||
          d.proactive_msg === false
        ? false
        : undefined;
  const rawAdmin = isRecord(d.admin_permissions) ? d.admin_permissions : null;
  const adminPermissions = rawAdmin
    ? Object.fromEntries(
        Object.entries(rawAdmin).filter(([, v]) => typeof v === "boolean") as Array<
          [string, boolean]
        >,
      )
    : undefined;
  if (
    observeAll === undefined &&
    proactiveSend === undefined &&
    !receiveScope &&
    (!adminPermissions || Object.keys(adminPermissions).length === 0)
  ) {
    return;
  }
  const prev = scopePlatformPermissions.get(scopeKey) ?? {};
  scopePlatformPermissions.set(scopeKey, {
    ...prev,
    ...(observeAll !== undefined ? { observeAll } : {}),
    ...(proactiveSend !== undefined ? { proactiveSend } : {}),
    ...(receiveScope ? { receiveScope } : {}),
    ...(adminPermissions && Object.keys(adminPermissions).length > 0 ? { adminPermissions } : {}),
  });
}

/** Queries live QQ `bot_state` permissions for all known group scopes of `botId`. */
export async function refreshLiveQQGroupPermissions(
  port: TransportStatusPort,
  botId: string,
): Promise<void> {
  const groupScopes = new Set<string>();
  for (const b of port.worldState.listBindings()) {
    if (b.platform === "qq" && b.botId === botId && b.chatKind === "group") {
      groupScopes.add(b.scopeKey);
    }
  }
  for (const d of port.worldState.listDiscoveredScopes()) {
    if (d.platform === "qq" && d.botId === botId && d.chatKind === "group") {
      groupScopes.add(d.scopeKey);
    }
  }
  for (const scopeKey of groupScopes) {
    const chatId = scopeKey.split("/")[3]?.trim();
    if (!chatId) continue;
    try {
      const res = await port.transportSupervisor.callAction("qq", botId, {
        scopeKey,
        chatId,
        chatKind: "group",
        action: "qq.group.state",
      });
      if (res.ok && res.result) {
        recordQQBotStatePermissionsInMap(port.scopePlatformPermissions, scopeKey, res.result);
      }
    } catch {
      // Best-effort background refresh
    }
  }
}

/** Records deduplicated transport connectivity transitions and triggers QQ permission refresh. */
export function handleTransportStatusChange(
  port: TransportStatusPort,
  status: WorldTransportStatusInfo,
): void {
  const key = `${status.platform}:${status.botId}`;
  if (status.mode === "live") {
    port.liveTransportSeenBots.add(key);
    if (status.platform === "qq" && status.state === "connected") {
      void refreshLiveQQGroupPermissions(port, status.botId);
    }
  } else if (!port.liveTransportSeenBots.has(key)) {
    return;
  }

  const sig = `${status.mode}|${status.state}|${status.reconnectAttempts}|${status.lastError ?? ""}`;
  if (port.lastTransportStatusSig.get(key) === sig) return;
  port.lastTransportStatusSig.set(key, sig);

  const botLabel = status.identityLabel || status.botId;
  const platformLabel = PLATFORM_LABELS[status.platform];
  let entryStatus: WorldActivityEntry["status"] = "info";
  let summary: string;
  switch (status.state) {
    case "connected":
      entryStatus = "ok";
      summary = `${platformLabel} 机器人（${botLabel}）实时连接已就绪`;
      break;
    case "connecting":
      summary = `${platformLabel} 机器人（${botLabel}）正在建立实时连接`;
      break;
    case "reconnecting":
      entryStatus = "warning";
      summary = `${platformLabel} 机器人（${botLabel}）正在自动重连（第 ${status.reconnectAttempts} 次）`;
      break;
    case "error":
      entryStatus = "error";
      summary = `${platformLabel} 机器人（${botLabel}）实时连接异常`;
      break;
    case "disconnected":
      summary = `${platformLabel} 机器人（${botLabel}）实时连接已断开`;
      break;
    default:
      summary = `${platformLabel} 机器人（${botLabel}）已切换为演示/离线模式`;
      break;
  }

  port.recordActivity({
    kind: "transport",
    status: entryStatus,
    platform: status.platform,
    summary,
    ...(status.lastError ? { detail: status.lastError } : {}),
  });
}

/** Appends a non-sensitive inbound message to local messaging history when retention is enabled. */
export function recordInboundHistory(
  messagingHistory: MessagingHistory,
  scopeKey: string,
  frame: NormalizedFrame,
  binding: WorldBindingRecord,
  isSensitive?: (text: string) => boolean,
): void {
  if (isSensitive?.(frame.text)) return;
  const policy = messagingHistory.getPolicy(scopeKey);
  if (!policy.retain) return;
  const body =
    frame.text.trim() ||
    frame.historyAttachments.map((a) => `[${a.label}]`).join(" ") ||
    (frame.mentioned ? "[@提及]" : "");
  if (!body && frame.historyAttachments.length === 0) return;
  messagingHistory.append(
    {
      scopeKey,
      eventId: frame.eventId,
      platform: binding.platform,
      senderId: frame.senderId,
      ...(frame.senderLabel ? { senderLabel: frame.senderLabel } : {}),
      direction: "inbound",
      body,
      ...(frame.historyAttachments.length > 0 ? { attachments: frame.historyAttachments } : {}),
      createdAtMs: frame.timestampMs,
    },
    frame.timestampMs,
  );
}
