/**
 * World Active Pull, Active Push, Scope Actions & Binding CRUD — Quadrant 1 & 2 service.
 *
 * Responsibilities:
 * - Active Pull (`getScopeHistory`): remote history (Feishu/Discord/GitHub) -> local DB fallback
 * - Active Push (`sendProactiveMessage`): independent of binding absence & bypasses passive outbound filters
 * - Capability-matrix guarded platform actions (`callScopeAction`, blocking `github.pr.merge` without approval)
 * - Binding CRUD & isolation (`manageScopeBinding`, `splitScopeToIndependentSession`)
 *
 * ZERO imports from `controller.ts` or `im-commands.ts`.
 */
import { randomUUID } from "node:crypto";
import type { MessagingHistory, WorldState } from "../storage/index.js";
import type { BindingCompatibilityInput, BuildScopeCapabilityMatrixInput } from "../capabilities/index.js";
import { GITHUB_REPO_READ_ACTIONS, executePublicGitHubRepoReadAction, type WorldTransportSupervisor } from "../transports/index.js";
import type {
  WorldActivityEntry, WorldApprovalRecord, WorldBindingRecord, WorldChatKind, WorldCompatibilityResult,
  WorldDeliveryRecord, WorldDeliveryState, WorldHistoryMessage, WorldOutboxReceipt, WorldPlatform,
  WorldPlatformManifest, WorldScopeCapabilityItem, WorldScopeMessagesResponse, WorldSessionTriggerOrigin,
} from "../shared/vocabulary.js";
import {
  asNonEmptyString,
  omitUndefined,
  DEFAULT_WHITELIST_HINT,
  isWorldPlatform,
  parseScopeKey,
  PLATFORM_LABELS,
  splitReplyLines,
  toFallbackMarkdown,
  validateOutboundAttachments,
  type ActivityRecordInput,
  type DeliverOutboundArgs,
  type ParsedScopeKey,
  type ScopePlatformPermissionState,
  type WorldProactiveSendArgs,
  type WorldProactiveSendResult,
  type WorldScopeActionArgs,
  type WorldScopeActionResult,
} from "./runtime-bridge.js";
import { enrichHistoryMessagesSpeakerLabels } from "./speaker-labels.js";

// ---- Narrow Port ----

export interface ProactiveOpsPort {
  worldState: WorldState;
  messagingHistory: MessagingHistory;
  transportSupervisor: WorldTransportSupervisor;
  scopePlatformPermissions: Map<string, ScopePlatformPermissionState>;
  now: () => number;
  log: (line: string) => void;
  sync: () => void;
  recordActivity: (input: ActivityRecordInput) => WorldActivityEntry;
  getActiveTriggerOrigin: (sessionId?: string) => WorldSessionTriggerOrigin;
  getManifest: (platform: string) => WorldPlatformManifest;
  checkCompatibility: (input: BindingCompatibilityInput) => WorldCompatibilityResult;
  buildScopeCapabilityMatrix: (
    input: BuildScopeCapabilityMatrixInput,
  ) => WorldScopeCapabilityItem[];
  recordQQBotStatePermissions: (scopeKey: string, d: Record<string, unknown>) => void;
  computeAccountFingerprint: (binding: Pick<WorldBindingRecord, "platform" | "botId">) => string;
  createProactiveDeliveryRecord: (
    binding: Pick<
      WorldBindingRecord,
      "name" | "scopeKey" | "sessionId" | "platform" | "botId" | "chatLabel"
    >,
    eventId: string,
    accountFingerprint: string,
    scopeKey: string,
  ) => WorldDeliveryRecord;
  transitionDelivery: (
    record: WorldDeliveryRecord,
    state: WorldDeliveryState,
    reason: string,
    extra?: { receiptId?: string; chatLabel?: string },
  ) => void;
  deliverOutbound: (args: DeliverOutboundArgs) => Promise<WorldOutboxReceipt>;
  createRotatedSession: (
    anchor: WorldBindingRecord,
    title: string,
    previousSessionId?: string,
  ) => Promise<{ sessionId: string }>;
  hasCreateSession: () => boolean;
  requestCrossGroupShare: (
    sourceScopeKey: string,
    opts?: { targetScopeKey?: string; requestedBy?: string },
  ) => { approval: WorldApprovalRecord };
  maybeAutoDispatchApprovalCard: (approval: WorldApprovalRecord) => Promise<void>;
}

// ---- Quadrant 1: Active Pull (`getScopeHistory`) ----

