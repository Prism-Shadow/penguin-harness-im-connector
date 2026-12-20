/**
 * Pure-state fallback business handlers & overview tree builder for World HTTP routes
 * (used when `deps.controller` is omitted in controller-less route / unit-test mode, plus
 * shared `buildOverview` aggregation).
 *
 * Strict DAG: imports ONLY `./shared.js` and lower layers (`../../shared/`, `../../storage/`, `../../capabilities/`).
 */
import { randomBytes, randomUUID } from "node:crypto";
import { HttpError } from "@prismshadow/penguin-server/plugin";
import type { WorldState } from "../../storage/index.js";
import {
  buildScopeCapabilityMatrix,
  computeScopeIsolation,
  diagnoseBotSetupFallback,
  getScopePromptExamples,
  getSetupGuides,
} from "../../capabilities/index.js";
import {
  normalizeWorldControllers,
  normalizeWorldGroupJoinPolicy,
  normalizeWorldMemberToolPolicy,
  normalizeWorldSessionGranularity,
  normalizeWorldTurnProgressMode,
  type WorldAccountRecord,
  type WorldAccountTestRequest,
  type WorldAuthAccountSummary,
  type WorldBindingRecord,
  type WorldBotInfo,
  type WorldChatKind,
  type WorldCursorRecord,
  type WorldDiagnosticResult,
  type WorldGroupJoinPolicy,
  type WorldOneTimeAuthSubmit,
  type WorldOverviewResponse,
  type WorldPendingOwnerClaim,
  type WorldPlatform,
  type WorldScopeNode,
} from "../../shared/vocabulary.js";
import {
  badRequest,
  evaluateCompatibility,
  FALLBACK_ONETIME_AUTH_TTL_MS,
  friendlyBotState,
  isWorldPlatform,
  legacyRowHasCredentials,
  mergeCompatibility,
  PLATFORM_HINTS,
  PLATFORM_LABELS,
  sanitizeSlug,
  type RouteFallbackState,
  type WorldRouteDeps,
} from "./shared.js";

