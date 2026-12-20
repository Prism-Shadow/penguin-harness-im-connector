/**
 * World Auth Onboarding, One-Time Local Secure Submit Links, Owner Claims & Guide HTTP routes:
 * - `GET /auth/status`, `POST /auth/start`
 * - `POST /auth/onetime`, `GET /auth/onetime/:code`, `POST /auth/onetime/:code`
 * - `GET /auth/pending-owners`, `POST /auth/claim-owner`
 * - `GET /guide`
 *
 * Strict DAG: imports ONLY `./shared.js`, `./fallbacks.js`, and lower layers.
 */
import type { Context, Hono } from "hono";
import type { AppEnv } from "@prismshadow/penguin-server/plugin";
import { saveWebhookSecret } from "../../storage/index.js";
import { diagnoseBotSetupFallback } from "../../capabilities/index.js";
import {
  buildWorldAuthChallenge,
  getWorldAuthChallengeKind,
  getWorldGuideRecipes,
} from "../../engine/index.js";
import type { WorldAccountTestRequest, WorldPlatform } from "../../shared/vocabulary.js";
import {
  buildFallbackAuthAccounts,
  computeFallbackPendingOwnerClaims,
  consumeFallbackOneTimeToken,
  createFallbackOneTimeToken,
  fallbackClaimFirstOwner,
  peekFallbackOneTimeToken,
} from "./fallbacks.js";
import {
  AUTH_PLATFORMS_ORDER,
  badRequest,
  deriveBotIdFromCredentials,
  hasSecretCredential,
  isWorldPlatform,
  optionalBoolean,
  optionalString,
  parseCredentialsInput,
  PLATFORM_LABELS,
  readJson,
  renderOneTimeAuthFormHtml,
  renderOneTimeAuthGoneHtml,
  renderOneTimeAuthResultHtml,
  requireString,
  rethrowControllerError,
  safeDecodeParam,
  sanitizeSlug,
  type RouteFallbackState,
  type WorldRouteDeps,
} from "./shared.js";

function resolveRequestOrigin(url: string, explicitServerUrl?: string): string {
  if (explicitServerUrl) return explicitServerUrl.replace(/\/+$/, "");
  try {
    return new URL(url).origin.replace(/\/+$/, "");
  } catch {
    return "http://127.0.0.1:4096";
  }
}

async function parseOneTimeSubmitBody(c: Context<AppEnv>): Promise<Record<string, unknown>> {
  const contentType = (c.req.header("content-type") ?? "").toLowerCase();
  const rawText = await c.req.text();
  if (rawText.trim() === "") return {};

  const parseForm = () => {
    const parsed: Record<string, unknown> = {};
    for (const [k, v] of new URLSearchParams(rawText).entries()) {
      if (v !== "") parsed[k] = v;
    }
    return parsed;
  };
  if (contentType.includes("application/x-www-form-urlencoded")) return parseForm();

  try {
    const parsed: unknown = JSON.parse(rawText);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fall back to form-encoded parsing when JSON parsing fails.
  }
  return parseForm();
}

async function persistOneTimeSubmittedAccount(
  deps: WorldRouteDeps,
  fallbackState: RouteFallbackState,
  platform: WorldPlatform,
  botId: string,
  credentials: NonNullable<WorldAccountTestRequest["credentials"]>,
  body: Record<string, unknown>,
) {
  const existingAccount = deps.worldState
    .listAccounts()
    .find((a) => a.platform === platform && a.botId === botId);
  const name = existingAccount?.name ?? sanitizeSlug(`${platform}-${botId}`);
  const agentId =
    (typeof body.agentId === "string" && body.agentId.trim()) || existingAccount?.agentId || "default";
  const botLabel =
    (typeof body.botLabel === "string" && body.botLabel.trim()) ||
    existingAccount?.botLabel ||
    `${PLATFORM_LABELS[platform]} 机器人 (${botId})`;
  const apiBaseUrl =
    typeof body.apiBaseUrl === "string" && body.apiBaseUrl.trim() ? body.apiBaseUrl.trim() : undefined;
  const gatewayUrl =
    typeof body.gatewayUrl === "string" && body.gatewayUrl.trim() ? body.gatewayUrl.trim() : undefined;
  const liveProbe =
    typeof body.liveProbe === "boolean"
      ? body.liveProbe
      : body.liveProbe === "true"
        ? true
        : body.liveProbe === "false"
          ? false
          : undefined;

  const existingSafeConfig: Record<string, unknown> = existingAccount
    ? Object.fromEntries(
        Object.entries(existingAccount.config ?? {}).filter(([k]) => !/secret|token|password|key|pem/i.test(k)),
      )
    : {};
  const safeConfig: Record<string, unknown> = { ...existingSafeConfig };
  if (credentials.appId) safeConfig.appId = credentials.appId;
  if (credentials.installationId) safeConfig.installationId = credentials.installationId;
  if (credentials.repos) safeConfig.repos = credentials.repos;
  if (apiBaseUrl) safeConfig.apiBaseUrl = apiBaseUrl;
  if (gatewayUrl) safeConfig.gatewayUrl = gatewayUrl;

  const key = `${platform}:${botId}`;
  fallbackState.credentialPresence.set(key, true);
  deps.controller?.saveBotCredentials(platform, botId, credentials);
  if (credentials.webhookSecret) {
    saveWebhookSecret(deps.worldState, {
      platform,
      botId,
      accountName: name,
      webhookSecret: credentials.webhookSecret,
      credentialStorePath: deps.credentialStorePath,
    });
  }

  const account = deps.worldState.upsertAccount({
    name,
    platform,
    botId,
    botLabel,
    agentId,
    autoSession: existingAccount?.autoSession ?? true,
    defaultOn: existingAccount?.defaultOn ?? "mention",
    defaultBack: existingAccount?.defaultBack ?? "reply",
    retainHistory: existingAccount?.retainHistory ?? false,
    enabled: true,
    config: safeConfig,
  });
  if (deps.controller) await deps.controller.syncAsync();

  const testReq: WorldAccountTestRequest = {
    platform,
    botId,
    botLabel,
    agentId,
    credentials,
    ...(liveProbe !== undefined ? { liveProbe } : {}),
    ...(apiBaseUrl ? { apiBaseUrl } : {}),
    ...(gatewayUrl ? { gatewayUrl } : {}),
  };
  const diagnostic = deps.controller
    ? await deps.controller.testAccountConnectionLive(testReq)
    : diagnoseBotSetupFallback(testReq, { hasCredentials: true, receiverReady: true });
  if (!deps.controller) fallbackState.diagnostics.set(key, diagnostic);
  return { account, diagnostic };
}

