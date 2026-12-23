/**
 * C20 (R33) Tests: Full-Stack Contract (L5/L6/L7), `capabilities` Primitives,
 * `scopePolicy`, Persistent `logs` + `stats`, `mockAttachment` Forwarding,
 * and `group-digest` `updateOrigin: true` + `json: true` Upgrade.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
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
  buildExtensionCapabilitiesReport,
  installCuratedPack,
  WorldLiveController,
} from "../src/engine/index.js";
import {
  createWorldAgentTools,
  createWorldHostToolGuard,
  type WorldAgentToolsController,
} from "../src/agent/index.js";
import { parseDryRunInput } from "../src/agent/tool-defs-extensions-pkg.js";
import { worldRoutes } from "../src/server/routes/index.js";
import { runWorldCli } from "../src/cli/world-entry.js";
import type {
  WorldEvent,
  WorldExtensionDryRunInput,
  WorldExtensionRecord,
  WorldExtensionRuntimeLogEntry,
  WorldExtensionRuntimeLogStats,
  WorldSessionTriggerOrigin,
} from "../src/shared/vocabulary.js";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const GROUP_DIGEST_ENTRY = path.resolve(THIS_DIR, "..", "examples", "extensions", "group-digest", "index.mjs");

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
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
    toolCall: toolCall({ name, arguments: JSON.stringify(args), toolCallId }),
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

async function createR33Fixture() {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "world-ext-r33-"));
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
  app.route("/api/world", worldRoutes({ worldState, messagingHistory, controller, dataRoot }));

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

  const unregisterProvider = registerHostToolsProvider("test-world-r33", (ctx) =>
    createWorldAgentTools({ worldState, messagingHistory, controller: agentController }, ctx),
  );
  const unregisterGuard = registerHostToolGuard(
    "test-world-r33-guard",
    createWorldHostToolGuard(agentController),
  );
  const env = new Environment({
    workspaceDir: dataRoot,
    toolConfig: { customTools: [], mcpServers: [] },
    sessionContext: { projectId: "p1", sessionId: "sess-r33-test", agentId: "a1" },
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

describe("C20 (R33) — Capabilities, L5/L6/L7 Contracts & group-digest Upgrade", () => {
  it("reports downloadAttachment, updateOrigin, json, and scopePolicy in buildExtensionCapabilitiesReport", async () => {
    const { extMgr } = await createR33Fixture();
    await installCuratedPack(extMgr, "point-checkin");
    extMgr.setExtensionScopePolicy("point-checkin", {
      mode: "only",
      scopes: ["telegram/tg1/group/-1001"],
    });

    const report = buildExtensionCapabilitiesReport({ extMgr });
    const replyPrim = report.ctxPrimitives.find((p) => p.name === "ctx.reply");
    const dlPrim = report.ctxPrimitives.find((p) => p.name === "ctx.downloadAttachment");
    const sessionPrim = report.ctxPrimitives.find((p) => p.name === "ctx.session.run");

    expect(replyPrim?.signature).toContain("updateOrigin?");
    expect(replyPrim?.description).toContain("updateOrigin");
    expect(dlPrim).toBeDefined();
    expect(dlPrim?.signature).toBe("ctx.downloadAttachment(att)");
    expect(sessionPrim?.signature).toContain("json?");
    expect(sessionPrim?.description).toContain("json: true");
    expect(sessionPrim?.description).toContain("/stop");
    expect(report.coldStartRecommendation).toContain("scopePolicy");

    const installed = report.installedExtensions.find((e) => e.name === "point-checkin");
    expect(installed?.scopePolicy).toEqual({
      mode: "only",
      scopes: ["telegram/tg1/group/-1001"],
    });
  });

  it("supports L5 set_scope_policy (with 3-tier guard), logs + stats, and dry_run mockAttachment forwarding", async () => {
    const { env, extMgr, worldState, setTrigger } = await createR33Fixture();
    await installCuratedPack(extMgr, "point-checkin");

    // local_desktop sets whitelist policy
    const setOnly = await runTool(env, "world_extension", {
      action: "set_scope_policy",
      name: "point-checkin",
      scopePolicy: { mode: "only", scopes: ["telegram/tg1/group/-1001", "telegram/tg1/group/-1001"] },
    });
    expect(setOnly.parsed.ok).toBe(true);
    expect(setOnly.parsed.action).toBe("set_scope_policy");
    expect((setOnly.parsed.extension as WorldExtensionRecord).scopePolicy).toEqual({
      mode: "only",
      scopes: ["telegram/tg1/group/-1001"],
    });

    // trusted_controller can switch to blacklist policy without code-write approval
    setTrigger({
      tier: "trusted_controller",
      platform: "telegram",
      botId: "tg1",
      scopeKey: "telegram/tg1/private/owner1",
      senderId: "owner1",
      startedAtMs: Date.now(),
    });
    const setExcept = await runTool(env, "world_extension", {
      action: "set_scope_policy",
      name: "point-checkin",
      scopePolicy: { mode: "except", scopes: ["telegram/tg1/group/-9999"] },
    });
    expect(setExcept.parsed.ok).toBe(true);
    expect((setExcept.parsed.extension as WorldExtensionRecord).scopePolicy).toEqual({
      mode: "except",
      scopes: ["telegram/tg1/group/-9999"],
    });

    // mode="all" with empty scopes clears scopePolicy back to default
    const clearAll = await runTool(env, "world_extension", {
      action: "set_scope_policy",
      name: "point-checkin",
      scopePolicy: { mode: "all", scopes: [] },
    });
    expect(clearAll.parsed.ok).toBe(true);
    expect((clearAll.parsed.extension as WorldExtensionRecord).scopePolicy).toBeUndefined();

    // untrusted_member is blocked by HostToolGuard on set_scope_policy
    setTrigger({
      tier: "untrusted_member",
      platform: "telegram",
      botId: "tg1",
      scopeKey: "telegram/tg1/group/-1001",
      senderId: "guest_1",
      startedAtMs: Date.now(),
    });
    const guestRecs: AmspRecord[] = [];
    for await (const rec of env.executeTool({
      toolCall: toolCall({
        name: "world_extension",
        arguments: JSON.stringify({
          action: "set_scope_policy",
          name: "point-checkin",
          scopePolicy: { mode: "only", scopes: ["telegram/tg1/group/-1001"] },
        }),
        toolCallId: "tc_guest_scope_policy_block",
      }),
    })) {
      guestRecs.push(rec);
    }
    const guestOut = (guestRecs[guestRecs.length - 1]!.payload as { output: string }).output;
    expect(guestOut).toContain("安全边界拦截");

    // Seed persistent log rows and verify L5 action="logs" returns both logs and stats
    setTrigger({ tier: "local_desktop", startedAtMs: Date.now() });
    const liveEv: WorldEvent = {
      kind: "message",
      subType: "text",
      eventId: "ev_r33_1",
      platform: "telegram",
      botId: "tg1",
      scopeKey: "telegram/tg1/group/-1001",
      chatId: "-1001",
      chatKind: "group",
      senderId: "u_alice",
      senderLabel: "Alice",
      senderTrustTier: "untrusted_member",
      text: "/签到",
      timestamp: new Date().toISOString(),
    };
    await extMgr.dispatchPreGateEvent(liveEv);
    worldState.appendExtensionLog({
      id: "extlog_synthetic_err",
      extName: "point-checkin",
      hook: "onEvent",
      scopeKey: "telegram/tg1/group/-1001",
      action: "error",
      durationMs: 42,
      sessionRuns: 2,
      ok: false,
      error: "boom",
      timestamp: new Date().toISOString(),
    });

    const logsRes = await runTool(env, "world_extension", {
      action: "logs",
      name: "point-checkin",
      limit: 10,
    });
    expect(logsRes.parsed.ok).toBe(true);
    const logs = logsRes.parsed.logs as WorldExtensionRuntimeLogEntry[];
    const stats = logsRes.parsed.stats as WorldExtensionRuntimeLogStats;
    expect(logs.length).toBeGreaterThanOrEqual(2);
    expect(stats.totalRuns).toBeGreaterThanOrEqual(2);
    expect(stats.totalSessionRuns).toBe(2);
    expect(stats.errorRuns).toBe(1);
    expect(typeof stats.avgDurationMs).toBe("number");

    // parseDryRunInput & L5 dry_run forward mockAttachment cleanly
    const parsedDirect = parseDryRunInput({
      text: "check media",
      mockAttachment: {
        fileName: "chart.png",
        mimeType: "image/png",
        content: "fake-png-bytes",
      },
    });
    expect(parsedDirect.mockAttachment).toEqual({
      fileName: "chart.png",
      mimeType: "image/png",
      content: "fake-png-bytes",
    });

    const dryRunSpy = vi.spyOn(extMgr, "dryRunExtension");
    const dryRes = await runTool(env, "world_extension", {
      action: "dry_run",
      name: "point-checkin",
      text: "/签到",
      mockAttachment: {
        fileName: "receipt.txt",
        mimeType: "text/plain",
        content: "hello-media",
      },
    });
    expect(dryRes.parsed.ok).toBe(true);
    expect(dryRunSpy).toHaveBeenCalledTimes(1);
    const forwarded = dryRunSpy.mock.calls[0]![1] as WorldExtensionDryRunInput;
    expect(forwarded.mockAttachment).toEqual({
      fileName: "receipt.txt",
      mimeType: "text/plain",
      content: "hello-media",
    });
  });

  it("supports L6 PATCH scopePolicy, GET logs with stats, POST dry-run mockAttachment, and L7 CLI parity", async () => {
    const { app, extMgr, worldState, fetchImpl } = await createR33Fixture();
    await installCuratedPack(extMgr, "point-checkin");

    // L6: PATCH /extensions/:name with scopePolicy
    const patchOnly = await app.request("/api/world/extensions/point-checkin", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        scopePolicy: { mode: "only", scopes: ["feishu/b1/group/oc_1", "feishu/b1/group/oc_2"] },
      }),
    });
    expect(patchOnly.status).toBe(200);
    const patchOnlyBody = (await patchOnly.json()) as { extension: WorldExtensionRecord };
    expect(patchOnlyBody.extension.scopePolicy).toEqual({
      mode: "only",
      scopes: ["feishu/b1/group/oc_1", "feishu/b1/group/oc_2"],
    });

    // L6: PATCH invalid scopePolicy -> 400
    const patchBad = await app.request("/api/world/extensions/point-checkin", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scopePolicy: { mode: "invalid", scopes: [] } }),
    });
    expect(patchBad.status).toBe(400);

    // L6: PATCH scopePolicy: null resets policy
    const patchReset = await app.request("/api/world/extensions/point-checkin", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scopePolicy: null }),
    });
    expect(patchReset.status).toBe(200);
    expect(((await patchReset.json()) as { extension: WorldExtensionRecord }).extension.scopePolicy).toBeUndefined();

    // L6: POST /extensions/:name/dry-run forwards mockAttachment
    const drySpy = vi.spyOn(extMgr, "dryRunExtension");
    const dryResp = await app.request("/api/world/extensions/point-checkin/dry-run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text: "/签到",
        mockAttachment: {
          fileName: "voice.ogg",
          mimeType: "audio/ogg",
          content: "ogg-data",
        },
      }),
    });
    expect(dryResp.status).toBe(200);
    expect(drySpy).toHaveBeenCalledTimes(1);
    expect((drySpy.mock.calls[0]![1] as WorldExtensionDryRunInput).mockAttachment).toEqual({
      fileName: "voice.ogg",
      mimeType: "audio/ogg",
      content: "ogg-data",
    });

    // L6: GET /extensions/:name/logs returns { ok, name, logs, stats }
    worldState.appendExtensionLog({
      id: "extlog_l6_1",
      extName: "point-checkin",
      hook: "onCommand",
      scopeKey: "feishu/b1/group/oc_1",
      action: "reply",
      durationMs: 20,
      sessionRuns: 1,
      ok: true,
      timestamp: new Date().toISOString(),
    });
    worldState.appendExtensionLog({
      id: "extlog_l6_2",
      extName: "point-checkin",
      hook: "onCommand",
      scopeKey: "feishu/b1/group/oc_1",
      action: "error",
      durationMs: 40,
      sessionRuns: 2,
      ok: false,
      error: "mock_err",
      timestamp: new Date().toISOString(),
    });

    const logsResp = await app.request("/api/world/extensions/point-checkin/logs?limit=10");
    expect(logsResp.status).toBe(200);
    const logsBody = (await logsResp.json()) as {
      ok: boolean;
      name: string;
      logs: WorldExtensionRuntimeLogEntry[];
      stats: WorldExtensionRuntimeLogStats;
    };
    expect(logsBody.ok).toBe(true);
    expect(logsBody.name).toBe("point-checkin");
    expect(logsBody.logs).toHaveLength(2);
    expect(logsBody.stats).toMatchObject({
      totalRuns: 2,
      totalSessionRuns: 3,
      errorRuns: 1,
      avgDurationMs: 30,
    });

    // L7 CLI parity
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

    const cliScope = await runCli([
      "ext",
      "scope-policy",
      "point-checkin",
      "--mode",
      "except",
      "--scopes",
      "feishu/b1/group/oc_mute1,feishu/b1/group/oc_mute2",
    ]);
    expect(cliScope.code).toBe(0);
    expect(cliScope.out).toContain("mode=except");
    expect(extMgr.findExtension("point-checkin")?.scopePolicy).toEqual({
      mode: "except",
      scopes: ["feishu/b1/group/oc_mute1", "feishu/b1/group/oc_mute2"],
    });

    const cliScopeJson = await runCli([
      "ext",
      "scope-policy",
      "point-checkin",
      "--mode",
      "all",
      "--json",
    ]);
    expect(cliScopeJson.code).toBe(0);
    expect(JSON.parse(cliScopeJson.out).extension.scopePolicy).toBeUndefined();

    const cliLogsText = await runCli(["ext", "logs", "point-checkin", "--limit", "5"]);
    expect(cliLogsText.code).toBe(0);
    expect(cliLogsText.out).toContain("总触发 2 · 隔离 AI 3 次 · 失败 1 次 · 平均 30ms");

    const cliLogsJson = await runCli(["ext", "logs", "point-checkin", "--json"]);
    expect(cliLogsJson.code).toBe(0);
    const parsedLogsJson = JSON.parse(cliLogsJson.out) as {
      ok: boolean;
      stats: WorldExtensionRuntimeLogStats;
    };
    expect(parsedLogsJson.ok).toBe(true);
    expect(parsedLogsJson.stats.totalSessionRuns).toBe(3);
  });

  it("upgrades group-digest to pass json: true (preferring ai.data with text fallback) and return updateOrigin: true on button click", async () => {
    const mod = (await import(pathToFileURL(GROUP_DIGEST_ENTRY).href)) as {
      default: {
        onCommand: (cmd: unknown, ctx: unknown) => Promise<unknown>;
        onEvent: (event: unknown, ctx: unknown) => Promise<unknown>;
      };
    };
    const ext = mod.default;

    const storedFiles = new Map<string, string>();
    const sessionCalls: Array<Record<string, unknown>> = [];
    const replyCalls: Array<{ text: string; opts: Record<string, unknown> }> = [];

    let mockSessionResponse: Record<string, unknown> = {
      ok: true,
      text: "raw fallback text that should be ignored when data is present",
      data: {
        oneLineSummary: "结构化 JSON 数据优先命中测试通过。",
        topics: [{ title: "R33 升级", summary: "支持 json:true 与 updateOrigin。", participants: ["Alice"] }],
        decisions: ["优先使用 ai.data"],
        actionItems: ["验证按钮原地刷新"],
        highlights: ["兼容旧版纯文本回退"],
      },
    };

    const makeCtx = () => ({
      scopeKey: "feishu/fs1/group/oc_r33",
      config: { get: async () => ({ defaultHours: 24, minMessages: 2, theme: "clean" }) },
      history: async () => ({
        messages: [
          { senderId: "u1", senderLabel: "Alice", direction: "inbound", body: "推进 R33 协议升级", createdAtMs: Date.now() - 120_000 },
          { senderId: "u2", senderLabel: "Bob", direction: "inbound", body: "确认按钮卡片原地刷新", createdAtMs: Date.now() - 60_000 },
        ],
      }),
      session: {
        run: async (opts: Record<string, unknown>) => {
          sessionCalls.push(opts);
          return mockSessionResponse;
        },
      },
      files: {
        read: async (rel: string) => storedFiles.get(rel) ?? null,
        write: async (rel: string, data: string) => {
          storedFiles.set(rel, data);
          return { relPath: rel };
        },
        url: (rel: string) => `/api/world/extensions/group-digest/files/${rel}`,
      },
      reply: (text: string, opts: Record<string, unknown> = {}) => {
        replyCalls.push({ text, opts });
        return { action: "reply", text, ...opts };
      },
    });

    // 1. /群梳理 passes json: true and prefers ai.data
    const cmdRes = (await ext.onCommand(
      {
        name: "群梳理",
        args: [],
        scopeKey: "feishu/fs1/group/oc_r33",
        platform: "feishu",
        event: { chatLabel: "R33 研发群", timestamp: "2026-12-22T10:00:00.000Z" },
      },
      makeCtx(),
    )) as { action: string; text: string; buttons?: Array<{ id: string; label: string }> };

    expect(sessionCalls).toHaveLength(1);
    expect(sessionCalls[0]!.json).toBe(true);
    expect(sessionCalls[0]!.isolate).toBe(true);
    expect(cmdRes.text).toContain("结构化 JSON 数据优先命中测试通过。");
    expect(cmdRes.buttons).toEqual([{ id: "render_html", label: "🌐 生成网页看板" }]);
    expect(storedFiles.has("digests/latest.json")).toBe(true);

    // 2. Fallback to ai.text when ai.data is undefined (e.g. dry-run mockSessionText)
    mockSessionResponse = {
      ok: true,
      text: JSON.stringify({
        oneLineSummary: "文本回退解析同样正常。",
        topics: [{ title: "回退解析", summary: "当 ai.data 不存在时解析 ai.text。", participants: ["Bob"] }],
        decisions: [],
        actionItems: [],
        highlights: [],
      }),
    };
    const fallbackRes = (await ext.onCommand(
      {
        name: "群梳理",
        args: [],
        scopeKey: "feishu/fs1/group/oc_r33",
        platform: "feishu",
        event: { chatLabel: "R33 研发群", timestamp: "2026-12-22T10:00:00.000Z" },
      },
      makeCtx(),
    )) as { text: string };
    expect(fallbackRes.text).toContain("文本回退解析同样正常。");

    // 3. Button click render_html returns updateOrigin: true + files + refresh button
    const btnRes = (await ext.onEvent(
      {
        kind: "interaction",
        subType: "button",
        rawMeta: { buttonId: "render_html" },
      },
      makeCtx(),
    )) as {
      action: string;
      text: string;
      updateOrigin?: boolean;
      files?: Array<{ dataFile?: string; mimeType?: string }>;
      buttons?: Array<{ id: string; label: string }>;
    };

    expect(btnRes.action).toBe("reply");
    expect(btnRes.updateOrigin).toBe(true);
    expect(btnRes.text).toContain("✅ 网页看板已生成");
    expect(btnRes.text).toContain("已零 Token 重新渲染 HTML 视图");
    expect(btnRes.files).toHaveLength(1);
    expect(btnRes.files![0]!.mimeType).toBe("text/html");
    expect(btnRes.buttons).toEqual([{ id: "render_html", label: "🔄 刷新网页看板" }]);
  });
});
