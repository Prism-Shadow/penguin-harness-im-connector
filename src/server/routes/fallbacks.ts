/**
 * Pure-state fallback business handlers for World HTTP routes (used when
 * `deps.controller` is omitted in controller-less route / unit-test mode),
 * re-exporting `buildOverview` and `computeFallbackPendingOwnerClaims` from
 * `./fallback-overview.ts`.
 *
 * Strict DAG: imports ONLY `./shared.js`, `./fallback-overview.js`, and lower layers.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { HttpError } from "@prismshadow/penguin-server/plugin";
import type { WorldState } from "../../storage/index.js";
import { diagnoseBotSetupFallback } from "../../capabilities/index.js";
import {
  normalizeWorldControllers,
  normalizeWorldSessionGranularity,
  type WorldAccountRecord,
  type WorldAccountTestRequest,
  type WorldAuthAccountSummary,
  type WorldBindingRecord,
  type WorldDiagnosticResult,
  type WorldOneTimeAuthSubmit,
  type WorldPlatform,
} from "../../shared/vocabulary.js";
import {
  badRequest,
  FALLBACK_ONETIME_AUTH_TTL_MS,
  legacyRowHasCredentials,
  PLATFORM_LABELS,
  sanitizeSlug,
  type RouteFallbackState,
  type WorldRouteDeps,
} from "./shared.js";

export { buildOverview, computeFallbackPendingOwnerClaims } from "./fallback-overview.js";

/** Lists trusted controllers and recent speakers for a bot account. */
export function listAccountControllersAndSpeakers(deps: WorldRouteDeps, account: WorldAccountRecord) {
  const controllers = deps.controller
    ? deps.controller.listBotControllers(account.platform, account.botId)
    : normalizeWorldControllers(account.config.controllers);
  const recentSpeakers = deps.controller
    ? deps.controller.listBotRecentSpeakers(account.platform, account.botId)
    : deps.worldState
        .listRecentSpeakers({ platform: account.platform, botId: account.botId })
        .map((sp) => ({
          ...sp,
          isTrusted: controllers.some((ctrl) => ctrl.senderId === sp.senderId),
        }));
  return { controllers, recentSpeakers };
}

/** Updates an account's `config` object in pure-state fallback mode. */
export function patchAccountConfigFallback(
  worldState: WorldState,
  name: string,
  updater: (account: WorldAccountRecord) => Record<string, unknown>,
): WorldAccountRecord {
  const account = worldState.findAccount(name);
  if (!account) {
    throw new HttpError(404, "world_account_not_found", `未找到机器人账号「${name}」。`);
  }
  return worldState.upsertAccount({
    name: account.name,
    platform: account.platform,
    botId: account.botId,
    botLabel: account.botLabel,
    agentId: account.agentId,
    autoSession: account.autoSession,
    defaultOn: account.defaultOn,
    defaultBack: account.defaultBack,
    retainHistory: account.retainHistory,
    enabled: account.enabled,
    config: updater(account),
  });
}

/** Runs offline setup diagnostics in controller-less route mode. */
export function diagnoseAccountFallback(
  deps: WorldRouteDeps,
  fallbackState: RouteFallbackState,
  testReq: WorldAccountTestRequest,
  legacyHasCreds: boolean,
): WorldDiagnosticResult {
  const key = `${testReq.platform}:${testReq.botId}`;
  const hasCredentials = fallbackState.credentialPresence.get(key) === true || legacyHasCreds;
  const receiverReady = deps.worldState
    .listAccounts()
    .some((a) => a.enabled && a.platform === testReq.platform && a.botId === testReq.botId);
  const hasBindings = deps.worldState
    .listBindings()
    .some((b) => b.enabled && b.platform === testReq.platform && b.botId === testReq.botId);
  const discoveredCount = deps.worldState
    .listDiscoveredScopes()
    .filter((d) => d.platform === testReq.platform && d.botId === testReq.botId).length;
  const result = diagnoseBotSetupFallback(testReq, {
    hasCredentials,
    receiverReady,
    hasBindings,
    discoveredCount,
  });
  fallbackState.diagnostics.set(key, result);
  return result;
}

