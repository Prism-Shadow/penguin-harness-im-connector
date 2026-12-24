/**
 * Platform Permission/Token Freshness Sync & Cross-Platform User Rename Identity Tests:
 * - Part A: GitHub 403 refresh + cooldown + rate-limit bypass + installation webhook invalidation;
 *           Feishu 99991672 / 99991663 / 403 refresh + cooldown;
 *           QQ 403 refresh + cooldown;
 *           Discord GUILD_ROLE_CREATE / GUILD_ROLE_UPDATE / GUILD_ROLE_DELETE / GUILD_MEMBER_UPDATE cache sync.
 * - Part B: WorldStateRepo.upsertRecentSpeaker previousSenderLabel detection (one-shot);
 *           Inbound envelope previousSenderLabel injection (once on rename turn, omitted on normal turns);
 *           Local DB read-time speaker label normalization to latest observed nickname (preserving live remote labels);
 *           group-digest computeGroupStats senderId-keyed aggregation across user renames.
 */
import { createHmac, generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MessagingHistoryRepo, openWorldDb, WorldStateRepo } from "../src/storage/index.js";
import {
  FeishuWorldTransport,
  GitHubAuthClient,
  GitHubWorldTransport,
  normalizeGitHubWebhookEvent,
  QQWorldTransport,
} from "../src/transports/index.js";
import {
  DiscordGatewayClient,
  type DiscordGatewayHost,
} from "../src/transports/discord/discord-gateway.js";
import { RefreshableTokenCache } from "../src/transports/token-refresh-guard.js";
import { WorldLiveController } from "../src/engine/index.js";
import { getScopeHistory } from "../src/engine/proactive-ops.js";
import type {
  WorldHostChannels,
  WorldHostRunner,
  WorldHostSessions,
} from "../src/shared/ports.js";
import { registerWebhookRoutes } from "../src/server/routes/webhook-routes.js";
// @ts-expect-error -- bundled pure-ESM extension helper module
import { computeGroupStats } from "../examples/extensions/group-digest/lib/stats.mjs";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function startMockServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void,
): Promise<{ baseUrl: string }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => handler(req, res, Buffer.concat(chunks).toString("utf8")));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind mock server");
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  );
  return { baseUrl: `http://127.0.0.1:${addr.port}` };
}