export function computeFallbackPendingOwnerClaims(worldState: WorldState): WorldPendingOwnerClaim[] {
  const accounts = worldState.listAccounts();
  const discoveredByScope = new Map(
    worldState.listDiscoveredScopes().map((d) => [d.scopeKey, d]),
  );
  const out: WorldPendingOwnerClaim[] = [];
  const seen = new Set<string>();

  for (const acc of accounts) {
    if (normalizeWorldControllers(acc.config.controllers).length > 0) continue;
    const speakers = worldState.listRecentSpeakers({
      platform: acc.platform,
      botId: acc.botId,
    });
    for (const sp of speakers) {
      const sid = sp.senderId.trim();
      if (!sid || sid.startsWith("bot:") || sid === "system") continue;
      const dedupeKey = `${acc.platform}:${acc.botId}:${sid}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      const discovered = discoveredByScope.get(sp.scopeKey);
      const parts = sp.scopeKey.split("/");
      const inferredKind: WorldChatKind =
        discovered?.chatKind ?? (parts[2] === "private" || parts[2] === "dm" ? "private" : "group");
      out.push({
        platform: acc.platform,
        platformLabel: PLATFORM_LABELS[acc.platform],
        botId: acc.botId,
        accountName: acc.name,
        botLabel: acc.botLabel,
        senderId: sid,
        ...(sp.senderLabel ? { senderLabel: sp.senderLabel } : {}),
        scopeKey: sp.scopeKey,
        chatKind: inferredKind,
        chatLabel: sp.chatLabel || discovered?.chatLabel || (inferredKind === "private" ? "私聊" : "群聊"),
        ...(discovered?.firstMessagePreview
          ? { firstMessagePreview: discovered.firstMessagePreview }
          : {}),
        messageCount: sp.messageCount,
        lastSeenAt: sp.lastSeenAt,
      });
    }
  }

  return out.sort((a, b) => {
    if (a.chatKind !== b.chatKind) return a.chatKind === "private" ? -1 : 1;
    return b.lastSeenAt.localeCompare(a.lastSeenAt);
  });
}

export function buildOverview(
  deps: WorldRouteDeps,
  fallbackState: RouteFallbackState,
): WorldOverviewResponse {
  const rawBindings = deps.worldState.listBindings();
  const accounts = deps.worldState.listAccounts();
  const accountByBot = new Map<string, WorldAccountRecord>();
  for (const acc of accounts) {
    const key = `${acc.platform}:${acc.botId}`;
    if (!accountByBot.has(key) || acc.enabled) {
      accountByBot.set(key, acc);
    }
  }

  const bindings: WorldBindingRecord[] = rawBindings.map((b) => {
    const acc = accountByBot.get(`${b.platform}:${b.botId}`);
    const accGranularity = acc
      ? (acc.sessionGranularity ?? normalizeWorldSessionGranularity(acc.config.sessionGranularity))
      : "per_channel";
    const accSessionId = acc
      ? (acc.accountSessionId ??
          (typeof acc.config.accountSessionId === "string" && acc.config.accountSessionId.trim() !== ""
            ? acc.config.accountSessionId.trim()
            : undefined))
      : undefined;
    const isPassThrough = Boolean(
      b.enabled && acc && accGranularity === "per_account" && accSessionId && b.sessionId !== accSessionId,
    );
    return {
      ...b,
      ...(isPassThrough ? { isPassThrough: true } : {}),
      compatibility: evaluateCompatibility(deps, {
        platform: b.platform,
        scopeKey: b.scopeKey,
        chatKind: b.chatKind,
        topicLabel: b.topicLabel,
        on: b.on,
        observe: b.observe,
        back: b.back,
      }),
    };
  });
  const approvals = deps.worldState.listApprovals();
  const cursors = deps.worldState.listCursors();
  const cursorsByScope = new Map<string, WorldCursorRecord[]>();
  for (const cur of cursors) {
    const list = cursorsByScope.get(cur.scopeKey) ?? [];
    list.push(cur);
    cursorsByScope.set(cur.scopeKey, list);
  }
  const policies = new Map(
    deps.messagingHistory.listPolicies().map((p) => [p.scopeKey, p]),
  );

  // Build unified bot catalog from World accounts, World bindings, and legacy messaging bindings.
  const botMap = new Map<string, WorldBotInfo>();
  const botKey = (platform: WorldPlatform, botId: string) => `${platform}:${botId}`;
  const legacyCredBots = new Set<string>();

  for (const acc of accounts) {
    const key = botKey(acc.platform, acc.botId);
    const controllers = deps.controller
      ? deps.controller.listBotControllers(acc.platform, acc.botId)
      : normalizeWorldControllers(acc.config.controllers);
    const recentSpeakers = deps.controller
      ? deps.controller.listBotRecentSpeakers(acc.platform, acc.botId)
      : deps.worldState
          .listRecentSpeakers({ platform: acc.platform, botId: acc.botId })
          .map((sp) => ({
            ...sp,
            isTrusted: controllers.some((c) => c.senderId === sp.senderId),
          }));
    const sessionGranularity =
      acc.sessionGranularity ?? normalizeWorldSessionGranularity(acc.config.sessionGranularity);
    const groupJoinPolicy: WorldGroupJoinPolicy =
      acc.groupJoinPolicy ?? normalizeWorldGroupJoinPolicy(acc.config.groupJoinPolicy);
    const accountSessionId =
      acc.accountSessionId ??
      (typeof acc.config.accountSessionId === "string" && acc.config.accountSessionId.trim() !== ""
        ? acc.config.accountSessionId.trim()
        : undefined);
    botMap.set(key, {
      botId: acc.botId,
      accountName: acc.name,
      platform: acc.platform,
      platformLabel: PLATFORM_LABELS[acc.platform],
      label: acc.botLabel || `${PLATFORM_LABELS[acc.platform]} 机器人`,
      state: acc.enabled ? "connected" : "disconnected",
      statusLabel: acc.enabled ? "已就绪" : "已停用",
      hint: acc.autoSession
        ? sessionGranularity === "per_account"
          ? `已开启整号共享单一对话（目标助手：${acc.agentId}，回复严格回原渠道）。${PLATFORM_HINTS[acc.platform]}`
          : `已开启自动按群建会话（目标助手：${acc.agentId}）。${PLATFORM_HINTS[acc.platform]}`
        : PLATFORM_HINTS[acc.platform],
      autoSession: acc.autoSession,
      sessionGranularity,
      groupJoinPolicy,
      turnProgressMode: deps.controller
        ? deps.controller.getAccountTurnProgressMode(acc.platform, acc.botId)
        : normalizeWorldTurnProgressMode(acc.turnProgressMode ?? acc.config.turnProgressMode),
      ...(accountSessionId ? { accountSessionId } : {}),
      agentId: acc.agentId,
      scopeCount: 0,
      controllers,
      recentSpeakers,
      memberToolPolicy: deps.controller
        ? deps.controller.getMemberToolPolicy(acc.platform, acc.botId)
        : typeof acc.config.memberToolPolicy === "string" && acc.config.memberToolPolicy.trim() !== ""
          ? normalizeWorldMemberToolPolicy(acc.config.memberToolPolicy)
          : deps.worldState.getGlobalSettings().defaultMemberToolPolicy,
    });
  }

  for (const legacy of deps.messagingRepo?.listAll() ?? []) {
    if (!isWorldPlatform(legacy.channel)) continue;
    const key = botKey(legacy.channel, legacy.accountId);
    if (legacyRowHasCredentials(legacy.channel, legacy.config)) {
      legacyCredBots.add(key);
    }
    const runtime = deps.messaging?.statusOf(legacy.sessionId, legacy.channel);
    const mapped = friendlyBotState(runtime?.state, legacy.enabled);
    const existing = botMap.get(key);
    if (!existing) {
      botMap.set(key, {
        botId: legacy.accountId,
        platform: legacy.channel,
        platformLabel: PLATFORM_LABELS[legacy.channel],
        label: `${PLATFORM_LABELS[legacy.channel]} (${legacy.accountId})`,
        state: mapped.state,
        statusLabel: mapped.statusLabel,
        hint: PLATFORM_HINTS[legacy.channel],
        autoSession: false,
        scopeCount: 0,
      });
    } else if (runtime?.state === "connected") {
      existing.state = "connected";
      existing.statusLabel = "已连接";
    } else if (runtime?.state === "error") {
      existing.state = "attention";
      existing.statusLabel = "需要检查配置";
    }
  }

  // Group bindings by scopeKey to construct the World resource tree nodes.
  const scopeMap = new Map<string, WorldScopeNode>();

  for (const b of bindings) {
    const bKey = botKey(b.platform, b.botId);
    if (!botMap.has(bKey)) {
      botMap.set(bKey, {
        botId: b.botId,
        platform: b.platform,
        platformLabel: PLATFORM_LABELS[b.platform],
        label: `${PLATFORM_LABELS[b.platform]} (${b.botId})`,
        state: b.enabled ? "connected" : "configured",
        statusLabel: b.enabled ? "已就绪" : "已暂停",
        hint: PLATFORM_HINTS[b.platform],
        autoSession: false,
        scopeCount: 0,
      });
    }

    const policy = policies.get(b.scopeKey);
    const localHistoryEnabled = policy ? policy.retain : b.retainHistory;
    const localHistoryCount = deps.messagingHistory.countScope(b.scopeKey);

    let node = scopeMap.get(b.scopeKey);
    if (!node) {
      const proactiveSend = b.back === "send" || (b.platform !== "qq" && b.platform !== "wechat" && b.back !== "off");
      const observeAll = b.on === "all" || b.observe;
      const mentionOnly = b.on === "mention" && !b.observe;
      node = {
        scopeKey: b.scopeKey,
        botId: b.botId,
        platform: b.platform,
        platformLabel: PLATFORM_LABELS[b.platform],
        chatKind: b.chatKind,
        chatLabel: b.chatLabel,
        ...(b.topicLabel ? { topicLabel: b.topicLabel } : {}),
        statusLabel: b.enabled ? "已挂载" : "已暂停",
        hint: localHistoryEnabled
          ? `已开启本机局部历史（当前缓存 ${localHistoryCount} 条），仅保留本机收发记录。`
          : "本地历史默认关闭；如需在会话中回顾上下文，可手动开启本机记录。",
        capabilities: {
          mentionOnly,
          observeAll,
          proactiveSend,
          localHistoryEnabled,
          localHistoryCount,
        },
        boundSessionIds: [],
        bindingNames: [],
        ...(b.compatibility ? { compatibility: b.compatibility } : {}),
      };
      scopeMap.set(b.scopeKey, node);
    } else {
      if (b.on === "all" || b.observe) {
        node.capabilities.observeAll = true;
        node.capabilities.mentionOnly = false;
      }
      if (b.back === "send") node.capabilities.proactiveSend = true;
      if (localHistoryEnabled) node.capabilities.localHistoryEnabled = true;
      if (b.compatibility) {
        node.compatibility = mergeCompatibility(node.compatibility, b.compatibility);
      }
    }

    if (!node.boundSessionIds.includes(b.sessionId)) {
      node.boundSessionIds.push(b.sessionId);
    }
    if (!node.bindingNames.includes(b.name)) {
      node.bindingNames.push(b.name);
    }
  }

  // Merge auto-discovered unbound scopes into the tree (safe default whitelist).
  const discoveredScopes = deps.worldState
    .listDiscoveredScopes()
    .filter((d) => !scopeMap.has(d.scopeKey));

  for (const d of discoveredScopes) {
    const bKey = botKey(d.platform, d.botId);
    if (!botMap.has(bKey)) {
      botMap.set(bKey, {
        botId: d.botId,
        platform: d.platform,
        platformLabel: PLATFORM_LABELS[d.platform],
        label: `${PLATFORM_LABELS[d.platform]} (${d.botId})`,
        state: "connected",
        statusLabel: "已就绪",
        hint: PLATFORM_HINTS[d.platform],
        autoSession: false,
        scopeCount: 0,
      });
    }
    const policy = policies.get(d.scopeKey);
    const count = deps.messagingHistory.countScope(d.scopeKey);
    scopeMap.set(d.scopeKey, {
      scopeKey: d.scopeKey,
      botId: d.botId,
      platform: d.platform,
      platformLabel: PLATFORM_LABELS[d.platform],
      chatKind: d.chatKind,
      chatLabel: d.chatLabel,
      ...(d.topicLabel ? { topicLabel: d.topicLabel } : {}),
      statusLabel: "刚发现 · 待绑定",
      hint: d.whitelistHint,
      capabilities: {
        mentionOnly: d.platform === "qq",
        observeAll: false,
        proactiveSend: d.platform !== "qq" && d.platform !== "wechat",
        localHistoryEnabled: Boolean(policy?.retain),
        localHistoryCount: count,
      },
      boundSessionIds: [],
      bindingNames: [],
      discovered: true,
      lastSeenAt: d.lastSeenAt,
      ...(d.firstMessagePreview ? { firstMessagePreview: d.firstMessagePreview } : {}),
      whitelistHint: d.whitelistHint,
    });
  }

  // Also include any scope that has an explicit history policy even if currently unbound.
  for (const [scopeKey, policy] of policies.entries()) {
    if (scopeMap.has(scopeKey)) continue;
    const parts = scopeKey.split("/");
    const rawPlatform = parts[0];
    const platform: WorldPlatform = isWorldPlatform(rawPlatform) ? rawPlatform : "qq";
    const botId = parts[1] || "default";
    const isGithubRepoScope =
      platform === "github" &&
      (parts[2] === "repo" || parts[2] === "group") &&
      Boolean(parts[3]) &&
      Boolean(parts[4]);
    const chatKind: WorldChatKind = parts[2] === "private" || parts[2] === "dm" ? "private" : "group";
    const chatLabel = isGithubRepoScope
      ? `${parts[3]}/${parts[4]}`
      : parts[3] || (chatKind === "private" ? "私聊" : "群聊");
    const topicLabel = isGithubRepoScope
      ? (parts[5] === "issue" ||
          parts[5] === "pr" ||
          parts[5] === "discussion" ||
          parts[5] === "thread" ||
          parts[5] === "topic") &&
        parts[6]
        ? parts[5] === "discussion"
          ? `Discussion #${parts[6]}`
          : `#${parts[6]}`
        : undefined
      : (parts[4] === "topic" || parts[4] === "thread") && parts[5]
        ? parts[5]
        : undefined;
    const count = deps.messagingHistory.countScope(scopeKey);
    const bKey = botKey(platform, botId);
    if (!botMap.has(bKey)) {
      botMap.set(bKey, {
        botId,
        platform,
        platformLabel: PLATFORM_LABELS[platform],
        label: `${PLATFORM_LABELS[platform]} (${botId})`,
        state: "configured",
        statusLabel: "已配置",
        hint: PLATFORM_HINTS[platform],
        autoSession: false,
        scopeCount: 0,
      });
    }
    scopeMap.set(scopeKey, {
      scopeKey,
      botId,
      platform,
      platformLabel: PLATFORM_LABELS[platform],
      chatKind,
      chatLabel,
      ...(topicLabel ? { topicLabel } : {}),
      statusLabel: "未挂载会话",
      hint: policy.retain
        ? `尚未关联会话，当前缓存 ${count} 条本机记录。`
        : "尚未关联会话，可点击一键关联或新建会话。",
      capabilities: {
        mentionOnly: platform === "qq",
        observeAll: false,
        proactiveSend: platform !== "qq" && platform !== "wechat",
        localHistoryEnabled: policy.retain,
        localHistoryCount: count,
      },
      boundSessionIds: [],
      bindingNames: [],
    });
  }

  for (const scope of scopeMap.values()) {
    const bot = botMap.get(botKey(scope.platform, scope.botId));
    if (bot) bot.scopeCount += 1;
  }

  const runtime = deps.controller?.status();
  if (runtime?.online) {
    for (const r of runtime.activeReceivers) {
      const bot = botMap.get(botKey(r.platform, r.botId));
      if (bot && r.connection === "ready") {
        bot.state = "connected";
        bot.statusLabel = r.viaWorldRuntime ? "运行时在线" : "已就绪";
      }
    }
  }

  const diagnosticsByBot: Record<string, WorldDiagnosticResult> = {};
  for (const [k, v] of fallbackState.diagnostics.entries()) {
    diagnosticsByBot[k] = v;
  }
  if (deps.controller) {
    Object.assign(diagnosticsByBot, deps.controller.getDiagnosticsByBot());
  }

  for (const [key, bot] of botMap.entries()) {
    bot.hasCredentials = Boolean(
      deps.controller?.hasBotCredentials(bot.platform, bot.botId) ||
        fallbackState.credentialPresence.get(key) ||
        legacyCredBots.has(key),
    );
    const diag = diagnosticsByBot[key];
    if (diag) {
      bot.lastDiagnostic = diag;
    }
    if (deps.controller) {
      const ts = deps.controller.getTransportStatus(bot.platform, bot.botId);
      bot.transportMode = ts.mode;
      bot.transportState = ts.state;
      bot.transportLabel = ts.stateLabel;
      bot.reconnectAttempts = ts.reconnectAttempts;
      if (ts.identityLabel) {
        bot.identityLabel = ts.identityLabel;
      }
      if (ts.lastError) {
        bot.lastTransportError = ts.lastError;
      }
      if (ts.mode === "live") {
        if (ts.state === "connected") {
          bot.state = "connected";
          bot.statusLabel = "实时在线";
        } else if (ts.state === "connecting" || ts.state === "reconnecting") {
          bot.state = "configured";
          bot.statusLabel = ts.stateLabel;
        } else if (ts.state === "error") {
          bot.state = "attention";
          bot.statusLabel = ts.stateLabel;
        }
      }
    }
  }

  const deliveries = deps.controller?.getDeliveries({ limit: 30 }) ?? [];
  const setupGuides = deps.controller ? deps.controller.getSetupGuides() : getSetupGuides();
  const scopes = [...scopeMap.values()];

  const primaryBindingByScope = new Map<string, WorldBindingRecord>();
  for (const b of bindings) {
    const existing = primaryBindingByScope.get(b.scopeKey);
    if (!existing || (!existing.enabled && b.enabled)) {
      primaryBindingByScope.set(b.scopeKey, b);
    }
  }

  for (const scope of scopes) {
    const primaryBinding = primaryBindingByScope.get(scope.scopeKey);
    const livePerms = deps.controller?.getScopePlatformPermissions(scope.scopeKey);
    if (livePerms) {
      scope.platformPermissions = livePerms;
    }
    scope.capabilityMatrix = deps.controller
      ? deps.controller.buildScopeCapabilityMatrix({
          platform: scope.platform,
          chatKind: scope.chatKind,
          ...(scope.topicLabel ? { topicLabel: scope.topicLabel } : {}),
          capabilities: scope.capabilities,
          ...(primaryBinding ? { binding: primaryBinding } : {}),
          ...(livePerms ? { platformPermissions: livePerms } : {}),
        })
      : buildScopeCapabilityMatrix({
          platform: scope.platform,
          chatKind: scope.chatKind,
          ...(scope.topicLabel ? { topicLabel: scope.topicLabel } : {}),
          capabilities: scope.capabilities,
          ...(primaryBinding ? { binding: primaryBinding } : {}),
        });
    scope.isolation = computeScopeIsolation(scope.scopeKey, bindings, scopes);
    scope.promptExamples = deps.controller
      ? deps.controller.getScopePromptExamples(scope.platform, scope.chatLabel)
      : getScopePromptExamples(scope.platform, scope.chatLabel);
    if (bindings.some((b) => b.scopeKey === scope.scopeKey && b.isPassThrough === true)) {
      scope.isPassThrough = true;
    }
    const scopeCursors = cursorsByScope.get(scope.scopeKey);
    if (scopeCursors && scopeCursors.length > 0) {
      scope.cursors = scopeCursors;
    }
  }

  for (const b of bindings) {
    b.isolation =
      scopeMap.get(b.scopeKey)?.isolation ??
      computeScopeIsolation(b.scopeKey, bindings, scopes);
  }

  const recentActivity = deps.controller?.getRecentActivity({ limit: 25 }) ?? [];
  const pendingOwners = deps.controller
    ? deps.controller.listPendingOwnerClaims()
    : computeFallbackPendingOwnerClaims(deps.worldState);
  const filters = deps.controller
    ? deps.controller.listPersistedFilters()
    : deps.worldState.listHookFilters();
  const workers = deps.controller
    ? deps.controller.listWorkerRuns()
    : deps.worldState.listWorkerRuns();
  const questions = deps.controller
    ? deps.controller.listQuestions()
    : deps.worldState.listQuestions();

  return {
    bots: [...botMap.values()],
    scopes,
    bindings,
    accounts,
    approvals,
    ...(runtime ? { runtime } : {}),
    deliveries,
    setupGuides,
    discoveredScopes,
    diagnosticsByBot,
    recentActivity,
    cursors,
    pendingOwners,
    filters,
    workers,
    questions,
  };
}

// ---- Pure-State Fallback Handlers ----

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
      throw new HttpError(404, "world_target_scope_not_found", "未找到目标群聊的挂载记录，请先为目标群关联对话。");
    }
    if (targetBinding.chatKind !== "group") {
      throw new HttpError(400, "world_private_share_forbidden", "目标聊天为私聊，私聊会话绝不参与跨群共享。");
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
  if (!matched) {
    throw badRequest("未匹配到有效选项。");
  }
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
    controllers: [
      ...existingControllers.filter((item) => item.senderId !== input.senderId),
      controller,
    ],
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
