/**
 * World Bot Account CRUD, Trusted Controllers, Security & Granularity HTTP routes:
 * - `POST /accounts/test`, `POST /accounts`, `DELETE /accounts/:name`
 * - `GET/POST/DELETE /accounts/:name/controllers`
 * - `PATCH /accounts/:name/security`, `PATCH /accounts/:name/granularity`
 *
 * Strict DAG: imports ONLY `./shared.js`, `./fallbacks.js`, and lower layers.
 */
import type { Context, Hono } from "hono";
import { HttpError, type AppEnv } from "@prismshadow/penguin-server/plugin";
import { hasWebhookSecret, saveWebhookSecret } from "../../storage/index.js";
import { diagnoseBotSetupFallback } from "../../capabilities/index.js";
import {
  normalizeWorldControllers,
  normalizeWorldGroupJoinPolicy,
  normalizeWorldMemberToolPolicy,
  normalizeWorldOfflineCatchUpMode,
  normalizeWorldSessionGranularity,
  normalizeWorldTurnProgressMode,
  type WorldAccountTestRequest,
  type WorldDiagnosticResult,
  type WorldMemberToolPolicy,
  type WorldOfflineCatchUpMode,
  type WorldPlatform,
  type WorldSessionGranularity,
  type WorldTurnProgressMode,
} from "../../shared/vocabulary.js";
import {
  diagnoseAccountFallback,
  listAccountControllersAndSpeakers,
  patchAccountConfigFallback,
} from "./fallbacks.js";
import {
  badRequest,
  deriveBotIdFromCredentials,
  hasSecretCredential,
  isWorldBackMode,
  isWorldOfflineCatchUpMode,
  isWorldOnMode,
  isWorldPlatform,
  legacyRowHasCredentials,
  optionalBoolean,
  optionalString,
  parseCredentialsInput,
  parseReposList,
  persistLegacyCredentials,
  PLATFORM_LABELS,
  readJson,
  requireString,
  rethrowControllerError,
  safeDecodeParam,
  sanitizeSlug,
  type RouteFallbackState,
  type WorldRouteDeps,
} from "./shared.js";

const stripSecretConfigKeys = (src: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(src).filter(([k]) => !/secret|token|password|key|pem/i.test(k)));

function parseAccountPolicyFields(body: Record<string, unknown>) {
  const defaultOn = (body as { defaultOn?: unknown }).defaultOn;
  if (defaultOn !== undefined && !isWorldOnMode(defaultOn)) {
    throw badRequest("defaultOn 必须为 off、mention 或 all。");
  }
  const defaultBack = (body as { defaultBack?: unknown }).defaultBack;
  if (defaultBack !== undefined && !isWorldBackMode(defaultBack)) {
    throw badRequest("defaultBack 必须为 off、reply 或 send。");
  }
  const sessionGranularity = (body as { sessionGranularity?: unknown }).sessionGranularity;
  if (
    sessionGranularity !== undefined &&
    sessionGranularity !== "per_channel" &&
    sessionGranularity !== "per_account"
  ) {
    throw badRequest('sessionGranularity 必须为 "per_channel" 或 "per_account"。');
  }
  const groupJoinPolicy = (body as { groupJoinPolicy?: unknown }).groupJoinPolicy;
  if (
    groupJoinPolicy !== undefined &&
    groupJoinPolicy !== "discover_only" &&
    groupJoinPolicy !== "auto_session"
  ) {
    throw badRequest('groupJoinPolicy 必须为 "discover_only" 或 "auto_session"。');
  }
  const turnProgressMode = (body as { turnProgressMode?: unknown }).turnProgressMode;
  if (
    turnProgressMode !== undefined &&
    turnProgressMode !== "off" &&
    turnProgressMode !== "reaction" &&
    turnProgressMode !== "live_edit"
  ) {
    throw badRequest('turnProgressMode 必须为 "off"、"reaction" 或 "live_edit"。');
  }
  const offlineCatchUp = (body as { offlineCatchUp?: unknown }).offlineCatchUp;
  if (offlineCatchUp !== undefined && !isWorldOfflineCatchUpMode(offlineCatchUp)) {
    throw badRequest('offlineCatchUp 必须为 "skip_to_now"、"digest_batch" 或 "replay_recent"。');
  }
  return { defaultOn, defaultBack, sessionGranularity, groupJoinPolicy, turnProgressMode, offlineCatchUp };
}

