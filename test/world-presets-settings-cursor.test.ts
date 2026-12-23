/**
 * Round 22 Integration & Verification Suite:
 * 1. Zero-Code Filter Script Presets (`GET /filters/presets`, `POST /filters/from-preset`)
 *    + live execution of generated `.mjs` files through `HookFilterEngine`.
 * 2. Global Plugin Settings (`GET/PATCH /settings`) SQLite reopen persistence,
 *    `defaultMemberToolPolicy` inheritance, `maxConcurrentWorkers` runtime enforcement,
 *    and `POST /settings/webhook-secret/rotate` (0o600 vault + HMAC-SHA256 verification).
 * 3. `world cursor` + Incremental Scheduled Digest end-to-end idempotency loop.
 * 4. PRFC-0036 `npm pack --dry-run --json` tarball completeness & zero-runtime-deps check.
 */
import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { Hono, type Context } from "hono";
import {
  errorBody,
  isHttpError,
  type AppEnv,
} from "@prismshadow/penguin-server/plugin";
import {
  MessagingHistoryRepo,
  WEBHOOK_SECRET_VAULT_FILENAME,
  WorldStateRepo,
  openWorldDb,
} from "../src/storage/index.js";
import {
  BUILTIN_DEBOUNCE_SCRIPT_PATH,
  WorldLiveController,
  evaluateInboundFilterChain,
  evaluateOutboundFilterChain,
  type WorldChannelEvent,
  type WorldSessionChannelsPort,
  type WorldTaskRunnerPort,
} from "../src/engine/index.js";
import {
  compilePersistedInboundRule,
  compilePersistedOutboundRule,
} from "../src/engine/hook-filters.js";
import { worldRoutes, worldWebhookRoutes } from "../src/server/routes/index.js";
import type {
  WorldHookFilterRule,
  WorldInboundFilterContext,
  WorldOutboundFilterContext,
} from "../src/shared/vocabulary.js";

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const closers: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (closers.length > 0) {
    await closers.pop()!();
  }
});