/** Builds auth status account summaries when no live controller is mounted. */
export function buildFallbackAuthAccounts(
  deps: WorldRouteDeps,
  fallbackState: RouteFallbackState,
): WorldAuthAccountSummary[] {
  return deps.worldState.listAccounts().map((acc) => {
    const key = `${acc.platform}:${acc.botId}`;
    const legacyHasCreds = (deps.messagingRepo?.listAll() ?? []).some(
      (row) =>
        row.channel === acc.platform &&
        row.accountId === acc.botId &&
        legacyRowHasCredentials(row.channel, row.config),
    );
    const hasCredentials = Boolean(fallbackState.credentialPresence.get(key) || legacyHasCreds);
    const controllers = normalizeWorldControllers(acc.config.controllers);
    const sessionGranularity =
      acc.sessionGranularity ?? normalizeWorldSessionGranularity(acc.config.sessionGranularity);
    return {
      name: acc.name,
      platform: acc.platform,
      platformLabel: PLATFORM_LABELS[acc.platform],
      botId: acc.botId,
      botLabel: acc.botLabel,
      enabled: acc.enabled,
      hasCredentials,
      connected: false,
      transportState: "disconnected",
      controllerCount: controllers.length,
      sessionGranularity,
    };
  });
}

export function purgeFallbackOneTimeTokens(fallbackState: RouteFallbackState): void {
  const now = Date.now();
  for (const [k, v] of fallbackState.oneTimeAuthTokens.entries()) {
    if (now >= v.expiresAtMs) fallbackState.oneTimeAuthTokens.delete(k);
  }
}

export function createFallbackOneTimeToken(
  fallbackState: RouteFallbackState,
  platform: WorldPlatform,
  serverUrl: string,
): WorldOneTimeAuthSubmit {
  purgeFallbackOneTimeTokens(fallbackState);
  const code = randomBytes(24).toString("base64url");
  const createdAtMs = Date.now();
  const expiresAtMs = createdAtMs + FALLBACK_ONETIME_AUTH_TTL_MS;
  fallbackState.oneTimeAuthTokens.set(code, { platform, createdAtMs, expiresAtMs });
  return {
    code,
    platform,
    platformLabel: PLATFORM_LABELS[platform],
    url: `${serverUrl.replace(/\/+$/, "")}/api/world/auth/onetime/${code}`,
    expiresAt: new Date(expiresAtMs).toISOString(),
    securityNotice:
      "一次性本机安全提交链接（5 分钟内有效，提交一次后立即失效）。凭证将直接写入本机保险库，绝不经过聊天记录或大模型上下文。",
  };
}

export function peekFallbackOneTimeToken(
  fallbackState: RouteFallbackState,
  code: string,
): { platform: WorldPlatform; expiresAtMs: number } | null {
  purgeFallbackOneTimeTokens(fallbackState);
  const found = fallbackState.oneTimeAuthTokens.get(code);
  return found && Date.now() < found.expiresAtMs ? found : null;
}

export function consumeFallbackOneTimeToken(
  fallbackState: RouteFallbackState,
  code: string,
): { platform: WorldPlatform; expiresAtMs: number } | null {
  purgeFallbackOneTimeTokens(fallbackState);
  const found = fallbackState.oneTimeAuthTokens.get(code);
  if (!found) return null;
  fallbackState.oneTimeAuthTokens.delete(code);
  return Date.now() < found.expiresAtMs ? found : null;
}

