/**
 * Laptop Offline Catch-Up Storm Governance & Persistent Transport Watermarks.
 *
 * Responsibilities:
 * - Throttled watermark persistence (`TransportWatermarkTracker`, 2s default buffer + immediate flush)
 * - Cold-start catch-up decision state machine (`skip_to_now` | `digest_batch` | `replay_recent`)
 * - 4,000-char hard-capped Offline Catch-Up Digest Envelope (`buildOfflineDigestEnvelope`)
 * - Generic `fetchHistory` catch-up fallback for Feishu (zero edits to `src/transports/feishu/`)
 * - Honest gap reporting for platforms without remote history (QQ)
 *
 * Strict DAG: imports ONLY `../shared/`, `../storage/`, `../transports/`, `./runtime-bridge.js`,
 * and `./account-settings.js`. ZERO imports from `controller.ts` or `lifecycle.ts`.
 */
import type { MessagingHistory, WorldGlobalSettings, WorldState } from "../storage/index.js";
import type {
  WorldPlatformTransport,
  WorldTransportInboundPayload,
  WorldTransportWatermarkUpdate,
} from "../transports/index.js";
import {
  normalizeWorldOfflineCatchUpMode,
  normalizeWorldOfflineDigestTarget,
  type WorldAccountRecord,
  type WorldActivityEntry,
  type WorldBindingRecord,
  type WorldChatKind,
  type WorldOfflineCatchUpMode,
  type WorldOfflineDigestTarget,
  type WorldPlatform,
  type WorldTransportWatermarkRecord,
  type WorldWatermarkCursorType,
} from "../shared/vocabulary.js";
import { listBotControllers } from "./account-settings.js";
import {
  isRecord,
  isSensitiveOrControlText,
  normalizePlatformFrame,
  parseScopeKey,
  PLATFORM_LABELS,
  recordInboundHistory,
  resolveScopeAndBindings,
  type ActivityRecordInput,
  type NormalizedFrame,
  type WorldIngestRequest,
  type WorldIngestResult,
  type WorldProactiveSendArgs,
  type WorldProactiveSendResult,
} from "./runtime-bridge.js";

export const DEFAULT_WATERMARK_FLUSH_MS = 2_000;
export const DEFAULT_CATCHUP_GRACE_MS = 60_000;
export const DEFAULT_MAX_REPLAY_AGE_MS = 2 * 60 * 60 * 1000;
export const DEFAULT_MAX_REPLAY_COUNT = 5;
export const DEFAULT_MAX_PASSIVE_REPLY_AGE_MS = 15 * 60 * 1000;
export const OFFLINE_DIGEST_MAX_CHARS = 4_000;

export interface ResolvedOfflineCatchUpPolicy {
  mode: WorldOfflineCatchUpMode;
  catchUpGraceMs: number;
  maxReplayAgeMs: number;
  maxReplayCount: number;
  maxPassiveReplyAgeMs: number;
  digestTarget: WorldOfflineDigestTarget;
}

export interface OfflineDigestItem {
  eventId: string;
  senderLabel: string;
  text: string;
  timestampMs: number;
}

export interface OfflineCatchUpPort {
  worldState: WorldState;
  messagingHistory: MessagingHistory;
  watermarkTracker: TransportWatermarkTracker;
  now: () => number;
  log: (line: string) => void;
  recordActivity: (input: ActivityRecordInput) => WorldActivityEntry;
  rememberEvent: (scopeKey: string, eventId: string) => void;
  ingestFrame: (req: WorldIngestRequest) => Promise<WorldIngestResult>;
  sendProactiveMessage: (args: WorldProactiveSendArgs) => Promise<WorldProactiveSendResult>;
}

export interface ColdStartCatchUpSummary {
  triggered: boolean;
  reason: "first_baseline" | "within_grace" | "governed" | "no_items";
  offlineDurationMs: number;
  totalItems: number;
  scopesProcessed: number;
  dispatchedTurns: number;
}

// ---- Throttled Watermark Persistence ----

interface PendingWatermarkEntry {
  accountName: string;
  platform: WorldPlatform;
  scopeKey: string;
  cursorType: WorldWatermarkCursorType;
  cursorValue: string;
  seenIds: string[];
  lastOnlineAt: string;
}