function createTempRepos(prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const handle = openWorldDb({ dataRoot: dir, skipMigration: true });
  const worldState = new WorldStateRepo(handle.db);
  const history = new MessagingHistoryRepo(handle.db);
  cleanups.push(() => {
    handle.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, worldState, history };
}

describe("Part A: Out-of-band platform permission & token freshness sync", () => {
  it("GitHubAuthClient refreshes installation token once on non-rate-limit 403, enforces cooldown, and skips rate-limit 403", async () => {
    const { privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });

    let tokenCounter = 0;
    let mode: "stale_then_ok" | "always_403" | "ratelimit_403" = "stale_then_ok";
    const seenAuthHeaders: string[] = [];

    const { baseUrl } = await startMockServer((req, res) => {
      if (req.url === "/app/installations/999/access_tokens" && req.method === "POST") {
        tokenCounter += 1;
        res.writeHead(201, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            token: `ghs_install_token_v${tokenCounter}`,
            expires_at: new Date(Date.now() + 3600_000).toISOString(),
          }),
        );
        return;
      }
      if (req.url === "/repos/acme/demo/issues/1") {
        const auth = String(req.headers.authorization ?? "");
        seenAuthHeaders.push(auth);
        if (mode === "ratelimit_403") {
          res.writeHead(403, {
            "content-type": "application/json",
            "x-ratelimit-remaining": "0",
          });
          res.end(JSON.stringify({ message: "API rate limit exceeded" }));
          return;
        }
        if (mode === "always_403") {
          res.writeHead(403, { "content-type": "application/json" });
          res.end(JSON.stringify({ message: "Resource not accessible by integration" }));
          return;
        }
        // stale_then_ok: reject v1 with 403, accept v2 with 200
        if (auth.includes("ghs_install_token_v1")) {
          res.writeHead(403, { "content-type": "application/json" });
          res.end(JSON.stringify({ message: "Resource not accessible by integration" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: 1, title: "ok" }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    let nowMs = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    cleanups.push(() => {
      nowSpy.mockRestore();
    });

    const auth = new GitHubAuthClient({
      apiBaseUrl: baseUrl,
      credentials: {
        appId: "12345",
        installationId: "999",
        privateKeyPem: privateKey,
      },
      permissionRefreshCooldownMs: 15_000,
    });

    // 0. Brand-new token (< 5s old) receiving 403 does NOT spuriously re-mint immediately
    const r0 = await auth.fetchWithAuth(`${baseUrl}/repos/acme/demo/issues/1`);
    expect(r0.status).toBe(403);
    expect(tokenCounter).toBe(1);

    // 1. After cached token ages >= 5s (admin updated GitHub App permissions), 403 refreshes to v2 and retries -> 200
    nowMs += 30_000;
    const r1 = await auth.fetchWithAuth(`${baseUrl}/repos/acme/demo/issues/1`);
    expect(r1.status).toBe(200);
    expect(tokenCounter).toBe(2);
    expect(seenAuthHeaders).toEqual([
      "Bearer ghs_install_token_v1",
      "Bearer ghs_install_token_v1",
      "Bearer ghs_install_token_v2",
    ]);

    // 2. Immediate second 403 inside 15s cooldown -> does NOT re-mint token (storm guard)
    mode = "always_403";
    nowMs += 6_000;
    const r2 = await auth.fetchWithAuth(`${baseUrl}/repos/acme/demo/issues/1`);
    expect(r2.status).toBe(403);
    expect(tokenCounter).toBe(2);

    // 3. Explicit invalidateInstallToken() forces a fresh token on next call
    auth.invalidateInstallToken();
    mode = "stale_then_ok";
    const r3 = await auth.fetchWithAuth(`${baseUrl}/repos/acme/demo/issues/1`);
    expect(r3.status).toBe(200);
    expect(tokenCounter).toBe(3);

    // 4. Separate client with 0 cooldown still skips refresh on rate-limit 403
    const authNoCooldown = new GitHubAuthClient({
      apiBaseUrl: baseUrl,
      credentials: {
        appId: "12345",
        installationId: "999",
        privateKeyPem: privateKey,
      },
      permissionRefreshCooldownMs: 0,
    });
    mode = "ratelimit_403";
    const r4 = await authNoCooldown.fetchWithAuth(`${baseUrl}/repos/acme/demo/issues/1`);
    expect(r4.status).toBe(403);
    expect(tokenCounter).toBe(4); // only initial token mint, no refresh retry
  });

  it("GitHub installation & installation_repositories webhooks invalidate cached installation token", async () => {
    const norm1 = normalizeGitHubWebhookEvent({
      eventName: "installation",
      payload: { action: "new_permissions_accepted", installation: { id: 999 } },
      botId: "gh-bot",
    });
    expect(norm1).toEqual({
      kind: "installation_changed",
      eventName: "installation",
      action: "new_permissions_accepted",
    });

    const norm2 = normalizeGitHubWebhookEvent({
      eventName: "installation_repositories",
      payload: { action: "added", installation: { id: 999 } },
      botId: "gh-bot",
    });
    expect(norm2).toEqual({
      kind: "installation_changed",
      eventName: "installation_repositories",
      action: "added",
    });

    const { worldState, history } = createTempRepos("world-gh-wh-inval-");
    worldState.upsertAccount({
      name: "gh-main",
      platform: "github",
      botId: "gh-bot",
      botLabel: "gh-bot",
      agentId: "agent-1",
    });

    const invalidatedCalls: Array<{ platform: string; botId: string }> = [];
    const fakeController = {
      getTransportStatus: () => ({ identityLabel: "gh-bot[bot]" }),
      invalidateTransportAuthCache: (platform: string, botId: string) => {
        invalidatedCalls.push({ platform, botId });
        return true;
      },
    };

    const app = new Hono();
    const secret = "whsec_test_secret_12345";
    registerWebhookRoutes(app as never, {
      worldState,
      messagingHistory: history,
      controller: fakeController as never,
      webhookSecrets: new Map([["account:gh-main", secret]]),
    });

    const body = JSON.stringify({ action: "new_permissions_accepted", installation: { id: 999 } });
    const sig = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
    const res = await app.request("/webhooks/github/gh-main", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "installation",
        "x-github-delivery": "deliv-install-1",
        "x-hub-signature-256": sig,
      },
      body,
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as Record<string, unknown>;
    expect(json.ok).toBe(true);
    expect(json.authInvalidated).toBe(true);
    expect(json.event).toBe("installation");
    expect(invalidatedCalls).toEqual([{ platform: "github", botId: "gh-bot" }]);

    // Verify GitHubWorldTransport exposes invalidateAuthCache() cleanly
    const ghTransport = new GitHubWorldTransport({
      botId: "gh-bot",
      credentials: { token: "ghp_dummy_token" },
      callbacks: { onInbound: async () => {} },
    });
    expect(() => ghTransport.invalidateAuthCache()).not.toThrow();
  });

  it("FeishuWorldTransport refreshes tenant_access_token once on 99991672 (with cooldown) and 99991663", async () => {
    let tokenCalls = 0;
    let sendScenario: "perm_then_ok" | "always_99991672" | "expired_then_ok" = "perm_then_ok";
    const seenSendAuth: string[] = [];

    const { baseUrl } = await startMockServer((req, res) => {
      if (req.url === "/open-apis/auth/v3/tenant_access_token/internal") {
        tokenCalls += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, tenant_access_token: `fs_tok_v${tokenCalls}`, expire: 7200 }));
        return;
      }
      if (req.url?.startsWith("/open-apis/im/v1/messages")) {
        const auth = String(req.headers.authorization ?? "");
        seenSendAuth.push(auth);
        if (sendScenario === "perm_then_ok" && auth.includes("fs_tok_v1")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: 99991672, msg: "Access denied. Missing scope." }));
          return;
        }
        if (sendScenario === "always_99991672") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: 99991672, msg: "Access denied. Missing scope." }));
          return;
        }
        if (sendScenario === "expired_then_ok" && auth.includes("fs_tok_v2")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: 99991663, msg: "Invalid access token" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, data: { message_id: "om_ok_1" } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    let nowMs = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    cleanups.push(() => {
      nowSpy.mockRestore();
    });

    const transport = new FeishuWorldTransport({
      botId: "cli_test",
      credentials: { appId: "cli_test", appSecret: "sec_test_1234" },
      endpoints: { apiBaseUrl: baseUrl },
      callbacks: { onInbound: async () => {} },
    });

    // 0. Brand-new token (< 5s old) receiving 99991672 does NOT wastefully re-mint immediately
    const r0 = await transport.sendMessage({
      scopeKey: "feishu/cli_test/group/oc_1",
      chatKind: "group",
      chatId: "oc_1",
      text: "hello0",
      mode: "send",
    });
    expect(r0.ok).toBe(false);
    expect(tokenCalls).toBe(1);

    // 1. After cached token ages >= 5s, 99991672 triggers single token refresh -> succeeds on v2
    nowMs += 30_000;
    const r1 = await transport.sendMessage({
      scopeKey: "feishu/cli_test/group/oc_1",
      chatKind: "group",
      chatId: "oc_1",
      text: "hello",
      mode: "send",
    });
    expect(r1.ok).toBe(true);
    expect(tokenCalls).toBe(2);
    expect(seenSendAuth).toEqual(["Bearer fs_tok_v1", "Bearer fs_tok_v1", "Bearer fs_tok_v2"]);

    // 2. Second 99991672 inside 15s cooldown -> no extra token exchange
    sendScenario = "always_99991672";
    nowMs += 6_000;
    const r2 = await transport.sendMessage({
      scopeKey: "feishu/cli_test/group/oc_1",
      chatKind: "group",
      chatId: "oc_1",
      text: "hello2",
      mode: "send",
    });
    expect(r2.ok).toBe(false);
    expect(tokenCalls).toBe(2);

    // 3. 99991663 (expired token) refreshes even while permission cooldown is active
    sendScenario = "expired_then_ok";
    const r3 = await transport.sendMessage({
      scopeKey: "feishu/cli_test/group/oc_1",
      chatKind: "group",
      chatId: "oc_1",
      text: "hello3",
      mode: "send",
    });
    expect(r3.ok).toBe(true);
    expect(tokenCalls).toBe(3);
  });

  it("QQWorldTransport refreshes access token once on 403 and enforces 15s cooldown", async () => {
    let tokenCalls = 0;
    let scenario: "403_then_ok" | "always_403" = "403_then_ok";
    const seenAuth: string[] = [];

    const { baseUrl } = await startMockServer((req, res) => {
      if (req.url === "/app/getAppAccessToken") {
        tokenCalls += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ access_token: `qq_tok_v${tokenCalls}`, expires_in: 7200 }));
        return;
      }
      if (req.url === "/v2/groups/G1/messages") {
        const auth = String(req.headers.authorization ?? "");
        seenAuth.push(auth);
        if (scenario === "always_403" || auth.includes("qq_tok_v1")) {
          res.writeHead(403, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: 11253, message: "forbidden" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "qq_msg_ok_1" }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    let nowMs = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    cleanups.push(() => {
      nowSpy.mockRestore();
    });

    const transport = new QQWorldTransport({
      botId: "qq_bot_1",
      credentials: { appId: "qq_bot_1", appSecret: "qq_sec_1234" },
      endpoints: { apiBaseUrl: baseUrl },
      callbacks: { onInbound: async () => {} },
    });

    // 0. Brand-new token (< 5s old) receiving 403 does NOT wastefully re-mint immediately
    const r0 = await transport.sendMessage({
      scopeKey: "qq/qq_bot_1/group/G1",
      chatKind: "group",
      chatId: "G1",
      text: "hi0",
      mode: "send",
    });
    expect(r0.ok).toBe(false);
    expect(tokenCalls).toBe(1);

    // 1. After cached token ages >= 5s, 403 triggers single token refresh -> succeeds on v2
    nowMs += 30_000;
    const r1 = await transport.sendMessage({
      scopeKey: "qq/qq_bot_1/group/G1",
      chatKind: "group",
      chatId: "G1",
      text: "hi",
      mode: "send",
    });
    expect(r1.ok).toBe(true);
    expect(tokenCalls).toBe(2);
    expect(seenAuth).toEqual(["QQBot qq_tok_v1", "QQBot qq_tok_v1", "QQBot qq_tok_v2"]);

    // Second 403 inside 15s cooldown does NOT re-mint token
    scenario = "always_403";
    nowMs += 6_000;
    const r2 = await transport.sendMessage({
      scopeKey: "qq/qq_bot_1/group/G1",
      chatKind: "group",
      chatId: "G1",
      text: "hi2",
      mode: "send",
    });
    expect(r2.ok).toBe(false);
    expect(tokenCalls).toBe(2);
  });

  it("DiscordGatewayClient keeps guildRolesCache and guildBotRolesCache live-synced on role & member updates", async () => {
    let selfId: string | null = "bot_self_1";
    let appId: string | null = "app_1";
    const host: DiscordGatewayHost = {
      botId: "dc_bot",
      botToken: "tok",
      apiBaseUrl: "http://127.0.0.1:1",
      secrets: [],
      reconnectBaseMs: 50,
      reconnectMaxMs: 100,
      callbacks: { onInbound: async () => {} },
      authHeaders: () => ({}),
      getStatus: () => ({
        platform: "discord",
        botId: "dc_bot",
        mode: "live",
        state: "connected",
        stateLabel: "在线",
        reconnectAttempts: 0,
      }),
      setStatus: () => {},
      getSelfId: () => selfId,
      setSelfId: (id) => {
        selfId = id;
      },
      getApplicationId: () => appId,
      setApplicationId: (id) => {
        appId = id;
      },
      downloadAttachment: async () => null,
    };

    const gw = new DiscordGatewayClient(host);
    const dispatch = (t: string, d: Record<string, unknown>) =>
      (gw as unknown as { handleDispatchEvent: (p: Record<string, unknown>) => Promise<void> }).handleDispatchEvent({
        op: 0,
        t,
        d,
      });

    // GUILD_ROLE_CREATE / UPDATE for an unknown guild BEFORE GUILD_CREATE must NOT create a partial map
    await dispatch("GUILD_ROLE_CREATE", {
      guild_id: "guild_unseeded",
      role: { id: "role_x", permissions: "8" },
    });
    expect(gw.guildRolesCache.has("guild_unseeded")).toBe(false);

    // Initial guild state
    await dispatch("GUILD_CREATE", {
      id: "guild_1",
      roles: [
        { id: "guild_1", permissions: "0" },
        { id: "role_a", permissions: "1024" },
      ],
      members: [{ user: { id: "bot_self_1" }, roles: ["role_a"] }],
    });
    expect(gw.guildRolesCache.get("guild_1")?.get("role_a")).toBe(1024n);
    expect(gw.guildBotRolesCache.get("guild_1")).toEqual(["role_a"]);

    // GUILD_ROLE_CREATE adds new role_b
    await dispatch("GUILD_ROLE_CREATE", {
      guild_id: "guild_1",
      role: { id: "role_b", permissions: "65536" },
    });
    expect(gw.guildRolesCache.get("guild_1")?.get("role_b")).toBe(65536n);

    // GUILD_ROLE_UPDATE updates role_a permissions
    await dispatch("GUILD_ROLE_UPDATE", {
      guild_id: "guild_1",
      role: { id: "role_a", permissions: "8" },
    });
    expect(gw.guildRolesCache.get("guild_1")?.get("role_a")).toBe(8n);

    // GUILD_MEMBER_UPDATE for another user is ignored
    await dispatch("GUILD_MEMBER_UPDATE", {
      guild_id: "guild_1",
      user: { id: "other_user_9" },
      roles: ["role_b"],
    });
    expect(gw.guildBotRolesCache.get("guild_1")).toEqual(["role_a"]);

    // GUILD_MEMBER_UPDATE for bot updates guildBotRolesCache
    await dispatch("GUILD_MEMBER_UPDATE", {
      guild_id: "guild_1",
      user: { id: "bot_self_1" },
      roles: ["role_a", "role_b"],
    });
    expect(gw.guildBotRolesCache.get("guild_1")).toEqual(["role_a", "role_b"]);

    // GUILD_ROLE_DELETE removes role_a from both caches
    await dispatch("GUILD_ROLE_DELETE", {
      guild_id: "guild_1",
      role_id: "role_a",
    });
    expect(gw.guildRolesCache.get("guild_1")?.has("role_a")).toBe(false);
    expect(gw.guildBotRolesCache.get("guild_1")).toEqual(["role_b"]);
  });
});

