/**
 * Overview tree aggregation and pending owner claim computation for `GET /api/world/overview`.
 *
 * Strict DAG: imports ONLY `./shared.js` and lower layers (`../../shared/`, `../../storage/`, `../../capabilities/`, `../../engine/`).
 */
import type { WorldState } from "../../storage/index.js";
import {
  buildScopeCapabilityMatrix,
  computeScopeIsolation,
  getScopePromptExamples,
  getSetupGuides,
} from "../../capabilities/index.js";
import {
  collapseReconnectActivities,
  probeRestrictedIsolationInfo,
  WorldCommandRegistry,
} from "../../engine/index.js";
import {
  normalizeWorldControllers,
  normalizeWorldGroupJoinPolicy,
  normalizeWorldMemberToolPolicy,
  normalizeWorldSessionGranularity,
  normalizeWorldTurnProgressMode,
  type WorldAccountRecord,
  type WorldBindingRecord,
  type WorldBotInfo,
  type WorldChatKind,
  type WorldCursorRecord,
  type WorldDiagnosticResult,
  type WorldDiscoveredScope,
  type WorldGroupJoinPolicy,
  type WorldOverviewResponse,
  type WorldPendingOwnerClaim,
  type WorldPlatform,
  type WorldRuntimeStatus,
  type WorldScopeNode,
} from "../../shared/vocabulary.js";
import {
  evaluateCompatibility,
  friendlyBotState,
  isWorldPlatform,
  legacyRowHasCredentials,
  mergeCompatibility,
  PLATFORM_HINTS,
  PLATFORM_LABELS,
  type RouteFallbackState,
  type WorldRouteDeps,
} from "./shared.js";

const botKey = (platform: WorldPlatform, botId: string) => `${platform}:${botId}`;