export class TransportWatermarkTracker {
  private readonly pending = new Map<string, PendingWatermarkEntry>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly worldState: WorldState,
    private readonly now: () => number = () => Date.now(),
    private readonly flushDelayMs: number = DEFAULT_WATERMARK_FLUSH_MS,
  ) {}

  enqueue(input: {
    accountName: string;
    platform: WorldPlatform;
    scopeKey?: string;
    cursorType: WorldWatermarkCursorType;
    cursorValue: string;
    seenIds?: string[];
    lastOnlineAt?: string;
  }): void {
    const accountName = input.accountName.trim();
    const scopeKey = input.scopeKey?.trim() || "*";
    if (!accountName || !input.cursorValue.trim()) return;

    const key = `${accountName}::${scopeKey}`;
    const existing = this.pending.get(key);
    const mergedSeen = existing
      ? [...new Set([...existing.seenIds, ...(input.seenIds ?? [])])].slice(-200)
      : [...(input.seenIds ?? [])].slice(-200);
    this.pending.set(key, {
      accountName,
      platform: input.platform,
      scopeKey,
      cursorType: input.cursorType,
      cursorValue: input.cursorValue.trim(),
      seenIds: mergedSeen,
      lastOnlineAt: input.lastOnlineAt ?? new Date(this.now()).toISOString(),
    });
    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flushAll();
    }, Math.max(10, this.flushDelayMs));
    if (typeof this.flushTimer === "object" && "unref" in this.flushTimer) {
      (this.flushTimer as { unref?: () => void }).unref?.();
    }
  }

  flushAll(): number {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.pending.size === 0) return 0;
    const entries = [...this.pending.values()];
    this.pending.clear();
    let count = 0;
    for (const entry of entries) {
      try {
        this.worldState.upsertTransportWatermark({
          accountName: entry.accountName,
          platform: entry.platform,
          scopeKey: entry.scopeKey,
          cursorType: entry.cursorType,
          cursorValue: entry.cursorValue,
          seenIds: entry.seenIds,
          lastOnlineAt: entry.lastOnlineAt,
          updatedAt: new Date(this.now()).toISOString(),
        });
        count += 1;
      } catch {
        // Non-fatal persistence safeguard
      }
    }
    return count;
  }

  recordSnapshots(
    accountName: string,
    platform: WorldPlatform,
    snapshot: WorldTransportWatermarkUpdate | WorldTransportWatermarkUpdate[] | null | undefined,
    immediate = false,
  ): void {
    if (!snapshot) return;
    const list = Array.isArray(snapshot) ? snapshot : [snapshot];
    for (const item of list) {
      this.enqueue({
        accountName,
        platform,
        scopeKey: item.scopeKey,
        cursorType: item.cursorType,
        cursorValue: item.cursorValue,
        seenIds: item.seenIds,
      });
    }
    if (immediate) this.flushAll();
  }

  dispose(): number {
    return this.flushAll();
  }
}

// ---- Policy Resolution & Offline Digest Builder ----

function positiveFinite(raw: unknown, fallback: number): number {
  const num = Number(raw);
  return Number.isFinite(num) && num >= 0 ? Math.floor(num) : fallback;
}