describe("Part B: User rename identity consistency across storage, envelope, history & group-digest", () => {
  it("upsertRecentSpeaker emits previousSenderLabel strictly once on rename, and inbound envelope forwards it once", async () => {
    const { worldState, history } = createTempRepos("world-rename-envelope-");
    const scopeKey = "qq/1906706705/group/G_RENAME";

    // Unit check on upsertRecentSpeaker directly
    const r1 = worldState.upsertRecentSpeaker({
      platform: "qq",
      botId: "1906706705",
      senderId: "u_direct",
      senderLabel: "小明",
      scopeKey,
      chatLabel: "研发群",
    });
    expect(r1.previousSenderLabel).toBeUndefined();

    const r2 = worldState.upsertRecentSpeaker({
      platform: "qq",
      botId: "1906706705",
      senderId: "u_direct",
      senderLabel: "阿明",
      scopeKey,
      chatLabel: "研发群",
    });
    expect(r2.senderLabel).toBe("阿明");
    expect(r2.previousSenderLabel).toBe("小明");

    const r3 = worldState.upsertRecentSpeaker({
      platform: "qq",
      botId: "1906706705",
      senderId: "u_direct",
      senderLabel: "阿明",
      scopeKey,
      chatLabel: "研发群",
    });
    expect(r3.previousSenderLabel).toBeUndefined();

    // End-to-end WorldLiveController inbound envelope check
    worldState.upsertAccount({
      name: "qq-akarin",
      platform: "qq",
      botId: "1906706705",
      botLabel: "阿卡林酱",
      agentId: "agent-1",
    });
    worldState.upsertBinding({
      name: "qq-rename-group",
      scopeKey,
      sessionId: "sess-rename-1",
      botId: "1906706705",
      platform: "qq",
      chatKind: "group",
      chatLabel: "研发群",
      on: "all",
      retainHistory: true,
    });
    history.setPolicy(scopeKey, { retain: true });

    const capturedEnvelopes: Array<Record<string, unknown>> = [];
    const sessionListeners = new Set<(ev: { type: string; [k: string]: unknown }) => void>();
    const runner: WorldHostRunner = {
      statusOf: () => "idle",
      startTask: async (sid, records) => {
        const first = records[0] as
          | { payload?: { text?: string }; text?: string; content?: string | Array<{ type?: string; text?: string }> }
          | undefined;
        let rawJson: string | undefined;
        if (typeof first?.payload?.text === "string") {
          rawJson = first.payload.text;
        } else if (typeof first?.text === "string") {
          rawJson = first.text;
        } else if (typeof first?.content === "string") {
          rawJson = first.content;
        } else if (Array.isArray(first?.content)) {
          rawJson = first.content.find((p) => p.type === "text")?.text;
        }
        if (rawJson) {
          capturedEnvelopes.push(JSON.parse(rawJson) as Record<string, unknown>);
        }
        setTimeout(() => {
          for (const listener of sessionListeners) {
            listener({
              type: "server_event",
              event: "server_event",
              data: JSON.stringify({ type: "task_state", state: "running" }),
            });
            listener({
              type: "server_event",
              event: "server_event",
              data: JSON.stringify({ type: "task_state", state: "idle" }),
            });
          }
        }, 5);
        return { sessionId: sid, queued: false };
      },
      keepLoaded: () => {},
    };
    const sessions: WorldHostSessions = {
      findById: () => ({
        sessionId: "sess-rename-1",
        projectId: "proj-1",
        agentId: "agent-1",
        title: "研发群",
      }),
    };
    const channels: WorldHostChannels = {
      get: () => ({
        subscribe: (fn) => {
          sessionListeners.add(fn);
          return () => {
            sessionListeners.delete(fn);
          };
        },
      }),
    };

    let clock = Date.now() - 60_000;
    const controller = new WorldLiveController({
      worldState,
      messagingHistory: history,
      runner,
      sessions,
      channels,
      now: () => clock,
    });
    await controller.start();
    cleanups.push(() => controller.stop());

    // Turn 1: 小明 speaks
    await controller.ingestFrame({
      platform: "qq",
      botId: "1906706705",
      scopeKey,
      waitForReplyMs: 2_000,
      frame: {
        t: "GROUP_MESSAGE_CREATE",
        d: {
          id: "msg_r_1",
          group_openid: "G_RENAME",
          content: "第一句话",
          author: { member_openid: "u_qq_42", username: "小明" },
        },
      },
    });
    clock += 5_000;

    // Turn 2: same user_qq_42 renamed to 阿明
    await controller.ingestFrame({
      platform: "qq",
      botId: "1906706705",
      scopeKey,
      waitForReplyMs: 2_000,
      frame: {
        t: "GROUP_MESSAGE_CREATE",
        d: {
          id: "msg_r_2",
          group_openid: "G_RENAME",
          content: "我刚改名了",
          author: { member_openid: "u_qq_42", username: "阿明" },
        },
      },
    });
    clock += 5_000;

    // Turn 3: 阿明 speaks again (no previousSenderLabel noise)
    await controller.ingestFrame({
      platform: "qq",
      botId: "1906706705",
      scopeKey,
      waitForReplyMs: 2_000,
      frame: {
        t: "GROUP_MESSAGE_CREATE",
        d: {
          id: "msg_r_3",
          group_openid: "G_RENAME",
          content: "第三句话",
          author: { member_openid: "u_qq_42", username: "阿明" },
        },
      },
    });

    expect(capturedEnvelopes).toHaveLength(3);
    expect(capturedEnvelopes[0]?.senderLabel).toBe("小明");
    expect(capturedEnvelopes[0]?.previousSenderLabel).toBeUndefined();
    expect(capturedEnvelopes[1]?.senderLabel).toBe("阿明");
    expect(capturedEnvelopes[1]?.previousSenderLabel).toBe("小明");
    expect(capturedEnvelopes[2]?.senderLabel).toBe("阿明");
    expect(capturedEnvelopes[2]?.previousSenderLabel).toBeUndefined();

    // Read-time local DB history normalization: msg_r_1 stored as "小明" now reads as "阿明"
    const hist = await getScopeHistory(
      {
        worldState,
        messagingHistory: history,
        transportSupervisor: {
          getTransport: () => undefined,
          fetchRemoteHistory: async () => ({ supported: false, ok: false }),
        } as never,
      },
      scopeKey,
      { limit: 10 },
    );
    expect(hist.source).toBe("local_db");
    expect(hist.messages.map((m) => ({ id: m.eventId, label: m.senderLabel }))).toEqual([
      { id: "msg_r_1", label: "阿明" },
      { id: "msg_r_2", label: "阿明" },
      { id: "msg_r_3", label: "阿明" },
    ]);
  });

  it("remote history keeps live platform senderLabel instead of downgrading to an older local speaker cache", async () => {
    const { worldState, history } = createTempRepos("world-rename-remote-");
    const scopeKey = "discord/dc_bot_1/group/ch_1";

    worldState.upsertRecentSpeaker({
      platform: "discord",
      botId: "dc_bot_1",
      senderId: "dc_user_7",
      senderLabel: "旧名字",
      scopeKey,
      chatLabel: "#general",
      seenAt: new Date(Date.now() - 60_000).toISOString(),
    });

    const hist = await getScopeHistory(
      {
        worldState,
        messagingHistory: history,
        transportSupervisor: {
          getTransport: () => ({}),
          fetchRemoteHistory: async () => ({
            supported: true,
            ok: true,
            source: "remote" as const,
            messages: [
              {
                id: 1,
                scopeKey,
                eventId: "dc_m_1",
                platform: "discord" as const,
                senderId: "dc_user_7",
                senderLabel: "远端最新名字",
                direction: "inbound" as const,
                body: "hello from discord",
                createdAtMs: Date.now() - 120_000,
              },
            ],
          }),
        } as never,
      },
      scopeKey,
      { limit: 10 },
    );
    expect(hist.source).toBe("remote");
    expect(hist.messages[0]?.senderLabel).toBe("远端最新名字");
  });

  it("group-digest computeGroupStats merges messages from a renamed senderId into one speaker using latest label", () => {
    const t0 = Date.UTC(2026, 11, 24, 2, 0, 0);
    const stats = computeGroupStats(
      [
        {
          senderId: "u_42",
          senderLabel: "小明",
          direction: "inbound",
          body: "怎么配置 GitHub App 权限？",
          createdAtMs: t0,
        },
        {
          senderId: "u_42",
          senderLabel: "阿明",
          direction: "inbound",
          body: "我补充一下，刚才调整好配置准备继续",
          createdAtMs: t0 + 10_000,
        },
        {
          senderId: "u_42",
          senderLabel: "阿明",
          direction: "inbound",
          body: "现在刷新之后好了",
          createdAtMs: t0 + 20_000,
        },
        {
          senderId: "u_99",
          senderLabel: "小红",
          direction: "inbound",
          body: "太好了！",
          createdAtMs: t0 + 30_000,
        },
      ],
      { botName: "阿卡林酱" },
    );

    expect(stats.activeSpeakers).toBe(2);
    expect(stats.topSpeakers).toEqual([
      { name: "阿明", count: 3, share: 75 },
      { name: "小红", count: 1, share: 25 },
    ]);
    // Follow-up from same senderId ("阿明") did NOT falsely count as a different responder,
    // and the question attributes to latest label ("阿明")
    expect(stats.unansweredQuestions).toHaveLength(1);
    expect(stats.unansweredQuestions[0]?.speaker).toBe("阿明");
  });

  it("RefreshableTokenCache prevents stale in-flight re-poisoning on invalidate() and coalesces concurrent 403/401 refreshes", async () => {
    let nowMs = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    cleanups.push(() => nowSpy.mockRestore());

    const cache = new RefreshableTokenCache({ cooldownMs: 15_000, minTokenAgeMs: 5_000 });
    let resolveStale!: (v: { token: string; expiresAtMs: number }) => void;
    const stalePromise = new Promise<{ token: string; expiresAtMs: number }>((resolve) => {
      resolveStale = resolve;
    });

    // 1. Start slow token fetch (epoch 0), invalidate mid-flight (epoch 1), start fresh fetch (epoch 1)
    const pStale = cache.acquire(() => stalePromise);
    cache.invalidate();
    let fetchCount = 0;
    const freshFetcher = async () => {
      fetchCount += 1;
      return { token: `tok_fresh_${fetchCount}`, expiresAtMs: nowMs + 3600_000 };
    };
    const freshSnap = await cache.acquire(freshFetcher);
    expect(freshSnap.token).toBe("tok_fresh_1");
    expect(fetchCount).toBe(1);

    // Stale epoch-0 fetch finally resolves — MUST NOT overwrite cached tok_fresh_1!
    resolveStale({ token: "tok_stale_0", expiresAtMs: nowMs + 3600_000 });
    await pStale;
    const afterStale = await cache.acquire(freshFetcher);
    expect(afterStale.token).toBe("tok_fresh_1");
    expect(fetchCount).toBe(1);

    // 2. Concurrent 403 callers on aged tok_fresh_1 coalesce onto ONE refresh (no double mint, both succeed!)
    nowMs += 30_000;
    const actionA = cache.decideRetry(afterStale, "permission");
    expect(actionA).toBe("refresh");
    const refreshA = cache.acquire(freshFetcher, { forceRefresh: true });
    // Second concurrent 403 arrives while refreshA is in flight (epoch already incremented)
    const actionB = cache.decideRetry(afterStale, "permission");
    expect(actionB).toBe("use_latest");
    const refreshB = cache.acquire(freshFetcher, { forceRefresh: false });
    const [snapA, snapB] = await Promise.all([refreshA, refreshB]);
    expect(snapA.token).toBe("tok_fresh_2");
    expect(snapB.token).toBe("tok_fresh_2");
    expect(fetchCount).toBe(2);
  });

  it("prevents cross-scope nickname leaks, preserves rename across non-mention skips, and handles stats.mjs edge cases", async () => {
    const { worldState, history } = createTempRepos("world-rename-scope-isolation-");
    const scopeA = "qq/1906706705/group/G_A";
    const scopeB = "qq/1906706705/group/G_B";

    // 1. Cross-scope nicknames: Group A "Alice-Private" vs Group B "Alice-Work" -> NO previousSenderLabel leak!
    const a1 = worldState.upsertRecentSpeaker({
      platform: "qq",
      botId: "1906706705",
      senderId: "u_cross",
      senderLabel: "Alice-Private",
      scopeKey: scopeA,
      chatLabel: "私密群 A",
    });
    expect(a1.previousSenderLabel).toBeUndefined();
    const b1 = worldState.upsertRecentSpeaker({
      platform: "qq",
      botId: "1906706705",
      senderId: "u_cross",
      senderLabel: "Alice-Work",
      scopeKey: scopeB,
      chatLabel: "工作群 B",
    });
    expect(b1.previousSenderLabel).toBeUndefined();

    // Local history in Group A MUST NOT have existing "Alice-Private" overwritten by Group B's "Alice-Work"
    history.setPolicy(scopeA, { retain: true });
    history.append(
      {
        scopeKey: scopeA,
        eventId: "ev_a_1",
        platform: "qq",
        senderId: "u_cross",
        senderLabel: "Alice-Private",
        direction: "inbound",
        body: "group A message",
        createdAtMs: Date.now() - 5_000,
      },
      Date.now() - 5_000,
    );
    const histA = await getScopeHistory(
      {
        worldState,
        messagingHistory: history,
        transportSupervisor: {
          getTransport: () => undefined,
          fetchRemoteHistory: async () => ({ supported: false, ok: false }),
        } as never,
      },
      scopeA,
      { limit: 10 },
    );
    expect(histA.messages[0]?.senderLabel).toBe("Alice-Private");

    // 2. Non-mention rename retention in an `on: "mention"` group
    worldState.upsertAccount({
      name: "qq-mention",
      platform: "qq",
      botId: "1906706705",
      botLabel: "阿卡林酱",
      agentId: "agent-1",
    });
    worldState.upsertBinding({
      name: "qq-mention-b",
      scopeKey: scopeB,
      sessionId: "sess-mention-b",
      botId: "1906706705",
      platform: "qq",
      chatKind: "group",
      chatLabel: "工作群 B",
      on: "mention",
      retainHistory: true,
    });
    const captured: Array<Record<string, unknown>> = [];
    const listeners = new Set<(ev: { type: string; [k: string]: unknown }) => void>();
    let clock = Date.now() - 30_000;
    const mentionRunner: WorldHostRunner = {
      statusOf: () => "idle",
      keepLoaded: () => {},
      startTask: async (sid, records) => {
        const first = records[0] as { payload?: { text?: string } } | undefined;
        if (first?.payload?.text) captured.push(JSON.parse(first.payload.text) as Record<string, unknown>);
        setTimeout(() => {
          for (const fn of listeners) {
            fn({ type: "server_event", event: "server_event", data: JSON.stringify({ type: "task_state", state: "running" }) });
            fn({ type: "server_event", event: "server_event", data: JSON.stringify({ type: "task_state", state: "idle" }) });
          }
        }, 5);
        return { sessionId: sid, queued: false };
      },
    };
    const mentionChannels: WorldHostChannels = {
      get: () => ({
        subscribe: (fn) => {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
      }),
    };
    const ctrl = new WorldLiveController({
      worldState,
      messagingHistory: history,
      runner: mentionRunner,
      sessions: {
        findById: () => ({ sessionId: "sess-mention-b", projectId: "p1", agentId: "agent-1", title: "工作群 B" }),
      },
      channels: mentionChannels,
      now: () => clock,
    });
    await ctrl.start();
    cleanups.push(() => ctrl.stop());

    // u_mention speaks in scopeB as "旧名" (non-mention)
    await ctrl.ingestFrame({
      platform: "qq",
      botId: "1906706705",
      scopeKey: scopeB,
      frame: { t: "GROUP_MESSAGE_CREATE", d: { id: "m_nm_1", group_openid: "G_B", content: "hi", author: { member_openid: "u_mention", username: "旧名" } } },
    });
    clock += 2_000;
    // u_mention renames to "新名" and posts a non-mention message (skipped with not_mentioned)
    const skipRes = await ctrl.ingestFrame({
      platform: "qq",
      botId: "1906706705",
      scopeKey: scopeB,
      frame: { t: "GROUP_MESSAGE_CREATE", d: { id: "m_nm_2", group_openid: "G_B", content: "随便聊聊", author: { member_openid: "u_mention", username: "新名" } } },
    });
    expect(skipRes.outcome).toBe("ignored");
    clock += 2_000;
    // u_mention @bots on the next message -> MUST still receive previousSenderLabel: "旧名"!
    await ctrl.ingestFrame({
      platform: "qq",
      botId: "1906706705",
      scopeKey: scopeB,
      waitForReplyMs: 2_000,
      frame: { t: "GROUP_AT_MESSAGE_CREATE", d: { id: "m_at_3", group_openid: "G_B", content: "帮我查一下", author: { member_openid: "u_mention", username: "新名" } } },
    });
    expect(captured).toHaveLength(1);
    expect(captured[0]?.senderLabel).toBe("新名");
    expect(captured[0]?.previousSenderLabel).toBe("旧名");

    // 3. group-digest stats.mjs: missing-timestamp & empty-label messages never downgrade explicit latest label,
    // and bot placeholder messages never enter unansweredQuestions
    const t0 = Date.UTC(2026, 11, 24, 3, 0, 0);
    const stats = computeGroupStats(
      [
        { senderId: "u_edge", senderLabel: "阿明", direction: "inbound", body: "带时间戳的新名消息", createdAtMs: t0 + 10_000 },
        { senderId: "u_edge", senderLabel: "小明", direction: "inbound", body: "无时间戳旧名消息" },
        { senderId: "u_edge", direction: "inbound", body: "无昵称的更新消息", createdAtMs: t0 + 20_000 },
        { senderId: "legacy_bot", senderLabel: "机器人回复", direction: "inbound", body: "请问需要帮忙吗？", createdAtMs: t0 + 30_000 },
      ],
      { botName: "阿卡林酱" },
    );
    expect(stats.topSpeakers.find((s: { name: string }) => s.name === "阿明")?.count).toBe(3);
    expect(stats.unansweredQuestions).toHaveLength(0);
  });

  it("GitHubWorldTransport.invalidateAuthCache() clears discussionsUnavailableByRepo and GitHubAuthClient respects Retry-After 403", async () => {
    const { privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    let tokenCalls = 0;
    const { baseUrl } = await startMockServer((req, res) => {
      if (req.url === "/app/installations/999/access_tokens" && req.method === "POST") {
        tokenCalls += 1;
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ token: `ghs_ra_v${tokenCalls}`, expires_at: new Date(Date.now() + 3600_000).toISOString() }));
        return;
      }
      res.writeHead(403, { "content-type": "application/json", "retry-after": "60" });
      res.end(JSON.stringify({ message: "Secondary rate limit" }));
    });
    const auth = new GitHubAuthClient({
      apiBaseUrl: baseUrl,
      credentials: { appId: "123", installationId: "999", privateKeyPem: privateKey },
      permissionRefreshCooldownMs: 0,
    });
    const res = await auth.fetchWithAuth(`${baseUrl}/repos/a/b/issues`);
    expect(res.status).toBe(403);
    expect(tokenCalls).toBe(1); // Retry-After 403 skipped token refresh

    const gh = new GitHubWorldTransport({
      botId: "gh-disc",
      credentials: { appId: "123", installationId: "999", privateKeyPem: privateKey },
      endpoints: { apiBaseUrl: baseUrl },
      callbacks: { onInbound: async () => {} },
    });
    (gh as unknown as { discussionsUnavailableByRepo: Map<string, string> }).discussionsUnavailableByRepo.set("acme/demo", "403");
    expect(gh.getDiscussionsDiagnostics()).toEqual({ "acme/demo": "403" });
    gh.invalidateAuthCache();
    expect(gh.getDiscussionsDiagnostics()).toEqual({});
  });
});
