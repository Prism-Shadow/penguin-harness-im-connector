/**
 * World Overview, Global Settings & Account Management HTTP routes:
 * - `GET /overview`
 * - `GET/PATCH /settings`, `POST /settings/webhook-secret/rotate`
 * - delegates `/accounts/*` to `./account-routes.ts`
 *
 * Strict DAG: ZERO imports from `./index.js`.
 */
import { randomBytes } from "node:crypto";
import type { Hono } from "hono";
import { HttpError, type AppEnv } from "@prismshadow/penguin-server/plugin";
import { hasWebhookSecret, saveWebhookSecret } from "../../storage/index.js";
import type {
  WorldAvatarTargetKind,
  WorldMemberToolPolicy,
  WorldOfflineCatchUpMode,
  WorldPlatform,
} from "../../shared/vocabulary.js";
import { registerAccountEndpoints } from "./account-routes.js";
import { buildOverview } from "./fallbacks.js";
import {
  badRequest,
  isWorldOfflineCatchUpMode,
  readJson,
  requireString,
  type RouteFallbackState,
  type WorldRouteDeps,
} from "./shared.js";

const WEBHOOK_CALLBACK_TEMPLATE = "/api/world/webhooks/github/<accountName>";
const MIN_CATCHUP_GRACE_MS = 1_000;
const MAX_CATCHUP_GRACE_MS = 3_600_000;

function buildSettingsPayload(deps: WorldRouteDeps) {
  const globalSettings = deps.controller
    ? deps.controller.getGlobalSettings()
    : deps.worldState.getGlobalSettings();
  const githubAccounts = deps.worldState
    .listAccounts()
    .filter((a) => a.platform === "github")
    .map((acc) => ({
      accountName: acc.name,
      botId: acc.botId,
      hasWebhookSecret:
        Boolean(
          deps.webhookSecrets?.get(`account:${acc.name}`) ||
            deps.webhookSecrets?.get(`github:${acc.botId}`) ||
            deps.webhookSecrets?.get(acc.name),
        ) ||
        hasWebhookSecret(deps.worldState, {
          platform: "github",
          botId: acc.botId,
          accountName: acc.name,
          credentialStorePath: deps.credentialStorePath,
        }),
      callbackPath: `/api/world/webhooks/github/${encodeURIComponent(acc.name)}`,
    }));

  return {
    defaultMemberToolPolicy: globalSettings.defaultMemberToolPolicy,
    maxConcurrentWorkers: globalSettings.maxConcurrentWorkers,
    defaultOfflineCatchUp: globalSettings.defaultOfflineCatchUp,
    catchUpGraceMs: globalSettings.catchUpGraceMs,
    trustedAutoApprove: globalSettings.trustedAutoApprove,
    webhookCallbackTemplate: WEBHOOK_CALLBACK_TEMPLATE,
    githubAccounts,
  };
}