export function fallbackSplitScopeIndependent(worldState: WorldState, scopeKey: string) {
  const scopeBindings = worldState.listBindings().filter((b) => b.scopeKey === scopeKey);
  if (scopeBindings.length === 0) {
    throw new HttpError(404, "world_scope_not_bound", "未找到该聊天的挂载记录，请先为它关联对话。");
  }
  const anchor = scopeBindings.find((b) => b.enabled) ?? scopeBindings[0]!;
  const previousSessionId = anchor.sessionId;
  const newSessionId = `sess_indep_${randomUUID().slice(0, 10)}`;
  let updatedPrimary: WorldBindingRecord = { ...anchor, sessionId: newSessionId };
  for (const b of scopeBindings) {
    const patched = worldState.patchBinding(b.name, { sessionId: newSessionId });
    if (patched && b.name === anchor.name) updatedPrimary = patched;
  }
  return {
    binding: updatedPrimary,
    newSessionId,
    previousSessionId,
    summary: `已为「${anchor.chatLabel}」创建全新独立对话，后续发言将与其它群完全隔离（原对话记录已完整保留）。`,
  };
}

export function fallbackRequestCrossGroupShare(
  worldState: WorldState,
  scopeKey: string,
  targetScopeKey: string | undefined,
  requestedBy: string,
) {
  const allBindings = worldState.listBindings();
  const findScope = (key: string) =>
    allBindings.find((b) => b.enabled && b.scopeKey === key) ??
    allBindings.find((b) => b.scopeKey === key);
  const sourceBinding = findScope(scopeKey);
  if (!sourceBinding) {
    throw new HttpError(404, "world_scope_not_bound", "未找到该群聊的挂载记录，请先为它关联对话。");
  }
  if (sourceBinding.chatKind !== "group") {
    throw new HttpError(400, "world_private_share_forbidden", "私聊会话严格隔离，不允许参与跨群共享。");
  }
  let targetBinding: WorldBindingRecord | undefined;
  if (targetScopeKey) {
    if (targetScopeKey === scopeKey) {
      throw new HttpError(400, "world_same_scope_share", "源群与目标群不能是同一个群聊。");
    }
    targetBinding = findScope(targetScopeKey);
    if (!targetBinding) {
      throw new HttpError(
        404,
        "world_target_scope_not_found",
        "未找到目标群聊的挂载记录，请先为目标群关联对话。",
      );
    }
    if (targetBinding.chatKind !== "group") {
      throw new HttpError(
        400,
        "world_private_share_forbidden",
        "目标聊天为私聊，私聊会话绝不参与跨群共享。",
      );
    }
  } else {
    const others = allBindings.filter((b) => b.enabled && b.chatKind === "group" && b.scopeKey !== scopeKey);
    targetBinding =
      others.find((b) => b.platform === sourceBinding.platform && b.botId === sourceBinding.botId) ?? others[0];
  }
  const approval = worldState.createApproval({
    kind: "cross_group_share",
    title: targetBinding
      ? `跨群共享会话授权：${sourceBinding.chatLabel} ↔ ${targetBinding.chatLabel}`
      : "跨群共享会话授权",
    summary: targetBinding
      ? `请求创建全新共享会话，让「${sourceBinding.chatLabel}」与「${targetBinding.chatLabel}」共享同一 AI 对话上下文。`
      : `请求为「${sourceBinding.chatLabel}」创建独立跨群共享会话。`,
    impact: targetBinding
      ? `批准后将创建全新共享会话，并将「${sourceBinding.chatLabel}」与「${targetBinding.chatLabel}」共同挂载至该会话，绝不触碰任何私聊会话。`
      : "批准后将创建独立跨群共享会话并完成群挂载，绝不触碰任何私聊会话。",
    sourceScopeKey: sourceBinding.scopeKey,
    ...(targetBinding ? { targetScopeKey: targetBinding.scopeKey } : {}),
    sessionId: sourceBinding.sessionId,
    requestedBy,
    payload: {
      sourceBindingName: sourceBinding.name,
      ...(targetBinding ? { targetBindingName: targetBinding.name } : {}),
      platform: sourceBinding.platform,
      botId: sourceBinding.botId,
    },
  });
  return { approval };
}

