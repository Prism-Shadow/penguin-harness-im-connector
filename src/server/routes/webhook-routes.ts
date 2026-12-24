/**
 * Real-time GitHub Webhook HTTP routes (HMAC-SHA256 verification + delivery idempotency):
 * - `POST /webhooks/github/:accountName` (both mounted under `/api/world` and `/api/world/webhooks`)
 *
 * Strict DAG: imports ONLY `./shared.js` and lower layers.
 */
import type { Context, Hono } from "hono";
import type { AppEnv } from "@prismshadow/penguin-server/plugin";
import { getWebhookSecret, type WorldState } from "../../storage/index.js";
import {
  GitHubWebhookDeliveryCache,
  normalizeGitHubWebhookEvent,
  verifyGitHubWebhookSignature,
} from "../../transports/index.js";
import type { WorldAccountRecord } from "../../shared/vocabulary.js";
import { safeDecodeParam, type WorldRouteDeps } from "./shared.js";

const webhookDeliveryCaches = new WeakMap<WorldState, GitHubWebhookDeliveryCache>();

function getWebhookDeliveryCache(worldState: WorldState): GitHubWebhookDeliveryCache {
  let cache = webhookDeliveryCaches.get(worldState);
  if (!cache) {
    cache = new GitHubWebhookDeliveryCache(2_000);
    webhookDeliveryCaches.set(worldState, cache);
  }
  return cache;
}

type VerifiedGitHubWebhook =
  | { ok: true; account: WorldAccountRecord; payload: Record<string, unknown> }
  | { ok: false; status: 400 | 401; body: { ok: false; code: string; error: string } };

async function verifyAndParseGitHubWebhook(
  c: Context<AppEnv>,
  deps: WorldRouteDeps,
): Promise<VerifiedGitHubWebhook> {
  // Always read raw text BEFORE JSON.parse so HMAC-SHA256 verifies exact raw bytes!
  const rawBody = await c.req.text();
  const accountName = safeDecodeParam(c.req.param("accountName") ?? "").trim();
  const account =
    deps.worldState.findAccount(accountName) ??
    deps.worldState
      .listAccounts()
      .find((a) => a.platform === "github" && (a.name === accountName || a.botId === accountName));

  if (!account || account.platform !== "github") {
    return {
      ok: false,
      status: 401,
      body: { ok: false, code: "invalid_webhook_signature", error: "GitHub Webhook 签名校验失败或账号未配置。" },
    };
  }

  const webhookSecret =
    deps.webhookSecrets?.get(`account:${account.name}`) ??
    deps.webhookSecrets?.get(`${account.platform}:${account.botId}`) ??
    deps.webhookSecrets?.get(account.name) ??
    getWebhookSecret(deps.worldState, {
      platform: "github",
      botId: account.botId,
      accountName: account.name,
      credentialStorePath: deps.credentialStorePath,
    });

  const signatureHeader = c.req.header("x-hub-signature-256") ?? c.req.header("X-Hub-Signature-256");
  if (!webhookSecret || !verifyGitHubWebhookSignature(rawBody, signatureHeader, webhookSecret)) {
    return {
      ok: false,
      status: 401,
      body: {
        ok: false,
        code: "invalid_webhook_signature",
        error: "GitHub Webhook HMAC-SHA256 签名无效或未配置 Webhook 密钥。",
      },
    };
  }

  let payload: Record<string, unknown> = {};
  if (rawBody.trim() !== "") {
    try {
      const parsed: unknown = JSON.parse(rawBody);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        return {
          ok: false,
          status: 400,
          body: { ok: false, code: "invalid_payload", error: "Webhook 请求体必须为 JSON 对象。" },
        };
      }
      payload = parsed as Record<string, unknown>;
    } catch {
      return {
        ok: false,
        status: 400,
        body: { ok: false, code: "invalid_json", error: "Webhook 请求体 JSON 解析失败。" },
      };
    }
  }
  return { ok: true, account, payload };
}

/** Verifies HMAC-SHA256, deduplicates delivery ID, normalizes, and ingests a GitHub webhook event. */
export async function handleGitHubWebhookRequest(c: Context<AppEnv>, deps: WorldRouteDeps) {
  const verified = await verifyAndParseGitHubWebhook(c, deps);
  if (!verified.ok) return c.json(verified.body, verified.status);
  const { account, payload } = verified;

  const eventName = (c.req.header("x-github-event") ?? c.req.header("X-GitHub-Event") ?? "").trim();
  const deliveryId =
    (c.req.header("x-github-delivery") ?? c.req.header("X-GitHub-Delivery") ?? "").trim() || undefined;

  if (eventName.toLowerCase() === "ping") {
    const zen = typeof payload.zen === "string" ? payload.zen : undefined;
    return c.json(
      { ok: true, event: "ping", ...(zen ? { zen } : {}), ...(deliveryId ? { deliveryId } : {}) },
      200,
    );
  }

  const deliveryCheck = getWebhookDeliveryCache(deps.worldState).checkAndRecord(deliveryId);
  if (deliveryCheck.duplicate) {
    return c.json(
      { ok: true, duplicate: true, ...(deliveryCheck.deliveryId ? { deliveryId: deliveryCheck.deliveryId } : {}) },
      200,
    );
  }

  const identityLabel = deps.controller?.getTransportStatus("github", account.botId).identityLabel;
  const botLoginMatch = identityLabel ? /^([A-Za-z0-9_-]+)(?:\[bot\])?/.exec(identityLabel) : null;
  const normalized = normalizeGitHubWebhookEvent({
    eventName,
    ...(deliveryId ? { deliveryId } : {}),
    payload,
    botId: account.botId,
    ...(botLoginMatch?.[1] ? { botLogin: botLoginMatch[1] } : {}),
  });

  if (normalized.kind === "ping") {
    return c.json({ ok: true, event: "ping", ...(normalized.zen ? { zen: normalized.zen } : {}) }, 200);
  }
  if (normalized.kind === "installation_changed") {
    const authInvalidated = deps.controller?.invalidateTransportAuthCache("github", account.botId) ?? false;
    return c.json(
      {
        ok: true,
        ...(deliveryId ? { deliveryId } : {}),
        event: normalized.eventName,
        ...(normalized.action ? { action: normalized.action } : {}),
        authInvalidated,
        ingested: false,
      },
      200,
    );
  }
  if (normalized.kind === "ignored") {
    return c.json(
      { ok: true, ...(deliveryId ? { deliveryId } : {}), ignored: true, ingested: false, reason: normalized.reason },
      200,
    );
  }

  const { scopeKey, frame } = normalized.payload;
  if (!deps.controller) {
    return c.json(
      { ok: true, ...(deliveryId ? { deliveryId } : {}), scopeKey, ingested: false, reason: "controller_not_mounted" },
      200,
    );
  }

  const result = await deps.controller.ingestFrame({
    platform: "github",
    botId: account.botId,
    ...(scopeKey ? { scopeKey } : {}),
    frame,
  });
  return c.json({ ok: true, ...(deliveryId ? { deliveryId } : {}), scopeKey, ingested: true, result }, 200);
}

/** Registers `/webhooks/github/:accountName` under `/api/world` for standalone route parity. */
export function registerWebhookRoutes(app: Hono<AppEnv>, deps: WorldRouteDeps): void {
  app.post("/webhooks/github/:accountName", (c) => handleGitHubWebhookRequest(c, deps));
}