function parseSettingsPatchBody(body: Record<string, unknown>) {
  const rawPolicy = (body as { defaultMemberToolPolicy?: unknown }).defaultMemberToolPolicy;
  const rawMaxWorkers = (body as { maxConcurrentWorkers?: unknown }).maxConcurrentWorkers;
  const rawCatchUp = (body as { defaultOfflineCatchUp?: unknown }).defaultOfflineCatchUp;
  const rawGraceMs = (body as { catchUpGraceMs?: unknown }).catchUpGraceMs;
  const rawAutoApprove = (body as { trustedAutoApprove?: unknown }).trustedAutoApprove;

  if (
    rawPolicy === undefined &&
    rawMaxWorkers === undefined &&
    rawCatchUp === undefined &&
    rawGraceMs === undefined &&
    rawAutoApprove === undefined
  ) {
    throw badRequest(
      "请至少提供 defaultMemberToolPolicy、maxConcurrentWorkers、defaultOfflineCatchUp、catchUpGraceMs 或 trustedAutoApprove 之一。",
    );
  }

  let defaultMemberToolPolicy: WorldMemberToolPolicy | undefined;
  if (rawPolicy !== undefined) {
    if (
      rawPolicy !== "chat_only" &&
      rawPolicy !== "web_readonly" &&
      rawPolicy !== "workspace_readonly" &&
      rawPolicy !== "inherit"
    ) {
      throw badRequest(
        'defaultMemberToolPolicy 必须为 "chat_only"、"web_readonly"、"workspace_readonly" 或 "inherit"。',
      );
    }
    defaultMemberToolPolicy = rawPolicy;
  }

  let maxConcurrentWorkers: number | undefined;
  if (rawMaxWorkers !== undefined) {
    if (typeof rawMaxWorkers !== "number" || !Number.isFinite(rawMaxWorkers)) {
      throw badRequest("maxConcurrentWorkers 必须为有效数字（1~20）。");
    }
    maxConcurrentWorkers = rawMaxWorkers;
  }

  let defaultOfflineCatchUp: WorldOfflineCatchUpMode | undefined;
  if (rawCatchUp !== undefined) {
    if (!isWorldOfflineCatchUpMode(rawCatchUp)) {
      throw badRequest(
        'defaultOfflineCatchUp 必须为 "skip_to_now"、"digest_batch" 或 "replay_recent"。',
      );
    }
    defaultOfflineCatchUp = rawCatchUp;
  }

  let catchUpGraceMs: number | undefined;
  if (rawGraceMs !== undefined) {
    if (
      typeof rawGraceMs !== "number" ||
      !Number.isFinite(rawGraceMs) ||
      rawGraceMs < MIN_CATCHUP_GRACE_MS ||
      rawGraceMs > MAX_CATCHUP_GRACE_MS
    ) {
      throw badRequest("catchUpGraceMs 必须为 1000~3600000 之间的有效毫秒数。");
    }
    catchUpGraceMs = Math.floor(rawGraceMs);
  }

  let trustedAutoApprove: boolean | undefined;
  if (rawAutoApprove !== undefined) {
    if (typeof rawAutoApprove !== "boolean") {
      throw badRequest("trustedAutoApprove 必须为布尔值（true 或 false）。");
    }
    trustedAutoApprove = rawAutoApprove;
  }

  return {
    ...(defaultMemberToolPolicy !== undefined ? { defaultMemberToolPolicy } : {}),
    ...(maxConcurrentWorkers !== undefined ? { maxConcurrentWorkers } : {}),
    ...(defaultOfflineCatchUp !== undefined ? { defaultOfflineCatchUp } : {}),
    ...(catchUpGraceMs !== undefined ? { catchUpGraceMs } : {}),
    ...(trustedAutoApprove !== undefined ? { trustedAutoApprove } : {}),
  };
}

const VALID_AVATAR_PLATFORMS: ReadonlySet<string> = new Set([
  "qq",
  "feishu",
  "telegram",
  "discord",
  "wechat",
  "github",
]);

function registerStatusOverviewEndpoints(
  app: Hono<AppEnv>,
  deps: WorldRouteDeps,
  fallbackState: RouteFallbackState,
): void {
  app.get("/overview", (c) => c.json(buildOverview(deps, fallbackState)));

  app.get("/avatar", async (c) => {
    const platform = (c.req.query("platform") ?? "").trim();
    const botId = (c.req.query("botId") ?? "").trim();
    const kind = (c.req.query("kind") ?? "").trim();
    const targetId = (c.req.query("targetId") ?? "").trim();
    const scopeKey = (c.req.query("scopeKey") ?? "").trim();
    const refreshRaw = (c.req.query("refresh") ?? "").trim().toLowerCase();

    if (!VALID_AVATAR_PLATFORMS.has(platform)) {
      throw badRequest("无效的 platform 参数。");
    }
    if (!botId || botId.length > 160) {
      throw badRequest("缺少有效的 botId 参数。");
    }
    if (kind !== "user" && kind !== "bot" && kind !== "chat") {
      throw badRequest('kind 必须为 "user"、"bot" 或 "chat"。');
    }
    const resolvedTarget = kind === "bot" ? targetId || botId : targetId;
    if (!resolvedTarget || resolvedTarget.length > 200) {
      throw badRequest("缺少有效的 targetId 参数。");
    }
    if (scopeKey.length > 260) {
      throw badRequest("scopeKey 过长。");
    }

    const payload = await deps.controller?.resolveAvatar(
      {
        platform: platform as WorldPlatform,
        botId,
        kind: kind as WorldAvatarTargetKind,
        targetId: resolvedTarget,
        ...(scopeKey ? { scopeKey } : {}),
      },
      { refresh: refreshRaw === "1" || refreshRaw === "true" },
    );

    if (!payload) {
      return c.body(null, 404, { "cache-control": "private, max-age=300" });
    }
    const etag = `"${payload.etag}"`;
    if (c.req.header("if-none-match") === etag) {
      return c.body(null, 304, { etag, "cache-control": "private, max-age=3600" });
    }
    return new Response(new Uint8Array(payload.data), {
      status: 200,
      headers: {
        "content-type": payload.mimeType,
        etag,
        "cache-control": "private, max-age=3600",
        "x-content-type-options": "nosniff",
      },
    });
  });
}