export function fallbackResolveQuestion(
  worldState: WorldState,
  id: string,
  input: { optionId?: string; text?: string; answeredBy: string },
) {
  const q = worldState.findQuestion(id);
  if (!q) {
    throw new HttpError(404, "question_not_found", `未找到编号为「${id}」的交互式提问。`);
  }
  if (q.status === "answered") {
    return {
      ok: true,
      duplicate: true,
      status: "duplicate",
      question: q,
      summary: `该提问已完成作答（${q.answerText ?? q.selectedOptionId ?? ""}）。`,
    };
  }
  if (q.status === "expired" || q.status === "cancelled") {
    throw new HttpError(409, `question_${q.status}`, "该提问已失效，无法作答。");
  }
  const expMs = Date.parse(q.expiresAt);
  if (Number.isFinite(expMs) && Date.now() > expMs) {
    worldState.upsertQuestion({ ...q, status: "expired" });
    throw new HttpError(409, "question_expired", "该提问已过期，无法继续作答。");
  }
  const matched =
    (input.optionId
      ? q.options.find(
          (o) => o.id === input.optionId || o.id.toLowerCase() === input.optionId!.toLowerCase(),
        )
      : undefined) ??
    (input.text
      ? (() => {
          const num = /^(\d{1,2})$/.exec(input.text!);
          if (num) {
            const idx = Number(num[1]) - 1;
            if (idx >= 0 && idx < q.options.length) return q.options[idx];
          }
          const lower = input.text!.toLowerCase();
          return q.options.find(
            (o) => o.id.toLowerCase() === lower || o.label.trim().toLowerCase() === lower,
          );
        })()
      : undefined);
  if (!matched) throw badRequest("未匹配到有效选项。");

  const updated = worldState.upsertQuestion({
    ...q,
    status: "answered",
    selectedOptionId: matched.id,
    answerText: matched.label,
    answeredBy: input.answeredBy,
  });
  return {
    ok: true,
    status: "answered",
    question: updated,
    summary: `已确认选择「${matched.label}」。`,
  };
}

export function fallbackListActiveSessions(worldState: WorldState, accountName?: string) {
  const accounts = worldState.listAccounts();
  const accountByBot = new Map(accounts.map((a) => [`${a.platform}:${a.botId}`, a]));
  const targetAccount = accountName ? worldState.findAccount(accountName) : undefined;
  const workers = worldState.listWorkerRuns();
  const enabled = worldState.listBindings().filter((b) => {
    if (!b.enabled) return false;
    if (accountName) {
      if (!targetAccount) return false;
      return b.platform === targetAccount.platform && b.botId === targetAccount.botId;
    }
    return true;
  });
  const sessions = enabled.map((b) => {
    const acc = accountByBot.get(`${b.platform}:${b.botId}`);
    const gran = acc
      ? (acc.sessionGranularity ?? normalizeWorldSessionGranularity(acc.config.sessionGranularity))
      : "per_channel";
    const accSessionId = acc
      ? (acc.accountSessionId ??
          (typeof acc.config.accountSessionId === "string" ? acc.config.accountSessionId : undefined))
      : undefined;
    const worker = workers.find((w) => w.sessionId === b.sessionId || w.scopeKey === b.scopeKey);
    return {
      bindingName: b.name,
      scopeKey: b.scopeKey,
      sessionId: b.sessionId,
      platform: b.platform,
      platformLabel: PLATFORM_LABELS[b.platform],
      botId: b.botId,
      chatKind: b.chatKind,
      chatLabel: b.chatLabel,
      ...(b.topicLabel ? { topicLabel: b.topicLabel } : {}),
      on: b.on,
      back: b.back,
      isPassThrough: Boolean(acc && gran === "per_account" && accSessionId && b.sessionId !== accSessionId),
      activeTurn: false,
      ...(worker
        ? {
            workerStatus: worker.status,
            ...(worker.branch ? { workerBranch: worker.branch } : {}),
            ...(worker.prUrl ? { prUrl: worker.prUrl } : {}),
          }
        : {}),
    };
  });
  return {
    sessions,
    activeWorkerCount: workers.filter((w) => w.status === "running").length,
    maxConcurrentWorkers: worldState.getGlobalSettings().maxConcurrentWorkers,
    queuedDispatchCount: 0,
  };
}