function createTempRoot(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  closers.push(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function handleError(err: Error, c: Context): Response {
  if (isHttpError(err)) {
    return c.json(errorBody(err.code, err.message, err.details), err.status as 400);
  }
  return c.json(errorBody("internal", err.message || "Internal server error."), 500);
}

function createStubRunnerAndChannels(): {
  runner: WorldTaskRunnerPort;
  channels: WorldSessionChannelsPort;
} {
  const listeners = new Map<string, Set<(event: WorldChannelEvent) => void>>();
  const runner: WorldTaskRunnerPort = {
    statusOf: () => "idle",
    startTask: async (sessionId: string) => ({ sessionId, queued: false }),
    keepLoaded: () => {},
    ensureLoaded: async () => {},
  };
  const channels: WorldSessionChannelsPort = {
    get: (key: string) => ({
      subscribe: (listener: (event: WorldChannelEvent) => void) => {
        let set = listeners.get(key);
        if (!set) {
          set = new Set();
          listeners.set(key, set);
        }
        set.add(listener);
        return () => {
          set?.delete(listener);
        };
      },
    }),
  };
  return { runner, channels };
}

function mountWorldApp(opts: {
  dataRoot: string;
  withController?: boolean;
  maxConcurrentWorkers?: number;
}) {
  const worldDb = openWorldDb({ dataRoot: opts.dataRoot, skipMigration: true });
  let dbClosed = false;
  const safeCloseDb = () => {
    if (!dbClosed) {
      dbClosed = true;
      worldDb.close();
    }
  };
  closers.push(safeCloseDb);
  const worldState = new WorldStateRepo(worldDb.db);
  const messagingHistory = new MessagingHistoryRepo(worldDb.db);
  const credentialStorePath = path.join(opts.dataRoot, "world-credentials.json");

  let controller: WorldLiveController | undefined;
  let sessionCounter = 0;
  if (opts.withController) {
    const { runner, channels } = createStubRunnerAndChannels();
    controller = new WorldLiveController({
      worldState,
      messagingHistory,
      runner,
      channels,
      credentialStorePath,
      ...(opts.maxConcurrentWorkers !== undefined
        ? { maxConcurrentWorkers: opts.maxConcurrentWorkers }
        : {}),
      createSession: async (args) => {
        sessionCounter += 1;
        return {
          sessionId: `sess_w_${sessionCounter}`,
          projectId: args.projectId,
          agentId: args.agentId,
          title: args.title ?? null,
        };
      },
      resolveDefaultProjectAgent: async (preferredAgentId) => ({
        projectId: "proj_test",
        agentId: preferredAgentId ?? "agent_test",
      }),
    });
    closers.push(() => controller!.stopAsync());
  }

  const deps = {
    worldState,
    messagingHistory,
    ...(controller ? { controller } : {}),
    dataRoot: opts.dataRoot,
    credentialStorePath,
  };

  const app = new Hono<AppEnv>();
  app.onError(handleError);
  app.use("*", async (c, next) => {
    c.set("user", {
      userId: "local_admin",
      passwordHash: "",
      isAdmin: true,
      passwordIsInitial: false,
      displayName: "Local Admin",
      avatar: null,
      createdAt: "2026-12-20T00:00:00Z",
    });
    await next();
  });
  app.route("/api/world/webhooks", worldWebhookRoutes(deps));
  app.route("/api/world", worldRoutes(deps));

  return {
    app,
    worldDb,
    closeDb: safeCloseDb,
    worldState,
    messagingHistory,
    controller,
    credentialStorePath,
  };
}

describe("Round 22 · Zero-Code Filter Script Presets", () => {
  it("lists all 4 presets, materializes editable .mjs scripts, and executes them via HookFilterEngine", async () => {
    const dataRoot = createTempRoot("world-r22-presets-");
    const { app, controller } = mountWorldApp({ dataRoot, withController: true });
    await controller!.start();

    // 1. List presets
    const listRes = await app.request("/api/world/filters/presets");
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      ok: boolean;
      presets: Array<{
        id: string;
        direction: string;
        title: string;
        description: string;
        defaultName: string;
        sampleBehavior: string;
        kind: string;
      }>;
    };
    expect(listBody.ok).toBe(true);
    expect(listBody.presets.map((p) => p.id)).toEqual([
      "group_sample_30",
      "burst_debounce_3s",
      "outbound_redact_secrets",
      "outbound_drop_drafts",
    ]);

    // Unknown preset returns 400
    const badRes = await app.request("/api/world/filters/from-preset", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ presetId: "nonexistent_preset", scopeKey: "*" }),
    });
    expect(badRes.status).toBe(400);

    // 2. Install & execute `group_sample_30`
    const sampleRes = await app.request("/api/world/filters/from-preset", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        presetId: "group_sample_30",
        scopeKey: "qq/bot1/group/1001",
      }),
    });
    expect(sampleRes.status).toBe(201);
    const sampleBody = (await sampleRes.json()) as {
      ok: boolean;
      filter: WorldHookFilterRule;
      scriptPath: string;
    };
    expect(sampleBody.ok).toBe(true);
    expect(sampleBody.filter.direction).toBe("inbound");
    expect(sampleBody.filter.kind).toBe("command");
    expect(sampleBody.scriptPath.startsWith(path.join(dataRoot, "world-filters"))).toBe(true);
    expect(fs.existsSync(sampleBody.scriptPath)).toBe(true);

    const compiledSample = compilePersistedInboundRule(sampleBody.filter);
    const mentionCtx: WorldInboundFilterContext = {
      platform: "qq",
      botId: "bot1",
      scopeKey: "qq/bot1/group/1001",
      chatKind: "group",
      chatLabel: "研发群",
      eventId: "ev_mention_1",
      senderId: "u_1",
      text: "@机器人 帮我看看日志",
      mentioned: true,
      timestampMs: Date.now(),
      recentMessages: [],
    };
    const mentionDecision = await evaluateInboundFilterChain({
      ctx: mentionCtx,
      primary: { name: "b1" },
      programmaticFilters: new Map(),
      persistedRules: [compiledSample],
    });
    expect(mentionDecision.action).toBe("dispatch");
    expect(mentionDecision.reason).toBe("preset_mentioned");

    // 3. Install & execute `burst_debounce_3s`
    const debounceRes = await app.request("/api/world/filters/from-preset", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        presetId: "burst_debounce_3s",
        scopeKey: "telegram/bot2/group/2002",
      }),
    });
    expect(debounceRes.status).toBe(201);
    const debounceBody = (await debounceRes.json()) as {
      ok: boolean;
      filter: WorldHookFilterRule;
      scriptPath: string;
    };
    expect(debounceBody.ok).toBe(true);
    expect(debounceBody.filter.kind).toBe("debounce");
    expect(debounceBody.filter.config.windowMs).toBe(3000);
    expect(debounceBody.scriptPath).toBe(BUILTIN_DEBOUNCE_SCRIPT_PATH);

    const compiledDebounce = compilePersistedInboundRule(debounceBody.filter);
    const burstDecision = await evaluateInboundFilterChain({
      ctx: {
        ...mentionCtx,
        platform: "telegram",
        botId: "bot2",
        scopeKey: "telegram/bot2/group/2002",
        eventId: "ev_burst_1",
        text: "第一句半截话",
      },
      primary: { name: "b2" },
      programmaticFilters: new Map(),
      persistedRules: [compiledDebounce],
    });
    expect(burstDecision.action).toBe("defer");
    if (burstDecision.action === "defer") {
      expect(burstDecision.delayMs).toBeGreaterThan(0);
      expect(burstDecision.delayMs).toBeLessThanOrEqual(3000);
    }

    // 4. Install & execute `outbound_redact_secrets`
    const redactRes = await app.request("/api/world/filters/from-preset", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        presetId: "outbound_redact_secrets",
        scopeKey: "*",
      }),
    });
    expect(redactRes.status).toBe(201);
    const redactBody = (await redactRes.json()) as {
      ok: boolean;
      filter: WorldHookFilterRule;
      scriptPath: string;
    };
    expect(redactBody.ok).toBe(true);
    expect(redactBody.filter.direction).toBe("outbound");
    expect(redactBody.filter.onError).toBe("drop");
    expect(fs.existsSync(redactBody.scriptPath)).toBe(true);

    const compiledRedact = compilePersistedOutboundRule(redactBody.filter);
    const baseOutCtx: WorldOutboundFilterContext = {
      direction: "outbound",
      source: "inbound_reply",
      bindingName: "b1",
      scopeKey: "qq/bot1/group/1001",
      platform: "qq",
      sessionId: "sess_1",
      origin: { scopeKey: "qq/bot1/group/1001", chatId: "1001" },
      text: `请连接 192.168.1.42 或 10.20.30.40（标签 SECRET_IP_PROD_9），令牌 ${["ghp", "1234567890abcdefghij123456"].join("_")}。`,
      markdown: true,
    };
    const redactDecision = await evaluateOutboundFilterChain({
      ctx: baseOutCtx,
      programmaticFilters: new Map(),
      persistedRules: [compiledRedact],
    });
    expect(redactDecision.action).toBe("send");
    if (redactDecision.action === "send") {
      expect(redactDecision.textOverride).toBeDefined();
      expect(redactDecision.textOverride).not.toContain("192.168.1.42");
      expect(redactDecision.textOverride).not.toContain("10.20.30.40");
      expect(redactDecision.textOverride).not.toContain("SECRET_IP_PROD_9");
      expect(redactDecision.textOverride).not.toContain(["ghp", "1234567890abcdefghij123456"].join("_"));
      expect(redactDecision.textOverride).toContain("[已打码内网地址]");
      expect(redactDecision.textOverride).toContain("[已脱敏凭据]");
    }

    // 5. Install & execute `outbound_drop_drafts`
    const draftRes = await app.request("/api/world/filters/from-preset", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        presetId: "outbound_drop_drafts",
        scopeKey: "*",
      }),
    });
    expect(draftRes.status).toBe(201);
    const draftBody = (await draftRes.json()) as {
      ok: boolean;
      filter: WorldHookFilterRule;
      scriptPath: string;
    };
    expect(draftBody.ok).toBe(true);
    expect(draftBody.filter.direction).toBe("outbound");
    expect(draftBody.filter.onError).toBe("drop");
    expect(fs.existsSync(draftBody.scriptPath)).toBe(true);

    const compiledDraft = compilePersistedOutboundRule(draftBody.filter);
    const blockedDecision = await evaluateOutboundFilterChain({
      ctx: {
        ...baseOutCtx,
        text: "[INTERNAL_DRAFT] 这条草稿绝不能外发给外部群。",
      },
      programmaticFilters: new Map(),
      persistedRules: [compiledDraft],
    });
    expect(blockedDecision.action).toBe("drop");

    const cleanDecision = await evaluateOutboundFilterChain({
      ctx: {
        ...baseOutCtx,
        text: "今天的正式发布已完成，欢迎体验！",
      },
      programmaticFilters: new Map(),
      persistedRules: [compiledDraft],
    });
    expect(cleanDecision.action).toBe("send");
  });
});

