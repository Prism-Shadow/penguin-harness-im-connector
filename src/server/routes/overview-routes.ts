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
import type { WorldMemberToolPolicy } from "../../shared/vocabulary.js";
import { registerAccountEndpoints } from "./account-routes.js";
import { buildOverview } from "./fallbacks.js";
import {
  badRequest,
  readJson,
  requireString,
  type RouteFallbackState,
  type WorldRouteDeps,
} from "./shared.js";

const WEBHOOK_CALLBACK_TEMPLATE = "/api/world/webhooks/github/<accountName>";

function buildSettingsPayload(deps: WorldRouteDeps) {
  const globalSettings = deps.worldState.getGlobalSettings(
    deps.controller?.getMaxConcurrentWorkers(),
  );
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
    webhookCallbackTemplate: WEBHOOK_CALLBACK_TEMPLATE,
    githubAccounts,
  };
}

function registerStatusOverviewEndpoints(
  app: Hono<AppEnv>,
  deps: WorldRouteDeps,
  fallbackState: RouteFallbackState,
): void {
  app.get("/overview", (c) => c.json(buildOverview(deps, fallbackState)));
}

function registerSettingsEndpoints(app: Hono<AppEnv>, deps: WorldRouteDeps): void {
  app.get("/settings", (c) => c.json({ ok: true, settings: buildSettingsPayload(deps) }));

  app.patch("/settings", async (c) => {
    const body = await readJson(c);
    const rawPolicy = (body as { defaultMemberToolPolicy?: unknown }).defaultMemberToolPolicy;
    const rawMaxWorkers = (body as { maxConcurrentWorkers?: unknown }).maxConcurrentWorkers;

    if (rawPolicy === undefined && rawMaxWorkers === undefined) {
      throw badRequest("请至少提供 defaultMemberToolPolicy 或 maxConcurrentWorkers 之一。");
    }

    let defaultMemberToolPolicy: WorldMemberToolPolicy | undefined;
    if (rawPolicy !== undefined) {
      if (rawPolicy !== "chat_only" && rawPolicy !== "workspace_readonly" && rawPolicy !== "inherit") {
        throw badRequest(
          'defaultMemberToolPolicy 必须为 "chat_only"、"workspace_readonly" 或 "inherit"。',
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

    deps.worldState.patchGlobalSettings({
      ...(defaultMemberToolPolicy !== undefined ? { defaultMemberToolPolicy } : {}),
      ...(maxConcurrentWorkers !== undefined ? { maxConcurrentWorkers } : {}),
    });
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