/** Resolves effective offline catch-up policy for a scope (binding -> account -> platform/chatKind -> global). */
export function resolveOfflineCatchUpPolicy(args: {
  binding?: WorldBindingRecord | null;
  account?: WorldAccountRecord | null;
  platform: WorldPlatform;
  chatKind: WorldChatKind;
  globalSettings: WorldGlobalSettings;
}): ResolvedOfflineCatchUpPolicy {
  const { binding, account, platform, chatKind, globalSettings } = args;
  const accCfg = isRecord(account?.config) ? account.config : {};
  const nestedCfg = isRecord(accCfg.offlineCatchUpConfig) ? accCfg.offlineCatchUpConfig : {};

  const mode: WorldOfflineCatchUpMode =
    binding?.offlineCatchUp ??
    account?.offlineCatchUp ??
    normalizeWorldOfflineCatchUpMode(nestedCfg.mode) ??
    (chatKind === "private"
      ? "replay_recent"
      : platform === "github"
        ? "digest_batch"
        : (globalSettings.defaultOfflineCatchUp ?? "skip_to_now"));

  const catchUpGraceMs = positiveFinite(
    nestedCfg.catchUpGraceMs ?? accCfg.catchUpGraceMs,
    globalSettings.catchUpGraceMs ?? DEFAULT_CATCHUP_GRACE_MS,
  );
  const maxReplayAgeMs = positiveFinite(
    nestedCfg.maxReplayAgeMs ?? accCfg.maxReplayAgeMs,
    DEFAULT_MAX_REPLAY_AGE_MS,
  );
  const maxReplayCount = Math.max(
    1,
    positiveFinite(nestedCfg.maxReplayCount ?? accCfg.maxReplayCount, DEFAULT_MAX_REPLAY_COUNT),
  );
  const maxPassiveReplyAgeMs = positiveFinite(
    nestedCfg.maxPassiveReplyAgeMs ?? accCfg.maxPassiveReplyAgeMs,
    DEFAULT_MAX_PASSIVE_REPLY_AGE_MS,
  );
  const digestTarget: WorldOfflineDigestTarget =
    normalizeWorldOfflineDigestTarget(nestedCfg.digestTarget ?? accCfg.digestTarget) ?? "in_scope";

  return {
    mode,
    catchUpGraceMs,
    maxReplayAgeMs,
    maxReplayCount,
    maxPassiveReplyAgeMs,
    digestTarget,
  };
}