function registerSettingsEndpoints(app: Hono<AppEnv>, deps: WorldRouteDeps): void {
  app.get("/settings", (c) => c.json({ ok: true, settings: buildSettingsPayload(deps) }));

  app.patch("/settings", async (c) => {
    const patch = parseSettingsPatchBody(await readJson(c));
    if (deps.controller) {
      deps.controller.patchGlobalSettings(patch);
    } else {
      deps.worldState.patchGlobalSettings(patch);
    }
    return c.json({ ok: true, settings: buildSettingsPayload(deps) });
  });

  app.post("/settings/webhook-secret/rotate", async (c) => {
    const body = await readJson(c);
    const rawAccountName = requireString(body, "accountName", { minLen: 1, maxLen: 200 }).trim();
    const account =
      deps.worldState.findAccount(rawAccountName) ??
      deps.worldState
        .listAccounts()
        .find((a) => a.platform === "github" && (a.name === rawAccountName || a.botId === rawAccountName));

    if (!account) {
      throw new HttpError(404, "world_account_not_found", `未找到机器人账号「${rawAccountName}」。`);
    }
    if (account.platform !== "github") {
      throw badRequest("仅支持为 GitHub 账号轮换 Webhook 密钥。");
    }

    const rawSecret = (body as { secret?: unknown }).secret;
    let nextSecret: string;
    if (rawSecret !== undefined) {
      if (typeof rawSecret !== "string") throw badRequest("secret 必须为字符串。");
      const trimmed = rawSecret.trim();
      if (trimmed.length < 8) throw badRequest("Webhook 密钥长度至少为 8 个字符。");
      if (trimmed.length > 500) throw badRequest("Webhook 密钥长度不能超过 500 个字符。");
      nextSecret = trimmed;
    } else {
      nextSecret = randomBytes(24).toString("hex");
    }

    // Persist strictly to isolated 0o600 vault — NEVER SQLite, NEVER logs, NEVER echoed!
    saveWebhookSecret(deps.worldState, {
      platform: "github",
      botId: account.botId,
      accountName: account.name,
      webhookSecret: nextSecret,
      credentialStorePath: deps.credentialStorePath,
    });
    if (deps.webhookSecrets) {
      deps.webhookSecrets.set(`account:${account.name}`, nextSecret);
      deps.webhookSecrets.set(`github:${account.botId}`, nextSecret);
      deps.webhookSecrets.set(account.name, nextSecret);
    }

    return c.json({
      ok: true,
      accountName: account.name,
      hasWebhookSecret: true,
      maskedPreview: `****${nextSecret.slice(-4)}`,
      rotatedAt: new Date().toISOString(),
    });
  });
}

/** Registers `/overview`, `/settings/*`, and `/accounts/*` endpoints. */
export function registerOverviewRoutes(
  app: Hono<AppEnv>,
  deps: WorldRouteDeps,
  fallbackState: RouteFallbackState,
): void {
  registerStatusOverviewEndpoints(app, deps, fallbackState);
  registerSettingsEndpoints(app, deps);
  registerAccountEndpoints(app, deps, fallbackState);
}
