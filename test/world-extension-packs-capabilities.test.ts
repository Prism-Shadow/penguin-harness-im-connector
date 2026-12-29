/**
 * C15 Tests: Bundled Curated Extension Packs & 1-Step `capabilities` Introspection
 *
 * Covers:
 * - L4 `src/engine/extension-packs.ts` (`resolveCuratedPacksDir`, `listCuratedPacks`,
 *   `installCuratedPack` for directory & single-file packs, idempotency, overwrite,
 *   and `buildExtensionCapabilitiesReport`)
 * - L4 `getWorldGuideRecipes("extensions")` & L5 `world_guide`
 * - L5 `world_extension` (`capabilities`, `packs`, `install_pack`, `logs`, multi-step `dry_run`
 *   with `steps` + `mockSessionText` + `buttonId`) + 3-tier `HostToolGuard`
 * - L6 HTTP routes (`GET /extensions/capabilities`, `GET /extensions/packs`,
 *   `POST /extensions/packs/:packId/install`, `GET /extensions/:name/logs`,
 *   `POST /extensions/:name/dry-run` multi-step)
 * - L7 CLI (`penguin world ext capabilities|packs|install|logs`)
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Hono, type Context } from "hono";
import {
  Environment,
  registerHostToolGuard,
  registerHostToolsProvider,
  toolCall,
  type AmspRecord,
} from "@prismshadow/penguin-core";
import { errorBody, isHttpError, type AppEnv } from "@prismshadow/penguin-server/plugin";
import { MessagingHistoryRepo, WorldStateRepo, openWorldDb } from "../src/storage/index.js";
import {
  platformSupportsCommandMenuSync,
  platformSupportsInteractiveButtons,
} from "../src/capabilities/index.js";
import {
  buildExtensionCapabilitiesReport,
  getWorldGuideRecipes,
  installCuratedPack,
  listCuratedPacks,
  resolveCuratedPacksDir,
  WorldControllerError,
  WorldLiveController,
} from "../src/engine/index.js";
import {
  createWorldAgentTools,
  createWorldHostToolGuard,
  type WorldAgentToolsController,
} from "../src/agent/index.js";
import { worldRoutes } from "../src/server/routes/index.js";
import { runWorldCli } from "../src/cli/world-entry.js";
import type {
  WorldEvent,
  WorldExtensionCapabilitiesReport,
  WorldExtensionDryRunResult,
  WorldExtensionPackInfo,
  WorldExtensionRuntimeLogEntry,
  WorldSessionTriggerOrigin,
} from "../src/shared/vocabulary.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function handleError(err: Error, c: Context): Response {
  if (isHttpError(err)) {
    return c.json(errorBody(err.code, err.message, err.details), err.status as 400);
  }
  return c.json(errorBody("internal", err.message || "Internal server error."), 500);
}

async function runTool(
  env: Environment,
  name: string,
  args: Record<string, unknown>,
  toolCallId = `tc_${name}_${Math.random().toString(36).slice(2, 6)}`,
): Promise<{ status: string; rawOutput: string; parsed: Record<string, unknown> }> {
  const records: AmspRecord[] = [];
  for await (const rec of env.executeTool({
    toolCall: toolCall({
      name,
      arguments: JSON.stringify(args),
      toolCallId,
    }),
  })) {
    records.push(rec);
  }
  const finalRec = records[records.length - 1]!;
  const payload = finalRec.payload as { type: string; output: string; status: string };
  expect(payload.type).toBe("tool_call_output");
  return {
    status: payload.status,
    rawOutput: payload.output,
    parsed: JSON.parse(payload.output) as Record<string, unknown>,
  };
}

async function createLiveFixture() {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "world-ext-c15-"));
  const dbHandle = openWorldDb(":memory:");
  const worldState = new WorldStateRepo(dbHandle.db);
  const messagingHistory = new MessagingHistoryRepo(dbHandle.db);

  const controller = new WorldLiveController({
    worldState,
    messagingHistory,
    dataRoot,
    runner: {
      statusOf: () => "idle",
      startTask: async (sessionId: string) => ({ sessionId, queued: false }),
      keepLoaded: () => {},
      ensureLoaded: async () => {},
    },
    channels: { get: () => ({ subscribe: () => () => {} }) },
  });
  await controller.start();

  const app = new Hono<AppEnv>();
  app.onError(handleError);
  app.use("*", async (c, next) => {
    c.set("user", {
      userId: "owner_local",
      passwordHash: "",
      isAdmin: true,
      passwordIsInitial: false,
      displayName: "Owner",
      avatar: null,
      createdAt: "2026-01-01T00:00:00Z",
    });
    await next();
  });
  app.route(
    "/api/world",
    worldRoutes({
      worldState,
      messagingHistory,
      controller,
      dataRoot,
    }),
  );

  let currentTrigger: WorldSessionTriggerOrigin = { tier: "local_desktop", startedAtMs: Date.now() };
  const agentController: WorldAgentToolsController = {
    status: () => controller.status(),
    explainEvent: (req) => controller.explainEvent(req),
    buildScopeCapabilityMatrix: (input) => controller.buildScopeCapabilityMatrix(input),
    getSetupGuides: () => controller.getSetupGuides(),
    requestCrossGroupShare: (s, opts) => controller.requestCrossGroupShare(s, opts),
    requestGroupReopenApproval: (s, opts) => controller.requestGroupReopenApproval(s, opts),
    requestFileSendApproval: (s, opts) => controller.requestFileSendApproval(s, opts),
    sendProactiveMessage: (args) => controller.sendProactiveMessage(args),
    manageScopeBinding: (args) => controller.manageScopeBinding(args),
    callScopeAction: (args) => controller.callScopeAction(args),
    getActiveTriggerOrigin: () => currentTrigger,
    getMemberToolPolicy: () => "chat_only",
    getExtensionManager: () => controller.getExtensionManager(),
    listExtensions: (filter) => controller.listExtensions(filter),
    listRegisteredCommands: (scopeKey) => controller.listRegisteredCommands(scopeKey),
    requestExtensionWriteApproval: (input) => controller.requestExtensionWriteApproval(input),
  };

  const unregisterProvider = registerHostToolsProvider("test-world-c15", (ctx) =>
    createWorldAgentTools({ worldState, messagingHistory, controller: agentController }, ctx),
  );
  const unregisterGuard = registerHostToolGuard(
    "test-world-c15-guard",
    createWorldHostToolGuard(agentController),
  );
  const env = new Environment({
    workspaceDir: dataRoot,
    toolConfig: { customTools: [], mcpServers: [] },
    sessionContext: { projectId: "p1", sessionId: "sess-c15-test", agentId: "a1" },
  });

  const fetchImpl: typeof fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const u = new URL(rawUrl);
    return await app.request(`${u.pathname}${u.search}`, {
      method: init?.method ?? "GET",
      headers: init?.headers,
      body: init?.body,
    });
  }) as typeof fetch;

  cleanups.push(async () => {
    unregisterGuard();
    unregisterProvider();
    await controller.stopAsync();
    dbHandle.close();
    fs.rmSync(dataRoot, { recursive: true, force: true });
  });

  return {
    dataRoot,
    worldState,
    controller,
    extMgr: controller.getExtensionManager(),
    app,
    env,
    fetchImpl,
    setTrigger: (t: WorldSessionTriggerOrigin) => {
      currentTrigger = t;
    },
  };
}

describe("C15 — Clean Core Extension Runtime & 1-Step Capabilities Introspection", () => {
  it("ships zero bundled curated packs in the core runtime and returns 404 curated_pack_not_found on install", async () => {
    const { extMgr } = await createLiveFixture();

    const initialPacks = listCuratedPacks(extMgr);
    expect(initialPacks).toEqual([]);

    await expect(installCuratedPack(extMgr, "group-digest")).rejects.toMatchObject({
      statusCode: 404,
      code: "curated_pack_not_found",
    } satisfies Partial<WorldControllerError>);
  });

  it("builds 1-step capabilities report accurately across hooks, ctx primitives, platforms, and installed extensions", async () => {
    const { extMgr } = await createLiveFixture();
    await extMgr.scaffoldExtension({ templateId: "point-checkin", name: "point-checkin", scopeKey: "*" });

    const t0 = Date.now();
    const report = buildExtensionCapabilitiesReport({
      extMgr,
      listAccounts: () => [
        { platform: "feishu", connected: true },
        { platform: "discord", status: "connected" },
        { platform: "qq", status: "disconnected" },
      ],
    });
    const elapsedMs = Date.now() - t0;

    expect(elapsedMs).toBeLessThan(200);
    expect(report.runtimeVersion).toBe("world-ext-v2");
    expect(report.hooks.map((h) => h.name)).toEqual([
      "onEvent",
      "onCommand",
      "onBeforeAgent",
      "onBeforeSend",
      "onAfterSend",
      "onSchedule",
    ]);
    const onEventHook = report.hooks.find((h) => h.name === "onEvent")!;
    expect(onEventHook.description).toContain("priority");
    expect(onEventHook.description).toContain("observe: true");
    expect(onEventHook.description).toContain("wext:");

    const ctxNames = report.ctxPrimitives.map((p) => p.name);
    expect(ctxNames).toContain("ctx.scopes");
    expect(ctxNames).toContain("ctx.kv.get/set/del/list/incr");
    const kvPrim = report.ctxPrimitives.find((p) => p.name === "ctx.kv.get/set/del/list/incr")!;
    expect(kvPrim.signature).toContain("Promise<number>");
    expect(ctxNames).toContain("ctx.session.run");
    expect(ctxNames).toContain("ctx.files.read/write/list/url");

    expect(report.decisionActions.map((d) => d.action)).toEqual([
      "next",
      "modify",
      "reply",
      "handoff",
      "drop",
      "defer",
    ]);
    expect(report.reservedCommands).toEqual(expect.arrayContaining(["/stop", "/status", "/help"]));

    expect(report.platforms.map((p) => p.platform)).toEqual([
      "feishu",
      "discord",
      "telegram",
      "qq",
      "wechat",
      "github",
    ]);
    const feishu = report.platforms.find((p) => p.platform === "feishu")!;
    expect(feishu.onlineAccounts).toBe(1);
    expect(feishu.nativeButtons).toBe(true);
    expect(feishu.commandMenuSync).toBe(false);
    expect(feishu.actions).toEqual(expect.arrayContaining(["reaction.add", "feishu.card.update"]));

    const discord = report.platforms.find((p) => p.platform === "discord")!;
    expect(discord.onlineAccounts).toBe(1);
    expect(discord.nativeButtons).toBe(true);
    expect(discord.commandMenuSync).toBe(true);

    const telegram = report.platforms.find((p) => p.platform === "telegram")!;
    expect(telegram.nativeButtons).toBe(true);
    expect(telegram.commandMenuSync).toBe(true);

    const qq = report.platforms.find((p) => p.platform === "qq")!;
    expect(qq.onlineAccounts).toBe(0);
    expect(qq.nativeButtons).toBe(false);
    expect(qq.commandMenuSync).toBe(false);
    expect(qq.actions).toContain("qq.group.state");

    const wechat = report.platforms.find((p) => p.platform === "wechat")!;
    expect(wechat.nativeButtons).toBe(false);
    expect(wechat.commandMenuSync).toBe(false);

    const github = report.platforms.find((p) => p.platform === "github")!;
    expect(github.nativeButtons).toBe(false);
    expect(github.commandMenuSync).toBe(false);
    expect(github.actions).toContain("github.pr.merge");

    // Verify L3 single-source-of-truth helpers directly
    expect(platformSupportsInteractiveButtons("feishu")).toBe(true);
    expect(platformSupportsInteractiveButtons("discord")).toBe(true);
    expect(platformSupportsInteractiveButtons("telegram")).toBe(true);
    expect(platformSupportsInteractiveButtons("qq")).toBe(false);
    expect(platformSupportsInteractiveButtons("wechat")).toBe(false);
    expect(platformSupportsInteractiveButtons("github")).toBe(false);

    expect(platformSupportsCommandMenuSync("telegram")).toBe(true);
    expect(platformSupportsCommandMenuSync("discord")).toBe(true);
    expect(platformSupportsCommandMenuSync("feishu")).toBe(false);
    expect(platformSupportsCommandMenuSync("qq")).toBe(false);
    expect(platformSupportsCommandMenuSync("wechat")).toBe(false);
    expect(platformSupportsCommandMenuSync("github")).toBe(false);

    expect(report.curatedPacks).toHaveLength(0);
    expect(report.installedExtensions).toHaveLength(1);
    expect(report.installedExtensions[0]!.name).toBe("point-checkin");
    expect(report.installedExtensions[0]!.priority).toBe(100);
    expect(report.installedExtensions[0]!.observe).toBe(false);
    expect(report.coldStartRecommendation).toContain("import_bundle");
    expect(report.coldStartRecommendation).toContain("save_package");
  });

  it("matches extensions topic in world_guide recipes and L5 world_guide tool", async () => {
    const { env } = await createLiveFixture();

    const byTopic = getWorldGuideRecipes("extensions");
    expect(byTopic.recipes).toHaveLength(1);
    expect(byTopic.recipes[0]!.topic).toBe("extensions");
    expect(byTopic.recipes[0]!.summary).toContain("capabilities");

    const byKeyword = getWorldGuideRecipes("插件");
    expect(byKeyword.recipes.some((r) => r.topic === "extensions")).toBe(true);

    const toolRes = await runTool(env, "world_guide", { topic: "精选包" });
    expect(toolRes.parsed.ok).toBe(true);
    const recipes = toolRes.parsed.recipes as Array<{ topic: string }>;
    expect(recipes.some((r) => r.topic === "extensions")).toBe(true);
  });

  it("wires L5 world_extension capabilities, packs, install_pack, logs, multi-step dry_run, and 3-tier guard", async () => {
    const { env, extMgr, setTrigger } = await createLiveFixture();

    // 1. capabilities & packs on local_desktop
    const capRes = await runTool(env, "world_extension", { action: "capabilities" });
    expect(capRes.parsed.ok).toBe(true);
    const cap = capRes.parsed.capabilities as WorldExtensionCapabilitiesReport;
    expect(cap.runtimeVersion).toBe("world-ext-v2");
    expect(cap.curatedPacks).toHaveLength(0);

    const packsRes = await runTool(env, "world_extension", { action: "packs" });
    expect(packsRes.parsed.ok).toBe(true);
    expect(packsRes.parsed.count).toBe(0);

    // 2. Scaffold template extension on local_desktop for multi-step stateful dry_run
    await extMgr.scaffoldExtension({ templateId: "point-checkin", name: "point-checkin", scopeKey: "*" });
    setTrigger({
      tier: "trusted_controller",
      platform: "telegram",
      botId: "tg1",
      scopeKey: "telegram/tg1/private/owner1",
      senderId: "owner1",
      startedAtMs: Date.now(),
    });

    // 3. Multi-step stateful dry_run on point-checkin via L5 tool
    const dryRes = await runTool(env, "world_extension", {
      action: "dry_run",
      name: "point-checkin",
      scopeKey: "telegram/tg1/group/-1001",
      senderId: "u_alice",
      senderLabel: "Alice",
      steps: [
        { text: "/签到" },
        { text: "/签到" },
      ],
    });
    expect(dryRes.parsed.ok).toBe(true);
    const dryRun = dryRes.parsed.dryRun as WorldExtensionDryRunResult;
    expect(dryRun.sideEffects).toBe(false);
    expect(dryRun.steps).toHaveLength(2);
    expect(dryRun.steps![0]!.repliedText).toContain("签到成功");
    expect(dryRun.steps![1]!.repliedText).toContain("今天已经签到过啦");

    // 4. Trigger real event to generate runtime logs, then inspect via action="logs"
    const liveEvent: WorldEvent = {
      kind: "message",
      subType: "text",
      eventId: "ev_live_1",
      platform: "telegram",
      botId: "tg1",
      scopeKey: "telegram/tg1/group/-1001",
      chatId: "-1001",
      chatKind: "group",
      senderId: "u_bob",
      senderLabel: "Bob",
      senderTrustTier: "untrusted_member",
      text: "/签到",
      timestamp: new Date().toISOString(),
    };
    const dispatched = await extMgr.dispatchPreGateEvent(liveEvent);
    expect(dispatched.handled).toBe(true);

    // 5. untrusted_member: capabilities / packs / logs allowed, install_pack hard-blocked
    setTrigger({
      tier: "untrusted_member",
      platform: "telegram",
      botId: "tg1",
      scopeKey: "telegram/tg1/group/-1001",
      senderId: "u_guest",
      startedAtMs: Date.now(),
    });
    const guestCap = await runTool(env, "world_extension", { action: "capabilities" });
    expect(guestCap.parsed.ok).toBe(true);
    const guestPacks = await runTool(env, "world_extension", { action: "packs" });
    expect(guestPacks.parsed.ok).toBe(true);
    const guestLogs = await runTool(env, "world_extension", {
      action: "logs",
      name: "point-checkin",
      limit: 5,
    });
    expect(guestLogs.parsed.ok).toBe(true);
    expect((guestLogs.parsed.logs as WorldExtensionRuntimeLogEntry[]).length).toBeGreaterThanOrEqual(1);

    const guestInstallRecords: AmspRecord[] = [];
    for await (const rec of env.executeTool({
      toolCall: toolCall({
        name: "world_extension",
        arguments: JSON.stringify({ action: "install_pack", packId: "room-sense" }),
        toolCallId: "tc_guest_install_block",
      }),
    })) {
      guestInstallRecords.push(rec);
    }
    const guestInstallFinal = guestInstallRecords[guestInstallRecords.length - 1]!.payload as {
      output: string;
    };
    expect(guestInstallFinal.output).toContain("安全边界拦截");

    // 6. Save custom extension using ctx.session.run + buttonId and verify L5 dry_run forwards both
    setTrigger({ tier: "local_desktop", startedAtMs: Date.now() });
    const btnExtSource = `export default {
  name: "btn-echo",
  title: "Btn Echo",
  version: "1.0.0",
  description: "tests buttonId and mockSessionText",
  async onEvent(event, ctx) {
    if (event.kind === "interaction" && event.subType === "button") {
      const ai = await ctx.session.run({ prompt: "summarize:" + (event.rawMeta?.buttonId || "") });
      return ctx.reply("btn=" + (event.rawMeta?.buttonId || "") + " | ai=" + ai.text);
    }
    return { action: "next" };
  }
};`;
    await extMgr.saveExtensionSource({ name: "btn-echo", sourceCode: btnExtSource });
    const btnDry = await runTool(env, "world_extension", {
      action: "dry_run",
      name: "btn-echo",
      buttonId: "wext:btn-echo:theme:dark",
      mockSessionText: "MOCK_AI_OK",
    });
    expect(btnDry.parsed.ok).toBe(true);
    expect((btnDry.parsed.dryRun as WorldExtensionDryRunResult).repliedText).toBe(
      "btn=wext:btn-echo:theme:dark | ai=MOCK_AI_OK",
    );
  });

  it("exposes L6 REST endpoints without :name route shadowing and L7 CLI parity", async () => {
    const { app, extMgr, fetchImpl } = await createLiveFixture();
    await extMgr.scaffoldExtension({ templateId: "point-checkin", name: "point-checkin", scopeKey: "*" });

    // L6: GET /extensions/capabilities
    const capResp = await app.request("/api/world/extensions/capabilities");
    expect(capResp.status).toBe(200);
    const capBody = (await capResp.json()) as {
      ok: boolean;
      capabilities: WorldExtensionCapabilitiesReport;
    };
    expect(capBody.ok).toBe(true);
    expect(capBody.capabilities.runtimeVersion).toBe("world-ext-v2");
    expect(capBody.capabilities.curatedPacks).toHaveLength(0);

    // L6: GET /extensions/packs
    const packsResp = await app.request("/api/world/extensions/packs");
    expect(packsResp.status).toBe(200);
    const packsBody = (await packsResp.json()) as { ok: boolean; packs: WorldExtensionPackInfo[] };
    expect(packsBody.ok).toBe(true);
    expect(packsBody.packs).toHaveLength(0);

    // L6: POST /extensions/packs/:packId/install returns 404 when core has no bundled packs
    const inst404 = await app.request("/api/world/extensions/packs/nope/install", { method: "POST" });
    expect(inst404.status).toBe(404);

    // L6: POST /extensions/:name/dry-run with steps
    const dryResp = await app.request("/api/world/extensions/point-checkin/dry-run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        senderId: "u_http",
        senderLabel: "HttpUser",
        steps: [{ text: "/签到" }, { text: "/签到" }],
      }),
    });
    expect(dryResp.status).toBe(200);
    const dryBody = (await dryResp.json()) as WorldExtensionDryRunResult;
    expect(dryBody.ok).toBe(true);
    expect(dryBody.steps).toHaveLength(2);
    expect(dryBody.steps![1]!.repliedText).toContain("HttpUser");

    // L6: GET /extensions/:name/logs
    const logsResp = await app.request("/api/world/extensions/point-checkin/logs?limit=10");
    expect(logsResp.status).toBe(200);
    const logsBody = (await logsResp.json()) as {
      ok: boolean;
      name: string;
      logs: WorldExtensionRuntimeLogEntry[];
    };
    expect(logsBody.ok).toBe(true);
    expect(logsBody.name).toBe("point-checkin");
    expect(Array.isArray(logsBody.logs)).toBe(true);

    // L7 CLI parity: capabilities, packs, logs
    const runCli = async (args: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runWorldCli(["--server", "http://127.0.0.1:7369", ...args], {
        stdout: { write: (s) => void out.push(s) },
        stderr: { write: (s) => void err.push(s) },
        fetchImpl,
        env: {},
      });
      return { code, out: out.join(""), err: err.join("") };
    };

    const cliCap = await runCli(["ext", "capabilities", "--json"]);
    expect(cliCap.code).toBe(0);
    expect(JSON.parse(cliCap.out).capabilities.runtimeVersion).toBe("world-ext-v2");

    const cliCapText = await runCli(["ext", "capabilities"]);
    expect(cliCapText.code).toBe(0);
    expect(cliCapText.out).toContain("World Extension Runtime Capabilities");

    const cliPacks = await runCli(["ext", "packs", "--json"]);
    expect(cliPacks.code).toBe(0);
    expect(JSON.parse(cliPacks.out).count).toBe(0);

    const cliLogs = await runCli(["ext", "logs", "point-checkin", "--limit", "5", "--json"]);
    expect(cliLogs.code).toBe(0);
    expect(JSON.parse(cliLogs.out).ok).toBe(true);
  });
});
