/**
 * World Turn Progress Feedback (`reaction` / `live_edit`), Usage Telemetry & Shared Turn Port.
 *
 * Responsibilities:
 * - Narrow `TurnDispatcherPort` and `DeferredScopeLatest` shared across turn modules
 * - Reaction progress feedback (`👀` -> `✅`) via `fireTurnProgressReaction`
 * - `live_edit` placeholder controller with throttled step updates, Stop button (`wstop:`),
 *   in-place final reply editing, and clean delete/fallback on `OutboundFilter` drop or `NO_REPLY`
 * - Observed native token usage recording (`recordObservedUsage`)
 *
 * ZERO imports from `controller.ts` or sibling turn modules.
 */
import { randomUUID } from "node:crypto";
import type { AmspRecord } from "@prismshadow/penguin-core";
import { redactDiagnosticSecrets } from "../capabilities/index.js";
import type { MessagingHistory, WorldState } from "../storage/index.js";
import type { WorldTransportSupervisor } from "../transports/index.js";
import type {
  WorldActivityEntry,
  WorldBindingRecord,
  WorldDeliveryRecord,
  WorldDeliveryState,
  WorldExtensionDecision,
  WorldInboundFilterFn,
  WorldOutboundButton,
  WorldOutboundFilterContext,
  WorldOutboundFilterDecision,
  WorldOutboxReceipt,
  WorldPlatform,
  WorldSessionTriggerOrigin,
  WorldTurnProgressMode,
  WorldWorkerRunRecord,
} from "../shared/vocabulary.js";
import type {
  CompiledPersistedInboundRule,
  DeferredScopeBuffer,
} from "./hook-filters.js";
import {
  isRecord,
  isSensitiveOrControlText,
  MAX_OUTBOX_ENTRIES,
  PLATFORM_LABELS,
  safeActivityPreview,
  WATCHER_HARD_MAX_TTL_MS,
  WATCHER_SAFETY_TTL_MS,
  type ActiveSessionTurn,
  type ActivityRecordInput,
  type DeliverOutboundArgs,
  type NormalizedFrame,
  type ObservedNativeUsage,
  type ScopePlatformPermissionState,
  type WorldIngestRequest,
  type WorldSessionChannelsPort,
  type WorldTaskRunnerPort,
} from "./runtime-bridge.js";

// ---- Shared Turn Subsystem Types ----

export interface DeferredScopeLatest {
  req: WorldIngestRequest;
  normalized: NormalizedFrame;
  wakingBindings: WorldBindingRecord[];
  autoCreatedSession: boolean;
}