function buildSafeAccountConfig(params: {
  existingConfig: Record<string, unknown> | undefined;
  incomingConfig: Record<string, unknown>;
  body: Record<string, unknown>;
  credentials: ReturnType<typeof parseCredentialsInput>;
  topAppId?: string;
  topApiBaseUrl?: string;
  topGatewayUrl?: string;
  policies: ReturnType<typeof parseAccountPolicyFields>;
}): Record<string, unknown> {
  const { existingConfig, incomingConfig, body, credentials, topAppId, topApiBaseUrl, topGatewayUrl, policies } = params;
  const safeConfig: Record<string, unknown> = {
    ...(existingConfig ? stripSecretConfigKeys(existingConfig) : {}),
    ...stripSecretConfigKeys(incomingConfig),
  };

  const topLiveTransport = optionalBoolean(body, "liveTransport");
  if (topLiveTransport !== undefined) safeConfig.liveTransport = topLiveTransport;
  if (topApiBaseUrl) safeConfig.apiBaseUrl = topApiBaseUrl;
  if (topGatewayUrl) safeConfig.gatewayUrl = topGatewayUrl;

  if (policies.sessionGranularity !== undefined) safeConfig.sessionGranularity = policies.sessionGranularity;
  else if (typeof safeConfig.sessionGranularity === "string") {
    safeConfig.sessionGranularity = normalizeWorldSessionGranularity(safeConfig.sessionGranularity);
  }
  if (policies.groupJoinPolicy !== undefined) safeConfig.groupJoinPolicy = policies.groupJoinPolicy;
  else if (typeof safeConfig.groupJoinPolicy === "string") {
    safeConfig.groupJoinPolicy = normalizeWorldGroupJoinPolicy(safeConfig.groupJoinPolicy);
  }
  if (policies.turnProgressMode !== undefined) safeConfig.turnProgressMode = policies.turnProgressMode;
  else if (typeof safeConfig.turnProgressMode === "string") {
    safeConfig.turnProgressMode = normalizeWorldTurnProgressMode(safeConfig.turnProgressMode);
  }
  if (policies.offlineCatchUp !== undefined) safeConfig.offlineCatchUp = policies.offlineCatchUp;
  else if (typeof safeConfig.offlineCatchUp === "string") {
    const normalizedCatchUp = normalizeWorldOfflineCatchUpMode(safeConfig.offlineCatchUp);
    if (normalizedCatchUp) safeConfig.offlineCatchUp = normalizedCatchUp;
    else delete safeConfig.offlineCatchUp;
  }

  const effectiveAppId = credentials?.appId ?? topAppId;
  if (effectiveAppId) safeConfig.appId = effectiveAppId;
  const effectiveInstallationId =
    credentials?.installationId ?? optionalString(body, "installationId", { maxLen: 100 })?.trim();
  if (effectiveInstallationId) safeConfig.installationId = effectiveInstallationId;
  const effectiveRepos =
    credentials?.repos ?? parseReposList((body as { repos?: unknown }).repos) ?? parseReposList(incomingConfig.repos);
  if (effectiveRepos) safeConfig.repos = effectiveRepos;

  return safeConfig;
}