export function fallbackClaimFirstOwner(
  worldState: WorldState,
  input: {
    platform: WorldPlatform;
    botId: string;
    senderId: string;
    label?: string;
    bindPrivateChat?: boolean;
  },
) {
  const matchingAccounts = worldState
    .listAccounts()
    .filter((a) => a.platform === input.platform && a.botId === input.botId);
  const account = matchingAccounts.find((a) => a.enabled) ?? matchingAccounts[0];
  if (!account) {
    throw new HttpError(
      404,
      "world_account_not_found",
      `未找到机器人账号（${input.platform}:${input.botId}）。`,
    );
  }
  const recentSpeaker = worldState
    .listRecentSpeakers({ platform: input.platform, botId: input.botId })
    .find((sp) => sp.senderId === input.senderId);
  const effectiveLabel = input.label || recentSpeaker?.senderLabel;
  const existingControllers = normalizeWorldControllers(account.config.controllers);
  const controller = {
    senderId: input.senderId,
    ...(effectiveLabel ? { label: effectiveLabel } : {}),
    ...(recentSpeaker?.scopeKey ? { sourceScopeKey: recentSpeaker.scopeKey } : {}),
    ...(recentSpeaker?.chatLabel ? { sourceChatLabel: recentSpeaker.chatLabel } : {}),
    grantedAt: new Date().toISOString(),
  };
  patchAccountConfigFallback(worldState, account.name, (acc) => ({
    ...acc.config,
    controllers: [...existingControllers.filter((item) => item.senderId !== input.senderId), controller],
  }));

  let binding: WorldBindingRecord | undefined;
  let sessionId: string | undefined;
  if (input.bindPrivateChat !== false) {
    const privateScopeKey = `${input.platform}/${input.botId}/private/${input.senderId}`;
    const existingPrivate = worldState
      .listBindings()
      .find((b) => b.enabled && b.scopeKey === privateScopeKey);
    if (existingPrivate) {
      binding = existingPrivate;
      sessionId = existingPrivate.sessionId;
    } else {
      sessionId = `sess_owner_${sanitizeSlug(`${input.platform}-${input.botId}`)}`;
      binding = worldState.upsertBinding({
        name: sanitizeSlug(
          `owner-${input.platform}-${input.botId.slice(-8)}-${input.senderId.slice(-6)}`,
        ),
        scopeKey: privateScopeKey,
        sessionId,
        botId: input.botId,
        platform: input.platform,
        chatKind: "private",
        chatLabel: effectiveLabel
          ? `${effectiveLabel}（主人私聊）`
          : `${PLATFORM_LABELS[input.platform]} 主人私聊`,
        on: "all",
        observe: false,
        back: "reply",
        emit: "final",
        split: false,
        markdown: true,
        retainHistory: account.retainHistory,
        allowProactiveTool: true,
        enabled: true,
      });
      worldState.deleteDiscoveredScope(privateScopeKey);
    }
  }
  return {
    ok: true,
    accountName: account.name,
    controller,
    ...(binding ? { binding } : {}),
    ...(sessionId ? { sessionId } : {}),
    summary: binding
      ? `已将「${effectiveLabel || input.senderId}」设为可信主人并自动绑定私聊会话（${sessionId}）。`
      : `已将「${effectiveLabel || input.senderId}」设为可信主人。`,
  };
}