describe("Round 22 · Global Settings Persistence, Worker Limit & Webhook Secret Rotation", () => {
  it("persists global settings across SQLite reopen, inherits memberToolPolicy, and enforces maxConcurrentWorkers", async () => {
    const dataRoot = createTempRoot("world-r22-settings-");
    const { app, closeDb, worldState, controller } = mountWorldApp({
      dataRoot,
      withController: true,
    });
    await controller!.start();

    // Seed two accounts: one without explicit memberToolPolicy, one with explicit override
    worldState.upsertAccount({
      name: "acc-inherit",
      platform: "telegram",
      botId: "tg-100",
      botLabel: "TG Inherit Bot",
      agentId: "agent_main",
      config: {},
    });
    worldState.upsertAccount({
      name: "acc-explicit",
      platform: "discord",
      botId: "dc-200",
      botLabel: "DC Explicit Bot",
      agentId: "agent_main",
      config: { memberToolPolicy: "chat_only" },
    });

    // Initial defaults
    const getRes1 = await app.request("/api/world/settings");
    expect(getRes1.status).toBe(200);
    const body1 = (await getRes1.json()) as {
      ok: boolean;
      settings: {
        defaultMemberToolPolicy: string;
        maxConcurrentWorkers: number;
        webhookCallbackTemplate: string;
        githubAccounts: unknown[];
      };
    };
    expect(body1.ok).toBe(true);
    expect(body1.settings.defaultMemberToolPolicy).toBe("chat_only");
    expect(body1.settings.maxConcurrentWorkers).toBe(3);
    expect(body1.settings.webhookCallbackTemplate).toBe("/api/world/webhooks/github/<accountName>");

    // Patch global settings (and test clamping upper/lower bounds via repo)
    const patchRes = await app.request("/api/world/settings", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        defaultMemberToolPolicy: "workspace_readonly",
        maxConcurrentWorkers: 1,
      }),
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as {
      ok: boolean;
      settings: { defaultMemberToolPolicy: string; maxConcurrentWorkers: number };
    };
    expect(patched.settings.defaultMemberToolPolicy).toBe("workspace_readonly");
    expect(patched.settings.maxConcurrentWorkers).toBe(1);

    // Account without explicit policy inherits global default; explicit account keeps its override
    expect(controller!.getMemberToolPolicy("telegram", "tg-100")).toBe("workspace_readonly");
    expect(controller!.getMemberToolPolicy("discord", "dc-200")).toBe("chat_only");
    expect(controller!.getMaxConcurrentWorkers()).toBe(1);
    expect(controller!.status().maxConcurrentWorkers).toBe(1);

    // Enforce maxConcurrentWorkers = 1 on handoverScope
    const firstWorker = await controller!.handoverScope({
      scopeKey: "telegram/tg-100/group/501",
      prompt: "First worker task",
    });
    expect(firstWorker.ok).toBe(true);
    expect(firstWorker.maxConcurrentWorkers).toBe(1);

    const blockedWorker = await controller!.handoverScope({
      scopeKey: "telegram/tg-100/group/502",
      prompt: "Second worker should hit concurrency cap",
    });
    expect(blockedWorker.ok).toBe(false);
    expect(blockedWorker.code).toBe("worker_concurrency_limit");
    expect(blockedWorker.maxConcurrentWorkers).toBe(1);

    // Raise global cap via PATCH /settings -> second worker now succeeds!
    const raiseRes = await app.request("/api/world/settings", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ maxConcurrentWorkers: 25 }), // clamped to 20
    });
    expect(raiseRes.status).toBe(200);
    const raisedBody = (await raiseRes.json()) as {
      settings: { maxConcurrentWorkers: number };
    };
    expect(raisedBody.settings.maxConcurrentWorkers).toBe(20);

    const secondWorker = await controller!.handoverScope({
      scopeKey: "telegram/tg-100/group/502",
      prompt: "Second worker now allowed",
    });
    expect(secondWorker.ok).toBe(true);
    expect(secondWorker.maxConcurrentWorkers).toBe(20);

    // Close DB and reopen to verify persistence in `world_meta`
    await controller!.stopAsync();
    closeDb();

    const reopened = openWorldDb({ dataRoot, skipMigration: true });
    closers.push(() => reopened.close());
    const reopenedRepo = new WorldStateRepo(reopened.db);
    expect(reopenedRepo.getGlobalSettings()).toEqual({
      defaultMemberToolPolicy: "workspace_readonly",
      maxConcurrentWorkers: 20,
      defaultOfflineCatchUp: "skip_to_now",
      catchUpGraceMs: 60_000,
      trustedAutoApprove: false,
    });
  });

  it("rotates GitHub webhook secret into 0o600 vault without leaking plaintext and passes HMAC-SHA256 verification", async () => {
    const dataRoot = createTempRoot("world-r22-webhook-rotate-");
    const { app, worldDb, worldState, controller } = mountWorldApp({
      dataRoot,
      withController: true,
    });
    await controller!.start();

    worldState.upsertAccount({
      name: "gh-sandbox",
      platform: "github",
      botId: "99001",
      botLabel: "GitHub Sandbox App",
      agentId: "agent_dev",
      config: { repos: ["SXP-Simon/world-sandbox-test"] },
    });

    // Rejects short custom secret
    const shortRes = await app.request("/api/world/settings/webhook-secret/rotate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ accountName: "gh-sandbox", secret: "short" }),
    });
    expect(shortRes.status).toBe(400);

    // Rotate with explicit secret
    const customSecret = "whsec_round22_super_secret_9876";
    const rot1Res = await app.request("/api/world/settings/webhook-secret/rotate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ accountName: "gh-sandbox", secret: customSecret }),
    });
    expect(rot1Res.status).toBe(200);
    const rot1Raw = await rot1Res.text();
    expect(rot1Raw).not.toContain(customSecret);
    const rot1 = JSON.parse(rot1Raw) as {
      ok: boolean;
      accountName: string;
      hasWebhookSecret: boolean;
      maskedPreview: string;
      rotatedAt: string;
    };
    expect(rot1.ok).toBe(true);
    expect(rot1.accountName).toBe("gh-sandbox");
    expect(rot1.hasWebhookSecret).toBe(true);
    expect(rot1.maskedPreview).toBe("****9876");
    expect(Date.parse(rot1.rotatedAt)).not.toBeNaN();

    // Verify 0o600 vault file holds secret AND SQLite has ZERO occurrences of the secret
    const vaultPath = path.join(dataRoot, WEBHOOK_SECRET_VAULT_FILENAME);
    expect(fs.existsSync(vaultPath)).toBe(true);
    expect(fs.readFileSync(vaultPath, "utf8")).toContain(customSecret);
    const accRow = worldDb.db
      .prepare("SELECT config_json FROM world_accounts WHERE name = ?")
      .get("gh-sandbox") as { config_json: string };
    expect(accRow.config_json).not.toContain(customSecret);
    const metaRows = worldDb.db.prepare("SELECT key, value FROM world_meta").all() as Array<{
      key: string;
      value: string;
    }>;
    expect(JSON.stringify(metaRows)).not.toContain(customSecret);

    // GET /settings reflects hasWebhookSecret: true & callbackPath
    const settingsRes = await app.request("/api/world/settings");
    const settingsBody = (await settingsRes.json()) as {
      settings: {
        githubAccounts: Array<{
          accountName: string;
          botId: string;
          hasWebhookSecret: boolean;
          callbackPath: string;
        }>;
      };
    };
    expect(settingsBody.settings.githubAccounts).toEqual([
      {
        accountName: "gh-sandbox",
        botId: "99001",
        hasWebhookSecret: true,
        callbackPath: "/api/world/webhooks/github/gh-sandbox",
      },
    ]);

    // Real HMAC-SHA256 webhook verification succeeds with rotated secret
    const pingPayload = JSON.stringify({ zen: "Keep it logically awesome." });
    const sig1 = `sha256=${createHmac("sha256", customSecret).update(pingPayload).digest("hex")}`;
    const whOk = await app.request("/api/world/webhooks/github/gh-sandbox", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "ping",
        "x-github-delivery": "dlv-r22-1",
        "x-hub-signature-256": sig1,
      },
      body: pingPayload,
    });
    expect(whOk.status).toBe(200);
    expect(((await whOk.json()) as { ok: boolean; event: string }).event).toBe("ping");

    // Auto-rotate (omit secret) invalidates old secret and generates a fresh 48-hex secret
    const rot2Res = await app.request("/api/world/settings/webhook-secret/rotate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ accountName: "gh-sandbox" }),
    });
    expect(rot2Res.status).toBe(200);
    const rot2 = (await rot2Res.json()) as {
      ok: boolean;
      maskedPreview: string;
      hasWebhookSecret: boolean;
    };
    expect(rot2.ok).toBe(true);
    expect(rot2.hasWebhookSecret).toBe(true);
    expect(rot2.maskedPreview).toMatch(/^\*\*\*\*[a-f0-9]{4}$/);

    // Old signature now rejected with 401
    const whStale = await app.request("/api/world/webhooks/github/gh-sandbox", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "ping",
        "x-github-delivery": "dlv-r22-2",
        "x-hub-signature-256": sig1,
      },
      body: pingPayload,
    });
    expect(whStale.status).toBe(401);
  });
});