function parseAccountUpsertBody(body: Record<string, unknown>, deps: WorldRouteDeps) {
  const rawPlatform = (body as { platform?: unknown }).platform;
  if (!isWorldPlatform(rawPlatform)) {
    throw badRequest("platform 必须为 qq、feishu、telegram、discord、wechat 或 github 之一。");
  }
  const credentials = parseCredentialsInput((body as { credentials?: unknown }).credentials);
  const rawConfig = (body as { config?: unknown }).config;
  const config =
    rawConfig !== null && typeof rawConfig === "object" && !Array.isArray(rawConfig)
      ? (rawConfig as Record<string, unknown>)
      : {};
  const cfgAppId =
    typeof config.appId === "string" && config.appId.trim() !== "" ? config.appId.trim() : undefined;
  const topAppId = optionalString(body, "appId", { maxLen: 200 })?.trim();
  const botId =
    optionalString(body, "botId", { maxLen: 200 })?.trim() ||
    deriveBotIdFromCredentials(rawPlatform, credentials) ||
    (rawPlatform === "github" ? (topAppId ?? cfgAppId) : undefined) ||
    "";
  if (!botId) {
    throw badRequest("缺少 botId（对于 Discord/Telegram/GitHub，也可通过 Token 或 App ID 自动识别）。");
  }

  const agentId = requireString(body, "agentId", { minLen: 1, maxLen: 200 }).trim();
  const botLabel =
    optionalString(body, "botLabel", { maxLen: 120 })?.trim() ||
    `${PLATFORM_LABELS[rawPlatform]} 机器人 (${botId})`;
  const rawName = optionalString(body, "name", { maxLen: 120 })?.trim();
  const name = rawName ? sanitizeSlug(rawName) : sanitizeSlug(`${rawPlatform}-${botId}`);
  const policies = parseAccountPolicyFields(body);
  const topApiBaseUrl = optionalString(body, "apiBaseUrl", { maxLen: 500 })?.trim();
  const topGatewayUrl = optionalString(body, "gatewayUrl", { maxLen: 500 })?.trim();
  const existingAccount = deps.worldState
    .listAccounts()
    .find((a) => a.name === name || (a.platform === rawPlatform && a.botId === botId));
  const safeConfig = buildSafeAccountConfig({
    existingConfig: existingAccount?.config,
    incomingConfig: config,
    body,
    credentials,
    topAppId,
    topApiBaseUrl,
    topGatewayUrl,
    policies,
  });

  return {
    platform: rawPlatform as WorldPlatform,
    botId,
    agentId,
    botLabel,
    name,
    credentials,
    safeConfig,
    autoSession: optionalBoolean(body, "autoSession") ?? true,
    defaultOn: policies.defaultOn ?? ("mention" as const),
    defaultBack: policies.defaultBack ?? ("reply" as const),
    retainHistory: optionalBoolean(body, "retainHistory") ?? false,
    enabled: optionalBoolean(body, "enabled") ?? true,
    sessionId: optionalString(body, "sessionId", { maxLen: 200 })?.trim(),
    runDiagnostic: optionalBoolean(body, "runDiagnostic") ?? false,
    liveProbe: optionalBoolean(body, "liveProbe"),
    topApiBaseUrl,
    topGatewayUrl,
    topWebhookSecret: optionalString(body, "webhookSecret", { maxLen: 500 })?.trim(),
  };
}

async function handleUpsertAccount(
  c: Context<AppEnv>,
  deps: WorldRouteDeps,
  fallbackState: RouteFallbackState,
) {
  const body = await readJson(c);
  const parsed = parseAccountUpsertBody(body, deps);
  const key = `${parsed.platform}:${parsed.botId}`;

  if (hasSecretCredential(parsed.credentials) && parsed.credentials) {
    fallbackState.credentialPresence.set(key, true);
    deps.controller?.saveBotCredentials(parsed.platform, parsed.botId, parsed.credentials);
    persistLegacyCredentials(deps, parsed.platform, parsed.botId, parsed.sessionId, parsed.credentials);
  }
  const effectiveWebhookSecret = parsed.credentials?.webhookSecret?.trim() || parsed.topWebhookSecret;
  if (effectiveWebhookSecret) {
    saveWebhookSecret(deps.worldState, {
      platform: parsed.platform,
      botId: parsed.botId,
      accountName: parsed.name,
      webhookSecret: effectiveWebhookSecret,
      credentialStorePath: deps.credentialStorePath,
    });
  }

  const account = deps.worldState.upsertAccount({
    name: parsed.name,
    platform: parsed.platform,
    botId: parsed.botId,
    botLabel: parsed.botLabel,
    agentId: parsed.agentId,
    autoSession: parsed.autoSession,
    defaultOn: parsed.defaultOn,
    defaultBack: parsed.defaultBack,
    retainHistory: parsed.retainHistory,
    enabled: parsed.enabled,
    config: parsed.safeConfig,
  });
  if (deps.controller) await deps.controller.syncAsync();

  const legacyHasCreds = (deps.messagingRepo?.listAll() ?? []).some(
    (row) =>
      row.channel === parsed.platform &&
      row.accountId === parsed.botId &&
      legacyRowHasCredentials(row.channel, row.config),
  );
  const hasCredentials = Boolean(
    deps.controller?.hasBotCredentials(parsed.platform, parsed.botId) ||
      fallbackState.credentialPresence.get(key) ||
      legacyHasCreds,
  );

  const effectiveApiBaseUrl =
    parsed.topApiBaseUrl ||
    (typeof parsed.safeConfig.apiBaseUrl === "string" ? parsed.safeConfig.apiBaseUrl : undefined);
  const effectiveGatewayUrl =
    parsed.topGatewayUrl ||
    (typeof parsed.safeConfig.gatewayUrl === "string" ? parsed.safeConfig.gatewayUrl : undefined);

  let diagnostic: WorldDiagnosticResult | undefined;
  if (parsed.credentials || parsed.runDiagnostic) {
    const testReq: WorldAccountTestRequest = {
      platform: parsed.platform,
      botId: parsed.botId,
      botLabel: parsed.botLabel,
      agentId: parsed.agentId,
      ...(parsed.credentials ? { credentials: parsed.credentials } : {}),
      ...(parsed.liveProbe !== undefined ? { liveProbe: parsed.liveProbe } : {}),
      ...(effectiveApiBaseUrl ? { apiBaseUrl: effectiveApiBaseUrl } : {}),
      ...(effectiveGatewayUrl ? { gatewayUrl: effectiveGatewayUrl } : {}),
    };
    if (deps.controller) {
      diagnostic = await deps.controller.testAccountConnectionLive(testReq);
    } else {
      diagnostic = diagnoseBotSetupFallback(testReq, { hasCredentials, receiverReady: parsed.enabled });
      fallbackState.diagnostics.set(key, diagnostic);
    }
  }
  return c.json({ account, hasCredentials, ...(diagnostic ? { diagnostic } : {}) }, 201);
}