function formatDigestClock(tsMs: number): string {
  const d = new Date(tsMs);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function formatDigestLine(item: OfflineDigestItem): string {
  const clean = item.text.replace(/\s+/g, " ").trim();
  const preview = clean.length > 220 ? `${clean.slice(0, 219)}…` : clean || "(空消息)";
  return `- [${formatDigestClock(item.timestampMs)}] ${item.senderLabel}: ${preview}`;
}

/**
 * Compresses N offline items into 1 structured Chinese/Markdown digest envelope.
 * Strictly enforces a hard cap (default 4,000 chars), keeping head + tail items on truncation
 * and hinting `world_read_history` for full details.
 */
export function buildOfflineDigestEnvelope(args: {
  scopeKey: string;
  chatLabel: string;
  platform: WorldPlatform;
  offlineDurationMs: number;
  items: readonly OfflineDigestItem[];
  maxChars?: number;
}): string {
  const maxChars = Math.max(400, Math.floor(args.maxChars ?? OFFLINE_DIGEST_MAX_CHARS));
  const mins = Math.max(1, Math.round(args.offlineDurationMs / 60_000));
  const header = [
    `📥 **离线期间消息汇总（共 ${args.items.length} 条，离线约 ${mins} 分钟）**`,
    `来源：${PLATFORM_LABELS[args.platform]} · ${args.chatLabel}`,
    "",
  ].join("\n");

  const lines = args.items.map(formatDigestLine);
  const full = `${header}${lines.join("\n")}`;
  if (full.length <= maxChars) return full;

  let headCount = Math.min(Math.ceil(lines.length / 2), 12);
  let tailCount = Math.min(lines.length - headCount, 8);
  while (headCount + tailCount > 2) {
    const omitted = Math.max(1, lines.length - headCount - tailCount);
    const ellipsis = `...（中间省略 ${omitted} 条，可调用 world_read_history 查看完整本地记录）...`;
    const candidate = [
      header.trimEnd(),
      ...lines.slice(0, headCount),
      ellipsis,
      ...lines.slice(lines.length - tailCount),
    ].join("\n");
    if (candidate.length <= maxChars) return candidate;
    if (headCount >= tailCount && headCount > 1) headCount -= 1;
    else if (tailCount > 1) tailCount -= 1;
    else break;
  }

  const omitted = Math.max(1, lines.length - 2);
  const fallback = [
    header.trimEnd(),
    lines[0] ?? "",
    `...（中间省略 ${omitted} 条，可调用 world_read_history 查看完整本地记录）...`,
    lines[lines.length - 1] ?? "",
  ].join("\n");
  return fallback.length <= maxChars ? fallback : fallback.slice(0, maxChars);
}

// ---- Generic Feishu `fetchHistory` Catch-Up Fallback ----

async function collectFeishuHistoryCatchUp(args: {
  port: OfflineCatchUpPort;
  accountName: string;
  platform: WorldPlatform;
  botId: string;
  transport: WorldPlatformTransport;
  watermarks: WorldTransportWatermarkRecord[];
  boundScopes: Array<{ scopeKey: string; chatKind: WorldChatKind }>;
  offlineDurationMs: number;
  nowMs: number;
}): Promise<WorldTransportInboundPayload[]> {
  if (args.platform !== "feishu" || !args.transport.fetchHistory) return [];
  const wmByScope = new Map<string, WorldTransportWatermarkRecord>();
  for (const wm of args.watermarks) {
    if (wm.cursorType === "feishu_msg_id" && wm.scopeKey !== "*") {
      wmByScope.set(wm.scopeKey, wm);
    }
  }

  const out: WorldTransportInboundPayload[] = [];
  for (const scope of args.boundScopes) {
    const wm = wmByScope.get(scope.scopeKey);
    if (!wm) continue;
    const parsed = parseScopeKey(scope.scopeKey, "feishu", args.botId, scope.chatKind);
    const hist = await args.transport
      .fetchHistory({
        scopeKey: scope.scopeKey,
        chatId: parsed.chatId,
        chatKind: scope.chatKind,
        ...(parsed.threadId ? { threadId: parsed.threadId } : {}),
        limit: 50,
      })
      .catch(() => null);
    if (!hist?.ok || !hist.supported || hist.messages.length === 0) continue;

    const lastIdx = hist.messages.findIndex((m) => m.eventId === wm.cursorValue);
    const lastOnlineMs = Date.parse(wm.lastOnlineAt);
    const missed =
      lastIdx >= 0
        ? hist.messages.slice(lastIdx + 1)
        : hist.messages.filter((m) => !Number.isFinite(lastOnlineMs) || m.createdAtMs > lastOnlineMs);

    let newestMsgId: string | undefined;
    for (const msg of missed) {
      if (msg.eventId) newestMsgId = msg.eventId;
      if (msg.direction !== "inbound") continue;
      out.push({
        platform: "feishu",
        botId: args.botId,
        scopeKey: scope.scopeKey,
        isOfflineCatchUp: true,
        offlineAgeMs: Math.max(0, args.nowMs - msg.createdAtMs),
        frame: {
          header: { event_type: "im.message.receive_v1", app_id: args.botId },
          event: {
            sender: { sender_type: "user", sender_id: { open_id: msg.senderId } },
            message: {
              message_id: msg.eventId,
              chat_id: parsed.chatId,
              chat_type: scope.chatKind === "private" ? "p2p" : "group",
              message_type: "text",
              content: JSON.stringify({ text: msg.body }),
              create_time: String(msg.createdAtMs),
            },
          },
        },
      });
    }
    if (newestMsgId) {
      args.port.watermarkTracker.enqueue({
        accountName: args.accountName,
        platform: "feishu",
        scopeKey: scope.scopeKey,
        cursorType: "feishu_msg_id",
        cursorValue: newestMsgId,
      });
    }
  }
  return out;
}

// ---- Synthetic Digest Frame Builder & Owner DM Lookup ----

function buildSyntheticDigestFrame(args: {
  platform: WorldPlatform;
  botId: string;
  scopeKey: string;
  chatKind: WorldChatKind;
  chatLabel: string;
  digestText: string;
  nowMs: number;
}): Record<string, unknown> {
  const parsed = parseScopeKey(args.scopeKey, args.platform, args.botId, args.chatKind);
  const eventId = `offline_digest_${args.nowMs}`;

  if (args.platform === "telegram") {
    return {
      update_id: args.nowMs,
      message: {
        message_id: args.nowMs,
        chat: {
          id: parsed.chatId,
          type: args.chatKind === "private" ? "private" : "supergroup",
          title: args.chatLabel,
        },
        ...(parsed.threadId ? { message_thread_id: Number(parsed.threadId) || parsed.threadId } : {}),
        from: { id: "system_catchup", first_name: "离线汇总" },
        date: Math.floor(args.nowMs / 1000),
        text: args.digestText,
      },
    };
  }
  if (args.platform === "github") {
    const [owner = "owner", repo = "repo"] = parsed.chatId.split("/");
    return {
      owner,
      repo,
      number: Number(parsed.threadId) || 1,
      resourceKind: parsed.githubResourceKind ?? "issue",
      commentId: eventId,
      authorLogin: "offline-digest",
      authorId: "system_catchup",
      body: args.digestText,
      mentioned: true,
      createdAt: new Date(args.nowMs).toISOString(),
    };
  }
  if (args.platform === "discord") {
    return {
      id: eventId,
      channel_id: parsed.threadId ?? parsed.chatId,
      author: { id: "system_catchup", username: "离线汇总" },
      content: args.digestText,
      timestamp: new Date(args.nowMs).toISOString(),
    };
  }
  if (args.platform === "feishu") {
    return {
      header: { event_type: "im.message.receive_v1", app_id: args.botId },
      event: {
        sender: { sender_type: "user", sender_id: { open_id: "system_catchup" } },
        message: {
          message_id: eventId,
          chat_id: parsed.chatId,
          chat_type: args.chatKind === "private" ? "p2p" : "group",
          message_type: "text",
          content: JSON.stringify({ text: args.digestText }),
          create_time: String(args.nowMs),
        },
      },
    };
  }
  return {
    id: eventId,
    chatId: parsed.chatId,
    chatKind: args.chatKind,
    senderId: "system_catchup",
    senderLabel: "离线汇总",
    text: args.digestText,
    mentioned: true,
    timestampMs: args.nowMs,
  };
}

function findTrustedOwnerDmScope(
  worldState: WorldState,
  platform: WorldPlatform,
  botId: string,
): string | null {
  const controllers = listBotControllers(worldState, platform, botId);
  if (controllers.length === 0) return null;
  const bindings = worldState.listBindings().filter((b) => b.enabled && b.chatKind === "private");
  for (const ctrl of controllers) {
    if (ctrl.sourceScopeKey && ctrl.sourceScopeKey.includes("/private/")) {
      return ctrl.sourceScopeKey;
    }
    const matchingBinding = bindings.find(
      (b) => b.platform === platform && b.botId === botId && b.scopeKey.endsWith(`/${ctrl.senderId}`),
    );
    if (matchingBinding) return matchingBinding.scopeKey;
  }
  const anyPrivate = bindings.find((b) => b.platform === platform && b.botId === botId);
  return anyPrivate?.scopeKey ?? null;
}

// ---- Main Cold-Start Governance Orchestrator ----

interface PreparedCatchUpItem {
  payload: WorldTransportInboundPayload;
  normalized: NormalizedFrame;
  scopeKey: string;
  offlineAgeMs: number;
}

function prepareGroupedCatchUpItems(
  port: OfflineCatchUpPort,
  batch: readonly WorldTransportInboundPayload[],
  offlineDurationMs: number,
  nowMs: number,
): Map<string, PreparedCatchUpItem[]> {
  const grouped = new Map<string, PreparedCatchUpItem[]>();
  for (const payload of batch) {
    const req: WorldIngestRequest = {
      platform: payload.platform,
      botId: payload.botId,
      ...(payload.scopeKey ? { scopeKey: payload.scopeKey } : {}),
      ...(payload.chatLabel ? { chatLabel: payload.chatLabel } : {}),
      ...(payload.quotedMessage ? { quotedMessage: payload.quotedMessage } : {}),
      frame: payload.frame,
    };
    const normalized = normalizePlatformFrame(req, nowMs);
    if (!normalized) continue;
    const { scopeKey } = resolveScopeAndBindings(port.worldState, payload.scopeKey, normalized);
    const ageMs =
      typeof payload.offlineAgeMs === "number" && Number.isFinite(payload.offlineAgeMs)
        ? Math.max(0, payload.offlineAgeMs)
        : Math.max(0, nowMs - normalized.timestampMs || offlineDurationMs);
    const list = grouped.get(scopeKey) ?? [];
    list.push({ payload, normalized, scopeKey, offlineAgeMs: ageMs });
    grouped.set(scopeKey, list);
  }
  return grouped;
}

function retainCatchUpItemsLocally(
  port: OfflineCatchUpPort,
  scopeKey: string,
  items: readonly PreparedCatchUpItem[],
  binding: WorldBindingRecord | null,
): void {
  for (const item of items) {
    port.rememberEvent(scopeKey, item.normalized.eventId);
    if (binding) {
      recordInboundHistory(port.messagingHistory, scopeKey, item.normalized, binding, isSensitiveOrControlText);
    } else if (port.messagingHistory.getPolicy(scopeKey).retain) {
      port.messagingHistory.append(
        {
          scopeKey,
          eventId: item.normalized.eventId,
          platform: item.normalized.platform,
          senderId: item.normalized.senderId,
          ...(item.normalized.senderLabel ? { senderLabel: item.normalized.senderLabel } : {}),
          direction: "inbound",
          body: item.normalized.text,
          createdAtMs: item.normalized.timestampMs,
        },
        item.normalized.timestampMs,
      );
    }
  }
}

async function governSingleScopeCatchUp(args: {
  port: OfflineCatchUpPort;
  account: WorldAccountRecord | null;
  platform: WorldPlatform;
  botId: string;
  scopeKey: string;
  items: PreparedCatchUpItem[];
  offlineDurationMs: number;
  nowMs: number;
}): Promise<number> {
  const { port, account, platform, botId, scopeKey, items, offlineDurationMs, nowMs } = args;
  const binding =
    port.worldState.listBindings().find((b) => b.enabled && b.scopeKey === scopeKey) ?? null;
  const chatKind = binding?.chatKind ?? items[0]!.normalized.chatKind;
  const chatLabel = binding?.chatLabel ?? items[0]!.normalized.chatLabel;
  const policy = resolveOfflineCatchUpPolicy({
    binding,
    account,
    platform,
    chatKind,
    globalSettings: port.worldState.getGlobalSettings(),
  });

  if (policy.mode === "skip_to_now") {
    retainCatchUpItemsLocally(port, scopeKey, items, binding);
    port.recordActivity({
      kind: "skipped",
      status: "info",
      platform,
      scopeKey,
      chatLabel,
      summary: `离线补拉（skip_to_now）：跳过「${chatLabel}」离线期间的 ${items.length} 条历史消息，未触发 AI 回复`,
    });
    return 0;
  }

  if (policy.mode === "replay_recent") {
    const withinAge = items.filter((item) => item.offlineAgeMs <= policy.maxReplayAgeMs);
    if (withinAge.length === items.length && withinAge.length <= policy.maxReplayCount) {
      let dispatched = 0;
      for (const item of withinAge) {
        const res = await port.ingestFrame({
          platform: item.payload.platform,
          botId: item.payload.botId,
          scopeKey,
          ...(item.payload.chatLabel ? { chatLabel: item.payload.chatLabel } : {}),
          ...(item.payload.quotedMessage ? { quotedMessage: item.payload.quotedMessage } : {}),
          frame: item.payload.frame,
          metadata: {
            isOfflineCatchUp: true,
            offlineAgeMs: item.offlineAgeMs,
            maxPassiveReplyAgeMs: policy.maxPassiveReplyAgeMs,
          },
        });
        if (res.outcome === "dispatched") dispatched += 1;
      }
      return dispatched;
    }
    // Count > maxReplayCount or stale items present -> auto-downgrade to digest_batch!
  }

  retainCatchUpItemsLocally(port, scopeKey, items, binding);
  const digestText = buildOfflineDigestEnvelope({
    scopeKey,
    chatLabel,
    platform,
    offlineDurationMs,
    items: items.map((i) => ({
      eventId: i.normalized.eventId,
      senderLabel: i.normalized.senderLabel || i.normalized.senderId,
      text: i.normalized.text,
      timestampMs: i.normalized.timestampMs,
    })),
  });

  if (policy.digestTarget === "owner_dm") {
    const ownerDmScope = findTrustedOwnerDmScope(port.worldState, platform, botId);
    if (ownerDmScope) {
      await port.sendProactiveMessage({ scopeKey: ownerDmScope, text: digestText });
      port.recordActivity({
        kind: "inbound",
        status: "info",
        platform,
        scopeKey,
        chatLabel,
        summary: `离线补拉汇总（共 ${items.length} 条）已投递至可信主人私聊`,
      });
      return 1;
    }
  }

  if (!binding) return 0;
  const maxAgeMs = items.reduce((acc, i) => Math.max(acc, i.offlineAgeMs), 0);
  const synthFrame = buildSyntheticDigestFrame({
    platform,
    botId,
    scopeKey,
    chatKind,
    chatLabel,
    digestText,
    nowMs,
  });
  const res = await port.ingestFrame({
    platform,
    botId,
    scopeKey,
    chatLabel,
    frame: synthFrame,
    metadata: {
      isOfflineCatchUp: true,
      isOfflineDigest: true,
      offlineAgeMs: maxAgeMs,
      maxPassiveReplyAgeMs: policy.maxPassiveReplyAgeMs,
    },
  });
  return res.outcome === "dispatched" ? 1 : 0;
}

/**
 * Cold-start offline catch-up governor invoked right before a live transport starts polling.
 * Enforces grace window, per-scope storm caps, digest truncation, and watermark updates.
 */
export async function runColdStartCatchUp(args: {
  port: OfflineCatchUpPort;
  platform: WorldPlatform;
  botId: string;
  transport: WorldPlatformTransport;
  watermarks: WorldTransportWatermarkRecord[];
}): Promise<ColdStartCatchUpSummary> {
  const { port, platform, botId, transport, watermarks } = args;
  const nowMs = port.now();
  const account =
    port.worldState.listAccounts().find((a) => a.platform === platform && a.botId === botId) ?? null;
  const globalSettings = port.worldState.getGlobalSettings();

  if (watermarks.length === 0) {
    return {
      triggered: false,
      reason: "first_baseline",
      offlineDurationMs: 0,
      totalItems: 0,
      scopesProcessed: 0,
      dispatchedTurns: 0,
    };
  }

  const latestOnlineMs = watermarks
    .map((w) => Date.parse(w.lastOnlineAt))
    .filter((n) => Number.isFinite(n))
    .sort((a, b) => b - a)[0];
  const offlineDurationMs = Number.isFinite(latestOnlineMs) ? Math.max(0, nowMs - latestOnlineMs!) : 0;
  const accPolicy = resolveOfflineCatchUpPolicy({
    account,
    platform,
    chatKind: "group",
    globalSettings,
  });

  if (offlineDurationMs < accPolicy.catchUpGraceMs) {
    return {
      triggered: false,
      reason: "within_grace",
      offlineDurationMs,
      totalItems: 0,
      scopesProcessed: 0,
      dispatchedTurns: 0,
    };
  }

  const boundScopes = port.worldState
    .listBindings()
    .filter((b) => b.enabled && b.platform === platform && b.botId === botId)
    .map((b) => ({ scopeKey: b.scopeKey, chatKind: b.chatKind }));

  let batch: WorldTransportInboundPayload[] = [];
  if (transport.fetchOfflineCatchUp) {
    batch = await transport.fetchOfflineCatchUp({ watermarks, boundScopes, offlineDurationMs });
  } else if (platform === "feishu") {
    batch = await collectFeishuHistoryCatchUp({
      port,
      accountName: account?.name ?? `${platform}:${botId}`,
      platform,
      botId,
      transport,
      watermarks,
      boundScopes,
      offlineDurationMs,
      nowMs,
    });
  } else if (platform === "qq") {
    const mins = Math.max(1, Math.round(offlineDurationMs / 60_000));
    port.recordActivity({
      kind: "transport",
      status: "info",
      platform: "qq",
      summary: `QQ 机器人（${account?.botLabel ?? botId}）离线约 ${mins} 分钟后重连（QQ 平台不支持远端历史补拉，已从当前时刻继续监听）`,
    });
  }

  if (batch.length === 0) {
    return {
      triggered: true,
      reason: "no_items",
      offlineDurationMs,
      totalItems: 0,
      scopesProcessed: 0,
      dispatchedTurns: 0,
    };
  }

  const grouped = prepareGroupedCatchUpItems(port, batch, offlineDurationMs, nowMs);
  let dispatchedTurns = 0;
  for (const [scopeKey, items] of grouped.entries()) {
    dispatchedTurns += await governSingleScopeCatchUp({
      port,
      account,
      platform,
      botId,
      scopeKey,
      items,
      offlineDurationMs,
      nowMs,
    });
  }

  port.watermarkTracker.flushAll();
  return {
    triggered: true,
    reason: "governed",
    offlineDurationMs,
    totalItems: batch.length,
    scopesProcessed: grouped.size,
    dispatchedTurns,
  };
}