function registerAuthFlowAndOwnerEndpoints(
  app: Hono<AppEnv>,
  deps: WorldRouteDeps,
  fallbackState: RouteFallbackState,
): void {
  app.get("/auth/status", (c) => {
    if (deps.controller) return c.json(deps.controller.getAuthStatus());
    const accounts = buildFallbackAuthAccounts(deps, fallbackState);
    const pendingOwners = computeFallbackPendingOwnerClaims(deps.worldState);
    const platforms = AUTH_PLATFORMS_ORDER.map((platform) => {
      const matching = accounts.filter((a) => a.platform === platform);
      return {
        platform,
        platformLabel: PLATFORM_LABELS[platform],
        kind: getWorldAuthChallengeKind(platform),
        qrSupported: platform === "qq" || platform === "wechat",
        accountCount: matching.length,
        connectedCount: matching.filter((a) => a.connected).length,
      };
    });
    return c.json({ accounts, pendingOwners, platforms });
  });

  app.post("/auth/start", async (c) => {
    const body = await readJson(c);
    const rawPlatform = (body as { platform?: unknown }).platform;
    if (!isWorldPlatform(rawPlatform)) {
      throw badRequest("platform 必须为 qq、feishu、telegram、discord、wechat 或 github 之一。");
    }
    const serverUrl = resolveRequestOrigin(
      c.req.url,
      optionalString(body, "serverUrl", { maxLen: 400 })?.trim(),
    );
    if (deps.controller) {
      const started = deps.controller.startAuthFlow(rawPlatform, { serverUrl });
      return c.json({ challenge: started.challenge, existingAccounts: started.existingAccounts });
    }
    const baseChallenge = buildWorldAuthChallenge(rawPlatform, { serverUrl });
    const oneTime = createFallbackOneTimeToken(fallbackState, rawPlatform, serverUrl);
    const existingAccounts = buildFallbackAuthAccounts(deps, fallbackState).filter(
      (a) => a.platform === rawPlatform,
    );
    return c.json({ challenge: { ...baseChallenge, oneTimeUrl: oneTime.url }, existingAccounts });
  });

  app.get("/auth/pending-owners", (c) => {
    const pendingOwners = deps.controller
      ? deps.controller.listPendingOwnerClaims()
      : computeFallbackPendingOwnerClaims(deps.worldState);
    return c.json({ pendingOwners, count: pendingOwners.length });
  });

  app.post("/auth/claim-owner", async (c) => {
    const body = await readJson(c);
    const rawPlatform = (body as { platform?: unknown }).platform;
    if (!isWorldPlatform(rawPlatform)) {
      throw badRequest("platform 必须为 qq、feishu、telegram、discord、wechat 或 github 之一。");
    }
    const botId = requireString(body, "botId", { minLen: 1, maxLen: 200 }).trim();
    const senderId = requireString(body, "senderId", { minLen: 1, maxLen: 200 }).trim();
    const label = optionalString(body, "label", { maxLen: 120 })?.trim();
    const bindPrivateChat = optionalBoolean(body, "bindPrivateChat");
    const claimInput = {
      platform: rawPlatform,
      botId,
      senderId,
      ...(label ? { label } : {}),
      ...(bindPrivateChat !== undefined ? { bindPrivateChat } : {}),
    };

    if (deps.controller) {
      try {
        return c.json(await deps.controller.claimFirstOwner(claimInput), 200);
      } catch (err) {
        rethrowControllerError(err);
      }
    }
    return c.json(fallbackClaimFirstOwner(deps.worldState, claimInput));
  });

  app.get("/guide", (c) => {
    const topic = c.req.query("topic")?.trim() || undefined;
    return c.json(getWorldGuideRecipes(topic));
  });
}