function registerAccountCrudEndpoints(
  app: Hono<AppEnv>,
  deps: WorldRouteDeps,
  fallbackState: RouteFallbackState,
): void {
  app.post("/accounts/test", async (c) => {
    const body = await readJson(c);
    const rawPlatform = (body as { platform?: unknown }).platform;
    if (!isWorldPlatform(rawPlatform)) {
      throw badRequest("platform 必须为 qq、feishu、telegram、discord、wechat 或 github 之一。");
    }
    const credentials = parseCredentialsInput((body as { credentials?: unknown }).credentials);
    const rawBotId = optionalString(body, "botId", { maxLen: 200 })?.trim() ?? "";
    const topAppId = optionalString(body, "appId", { maxLen: 200 })?.trim();
    const derivedBotId =
      rawBotId ||
      deriveBotIdFromCredentials(rawPlatform, credentials) ||
      (rawPlatform === "github" ? topAppId : undefined) ||
      "";
    const botId =
      derivedBotId ||
      (rawPlatform === "discord" && Boolean(credentials?.botToken || credentials?.token)
        ? "discord-pending"
        : "");
    if (!botId) {
      throw badRequest("缺少 botId（或可自动识别身份的机器人 Token / GitHub App ID）。");
    }
    const botLabel = optionalString(body, "botLabel", { maxLen: 120 })?.trim();
    const agentId = optionalString(body, "agentId", { maxLen: 200 })?.trim();
    const liveProbe = optionalBoolean(body, "liveProbe");
    const apiBaseUrl = optionalString(body, "apiBaseUrl", { maxLen: 500 })?.trim();
    const gatewayUrl = optionalString(body, "gatewayUrl", { maxLen: 500 })?.trim();

    const testReq: WorldAccountTestRequest = {
      platform: rawPlatform,
      botId,
      ...(botLabel ? { botLabel } : {}),
      ...(agentId ? { agentId } : {}),
      ...(credentials ? { credentials } : {}),
      ...(liveProbe !== undefined ? { liveProbe } : {}),
      ...(apiBaseUrl ? { apiBaseUrl } : {}),
      ...(gatewayUrl ? { gatewayUrl } : {}),
    };
    const legacyHasCreds = (deps.messagingRepo?.listAll() ?? []).some(
      (row) =>
        row.channel === rawPlatform &&
        row.accountId === botId &&
        legacyRowHasCredentials(row.channel, row.config),
    );
    if (deps.controller) {
      if (legacyHasCreds && !deps.controller.hasBotCredentials(rawPlatform, botId)) {
        deps.controller.markBotCredentialsSaved(rawPlatform, botId, true);
      }
      return c.json(await deps.controller.testAccountConnectionLive(testReq), 200);
    }
    return c.json(diagnoseAccountFallback(deps, fallbackState, testReq, legacyHasCreds), 200);
  });

  app.post("/accounts", (c) => handleUpsertAccount(c, deps, fallbackState));

  app.delete("/accounts/:name", async (c) => {
    const name = safeDecodeParam(c.req.param("name")).trim();
    const removed = deps.worldState.deleteAccount(name);
    if (!removed) {
      throw new HttpError(404, "world_account_not_found", "未找到对应的机器人整号绑定规则。");
    }
    if (deps.controller) await deps.controller.syncAsync();
    return c.json({ ok: true, name });
  });
}