/** Computes pending first-message owner claims when no live controller is mounted. */
export function computeFallbackPendingOwnerClaims(worldState: WorldState): WorldPendingOwnerClaim[] {
  const accounts = worldState.listAccounts();
  const discoveredByScope = new Map(
    worldState.listDiscoveredScopes().map((d) => [d.scopeKey, d]),
  );
  const out: WorldPendingOwnerClaim[] = [];
  const seen = new Set<string>();

  for (const acc of accounts) {
    if (normalizeWorldControllers(acc.config.controllers).length > 0) continue;
    const speakers = worldState.listRecentSpeakers({ platform: acc.platform, botId: acc.botId });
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
        ...(discovered?.firstMessagePreview ? { firstMessagePreview: discovered.firstMessagePreview } : {}),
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

/** Enriches each binding with computed pass-through flag and consumer compatibility status. */
function enrichBindingsWithCompatibility(
  rawBindings: readonly WorldBindingRecord[],
  accountByBot: ReadonlyMap<string, WorldAccountRecord>,
  deps: WorldRouteDeps,
): WorldBindingRecord[] {
  return rawBindings.map((b) => {
    const acc = accountByBot.get(botKey(b.platform, b.botId));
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
}

function buildAccountOverviewEntry(acc: WorldAccountRecord, deps: WorldRouteDeps): WorldBotInfo {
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

  return {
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
  };
}

function mergeLegacyBotsIntoMap(
  deps: WorldRouteDeps,
  botMap: Map<string, WorldBotInfo>,
  legacyCredBots: Set<string>,
): void {
  for (const legacy of deps.messagingRepo?.listAll() ?? []) {
    if (!isWorldPlatform(legacy.channel)) continue;
    const key = botKey(legacy.channel, legacy.accountId);
    if (legacyRowHasCredentials(legacy.channel, legacy.config)) legacyCredBots.add(key);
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
}

function ensureFallbackBotEntry(
  botMap: Map<string, WorldBotInfo>,
  platform: WorldPlatform,
  botId: string,
  state: WorldBotInfo["state"],
  statusLabel: string,
): void {
  const key = botKey(platform, botId);
  if (botMap.has(key)) return;
  botMap.set(key, {
    botId,
    platform,
    platformLabel: PLATFORM_LABELS[platform],
    label: `${PLATFORM_LABELS[platform]} (${botId})`,
    state,
    statusLabel,
    hint: PLATFORM_HINTS[platform],
    autoSession: false,
    scopeCount: 0,
  });
}

/** Merges active binding records into the overview scope map and aggregates their capabilities. */
function mergeBoundScopes(
  bindings: readonly WorldBindingRecord[],
  policies: ReadonlyMap<string, { retain: boolean }>,
  deps: WorldRouteDeps,
  botMap: Map<string, WorldBotInfo>,
  scopeMap: Map<string, WorldScopeNode>,
): void {
  for (const b of bindings) {
    ensureFallbackBotEntry(
      botMap,
      b.platform,
      b.botId,
      b.enabled ? "connected" : "configured",
      b.enabled ? "已就绪" : "已暂停",
    );
    const policy = policies.get(b.scopeKey);
    const localHistoryEnabled = policy ? policy.retain : b.retainHistory;
    const localHistoryCount = deps.messagingHistory.countScope(b.scopeKey);

    let node = scopeMap.get(b.scopeKey);
    if (!node) {
      const proactiveSend =
        b.back === "send" || (b.platform !== "qq" && b.platform !== "wechat" && b.back !== "off");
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
          mentionOnly: b.on === "mention" && !b.observe,
          observeAll: b.on === "all" || b.observe,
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
      if (b.compatibility) node.compatibility = mergeCompatibility(node.compatibility, b.compatibility);
    }

    if (!node.boundSessionIds.includes(b.sessionId)) node.boundSessionIds.push(b.sessionId);
    if (!node.bindingNames.includes(b.name)) node.bindingNames.push(b.name);
  }
}

/** Merges newly discovered (unbound) scopes into the overview scope map for one-click binding. */
function mergeDiscoveredScopes(
  discoveredScopes: readonly WorldDiscoveredScope[],
  policies: ReadonlyMap<string, { retain: boolean }>,
  deps: WorldRouteDeps,
  botMap: Map<string, WorldBotInfo>,
  scopeMap: Map<string, WorldScopeNode>,
): void {
  for (const d of discoveredScopes) {
    ensureFallbackBotEntry(botMap, d.platform, d.botId, "connected", "已就绪");
    const policy = policies.get(d.scopeKey);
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
        localHistoryCount: deps.messagingHistory.countScope(d.scopeKey),
      },
      boundSessionIds: [],
      bindingNames: [],
      discovered: true,
      lastSeenAt: d.lastSeenAt,
      ...(d.firstMessagePreview ? { firstMessagePreview: d.firstMessagePreview } : {}),
      whitelistHint: d.whitelistHint,
    });
  }
}

const OVERVIEW_GH_SUB_SEGS = new Set(["issue", "pr", "discussion", "thread", "topic"]);

/** Derives display metadata (platform, botId, chatKind, labels) from a policy-only scopeKey. */
function parsePolicyScopeMeta(scopeKey: string): {
  platform: WorldPlatform;
  botId: string;
  chatKind: WorldChatKind;
  chatLabel: string;
  topicLabel?: string;
} {
  const parts = scopeKey.split("/");
  const platform: WorldPlatform = isWorldPlatform(parts[0]) ? parts[0] : "qq";
  const botId = parts[1] || "default";
  const isGithubRepo =
    platform === "github" && (parts[2] === "repo" || parts[2] === "group") && Boolean(parts[3]) && Boolean(parts[4]);
  const chatKind: WorldChatKind = parts[2] === "private" || parts[2] === "dm" ? "private" : "group";
  if (isGithubRepo) {
    const subSeg = parts[5];
    const numSeg = parts[6];
    const topicLabel =
      subSeg && OVERVIEW_GH_SUB_SEGS.has(subSeg) && numSeg
        ? subSeg === "discussion" ? `Discussion #${numSeg}` : `#${numSeg}`
        : undefined;
    return { platform, botId, chatKind, chatLabel: `${parts[3]}/${parts[4]}`, topicLabel };
  }
  const chatLabel = parts[3] || (chatKind === "private" ? "私聊" : "群聊");
  const topicLabel = (parts[4] === "topic" || parts[4] === "thread") && parts[5] ? parts[5] : undefined;
  return { platform, botId, chatKind, chatLabel, topicLabel };
}

/** Ensures scopes with saved local-history policies still appear even without an active binding. */
function mergePolicyOnlyScopes(
  policies: ReadonlyMap<string, { retain: boolean }>,
  deps: WorldRouteDeps,
  botMap: Map<string, WorldBotInfo>,
  scopeMap: Map<string, WorldScopeNode>,
): void {
  for (const [scopeKey, policy] of policies.entries()) {
    if (scopeMap.has(scopeKey)) continue;
    const { platform, botId, chatKind, chatLabel, topicLabel } = parsePolicyScopeMeta(scopeKey);
    const count = deps.messagingHistory.countScope(scopeKey);
    ensureFallbackBotEntry(botMap, platform, botId, "configured", "已配置");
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
}

/** Overlays live receiver status, credential presence, and recent diagnostics onto bot entries. */
function applyBotLiveDiagnosticsAndTransport(
  deps: WorldRouteDeps,
  fallbackState: RouteFallbackState,
  botMap: Map<string, WorldBotInfo>,
  legacyCredBots: ReadonlySet<string>,
  runtime: WorldRuntimeStatus | undefined,
  diagnosticsByBot: Record<string, WorldDiagnosticResult>,
): void {
  if (runtime?.online) {
    for (const r of runtime.activeReceivers) {
      const bot = botMap.get(botKey(r.platform, r.botId));
      if (bot && r.connection === "ready") {
        bot.state = "connected";
        bot.statusLabel = "已就绪";
      }
    }
  }

  for (const [key, bot] of botMap.entries()) {
    bot.hasCredentials = Boolean(
      deps.controller?.hasBotCredentials(bot.platform, bot.botId) ||
        fallbackState.credentialPresence.get(key) ||
        legacyCredBots.has(key),
    );
    const diag = diagnosticsByBot[key];
    if (diag) bot.lastDiagnostic = diag;
    if (!deps.controller) continue;

    const ts = deps.controller.getTransportStatus(bot.platform, bot.botId);
    bot.transportMode = ts.mode;
    bot.transportState = ts.state;
    bot.transportLabel = ts.stateLabel;
    bot.reconnectAttempts = ts.reconnectAttempts;
    if (ts.identityLabel) bot.identityLabel = ts.identityLabel;
    if (ts.lastError) bot.lastTransportError = ts.lastError;
    if (ts.mode !== "live") continue;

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

function enrichScopesWithCapabilities(
  scopes: WorldScopeNode[],
  bindings: readonly WorldBindingRecord[],
  cursorsByScope: ReadonlyMap<string, WorldCursorRecord[]>,
  deps: WorldRouteDeps,
): void {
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
    if (livePerms) scope.platformPermissions = livePerms;
    const matrixInput = {
      platform: scope.platform,
      chatKind: scope.chatKind,
      ...(scope.topicLabel ? { topicLabel: scope.topicLabel } : {}),
      capabilities: scope.capabilities,
      ...(primaryBinding ? { binding: primaryBinding } : {}),
      ...(livePerms ? { platformPermissions: livePerms } : {}),
    };
    scope.capabilityMatrix = deps.controller
      ? deps.controller.buildScopeCapabilityMatrix(matrixInput)
      : buildScopeCapabilityMatrix(matrixInput);
    scope.isolation = computeScopeIsolation(scope.scopeKey, bindings, scopes);
    scope.promptExamples = deps.controller
      ? deps.controller.getScopePromptExamples(scope.platform, scope.chatLabel)
      : getScopePromptExamples(scope.platform, scope.chatLabel);
    if (bindings.some((b) => b.scopeKey === scope.scopeKey && b.isPassThrough === true)) {
      scope.isPassThrough = true;
    }
    const scopeCursors = cursorsByScope.get(scope.scopeKey);
    if (scopeCursors && scopeCursors.length > 0) scope.cursors = scopeCursors;
  }
}

/** Builds the aggregated `/api/world/overview` response payload. */
export function buildOverview(
  deps: WorldRouteDeps,
  fallbackState: RouteFallbackState,
): WorldOverviewResponse {
  const accounts = deps.worldState.listAccounts();
  const accountByBot = new Map<string, WorldAccountRecord>();
  for (const acc of accounts) {
    const key = botKey(acc.platform, acc.botId);
    if (!accountByBot.has(key) || acc.enabled) accountByBot.set(key, acc);
  }

  const bindings = enrichBindingsWithCompatibility(deps.worldState.listBindings(), accountByBot, deps);
  const approvals = deps.worldState.listApprovals();
  const cursors = deps.worldState.listCursors();
  const cursorsByScope = new Map<string, WorldCursorRecord[]>();
  for (const cur of cursors) {
    const list = cursorsByScope.get(cur.scopeKey) ?? [];
    list.push(cur);
    cursorsByScope.set(cur.scopeKey, list);
  }
  const policies = new Map(deps.messagingHistory.listPolicies().map((p) => [p.scopeKey, p]));

  const botMap = new Map<string, WorldBotInfo>();
  const legacyCredBots = new Set<string>();
  for (const acc of accounts) {
    botMap.set(botKey(acc.platform, acc.botId), buildAccountOverviewEntry(acc, deps));
  }
  mergeLegacyBotsIntoMap(deps, botMap, legacyCredBots);

  const scopeMap = new Map<string, WorldScopeNode>();
  mergeBoundScopes(bindings, policies, deps, botMap, scopeMap);

  const discoveredScopes = deps.worldState
    .listDiscoveredScopes()
    .filter((d) => !scopeMap.has(d.scopeKey));
  mergeDiscoveredScopes(discoveredScopes, policies, deps, botMap, scopeMap);
  mergePolicyOnlyScopes(policies, deps, botMap, scopeMap);

  for (const scope of scopeMap.values()) {
    const bot = botMap.get(botKey(scope.platform, scope.botId));
    if (bot) bot.scopeCount += 1;
  }

  const runtime = deps.controller?.status();
  const diagnosticsByBot: Record<string, WorldDiagnosticResult> = Object.fromEntries(
    fallbackState.diagnostics.entries(),
  );
  if (deps.controller) Object.assign(diagnosticsByBot, deps.controller.getDiagnosticsByBot());
  applyBotLiveDiagnosticsAndTransport(
    deps,
    fallbackState,
    botMap,
    legacyCredBots,
    runtime,
    diagnosticsByBot,
  );

  const scopes = [...scopeMap.values()];
  enrichScopesWithCapabilities(scopes, bindings, cursorsByScope, deps);
  for (const b of bindings) {
    b.isolation =
      scopeMap.get(b.scopeKey)?.isolation ?? computeScopeIsolation(b.scopeKey, bindings, scopes);
  }

  return {
    bots: [...botMap.values()],
    scopes,
    bindings,
    accounts,
    approvals,
    ...(runtime ? { runtime } : {}),
    deliveries: deps.controller?.getDeliveries({ limit: 30 }) ?? [],
    setupGuides: deps.controller ? deps.controller.getSetupGuides() : getSetupGuides(),
    discoveredScopes,
    diagnosticsByBot,
    recentActivity: collapseReconnectActivities(
      deps.controller?.getRecentActivity({ limit: 100 }) ?? [],
    ).slice(0, 25),
    cursors,
    pendingOwners: deps.controller
      ? deps.controller.listPendingOwnerClaims()
      : computeFallbackPendingOwnerClaims(deps.worldState),
    filters: deps.controller ? deps.controller.listPersistedFilters() : deps.worldState.listHookFilters(),
    extensions:
      typeof deps.controller?.listExtensions === "function"
        ? deps.controller.listExtensions()
        : typeof deps.worldState.listExtensions === "function"
          ? deps.worldState.listExtensions()
          : [],
    commands:
      typeof deps.controller?.listRegisteredCommands === "function"
        ? deps.controller.listRegisteredCommands()
        : (() => {
            const reg = new WorldCommandRegistry();
            if (typeof deps.worldState.listExtensions === "function") {
              reg.syncFromExtensions(deps.worldState.listExtensions());
            }
            return reg.listCommands();
          })(),
    restrictedIsolation: probeRestrictedIsolationInfo(),
    workers: deps.controller ? deps.controller.listWorkerRuns() : deps.worldState.listWorkerRuns(),
    questions: deps.controller ? deps.controller.listQuestions() : deps.worldState.listQuestions(),
  };
}