const REMOTE_HISTORY_PLATFORMS = new Set<WorldPlatform>(["feishu", "discord", "github"]);
const FEISHU_UPGRADE_FALLBACK_TEXT = "请升级至最新版本客户端，以查看内容";
const RECALLED_PLACEHOLDER_LOWER = "this message was recalled";
const RAW_CARD_TEMPLATE_RE = /^\{\s*"template"\s*:/;

/** Returns true when a history message body is pure platform system noise (e.g. Feishu card fallback, recalled placeholder, raw card template JSON). */
export function isPlatformSystemNoiseMessage(body: string | undefined): boolean {
  if (typeof body !== "string") return false;
  const trimmed = body.trim();
  if (!trimmed) return false;
  if (trimmed === FEISHU_UPGRADE_FALLBACK_TEXT) return true;
  if (trimmed.toLowerCase() === RECALLED_PLACEHOLDER_LOWER) return true;
  return RAW_CARD_TEMPLATE_RE.test(trimmed);
}

/** Strips default platform system-noise messages from history results unless opted out. */
export function sanitizePlatformHistoryNoise(
  messages: readonly WorldHistoryMessage[],
): WorldHistoryMessage[] {
  return messages.filter((m) => !isPlatformSystemNoiseMessage(m.body));
}

type RemoteHistoryAttempt =
  | { kind: "remote"; response: WorldScopeMessagesResponse }
  | { kind: "failed"; errorCode: string; errorMessage: string }
  | { kind: "unsupported" };

function enrichRemoteHistoryError(errorCode: string, rawNotice: string): string {
  const code = errorCode.trim();
  const detail = rawNotice.trim();
  if (/not_found|_404$/i.test(code) || /Could not resolve to a (Discussion|Issue|PullRequest)/i.test(detail)) {
    return detail.includes("不存在") || detail.includes("已删除")
      ? detail
      : `远端目标不存在或已被删除（${detail || code}）`;
  }
  if (/forbidden|_403$/i.test(code) || /Missing Access|Resource not accessible/i.test(detail)) {
    return detail.includes("权限") ? detail : `缺少平台读取权限（${detail || code}）`;
  }
  if (/unauthorized|_401$/i.test(code)) {
    return detail.includes("凭据") ? detail : `机器人凭据无效或已过期（${detail || code}）`;
  }
  return detail || `拉取平台远端历史失败（${code}）`;
}

async function tryFetchRemoteScopeHistory(
  port: Pick<ProactiveOpsPort, "transportSupervisor">,
  params: {
    platform: WorldPlatform;
    botId: string;
    scopeKey: string;
    chatId: string;
    chatKind: WorldChatKind;
    threadId?: string;
    limit: number;
    sinceMs?: number;
  },
): Promise<RemoteHistoryAttempt> {
  if (!REMOTE_HISTORY_PLATFORMS.has(params.platform)) return { kind: "unsupported" };
  if (!port.transportSupervisor.getTransport(params.platform, params.botId)) {
    return {
      kind: "failed",
      errorCode: "bot_offline",
      errorMessage: "当前机器人未在线，无法拉取平台远端历史。",
    };
  }

  const remote = await port.transportSupervisor.fetchRemoteHistory(
    params.platform,
    params.botId,
    omitUndefined({
      scopeKey: params.scopeKey,
      chatId: params.chatId,
      chatKind: params.chatKind,
      threadId: params.threadId,
      limit: params.limit,
    }),
  );
  if (!remote.supported) return { kind: "unsupported" };
  if (!remote.ok || remote.source !== "remote") {
    const errorCode = remote.errorCode ?? "remote_history_failed";
    return {
      kind: "failed",
      errorCode,
      errorMessage: enrichRemoteHistoryError(errorCode, remote.notice ?? ""),
    };
  }

  const filtered =
    params.sinceMs !== undefined
      ? remote.messages.filter((m) => m.createdAtMs >= params.sinceMs!)
      : remote.messages;
  return {
    kind: "remote",
    response: {
      source: "remote",
      sourceLabel: "平台远端历史",
      coverage: "remote_recent",
      complete: false,
      scopeKey: params.scopeKey,
      retained: true,
      count: filtered.length,
      messages: filtered,
      notice: remote.notice ?? "已通过平台远端历史接口获取最近消息。",
    },
  };
}

/** Fetches recent messages for `scopeKey`, preferring live remote history before local DB fallback. */
export async function getScopeHistory(
  port: Pick<ProactiveOpsPort, "worldState" | "messagingHistory" | "transportSupervisor">,
  scopeKey: string,
  opts: {
    limit?: number;
    sinceMs?: number;
    sinceSeq?: number;
    beforeSeq?: number;
    includeSystemNoise?: boolean;
  } = {},
): Promise<WorldScopeMessagesResponse> {
  const trimmedKey = scopeKey.trim();
  const limit = Math.max(1, Math.min(500, Math.floor(opts.limit ?? 30)));
  const allBindings = port.worldState.listBindings();
  const source =
    allBindings.find((b) => b.enabled && b.scopeKey === trimmedKey) ??
    allBindings.find((b) => b.scopeKey === trimmedKey) ??
    port.worldState.listDiscoveredScopes().find((d) => d.scopeKey === trimmedKey);

  const parsed = parseScopeKey(
    trimmedKey,
    source?.platform ?? "qq",
    source?.botId ?? "default",
    source?.chatKind ?? "group",
  );
  const platform = source?.platform ?? parsed.platform;
  const botId = source?.botId ?? parsed.botId;
  const chatKind = source?.chatKind ?? parsed.chatKind;

  let remoteFailure: { errorCode: string; errorMessage: string } | null = null;
  if (opts.sinceSeq === undefined && opts.beforeSeq === undefined) {
    const attempt = await tryFetchRemoteScopeHistory(port, {
      platform,
      botId,
      scopeKey: trimmedKey,
      chatId: parsed.chatId,
      chatKind,
      threadId: parsed.threadId,
      limit,
      sinceMs: opts.sinceMs,
    });
    if (attempt.kind === "remote") {
      const cleaned =
        opts.includeSystemNoise === true
          ? attempt.response.messages
          : sanitizePlatformHistoryNoise(attempt.response.messages);
      const enriched = enrichHistoryMessagesSpeakerLabels(port.worldState, trimmedKey, platform, botId, cleaned);
      return {
        ...attempt.response,
        messages: enriched,
        count: enriched.length,
        hasMore: attempt.response.hasMore ?? attempt.response.messages.length >= limit,
      };
    }
    if (attempt.kind === "failed") {
      remoteFailure = { errorCode: attempt.errorCode, errorMessage: attempt.errorMessage };
    }
  }

  const queried = port.messagingHistory.query(
    trimmedKey,
    omitUndefined({ limit, sinceMs: opts.sinceMs, sinceSeq: opts.sinceSeq, beforeSeq: opts.beforeSeq }),
  );
  const cleanedLocal =
    opts.includeSystemNoise === true ? queried.messages : sanitizePlatformHistoryNoise(queried.messages);
  const finalMessages = enrichHistoryMessagesSpeakerLabels(
    port.worldState,
    trimmedKey,
    platform,
    botId,
    cleanedLocal,
    { normalizeStaleLabels: true },
  );
  const fallbackNotice = remoteFailure
    ? `${remoteFailure.errorMessage}${
        queried.retained
          ? finalMessages.length > 0
            ? "（以下为本机留存记录）"
            : "（本机留存记录为空）"
          : "（本机未开启聊天记录）"
      }`
    : queried.retained
      ? undefined
      : "当前空间未开启本机聊天记录，无法查看历史消息，请勿编造。";

  return {
    ...queried,
    messages: finalMessages,
    count: finalMessages.length,
    totalCount: queried.totalCount ?? queried.count,
    ...(queried.hasMore !== undefined ? { hasMore: queried.hasMore } : {}),
    source: "local_db",
    sourceLabel: remoteFailure
      ? "远端拉取失败（已回退本机）"
      : queried.retained
        ? "本机局部记录"
        : "未开启记录",
    coverage: "partial",
    complete: false,
    ...(fallbackNotice ? { notice: fallbackNotice } : {}),
    ...(remoteFailure
      ? {
          remoteErrorCode: remoteFailure.errorCode,
          remoteErrorMessage: remoteFailure.errorMessage,
        }
      : {}),
  };
}

// ---- Quadrant 2: Active Push (`sendProactiveMessage`) ----

function resolveProactiveTarget(
  port: ProactiveOpsPort,
  args: WorldProactiveSendArgs,
  scopeKey: string,
  isExplicitReply: boolean,
): { target: WorldBindingRecord; isUnboundDirect: boolean } | null {
  const enabledForScope = port.worldState
    .listBindings()
    .filter((b) => b.enabled && b.scopeKey === scopeKey);
  const binding =
    (args.sessionId
      ? (enabledForScope.find((b) => b.sessionId === args.sessionId && b.back === "send") ??
        enabledForScope.find((b) => b.sessionId === args.sessionId))
      : undefined) ??
    enabledForScope.find((b) => b.back === "send") ??
    enabledForScope[0];
  if (binding) return { target: binding, isUnboundDirect: false };

  const triggerOrigin = port.getActiveTriggerOrigin(args.sessionId);
  if (
    args.allowUnbound === false ||
    (triggerOrigin.tier !== "local_desktop" && triggerOrigin.tier !== "trusted_controller")
  ) {
    return null;
  }
  const firstSeg = scopeKey.split("/")[0];
  if (!isWorldPlatform(firstSeg)) return null;
  const parsed = parseScopeKey(scopeKey, firstSeg);
  const matchingAccount = port.worldState
    .listAccounts()
    .find((a) => a.enabled && a.platform === parsed.platform && a.botId === parsed.botId);
  const activeTransport = port.transportSupervisor.getTransport(parsed.platform, parsed.botId);
  if (!matchingAccount && !activeTransport) return null;

  const discovered = port.worldState.listDiscoveredScopes().find((d) => d.scopeKey === scopeKey);
  const nowIso = new Date(port.now()).toISOString();
  return {
    isUnboundDirect: true,
    target: {
      name: `unbound:${parsed.platform}:${parsed.botId}`,
      scopeKey,
      sessionId: args.sessionId?.trim() || "unbound_direct",
      botId: parsed.botId,
      platform: parsed.platform,
      chatKind: discovered?.chatKind ?? parsed.chatKind,
      chatLabel:
        discovered?.chatLabel ??
        (parsed.platform === "github"
          ? parsed.chatId
          : `${PLATFORM_LABELS[parsed.platform]} ${parsed.chatKind === "private" ? "私聊" : "群聊"} ${parsed.chatId}`),
      ...(discovered?.topicLabel
        ? { topicLabel: discovered.topicLabel }
        : parsed.threadId
          ? { topicLabel: parsed.threadId }
          : {}),
      on: "off",
      observe: false,
      back: isExplicitReply ? "reply" : "send",
      emit: "final",
      split: false,
      markdown: args.markdown ?? true,
      retainHistory: port.messagingHistory.getPolicy(scopeKey).retain,
      allowProactiveTool: true,
      syncDesktopOutput: false,
      enabled: true,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  };
}

function checkProactivePermissions(
  port: ProactiveOpsPort,
  target: WorldBindingRecord,
  isUnboundDirect: boolean,
  isExplicitReply: boolean,
): WorldProactiveSendResult | null {
  if (!isUnboundDirect && !isExplicitReply && target.allowProactiveTool === false) {
    return {
      ok: false,
      code: "proactive_tool_disabled",
      reason: "本机规则已关闭「允许 AI 按指令主动发群消息」，请在「回复规则」中打开后再试。",
    };
  }
  const platformPerms = port.scopePlatformPermissions.get(target.scopeKey);
  if (!isExplicitReply && platformPerms?.proactiveSend === false) {
    return {
      ok: false,
      code: "platform_proactive_denied",
      reason: "平台侧未对该群开通主动发消息权限（allow_proactive_msg = false），请在群机器人设置中开启。",
    };
  }
  if (!isUnboundDirect && !isExplicitReply) {
    const canSend =
      target.back === "send" ||
      platformPerms?.proactiveSend === true ||
      (target.platform !== "qq" && target.platform !== "wechat" && target.allowProactiveTool === true);
    if (!canSend) {
      return {
        ok: false,
        code: "proactive_send_disabled",
        reason: "当前空间未确认平台主动发送权限且未开启独立发送模式，无法主动发消息。",
      };
    }
  }
  return null;
}

function verifyProactiveTargetDrift(
  port: ProactiveOpsPort,
  fresh: WorldBindingRecord,
  deliveryRecord: WorldDeliveryRecord,
  simulateTargetDrift?: "account" | "scope",
): WorldProactiveSendResult | null {
  const matchingAccount = port.worldState
    .listAccounts()
    .find((a) => a.platform === fresh.platform && a.botId === fresh.botId);
  const currentFingerprint = port.computeAccountFingerprint(fresh);
  if (
    simulateTargetDrift === "account" ||
    (matchingAccount && !matchingAccount.enabled) ||
    currentFingerprint !== deliveryRecord.accountFingerprint
  ) {
    const reason = "目标机器人账号指纹已变更或账号已停用，已拦截主动发送以防止错发到其他账号。";
    port.transitionDelivery(deliveryRecord, "blocked_target_changed", reason);
    return { ok: false, code: "blocked_target_changed", reason, delivery: { ...deliveryRecord } };
  }
  if (simulateTargetDrift === "scope" || fresh.scopeKey !== deliveryRecord.scopeKey) {
    const reason = "目标群聊或话题路径已漂移（scopeKey 不一致），已拦截本次主动发送。";
    port.transitionDelivery(deliveryRecord, "blocked_target_changed", reason);
    return { ok: false, code: "blocked_target_changed", reason, delivery: { ...deliveryRecord } };
  }
  return null;
}

function recheckFreshProactiveBinding(
  port: ProactiveOpsPort,
  effectiveTarget: WorldBindingRecord,
  deliveryRecord: WorldDeliveryRecord,
  isUnboundDirect: boolean,
  isExplicitReply: boolean,
): { ok: true; binding: WorldBindingRecord } | { ok: false; result: WorldProactiveSendResult } {
  if (isUnboundDirect) return { ok: true, binding: effectiveTarget };
  const found = port.worldState.findBinding(effectiveTarget.name);
  const freshPerms = found ? port.scopePlatformPermissions.get(found.scopeKey) : undefined;
  const freshCanSend =
    found != null &&
    found.enabled &&
    (isExplicitReply ||
      (found.allowProactiveTool !== false &&
        freshPerms?.proactiveSend !== false &&
        (found.back === "send" ||
          freshPerms?.proactiveSend === true ||
          (found.platform !== "qq" && found.platform !== "wechat"))));
  if (!found || !freshCanSend) {
    const reason = "目标挂载规则已停用或主动发送权限已关闭，已拦截本次主动发送。";
    port.transitionDelivery(deliveryRecord, "blocked_target_changed", reason);
    return {
      ok: false,
      result: { ok: false, code: "blocked_target_changed", reason, delivery: { ...deliveryRecord } },
    };
  }
  return { ok: true, binding: found };
}

function formatProactiveActivitySummary(
  fresh: WorldBindingRecord,
  replyToMessageId: string | undefined,
  isUnboundDirect: boolean,
): string {
  const targetTitle = `${PLATFORM_LABELS[fresh.platform]}「${fresh.chatLabel}」`;
  if (replyToMessageId) return `已向 ${targetTitle}显式原路回复消息`;
  if (isUnboundDirect) return `已向 ${targetTitle}直发消息（无需绑定对话）`;
  return `已向 ${targetTitle}主动发送消息`;
}

/**
 * Quadrant 2 — Active Push (`sendProactiveMessage`):
 * - Independent of binding absence when an enabled account or active transport exists;
 * - NEVER passes through passive `outbound` filters (explicit commands bypass passive hooks).
 */
export async function sendProactiveMessage(
  port: ProactiveOpsPort,
  args: WorldProactiveSendArgs,
): Promise<WorldProactiveSendResult> {
  const scopeKey = args.scopeKey.trim();
  const replyToMessageId = args.replyToMessageId?.trim() || undefined;
  const isExplicitReply = Boolean(replyToMessageId);
  const resolved = resolveProactiveTarget(port, args, scopeKey, isExplicitReply);
  if (!resolved) {
    return { ok: false, code: "binding_not_found", reason: "未找到该空间的已启用挂载规则，无法发送消息。" };
  }
  const { target: effectiveTarget, isUnboundDirect } = resolved;
  const permDenied = checkProactivePermissions(port, effectiveTarget, isUnboundDirect, isExplicitReply);
  if (permDenied) return permDenied;

  const validatedAtts = validateOutboundAttachments(args.attachments);
  if (!validatedAtts.ok) return { ok: false, code: validatedAtts.code, reason: validatedAtts.reason };
  const body = toFallbackMarkdown(args.text ?? "").trim();
  if (!body && validatedAtts.attachments.length === 0) {
    return { ok: false, code: "empty_text", reason: "发送内容不能为空。" };
  }

  const deliveryRecord = port.createProactiveDeliveryRecord(
    effectiveTarget,
    `proactive_${randomUUID().slice(0, 10)}`,
    port.computeAccountFingerprint(effectiveTarget),
    effectiveTarget.scopeKey,
  );
  const freshCheck = recheckFreshProactiveBinding(
    port, effectiveTarget, deliveryRecord, isUnboundDirect, isExplicitReply,
  );
  if (!freshCheck.ok) return freshCheck.result;
  const fresh = freshCheck.binding;

  const driftBlocked = verifyProactiveTargetDrift(port, fresh, deliveryRecord, args.simulateTargetDrift);
  if (driftBlocked) return driftBlocked;

  const parsed = parseScopeKey(fresh.scopeKey, fresh.platform, fresh.botId, fresh.chatKind);
  const markdown = args.markdown ?? fresh.markdown;
  const rawPieces = body ? (fresh.split ? splitReplyLines(body) : [body]) : [""];
  const pieces = rawPieces.length > 0 ? rawPieces : [""];
  const activitySummary = formatProactiveActivitySummary(fresh, replyToMessageId, isUnboundDirect);
  let lastReceipt: WorldOutboxReceipt | undefined;

  for (let idx = 0; idx < pieces.length; idx += 1) {
    const pieceAttachments = idx === 0 && validatedAtts.attachments.length > 0 ? validatedAtts.attachments : undefined;
    try {
      if (args.simulateUncertainError === true) throw new Error("ETIMEDOUT: uncertain transport outcome");
      lastReceipt = await port.deliverOutbound(
        omitUndefined({
          binding: fresh,
          chatId: parsed.chatId,
          threadId: parsed.threadId,
          replyToMessageId,
          text: pieces[idx]!,
          markdown,
          attachments: pieceAttachments,
          throwOnAmbiguousError: true,
          activitySummary,
        }),
      );
    } catch (err) {
      const reason = "外发通道返回不确定结果（网络超时或状态未知），已暂停且绝不自动重发，请人工核实。";
      port.transitionDelivery(deliveryRecord, "uncertain", reason, { chatLabel: fresh.chatLabel });
      port.log(
        `[world] uncertain proactive send paused (no auto-retry) for binding=${fresh.name}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return { ok: false, code: "uncertain", reason, delivery: { ...deliveryRecord } };
    }
  }

  const okReason = isUnboundDirect
    ? "消息已通过账号核验并直接投递（独立发送，未创建对话绑定）。"
    : "消息已通过发送前复核并成功投递。";
  port.transitionDelivery(
    deliveryRecord,
    "delivered",
    okReason,
    omitUndefined({ receiptId: lastReceipt?.id, chatLabel: fresh.chatLabel }),
  );
  return omitUndefined<WorldProactiveSendResult>({
    ok: true,
    reason: okReason,
    receipt: lastReceipt,
    delivery: { ...deliveryRecord },
  });
}

// ---- Quadrant 2: Platform Scope Actions (`callScopeAction`) ----

const EXTRA_GITHUB_ACTIONS = [
  "github.pr.files",
  "github.pr.checks",
  "github.pr.review",
  "github.pr.reviewers.request",
  "github.issue.create",
  "github.issue.state",
  "github.label.remove",
  "github.assignees.set",
  "github.discussion.answer",
] as const;

function checkScopeActionEligibility(args: {
  action: string;
  scopeKey: string;
  platform: WorldPlatform;
  chatKind: WorldChatKind;
  matrix: WorldScopeCapabilityItem[];
  declared: Set<string>;
  isBound: boolean;
  canBypassUnboundViaTransport: boolean;
}): WorldScopeActionResult | null {
  const { action, scopeKey, platform, chatKind, matrix, declared, isBound, canBypassUnboundViaTransport } = args;
  const matrixItem = matrix.find((item) => item.key === action);
  if (matrixItem) {
    if (matrixItem.status === "unsupported") {
      return { ok: false, status: "unsupported", action, scopeKey, reason: matrixItem.reason, ...(matrixItem.unlockHint ? { unlockHint: matrixItem.unlockHint } : {}) };
    }
    if (matrixItem.status === "locked") {
      const allowViaLive =
        canBypassUnboundViaTransport &&
        (matrixItem.category === "platform" || declared.has(action)) &&
        !(action === "discord.thread.create" && chatKind !== "group") &&
        !(action === "telegram.topic.create" && chatKind !== "group");
      if (!allowViaLive) {
        return { ok: false, status: "locked", action, scopeKey, reason: matrixItem.reason, ...(matrixItem.unlockHint ? { unlockHint: matrixItem.unlockHint } : {}) };
      }
    }
    return null;
  }

  if (action === "telegram.topic.create" || action === "discord.thread.create") {
    const expectedPlatform = action === "telegram.topic.create" ? "telegram" : "discord";
    const label = expectedPlatform === "telegram" ? "Telegram Forum 话题" : "Discord 子线程";
    if (platform !== expectedPlatform || chatKind !== "group") {
      return {
        ok: false,
        status: "unsupported",
        action,
        scopeKey,
        reason:
          platform !== expectedPlatform
            ? `平台「${PLATFORM_LABELS[platform]}」不支持创建${label}（${action}）。`
            : expectedPlatform === "telegram"
              ? "仅 Telegram 超级群聊支持创建 Forum 话题。"
              : "仅 Discord 服务器频道支持创建子线程（Thread）。",
      };
    }
    if (!isBound && !canBypassUnboundViaTransport) {
      return {
        ok: false,
        status: "locked",
        action,
        scopeKey,
        reason: `该 ${PLATFORM_LABELS[expectedPlatform]} 空间尚未关联启用的 AI 对话，暂无法创建${label}。`,
        unlockHint: "请先在「关联对话」中绑定并启用该空间。",
      };
    }
    return null;
  }

  if (!declared.has(action)) {
    return {
      ok: false,
      status: "unsupported",
      action,
      scopeKey,
      reason: `平台「${PLATFORM_LABELS[platform]}」未声明支持动作「${action}」。`,
      unlockHint: "请先调用 world_inspect_capabilities 查看该空间支持的能力列表。",
    };
  }
  if (!isBound && !canBypassUnboundViaTransport) {
    return {
      ok: false,
      status: "locked",
      action,
      scopeKey,
      reason: `当前空间尚未关联启用的 AI 对话，动作「${action}」暂未开通。`,
      unlockHint: "请先为该聊天关联并启用一个 AI 对话。",
    };
  }
  return null;
}

async function executeLiveScopeAction(args: {
  port: ProactiveOpsPort;
  req: WorldScopeActionArgs;
  platform: WorldPlatform;
  botId: string;
  chatKind: WorldChatKind;
  chatLabel: string;
  parsed: ParsedScopeKey;
  primaryBinding: WorldBindingRecord | undefined;
}): Promise<WorldScopeActionResult> {
  const { port, req, platform, botId, chatKind, chatLabel, parsed, primaryBinding } = args;
  const scopeKey = req.scopeKey.trim();
  const action = req.action.trim();
  const res = await port.transportSupervisor.callAction(platform, botId, {
    scopeKey,
    chatId: parsed.chatId,
    chatKind,
    ...(parsed.threadId ? { threadId: parsed.threadId } : {}),
    action,
    ...(req.args ? { args: req.args } : {}),
    ...(req.eventId ? { eventId: req.eventId } : {}),
  });
  if (res.ok && res.result && platform === "qq" && action === "qq.group.state") {
    port.recordQQBotStatePermissions(scopeKey, res.result);
  }
  if (
    res.ok &&
    res.result &&
    (action === "telegram.topic.create" || action === "discord.thread.create")
  ) {
    const createdScopeKey = asNonEmptyString(res.result.scopeKey);
    if (createdScopeKey) {
      const createdTopicLabel =
        asNonEmptyString(res.result.name) ?? asNonEmptyString(req.args?.name ?? req.args?.title);
      port.worldState.upsertDiscoveredScope({
        scopeKey: createdScopeKey,
        platform,
        botId,
        chatKind: "group",
        chatLabel,
        ...(createdTopicLabel ? { topicLabel: createdTopicLabel } : {}),
        whitelistHint: DEFAULT_WHITELIST_HINT,
        seenAt: new Date(port.now()).toISOString(),
      });
    }
  }
  port.recordActivity({
    kind: "action",
    status: res.ok ? "ok" : "error",
    platform,
    scopeKey,
    chatLabel,
    ...(primaryBinding ? { sessionId: primaryBinding.sessionId } : {}),
    summary: res.ok
      ? `已在 ${PLATFORM_LABELS[platform]}「${chatLabel}」执行平台动作：${action}`
      : `在 ${PLATFORM_LABELS[platform]}「${chatLabel}」执行动作 ${action} 失败`,
    ...(res.errorMessage ? { detail: res.errorMessage } : {}),
  });
  return {
    ok: res.ok,
    status: "allowed",
    action,
    scopeKey,
    viaTransport: true,
    ...(res.result ? { result: res.result } : {}),
    ...(res.errorCode ? { errorCode: res.errorCode } : {}),
    reason: res.ok
      ? `已通过实时平台通道执行动作「${action}」。`
      : (res.errorMessage ?? `平台动作「${action}」执行失败。`),
  };
}

function resolveScopeActionContext(port: ProactiveOpsPort, scopeKey: string) {
  const scopeBindings = port.worldState.listBindings().filter((b) => b.scopeKey === scopeKey);
  const primaryBinding = scopeBindings.find((b) => b.enabled) ?? scopeBindings[0];
  const discovered = port.worldState.listDiscoveredScopes().find((d) => d.scopeKey === scopeKey);
  const source = primaryBinding ?? discovered;
  const parsed = parseScopeKey(
    scopeKey,
    source?.platform ?? "qq",
    source?.botId ?? "default",
    source?.chatKind ?? "group",
  );
  const platform = source?.platform ?? parsed.platform;
  const botId = source?.botId ?? parsed.botId;
  const chatKind = source?.chatKind ?? parsed.chatKind;
  const chatLabel = source?.chatLabel ?? parsed.chatId;
  const topicLabel = source?.topicLabel;
  const historyPolicy = port.messagingHistory.getPolicy(scopeKey);
  const matrix = port.buildScopeCapabilityMatrix(
    omitUndefined<BuildScopeCapabilityMatrixInput>({
      platform,
      chatKind,
      topicLabel,
      capabilities: {
        mentionOnly: primaryBinding ? primaryBinding.on === "mention" : true,
        observeAll: primaryBinding ? primaryBinding.on === "all" || primaryBinding.observe : false,
        proactiveSend: primaryBinding ? primaryBinding.enabled && primaryBinding.back === "send" : false,
        localHistoryEnabled: historyPolicy.retain || primaryBinding?.retainHistory === true,
        localHistoryCount: port.messagingHistory.countScope(scopeKey),
      },
      binding: primaryBinding,
    }),
  );
  return { primaryBinding, parsed, platform, botId, chatKind, chatLabel, matrix };
}

/** Executes a capability-checked platform scope action (`github.pr.merge` always blocked for approval). */
export async function callScopeAction(
  port: ProactiveOpsPort,
  args: WorldScopeActionArgs,
): Promise<WorldScopeActionResult> {
  const scopeKey = args.scopeKey.trim();
  const action = args.action.trim();
  if (action === "github.pr.merge") {
    return {
      ok: false,
      status: "locked",
      action,
      scopeKey,
      errorCode: "approval_required",
      reason:
        "安全保护：合并 GitHub PR（github.pr.merge）必须经过本机审批确认，禁止直接调用。请通过 POST /api/world/approvals/github-pr-merge 或 world_request_action 提交审批。",
      unlockHint:
        '调用 world_request_action（action: "github_pr_merge"）或 POST /api/world/approvals/github-pr-merge 发起本机审批，由主人确认后再执行合并。',
    };
  }

  const { primaryBinding, parsed, platform, botId, chatKind, chatLabel, matrix } =
    resolveScopeActionContext(port, scopeKey);
  const manifest = port.getManifest(platform);
  const isBound = Boolean(primaryBinding?.enabled);
  const activeTransport = port.transportSupervisor.getTransport(platform, botId);
  const declared = new Set<string>([
    ...manifest.requiredActions,
    ...manifest.optionalActions,
    ...manifest.platformSpecificActions,
    ...(platform === "discord" ? ["discord.commands.sync"] : []),
    ...(platform === "github" ? EXTRA_GITHUB_ACTIONS : []),
  ]);

  const isPublicGitHubRead = platform === "github" && GITHUB_REPO_READ_ACTIONS.has(action);
  const rejected = checkScopeActionEligibility({
    action,
    scopeKey,
    platform,
    chatKind,
    matrix,
    declared,
    isBound,
    canBypassUnboundViaTransport: !isBound && (Boolean(activeTransport) || isPublicGitHubRead),
  });
  if (rejected) return rejected;

  if (activeTransport) {
    return executeLiveScopeAction({ port, req: args, platform, botId, chatKind, chatLabel, parsed, primaryBinding });
  }
  if (isPublicGitHubRead) {
    const res = await executePublicGitHubRepoReadAction({ scopeKey, chatId: parsed.chatId, action, ...(args.args ? { args: args.args } : {}) });
    port.recordActivity({ kind: "action", status: res.ok ? "ok" : "error", platform, scopeKey, chatLabel, summary: res.ok ? `已通过公开 GitHub API 执行动作：${action}` : `公开 GitHub API 动作 ${action} 失败`, ...(res.errorMessage ? { detail: res.errorMessage } : {}) });
    return { ok: res.ok, status: "allowed", action, scopeKey, viaTransport: true, ...(res.result ? { result: res.result } : {}), ...(res.errorCode ? { errorCode: res.errorCode } : {}), reason: res.ok ? `已通过公开 GitHub API 执行动作「${action}」。` : (res.errorMessage ?? `平台动作「${action}」执行失败。`) };
  }

  const result: Record<string, unknown> =
    action === "qq.group.state"
      ? {
          simulated: true,
          action,
          scopeKey,
          chatId: parsed.chatId,
          receiveMode: primaryBinding?.on ?? "off",
          proactiveSend: primaryBinding?.back === "send",
          observe: primaryBinding?.observe ?? false,
          enabled: Boolean(primaryBinding?.enabled),
        }
      : omitUndefined({
          simulated: true,
          action,
          scopeKey,
          eventId: args.eventId,
          args: args.args ?? {},
        });

  port.recordActivity(
    omitUndefined({
      kind: "action" as const,
      status: "ok" as const,
      platform,
      scopeKey,
      chatLabel,
      sessionId: primaryBinding?.sessionId,
      summary: `已在 ${PLATFORM_LABELS[platform]}「${chatLabel}」执行平台动作：${action}（演示模式）`,
    }),
  );

  return {
    ok: true,
    status: "allowed",
    action,
    scopeKey,
    viaTransport: false,
    result,
    reason: `已在演示模式下完成平台动作「${action}」。`,
  };
}