export interface TurnDispatcherPort {
  worldState: WorldState;
  messagingHistory: MessagingHistory;
  runner: WorldTaskRunnerPort;
  channels: WorldSessionChannelsPort;
  transportSupervisor: WorldTransportSupervisor;
  outbox: WorldOutboxReceipt[];
  deliveries: WorldDeliveryRecord[];
  activeWatchers: Set<() => void>;
  activeInboundSessions: Map<string, number>;
  activeTriggerBySession: Map<string, WorldSessionTriggerOrigin>;
  activeTurnsBySession: Map<string, ActiveSessionTurn>;
  scopePlatformPermissions?: Map<string, ScopePlatformPermissionState>;
  stopCallbackSessionAliases: Map<string, string>;
  lastObservedUsageBySession: Map<string, ObservedNativeUsage>;
  sessionDispatchChains: Map<string, Promise<void>>;
  dispatchedEventSessions: Set<string>;
  deferredScopes: Map<string, DeferredScopeBuffer<DeferredScopeLatest>>;
  programmaticInboundFilters: Map<string, WorldInboundFilterFn>;
  getPersistedInboundRules: () => CompiledPersistedInboundRule[];
  maxConcurrentWorkers: number;
  isOnline: () => boolean;
  now: () => number;
  log: (line: string) => void;
  getQueuedDispatchCount: () => number;
  adjustQueuedDispatchCount: (delta: number) => void;
  bumpOutbound: (deliveredAt: string) => void;
  recordActivity: (input: ActivityRecordInput) => WorldActivityEntry;
  isTrustedController: (platform: WorldPlatform, botId: string, senderId?: string) => boolean;
  getAccountTurnProgressMode: (platform?: WorldPlatform, botId?: string) => WorldTurnProgressMode;
  isDesktopOutputSyncEnabled: (binding: WorldBindingRecord) => boolean;
  computeAccountFingerprint: (binding: Pick<WorldBindingRecord, "platform" | "botId">) => string;
  createDeliveryRecord: (
    binding: WorldBindingRecord,
    eventId: string,
    req: WorldIngestRequest,
  ) => WorldDeliveryRecord;
  transitionDelivery: (
    record: WorldDeliveryRecord,
    state: WorldDeliveryState,
    reason: string,
    extra?: { receiptId?: string; chatLabel?: string },
  ) => void;
  deliverOutbound: (args: DeliverOutboundArgs) => Promise<WorldOutboxReceipt>;
  evaluateOutboundFilters: (
    ctx: WorldOutboundFilterContext,
    primaryOverride?: Pick<WorldBindingRecord, "name" | "outboundFilter"> | null,
  ) => Promise<WorldOutboundFilterDecision>;
  dispatchBeforeSend?: (payload: {
    scopeKey: string;
    platform: WorldPlatform;
    sessionId: string;
    bindingName: string;
    source: "inbound_reply" | "desktop_sync";
    text: string;
    markdown: boolean;
    origin: Record<string, unknown>;
  }) => Promise<WorldExtensionDecision>;
  dispatchAfterSend?: (receipt: WorldOutboxReceipt) => void;
  buildExternalInboundRecords: (
    binding: WorldBindingRecord,
    frame: NormalizedFrame,
  ) => Promise<AmspRecord[] | null>;
  rememberDispatchedEventSession: (key: string) => void;
  listWorkerRuns: (filter?: { scopeKey?: string; status?: string }) => WorldWorkerRunRecord[];
  /** Notified after context compaction so per-session IM hints cleanly re-inject on the next turn. */
  onSessionCompacted?: (sessionId: string) => void;
  /** Optional override for mid-turn milestone narration cooldown (ms; default 15_000). */
  interimNarrationCooldownMs?: number;
  /** Optional overrides for watcher sliding inactivity & hard ceiling timeouts (ms; tests). */
  watcherInactivityTtlMs?: number;
  watcherHardMaxTtlMs?: number;
}

export interface LiveEditPlaceholderController {
  sendInitial: () => Promise<boolean | void>;
  updateProgressStep: (stepCount: number, toolName: string, startedAtMs: number) => void;
  /** Updates the `live_edit` card with an Agent-authored natural milestone narration sentence. */
  updateProgressNarrative?: (narrativeText: string) => void;
  tryCompleteInPlace: (args: {
    singleText: string;
    fresh: WorldBindingRecord;
    deliveryRecord: WorldDeliveryRecord;
    replyIdForOrigin?: string;
    effectiveMarkdown: boolean;
    renamedDisplayOnly: boolean;
    delivered: WorldOutboxReceipt[];
  }) => Promise<boolean>;
  finalizeSuppressed: (reason: "outbound_drop" | "no_reply") => Promise<void>;
  finalizeAfterPieces: () => Promise<void>;
  finalizeOnCleanup: (aborted: boolean, finishMode: "completed" | "aborted" | "error" | "timeout") => void;
}

// ---- Small Cohesive Helpers ----