function registerAccountControllerEndpoints(app: Hono<AppEnv>, deps: WorldRouteDeps): void {
  app.get("/accounts/:name/controllers", (c) => {
    const name = safeDecodeParam(c.req.param("name")).trim();
    const account = deps.worldState.findAccount(name);
    if (!account) {
      throw new HttpError(404, "world_account_not_found", `未找到机器人账号「${name}」。`);
    }
    const { controllers, recentSpeakers } = listAccountControllersAndSpeakers(deps, account);
    return c.json({
      accountName: account.name,
      platform: account.platform,
      botId: account.botId,
      controllers,
      recentSpeakers,
    });
  });

  app.post("/accounts/:name/controllers", async (c) => {
    const name = safeDecodeParam(c.req.param("name")).trim();
    const body = await readJson(c);
    const senderId = requireString(body, "senderId", { minLen: 1, maxLen: 200 }).trim();
    const label = optionalString(body, "label", { maxLen: 120 })?.trim();
    const sourceScopeKey = optionalString(body, "sourceScopeKey", { maxLen: 240 })?.trim();
    const sourceChatLabel = optionalString(body, "sourceChatLabel", { maxLen: 120 })?.trim();

    if (deps.controller) {
      try {
        const res = deps.controller.grantAccountController(name, {
          senderId,
          ...(label ? { label } : {}),
          ...(sourceScopeKey ? { sourceScopeKey } : {}),
          ...(sourceChatLabel ? { sourceChatLabel } : {}),
        });
        return c.json(
          {
            ok: true,
            accountName: res.account.name,
            controllers: res.controllers,
            recentSpeakers: deps.controller.listBotRecentSpeakers(res.account.platform, res.account.botId),
          },
          201,
        );
      } catch (err) {
        rethrowControllerError(err);
      }
    }

    let nextControllers: ReturnType<typeof normalizeWorldControllers> = [];
    const updated = patchAccountConfigFallback(deps.worldState, name, (account) => {
      const existing = normalizeWorldControllers(account.config.controllers);
      nextControllers = [
        ...existing.filter((item) => item.senderId !== senderId),
        {
          senderId,
          ...(label ? { label } : {}),
          ...(sourceScopeKey ? { sourceScopeKey } : {}),
          ...(sourceChatLabel ? { sourceChatLabel } : {}),
          grantedAt: new Date().toISOString(),
        },
      ];
      return { ...account.config, controllers: nextControllers };
    });
    const { recentSpeakers } = listAccountControllersAndSpeakers(deps, updated);
    return c.json({ ok: true, accountName: updated.name, controllers: nextControllers, recentSpeakers }, 201);
  });

  app.delete("/accounts/:name/controllers/:senderId", (c) => {
    const name = safeDecodeParam(c.req.param("name")).trim();
    const senderId = safeDecodeParam(c.req.param("senderId")).trim();
    if (!senderId) throw badRequest("senderId 不能为空。");

    if (deps.controller) {
      try {
        const res = deps.controller.revokeAccountController(name, senderId);
        return c.json({
          ok: true,
          removed: res.removed,
          accountName: res.account.name,
          controllers: res.controllers,
          recentSpeakers: deps.controller.listBotRecentSpeakers(res.account.platform, res.account.botId),
        });
      } catch (err) {
        rethrowControllerError(err);
      }
    }

    let removed = false;
    let nextControllers: ReturnType<typeof normalizeWorldControllers> = [];
    const updated = patchAccountConfigFallback(deps.worldState, name, (account) => {
      const existing = normalizeWorldControllers(account.config.controllers);
      nextControllers = existing.filter((item) => item.senderId !== senderId);
      removed = nextControllers.length !== existing.length;
      return { ...account.config, controllers: nextControllers };
    });
    const { recentSpeakers } = listAccountControllersAndSpeakers(deps, updated);
    return c.json({ ok: true, removed, accountName: updated.name, controllers: nextControllers, recentSpeakers });
  });
}