function registerOneTimeAuthEndpoints(
  app: Hono<AppEnv>,
  deps: WorldRouteDeps,
  fallbackState: RouteFallbackState,
): void {
  app.post("/auth/onetime", async (c) => {
    const body = await readJson(c);
    const rawPlatform = (body as { platform?: unknown }).platform;
    if (!isWorldPlatform(rawPlatform)) {
      throw badRequest("platform 必须为 qq、feishu、telegram、discord、wechat 或 github 之一。");
    }
    const serverUrl = resolveRequestOrigin(
      c.req.url,
      optionalString(body, "serverUrl", { maxLen: 400 })?.trim(),
    );
    if (deps.controller) {
      try {
        return c.json({ submit: deps.controller.createOneTimeAuthSubmit(rawPlatform, { serverUrl }) }, 201);
      } catch (err) {
        rethrowControllerError(err);
      }
    }
    return c.json({ submit: createFallbackOneTimeToken(fallbackState, rawPlatform, serverUrl) }, 201);
  });

  app.get("/auth/onetime/:code", (c) => {
    const code = safeDecodeParam(c.req.param("code")).trim();
    const entry = deps.controller
      ? deps.controller.peekOneTimeAuthToken(code)
      : peekFallbackOneTimeToken(fallbackState, code);
    c.header("Cache-Control", "no-store");
    if (!entry) return c.html(renderOneTimeAuthGoneHtml(), 410);
    return c.html(
      renderOneTimeAuthFormHtml(code, entry.platform, new Date(entry.expiresAtMs).toISOString()),
      200,
    );
  });

  app.post("/auth/onetime/:code", async (c) => {
    const code = safeDecodeParam(c.req.param("code")).trim();
    const accept = (c.req.header("accept") ?? "").toLowerCase();
    const wantsHtml = accept.includes("text/html") && !accept.includes("application/json");
    c.header("Cache-Control", "no-store");

    const entry = deps.controller
      ? deps.controller.consumeOneTimeAuthToken(code)
      : consumeFallbackOneTimeToken(fallbackState, code);
    if (!entry) {
      if (wantsHtml) return c.html(renderOneTimeAuthGoneHtml(), 410);
      return c.json(
        { error: { code: "onetime_token_expired", message: "该一次性安全提交链接已过期或已被使用，请重新生成。" } },
        410,
      );
    }

    const platform = entry.platform;
    const body = await parseOneTimeSubmitBody(c);
    const credentials =
      parseCredentialsInput((body as { credentials?: unknown }).credentials) ?? parseCredentialsInput(body);
    const rawBotId = typeof body.botId === "string" ? body.botId.trim() : "";
    const topAppId = typeof body.appId === "string" ? body.appId.trim() : undefined;
    const botId =
      rawBotId ||
      deriveBotIdFromCredentials(platform, credentials) ||
      (platform === "github" ? topAppId : undefined) ||
      (platform === "wechat" && hasSecretCredential(credentials) ? `wechat-${Date.now().toString(36)}` : "");

    if (!botId || !credentials || !hasSecretCredential(credentials)) {
      const errMsg = "缺少必要凭证或机器人标识（botId / Token / Secret / 私钥路径），请重新生成一次性链接并完整填写。";
      if (wantsHtml) {
        return c.html(
          renderOneTimeAuthResultHtml({
            ok: false,
            platformLabel: PLATFORM_LABELS[platform],
            title: "凭证提交未完成",
            summary: errMsg,
          }),
          400,
        );
      }
      return c.json({ error: { code: "invalid_credentials", message: errMsg } }, 400);
    }

    const { account, diagnostic } = await persistOneTimeSubmittedAccount(
      deps,
      fallbackState,
      platform,
      botId,
      credentials,
      body,
    );
    if (wantsHtml) {
      return c.html(
        renderOneTimeAuthResultHtml({
          ok: true,
          platformLabel: PLATFORM_LABELS[platform],
          botId,
          title: "凭证已安全写入本机保险库",
          summary: `${diagnostic.title}：${diagnostic.summary}`,
        }),
        200,
      );
    }
    return c.json({ ok: true, platform, botId, account, hasCredentials: true, diagnostic }, 200);
  });
}

/** Registers `/auth/*` and `/guide` endpoints. */
export function registerAuthOnboardRoutes(
  app: Hono<AppEnv>,
  deps: WorldRouteDeps,
  fallbackState: RouteFallbackState,
): void {
  registerAuthFlowAndOwnerEndpoints(app, deps, fallbackState);
  registerOneTimeAuthEndpoints(app, deps, fallbackState);
}