export function deduplicateBindingsByScopeSession(
  bindings: WorldBindingRecord[],
): WorldBindingRecord[] {
  const seen = new Set<string>();
  const out: WorldBindingRecord[] = [];
  for (const b of bindings) {
    const key = `${b.scopeKey}::${b.sessionId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(b);
  }
  return out;
}

/** Sends a best-effort emoji reaction (`👀` / `✅`) on the originating IM message. */
export function fireTurnProgressReaction(
  port: Pick<TurnDispatcherPort, "transportSupervisor" | "recordActivity">,
  binding: WorldBindingRecord,
  frame: NormalizedFrame,
  targetMessageId: string,
  emoji: string,
): void {
  const activeTransport = port.transportSupervisor.getTransport(binding.platform, binding.botId);
  if (activeTransport) {
    void port.transportSupervisor
      .callAction(binding.platform, binding.botId, {
        scopeKey: binding.scopeKey,
        chatId: frame.chatId,
        chatKind: binding.chatKind,
        ...(frame.threadId ? { threadId: frame.threadId } : {}),
        action: "reaction.add",
        args: { emoji, content: emoji, messageId: targetMessageId },
        eventId: targetMessageId,
      })
      .catch(() => {});
    return;
  }
  port.recordActivity({
    kind: "action",
    status: "info",
    platform: binding.platform,
    scopeKey: binding.scopeKey,
    chatLabel: binding.chatLabel,
    sessionId: binding.sessionId,
    summary: `已为 ${PLATFORM_LABELS[binding.platform]}「${binding.chatLabel}」标记进度表情 ${emoji}`,
    detail: `reaction.add(${emoji}) -> ${targetMessageId}`,
  });
}

/** Builds a Telegram/Discord callback payload (`<= 64` bytes) pointing to `sessionId`. */
export function buildStopCallbackData(
  aliases: Map<string, string>,
  sessionId: string,
): string {
  const direct = `wstop:${sessionId}`;
  if (Buffer.byteLength(direct, "utf8") <= 64) return direct;
  const shortToken = randomUUID().replace(/-/g, "").slice(0, 12);
  aliases.set(shortToken, sessionId);
  if (aliases.size > 1_000) {
    const oldest = aliases.keys().next().value;
    if (oldest !== undefined) aliases.delete(oldest);
  }
  return `wstop:${shortToken}`;
}

export function recordObservedUsage(
  usageMap: Map<string, ObservedNativeUsage>,
  now: () => number,
  sessionId: string,
  candidate: unknown,
): void {
  if (!isRecord(candidate)) return;
  const pickNum = (...keys: string[]): number | undefined => {
    for (const k of keys) {
      const v = candidate[k];
      if (typeof v === "number" && Number.isFinite(v) && v >= 0) return Math.floor(v);
    }
    return undefined;
  };
  const inputTokens = pickNum("inputTokens", "input_tokens", "promptTokens", "prompt_tokens");
  const outputTokens = pickNum("outputTokens", "output_tokens", "completionTokens", "completion_tokens");
  const totalTokens = pickNum("totalTokens", "total_tokens");
  if (inputTokens === undefined && outputTokens === undefined && totalTokens === undefined) return;
  usageMap.set(sessionId, {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    observedAt: new Date(now()).toISOString(),
  });
}

// ---- `live_edit` Placeholder Controller ----

function recordInPlaceLiveEditReceipt(args: {
  port: TurnDispatcherPort;
  frame: NormalizedFrame;
  placeholderMsgId: string;
  singleText: string;
  fresh: WorldBindingRecord;
  deliveryRecord: WorldDeliveryRecord;
  replyIdForOrigin?: string;
  effectiveMarkdown: boolean;
  renamedDisplayOnly: boolean;
  delivered: WorldOutboxReceipt[];
}): void {
  const {
    port,
    frame,
    placeholderMsgId,
    singleText,
    fresh,
    deliveryRecord,
    replyIdForOrigin,
    effectiveMarkdown,
    renamedDisplayOnly,
    delivered,
  } = args;
  const nowMs = port.now();
  const receiptId = `out_${randomUUID().slice(0, 12)}`;
  const receipt: WorldOutboxReceipt = {
    id: receiptId,
    scopeKey: fresh.scopeKey,
    platform: fresh.platform,
    botId: fresh.botId,
    chatId: frame.chatId,
    ...(frame.threadId ? { threadId: frame.threadId } : {}),
    ...(replyIdForOrigin ? { replyToMessageId: replyIdForOrigin } : {}),
    sessionId: fresh.sessionId,
    text: singleText,
    markdown: effectiveMarkdown,
    deliveredAt: new Date(nowMs).toISOString(),
    transportDelivered: true,
    remoteMessageId: placeholderMsgId,
  };
  port.outbox.push(receipt);
  while (port.outbox.length > MAX_OUTBOX_ENTRIES) port.outbox.shift();
  port.bumpOutbound(receipt.deliveredAt);
  port.recordActivity({
    kind: "outbound",
    status: "ok",
    platform: fresh.platform,
    scopeKey: fresh.scopeKey,
    chatLabel: fresh.chatLabel,
    sessionId: fresh.sessionId,
    summary: `已通过实时编辑向 ${PLATFORM_LABELS[fresh.platform]}「${fresh.chatLabel}」送达最终回复`,
    ...(safeActivityPreview(singleText) ? { detail: safeActivityPreview(singleText) } : {}),
    at: receipt.deliveredAt,
  });
  if (port.messagingHistory.getPolicy(fresh.scopeKey).retain) {
    port.messagingHistory.append(
      {
        scopeKey: fresh.scopeKey,
        eventId: receiptId,
        platform: fresh.platform,
        senderId: `bot:${fresh.botId}`,
        senderLabel: "机器人回复",
        direction: "outbound",
        body: singleText,
        createdAtMs: nowMs,
      },
      nowMs,
    );
  }
  delivered.push(receipt);
  port.transitionDelivery(
    deliveryRecord,
    "delivered",
    renamedDisplayOnly
      ? `群显示名已变更为「${fresh.chatLabel}」，已原地编辑更新最终回复。`
      : "已原地编辑进度消息为最终回复并移除停止按钮。",
    { receiptId: receipt.id, chatLabel: fresh.chatLabel },
  );
}

function isLiveEditPlatform(platform: WorldPlatform): platform is "telegram" | "discord" | "feishu" {
  return platform === "telegram" || platform === "discord" || platform === "feishu";
}

function resolveLiveEditAction(
  platform: "telegram" | "discord" | "feishu",
  kind: "edit" | "delete",
): string {
  if (kind === "delete") {
    return platform === "telegram"
      ? "telegram.message.delete"
      : platform === "discord"
        ? "discord.message.delete"
        : "feishu.message.delete";
  }
  return platform === "telegram"
    ? "telegram.message.edit"
    : platform === "discord"
      ? "discord.message.edit"
      : "feishu.card.update";
}

function buildLiveEditArgs(
  platform: "telegram" | "discord" | "feishu",
  msgId: string,
  text: string,
  clearButtons: boolean,
  stopButtons: WorldOutboundButton[][] | null,
): Record<string, unknown> {
  if (platform === "feishu") {
    return {
      messageId: msgId,
      markdown: text,
      text,
      ...(clearButtons ? { clearButtons: true } : stopButtons ? { buttons: stopButtons } : {}),
    };
  }
  return { messageId: msgId, text, ...(clearButtons ? { clearButtons: true } : {}) };
}

const FRIENDLY_TOOL_LABELS: Readonly<Record<string, string>> = {
  world_read_history: "读取群聊记录",
  world_list_scopes: "查看已接入群聊",
  world_inspect_capabilities: "检查平台能力",
  world_send_message: "发送群消息",
  world_extension: "执行扩展能力",
  read_file: "阅读文件",
  write_file: "写入文件",
  edit_file: "编辑文件",
  run_subagent: "委托子任务调研",
  exec_command: "执行命令",
};

function parseToolArgsObject(raw: unknown): Record<string, unknown> | null {
  if (isRecord(raw)) return raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed.startsWith("{")) return null;
    try {
      const parsed = JSON.parse(trimmed);
      return isRecord(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

const ANY_URI_RE = /[a-z][a-z0-9+.-]*:\/\/[^\s"'<>`)\]}，。；！？、]+/gi;
const BEARER_AUTH_RE = /\b(?:Authorization\s*:\s*)?(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const CLI_SECRET_FLAG_RE = /--?(?:token|secret|password|passwd|api-?key|auth|cookie)\s*[=\s]\s*\S+/gi;
const ENV_SECRET_ASSIGN_RE = /\b[A-Z0-9_]*(?:TOKEN|SECRET|KEY|PASSWORD|PASSWD|AUTH|CREDENTIAL|COOKIE)[A-Z0-9_]*=\S+/g;
const LOCAL_USER_PATH_RE = /(?:[A-Za-z]:\\Users\\|\/Users\/|\/home\/)[^\s/\\]+(?:[\\/][^\s"'<>`)\]}，。；！？、]*)*/g;
const ONLY_PLACEHOLDERS_RE = /^(?:\[URL\]|\[PATH\]|\[REDACTED\]|\[已脱敏\]|\*+|[\s·.,:;!?/\\()-])+$/i;

function truncateLabelSafe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let end = maxChars - 1;
  if (end > 0) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return `${text.slice(0, end).trimEnd()}…`;
}

function sanitizeProgressText(raw: string, maxChars: number): string {
  if (isSensitiveOrControlText(raw)) return "";
  const cleaned = redactDiagnosticSecrets(
    raw
      .replace(/[\u0000-\u001F\u007F]/g, " ")
      .replace(ANY_URI_RE, "[URL]")
      .replace(BEARER_AUTH_RE, "[REDACTED]")
      .replace(CLI_SECRET_FLAG_RE, "[REDACTED]")
      .replace(ENV_SECRET_ASSIGN_RE, "[REDACTED]")
      .replace(LOCAL_USER_PATH_RE, "[PATH]")
      .replace(/\s+/g, " ")
      .trim(),
  ).trim();
  if (!cleaned || ONLY_PLACEHOLDERS_RE.test(cleaned)) return "";
  return truncateLabelSafe(cleaned, maxChars);
}

/**
 * Extracts a redacted, human-readable progress label and whether it came from an explicit
 * tool `description` / `action` argument vs a generic fallback label.
 */
export function extractToolProgressDetails(
  payload: Record<string, unknown>,
  rawToolName?: string,
): { label?: string; explicit: boolean } {
  const argsObj = parseToolArgsObject(payload.arguments ?? payload.args ?? payload.input);
  const rawDesc = typeof argsObj?.description === "string" ? argsObj.description.trim() : "";
  if (rawDesc) {
    const clean = sanitizeProgressText(rawDesc, 56);
    if (clean) return { label: clean, explicit: true };
  }
  const tool = rawToolName?.trim();
  if (!tool) return { explicit: false };
  if (
    (tool === "world_call_action" || tool === "world_extension") &&
    typeof argsObj?.action === "string" &&
    argsObj.action.trim()
  ) {
    const cleanAction = sanitizeProgressText(argsObj.action, 40);
    if (cleanAction) {
      return {
        label: `${tool === "world_call_action" ? "调用" : "扩展"} ${cleanAction}`,
        explicit: true,
      };
    }
  }
  return { label: FRIENDLY_TOOL_LABELS[tool] ?? tool, explicit: false };
}

/**
 * Extracts a concise, redacted, human-readable progress label from a `tool_call` payload
 * (preferring the model's own `description` argument, e.g. on `exec_command` / `run_subagent`),
 * falling back to friendly labels so `live_edit` cards project real intent with 0 extra tokens.
 */
export function extractToolProgressLabel(
  payload: Record<string, unknown>,
  rawToolName?: string,
): string | undefined {
  return extractToolProgressDetails(payload, rawToolName).label;
}

export interface SlidingWatcherWatchdog {
  touch: () => void;
  stop: () => void;
}

/**
 * Sliding inactivity watchdog for active IM session watchers.
 *
 * Resets on every live channel event (tool calls, streaming deltas, compaction begin/end,
 * outbound updates). When an inactivity window elapses, checks whether the host runner is
 * still actively running or compacting and extends the window up to `hardMaxTtlMs` (default
 * 60 min) instead of killing a live turn mid-compaction and dropping the final reply or
 * `activeTriggerBySession` trust tracking.
 */
export function createSlidingWatcherWatchdog(opts: {
  port: TurnDispatcherPort;
  runSessionId: string;
  activeTurn: ActiveSessionTurn;
  isSettled: () => boolean;
  onTimeout: () => void;
}): SlidingWatcherWatchdog {
  const { port, runSessionId, activeTurn, isSettled, onTimeout } = opts;
  const inactivityTtlMs = Math.max(20, port.watcherInactivityTtlMs ?? WATCHER_SAFETY_TTL_MS);
  const hardMaxTtlMs = Math.max(
    inactivityTtlMs,
    port.watcherHardMaxTtlMs ?? WATCHER_HARD_MAX_TTL_MS,
  );
  const hardDeadlineMs = activeTurn.startedAtMs + hardMaxTtlMs;
  const wallStartMs = Date.now();
  let lastActivityAtMs = port.now();
  let lastActivityWallMs = wallStartMs;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;

  const arm = (delayMs: number) => {
    if (stopped || isSettled()) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      if (stopped || isSettled()) return;
      const now = port.now();
      const wallNow = Date.now();
      const elapsedMs = Math.max(now - activeTurn.startedAtMs, wallNow - wallStartMs);
      if (now >= hardDeadlineMs || elapsedMs >= hardMaxTtlMs) {
        port.log(
          `[world] watcher hard ceiling reached for session=${runSessionId} (elapsed=${Math.round(elapsedMs / 1000)}s)`,
        );
        onTimeout();
        return;
      }
      const remainHardMs = Math.max(10, Math.min(hardDeadlineMs - now, hardMaxTtlMs - elapsedMs));
      const sinceActivityMs = Math.max(0, now - lastActivityAtMs, wallNow - lastActivityWallMs);
      if (sinceActivityMs < inactivityTtlMs) {
        arm(Math.max(10, Math.min(inactivityTtlMs - sinceActivityMs, remainHardMs)));
        return;
      }
      const runnerStatus = port.runner.statusOf(runSessionId);
      const stillAlive =
        runnerStatus === "running" ||
        (activeTurn.inCompaction === true && runnerStatus !== "idle");
      if (stillAlive) {
        port.log(
          `[world] extending watcher watchdog for session=${runSessionId} (elapsed=${Math.round(elapsedMs / 1000)}s, inCompaction=${activeTurn.inCompaction === true})`,
        );
        arm(Math.max(10, Math.min(inactivityTtlMs, remainHardMs)));
        return;
      }
      port.log(
        `[world] watcher safety timeout for session=${runSessionId} (elapsed=${Math.round(elapsedMs / 1000)}s, status=${runnerStatus})`,
      );
      onTimeout();
    }, delayMs);
  };

  arm(Math.min(inactivityTtlMs, hardMaxTtlMs));
  return {
    touch: () => {
      if (stopped || isSettled()) return;
      lastActivityAtMs = port.now();
      lastActivityWallMs = Date.now();
    },
    stop: () => {
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}

/** Manages a serialized `live_edit` progress message/card lifecycle on Telegram, Discord, and Feishu. */
export function createLiveEditPlaceholderController(
  port: TurnDispatcherPort,
  binding: WorldBindingRecord,
  frame: NormalizedFrame,
  runSessionId: string,
  enabled: boolean,
): LiveEditPlaceholderController {
  let placeholderMsgId: string | null = null;
  let stopButtons: WorldOutboundButton[][] | null = null;
  let placeholderFinalized = false;
  let lastProgressEditAtMs = 0;
  let editChain: Promise<void> = Promise.resolve();

  const callSerializedAction = (
    action: string,
    args: Record<string, unknown>,
    msgId: string,
  ): Promise<boolean> => {
    const op = editChain
      .catch(() => {})
      .then(async () => {
        const res = await port.transportSupervisor.callAction(binding.platform, binding.botId, {
          scopeKey: binding.scopeKey,
          chatId: frame.chatId,
          chatKind: binding.chatKind,
          ...(frame.threadId ? { threadId: frame.threadId } : {}),
          action,
          args,
          eventId: msgId,
        });
        return res.ok;
      })
      .catch(() => false);
    editChain = op.then(() => {});
    return op;
  };

  const editBestEffort = (text: string, clearButtons: boolean): Promise<boolean> => {
    if (!placeholderMsgId || !isLiveEditPlatform(binding.platform)) return Promise.resolve(false);
    const msgId = placeholderMsgId;
    return callSerializedAction(
      resolveLiveEditAction(binding.platform, "edit"),
      buildLiveEditArgs(binding.platform, msgId, text, clearButtons, stopButtons),
      msgId,
    );
  };

  const deleteBestEffort = (): Promise<boolean> => {
    if (!placeholderMsgId || !isLiveEditPlatform(binding.platform)) return Promise.resolve(false);
    const msgId = placeholderMsgId;
    return callSerializedAction(
      resolveLiveEditAction(binding.platform, "delete"),
      { messageId: msgId },
      msgId,
    );
  };

  return {
    sendInitial: async () => {
      if (!enabled) return false;
      try {
        const replyId = binding.back === "reply" ? (frame.replyToMessageId ?? frame.eventId) : undefined;
        const stopBtnData = buildStopCallbackData(port.stopCallbackSessionAliases, runSessionId);
        stopButtons = [[{ label: "⏹ 停止", callbackData: stopBtnData, style: "danger" }]];
        const res = await port.transportSupervisor.sendMessage(binding.platform, binding.botId, {
          scopeKey: binding.scopeKey,
          chatKind: binding.chatKind,
          chatId: frame.chatId,
          ...(frame.threadId ? { threadId: frame.threadId } : {}),
          ...(replyId ? { replyToMessageId: replyId } : {}),
          text: "⏳ 正在处理中…",
          markdown: binding.platform === "feishu",
          mode: replyId ? "reply" : "send",
          buttons: stopButtons,
        });
        if (res.ok && res.remoteMessageId) {
          placeholderMsgId = res.remoteMessageId;
          return true;
        }
      } catch {
        // Best-effort placeholder; never block main turn execution.
      }
      return false;
    },

    updateProgressStep: (stepCount, toolName, startedAtMs) => {
      if (!placeholderMsgId || placeholderFinalized) return;
      const now = port.now();
      if (lastProgressEditAtMs !== 0 && now - lastProgressEditAtMs < 1_500) return;
      lastProgressEditAtMs = now;
      const elapsedSec = Math.max(0, Math.round((now - startedAtMs) / 1000));
      void editBestEffort(`⏳ 正在处理中…（第 ${stepCount} 步 · ${toolName} · 已耗时 ${elapsedSec}s）`, false);
    },

    updateProgressNarrative: (narrativeText) => {
      if (!placeholderMsgId || placeholderFinalized) return;
      const compact = narrativeText.replace(/\s+/g, " ").trim();
      if (!compact) return;
      lastProgressEditAtMs = port.now();
      const preview = compact.length > 260 ? `${compact.slice(0, 259)}…` : compact;
      void editBestEffort(`⏳ ${preview}`, false);
    },

    tryCompleteInPlace: async (completeArgs) => {
      if (!placeholderMsgId || placeholderFinalized) return false;
      const maxEditChars = completeArgs.fresh.platform === "discord" ? 2_000 : 4_000;
      if (completeArgs.singleText.length > maxEditChars) return false;
      const editedOk = await editBestEffort(completeArgs.singleText, true);
      if (!editedOk) return false;
      placeholderFinalized = true;
      recordInPlaceLiveEditReceipt({ port, frame, placeholderMsgId, ...completeArgs });
      return true;
    },

    finalizeSuppressed: async (reason) => {
      if (!placeholderMsgId || placeholderFinalized) return;
      placeholderFinalized = true;
      const deleted = await deleteBestEffort();
      if (!deleted) {
        const fallbackText =
          reason === "outbound_drop" ? "🔇 已由出站规则静默拦截" : "🔇 本轮无需回复";
        await editBestEffort(fallbackText, true);
      }
    },

    finalizeAfterPieces: async () => {
      if (!placeholderMsgId || placeholderFinalized) return;
      placeholderFinalized = true;
      await editBestEffort("✅ 已完成", true);
    },

    finalizeOnCleanup: (aborted, finishMode) => {
      if (!placeholderMsgId || placeholderFinalized) return;
      placeholderFinalized = true;
      if (aborted || finishMode === "aborted") {
        const stopText =
          binding.platform === "feishu" ? "⏹ 已停止本轮任务，上下文已保留" : "⏹ 已停止处理。";
        void editBestEffort(stopText, true);
      } else if (finishMode === "completed") {
        void editBestEffort("✅ 已完成", true);
      }
    },
  };
}