async function handlePatchAccountSecurity(c: Context<AppEnv>, deps: WorldRouteDeps) {
  const name = safeDecodeParam(c.req.param("name") ?? "").trim();
  const body = await readJson(c);
  const rawPolicy = (body as { memberToolPolicy?: unknown }).memberToolPolicy;
  const rawProgressMode = (body as { turnProgressMode?: unknown }).turnProgressMode;
  const rawOfflineCatchUp = (body as { offlineCatchUp?: unknown }).offlineCatchUp;
  const parsedCreds = parseCredentialsInput((body as { credentials?: unknown }).credentials);
  const rawWebhookSecret =
    optionalString(body, "webhookSecret", { maxLen: 500 })?.trim() ||
    parsedCreds?.webhookSecret?.trim();

  if (
    rawPolicy === undefined &&
    rawProgressMode === undefined &&
    rawOfflineCatchUp === undefined &&
    !rawWebhookSecret
  ) {
    throw badRequest("请至少提供 memberToolPolicy、turnProgressMode、offlineCatchUp 或 webhookSecret 之一。");
  }

  let policy: WorldMemberToolPolicy | undefined;
  if (rawPolicy !== undefined) {
    if (
      rawPolicy !== "chat_only" &&
      rawPolicy !== "web_readonly" &&
      rawPolicy !== "workspace_readonly" &&
      rawPolicy !== "inherit"
    ) {
      throw badRequest(
        'memberToolPolicy 必须为 "chat_only"、"web_readonly"、"workspace_readonly" 或 "inherit"。',
      );
    }
    policy = rawPolicy;
  }
  let turnProgressMode: WorldTurnProgressMode | undefined;
  if (rawProgressMode !== undefined) {
    if (rawProgressMode !== "off" && rawProgressMode !== "reaction" && rawProgressMode !== "live_edit") {
      throw badRequest('turnProgressMode 必须为 "off"、"reaction" 或 "live_edit"。');
    }
    turnProgressMode = rawProgressMode;
  }
  let offlineCatchUp: WorldOfflineCatchUpMode | undefined;
  if (rawOfflineCatchUp !== undefined) {
    if (!isWorldOfflineCatchUpMode(rawOfflineCatchUp)) {
      throw badRequest('offlineCatchUp 必须为 "skip_to_now"、"digest_batch" 或 "replay_recent"。');
    }
    offlineCatchUp = rawOfflineCatchUp;
  }

  const existingAccount = deps.worldState.findAccount(name);
  if (!existingAccount) {
    throw new HttpError(404, "world_account_not_found", `未找到机器人账号「${name}」。`);
  }

  if (rawWebhookSecret) {
    saveWebhookSecret(deps.worldState, {
      platform: existingAccount.platform,
      botId: existingAccount.botId,
      accountName: existingAccount.name,
      webhookSecret: rawWebhookSecret,
      credentialStorePath: deps.credentialStorePath,
    });
  }
  const webhookConfigured = hasWebhookSecret(deps.worldState, {
    platform: existingAccount.platform,
    botId: existingAccount.botId,
    accountName: existingAccount.name,
    credentialStorePath: deps.credentialStorePath,
  });

  let effectivePolicy = normalizeWorldMemberToolPolicy(existingAccount.config.memberToolPolicy);
  let effectiveProgress = normalizeWorldTurnProgressMode(
    existingAccount.turnProgressMode ?? existingAccount.config.turnProgressMode,
  );
  let effectiveCatchUp =
    existingAccount.offlineCatchUp ?? normalizeWorldOfflineCatchUpMode(existingAccount.config.offlineCatchUp);

  if (deps.controller) {
    try {
      if (policy !== undefined || turnProgressMode !== undefined) {
        const res = deps.controller.setAccountSecuritySettings(name, {
          ...(policy !== undefined ? { memberToolPolicy: policy } : {}),
          ...(turnProgressMode !== undefined ? { turnProgressMode } : {}),
        });
        effectivePolicy = res.memberToolPolicy;
        effectiveProgress = res.turnProgressMode;
      }
      if (offlineCatchUp !== undefined) {
        const res = deps.controller.setAccountOfflineCatchUp(name, offlineCatchUp);
        effectiveCatchUp = res.offlineCatchUp;
      }
    } catch (err) {
      rethrowControllerError(err);
    }
  } else if (policy !== undefined || turnProgressMode !== undefined || offlineCatchUp !== undefined) {
    effectivePolicy = policy ?? effectivePolicy;
    effectiveProgress = turnProgressMode ?? effectiveProgress;
    effectiveCatchUp = offlineCatchUp ?? effectiveCatchUp;
    patchAccountConfigFallback(deps.worldState, name, (account) => ({
      ...account.config,
      memberToolPolicy: effectivePolicy,
      turnProgressMode: effectiveProgress,
      ...(effectiveCatchUp ? { offlineCatchUp: effectiveCatchUp } : {}),
    }));
  }

  return c.json({
    ok: true,
    accountName: existingAccount.name,
    memberToolPolicy: effectivePolicy,
    turnProgressMode: effectiveProgress,
    ...(effectiveCatchUp ? { offlineCatchUp: effectiveCatchUp } : {}),
    ...(webhookConfigured ? { hasWebhookSecret: true } : {}),
  });
}