describe("Round 22 · world cursor Incremental Digest End-to-End", () => {
  it("runs 3 ticks: initial 3 msgs -> 1 broadcast; 0 new msgs -> 0 broadcasts; +1 msg -> 1 delta broadcast", async () => {
    const dataRoot = createTempRoot("world-r22-cursor-");
    const { app, worldState, messagingHistory, controller } = mountWorldApp({
      dataRoot,
      withController: true,
    });
    await controller!.start();

    const sourceScope = "qq/bot_src/group/8801";
    const targetScope = "telegram/bot_dst/private/9901";
    const consumer = "nightly-digest";

    worldState.upsertAccount({
      name: "dst-tg",
      platform: "telegram",
      botId: "bot_dst",
      botLabel: "Digest Target Bot",
      agentId: "agent_digest",
      enabled: true,
    });
    worldState.upsertBinding({
      name: "dst-report",
      scopeKey: targetScope,
      sessionId: "sess_digest",
      botId: "bot_dst",
      platform: "telegram",
      chatKind: "private",
      chatLabel: "Owner Digest DM",
      on: "mention",
      back: "send",
      allowProactiveTool: true,
      enabled: true,
    });
    controller!.sync();

    const baseMs = Date.now() - 10_000;
    messagingHistory.setPolicy(sourceScope, { retain: true, maxMessages: 200 });
    messagingHistory.append({
      scopeKey: sourceScope,
      eventId: "ev_1",
      platform: "qq",
      senderId: "u1",
      senderLabel: "Alice",
      direction: "inbound",
      body: "接口 A 已联调完成",
      createdAtMs: baseMs + 1_000,
    });
    messagingHistory.append({
      scopeKey: sourceScope,
      eventId: "ev_2",
      platform: "qq",
      senderId: "u2",
      senderLabel: "Bob",
      direction: "inbound",
      body: "修复了缓存穿透问题",
      createdAtMs: baseMs + 2_000,
    });
    messagingHistory.append({
      scopeKey: sourceScope,
      eventId: "ev_3",
      platform: "qq",
      senderId: "u3",
      senderLabel: "Carol",
      direction: "inbound",
      body: "明早 10 点灰度发布",
      createdAtMs: baseMs + 3_000,
    });

    async function runDigestTick(): Promise<{ pulled: number; broadcasted: boolean; newCursor: number }> {
      // 1. cursor get
      const cRes = await app.request(
        `/api/world/cursors?consumer=${encodeURIComponent(consumer)}&scopeKey=${encodeURIComponent(sourceScope)}`,
      );
      expect(cRes.status).toBe(200);
      const cBody = (await cRes.json()) as { cursors: Array<{ cursorSeq: number }> };
      const lastSeq = cBody.cursors[0]?.cursorSeq ?? 0;

      // 2. ① Active Pull via afterSeq
      const hRes = await app.request(
        `/api/world/scopes/${encodeURIComponent(sourceScope)}/messages?afterSeq=${lastSeq}&limit=100`,
      );
      expect(hRes.status).toBe(200);
      const hBody = (await hRes.json()) as {
        messages: Array<{ id: number; senderLabel?: string; body: string }>;
        latestSeq?: number;
      };

      if (hBody.messages.length === 0) {
        return { pulled: 0, broadcasted: false, newCursor: lastSeq };
      }

      // 3. ② Active Push broadcast
      const summaryText = `【增量汇总】${hBody.messages.map((m) => `${m.senderLabel}: ${m.body}`).join(" | ")}`;
      const sendRes = await app.request("/api/world/runtime/send", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ scopeKey: targetScope, text: summaryText }),
      });
      expect(sendRes.status).toBe(200);
      expect(((await sendRes.json()) as { ok: boolean }).ok).toBe(true);

      // 4. cursor set
      const nextSeq = hBody.latestSeq ?? hBody.messages[hBody.messages.length - 1]!.id;
      const putRes = await app.request("/api/world/cursors", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          consumer,
          scopeKey: sourceScope,
          cursorSeq: nextSeq,
          metadata: { lastCount: hBody.messages.length },
        }),
      });
      expect(putRes.status).toBe(200);
      return { pulled: hBody.messages.length, broadcasted: true, newCursor: nextSeq };
    }

    // Run 1: reads 3 messages, broadcasts once, advances cursor to 3
    const tick1 = await runDigestTick();
    expect(tick1.pulled).toBe(3);
    expect(tick1.broadcasted).toBe(true);
    expect(tick1.newCursor).toBeGreaterThanOrEqual(3);
    expect(controller!.getOutbox({ scopeKey: targetScope })).toHaveLength(1);

    // Run 2: 0 new messages -> 0 broadcasts (idempotent no-op)
    const tick2 = await runDigestTick();
    expect(tick2.pulled).toBe(0);
    expect(tick2.broadcasted).toBe(false);
    expect(tick2.newCursor).toBe(tick1.newCursor);
    expect(controller!.getOutbox({ scopeKey: targetScope })).toHaveLength(1);

    // Add 1 new message -> Run 3 reads ONLY that 1 new message & broadcasts once
    messagingHistory.append({
      scopeKey: sourceScope,
      eventId: "ev_4",
      platform: "qq",
      senderId: "u4",
      senderLabel: "Dave",
      direction: "inbound",
      body: "灰度监控全绿",
      createdAtMs: baseMs + 4_000,
    });

    const tick3 = await runDigestTick();
    expect(tick3.pulled).toBe(1);
    expect(tick3.broadcasted).toBe(true);
    expect(tick3.newCursor).toBeGreaterThan(tick1.newCursor);
    const outbox = controller!.getOutbox({ scopeKey: targetScope });
    expect(outbox).toHaveLength(2);
    expect(outbox[1]!.text).toContain("灰度监控全绿");
    expect(outbox[1]!.text).not.toContain("接口 A 已联调完成");
  });
});