async function handlePatchAccountGranularity(c: Context<AppEnv>, deps: WorldRouteDeps) {
  const name = safeDecodeParam(c.req.param("name") ?? "").trim();
  const body = await readJson(c);
  const rawGranularity = (body as { sessionGranularity?: unknown }).sessionGranularity;
  if (rawGranularity !== "per_channel" && rawGranularity !== "per_account") {
    throw badRequest('sessionGranularity 必须为 "per_channel" 或 "per_account"。');
  }
  const granularity: WorldSessionGranularity = rawGranularity;

  if (deps.controller) {
    try {
      const res = deps.controller.setAccountSessionGranularity(name, granularity);
      return c.json({
        ok: true,
        accountName: res.account.name,
        sessionGranularity: res.sessionGranularity,
        ...(res.accountSessionId ? { accountSessionId: res.accountSessionId } : {}),
      });
    } catch (err) {
      rethrowControllerError(err);
    }
  }

  const updated = patchAccountConfigFallback(deps.worldState, name, (account) => ({
    ...account.config,
    sessionGranularity: granularity,
  }));
  return c.json({
    ok: true,
    accountName: updated.name,
    sessionGranularity: updated.sessionGranularity ?? granularity,
    ...(updated.accountSessionId ? { accountSessionId: updated.accountSessionId } : {}),
  });
}

async function handlePatchAccountOfflineCatchUp(c: Context<AppEnv>, deps: WorldRouteDeps) {
  const name = safeDecodeParam(c.req.param("name") ?? "").trim();
  const body = await readJson(c);
  const rawMode = (body as { offlineCatchUp?: unknown }).offlineCatchUp;
  if (!isWorldOfflineCatchUpMode(rawMode)) {
    throw badRequest('offlineCatchUp 必须为 "skip_to_now"、"digest_batch" 或 "replay_recent"。');
  }
  if (deps.controller) {
    try {
      const res = deps.controller.setAccountOfflineCatchUp(name, rawMode);
      return c.json({
        ok: true,
        accountName: res.account.name,
        offlineCatchUp: res.offlineCatchUp,
      });
    } catch (err) {
      rethrowControllerError(err);
    }
  }
  const updated = patchAccountConfigFallback(deps.worldState, name, (account) => ({
    ...account.config,
    offlineCatchUp: rawMode,
  }));
  return c.json({
    ok: true,
    accountName: updated.name,
    offlineCatchUp: updated.offlineCatchUp ?? rawMode,
  });
}

function registerAccountPolicyEndpoints(app: Hono<AppEnv>, deps: WorldRouteDeps): void {
  app.patch("/accounts/:name/security", (c) => handlePatchAccountSecurity(c, deps));
  app.patch("/accounts/:name/granularity", (c) => handlePatchAccountGranularity(c, deps));
  app.patch("/accounts/:name/offline-catchup", (c) => handlePatchAccountOfflineCatchUp(c, deps));
}

/** Registers all `/accounts/*` endpoints on the World Hono sub-app. */
export function registerAccountEndpoints(
  app: Hono<AppEnv>,
  deps: WorldRouteDeps,
  fallbackState: RouteFallbackState,
): void {
  registerAccountCrudEndpoints(app, deps, fallbackState);
  registerAccountControllerEndpoints(app, deps);
  registerAccountPolicyEndpoints(app, deps);
}