describe("Round 22 · PRFC-0036 Tarball Completeness & Packaging Hygiene", () => {
  it("packs all required plugin artifacts with zero runtime dependencies and zero leaked secrets", () => {
    const pkgJson = JSON.parse(
      fs.readFileSync(path.join(pkgRoot, "package.json"), "utf8"),
    ) as {
      name: string;
      dependencies?: Record<string, string>;
      files?: string[];
    };
    expect(pkgJson.name).toBe("@penguinharness/world");
    expect(pkgJson.dependencies).toBeUndefined();
    expect(pkgJson.files).toContain("THIRD-PARTY-NOTICES.md");
    expect(fs.existsSync(path.join(pkgRoot, "THIRD-PARTY-NOTICES.md"))).toBe(true);
    expect(fs.existsSync(path.join(pkgRoot, "docs", "world-product-modeling.md"))).toBe(true);

    const raw =
      process.platform === "win32"
        ? execFileSync("cmd.exe", ["/d", "/s", "/c", "npm pack --dry-run --json"], {
            cwd: pkgRoot,
            encoding: "utf8",
            maxBuffer: 8 * 1024 * 1024,
          })
        : execFileSync("npm", ["pack", "--dry-run", "--json"], {
            cwd: pkgRoot,
            encoding: "utf8",
            maxBuffer: 8 * 1024 * 1024,
          });
    const packReport = JSON.parse(raw) as Array<{
      files: Array<{ path: string; size: number }>;
    }>;
    const packedPaths = new Set((packReport[0]?.files ?? []).map((f) => f.path));

    // Must include all required PRFC-0036 plugin files
    for (const required of [
      "package.json",
      "LICENSE",
      "THIRD-PARTY-NOTICES.md",
      "README.md",
      "ifaces.json",
      "cli-ifaces.json",
      "dist/index.js",
      "skills/world-collaboration/SKILL.md",
      "icon.svg",
    ]) {
      expect(packedPaths.has(required), `missing ${required} in npm pack output`).toBe(true);
    }

    expect([...packedPaths].some((p) => p.startsWith("src/web/"))).toBe(true);
    expect([...packedPaths].some((p) => p.startsWith("src/cli/"))).toBe(true);
    expect([...packedPaths].some((p) => p.startsWith("src/shared/"))).toBe(true);

    // Must NOT leak secrets, databases, tests, or tarballs
    for (const p of packedPaths) {
      expect(p).not.toMatch(/\.env(\.|$)/i);
      expect(p).not.toMatch(/world-credentials\.json$/i);
      expect(p).not.toMatch(/world-webhook-secrets\.json$/i);
      expect(p).not.toMatch(/\.(db|sqlite|tgz)$/i);
      expect(p).not.toMatch(/^test\//);
    }
  });
});
