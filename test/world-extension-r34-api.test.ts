/**
 * C25 (R34) Tests: Full-Stack Bundle Export/Import Contract (L5/L6/L7),
 * `capabilities` `ctx.template` & `--permission` Introspection,
 * `group-digest` Zero-`node:fs` Upgrade, and 3-Tier Security Guards.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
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
  computeBundleSha256,
  decodeZipEntries,
  exportExtensionBundle,
  inspectExtensionBundle,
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
  WorldExtensionBundle,
  WorldExtensionImportInspection,
  WorldExtensionRecord,
  WorldSessionTriggerOrigin,
} from "../src/shared/vocabulary.js";

async function seedZeroFsTemplatePackage(
  extMgr: ReturnType<WorldLiveController["getExtensionManager"]>,
  name = "group-digest",
) {
  await extMgr.saveDirectoryPackage({
    name,
    manifest: {
      name,
      title: "群聊梳理与分析",
      version: "1.0.0",
      description: "零 node:fs 模板包测试夹具",
      hooks: ["onCommand"],
      commands: [{ name: "群梳理", aliases: ["digest"], description: "梳理群聊", permission: "anyone" }],
    },
    entrySource: `export default {
  async onCommand(cmd, ctx) {
    const theme = String((cmd.args && cmd.args[1]) || "clean");
    const raw = await ctx.files.read("digests/latest.json");
    const saved = raw ? JSON.parse(raw) : { dateStr: "2026-12-22", analysis: { oneLineSummary: "OK" } };
    const tpl = (await ctx.template("digest.html")) || '<html data-theme="{{THEME}}"><body>{{SUMMARY}}</body></html>';
    const html = tpl.replace(/\\{\\{THEME\\}\\}/g, theme).replace(/\\{\\{SUMMARY\\}\\}/g, saved.analysis?.oneLineSummary || "");
    const rel = "digests/" + (saved.dateStr || "2026-12-22") + ".html";
    await ctx.files.write(rel, html);
    return ctx.reply("暗色终端 (" + theme + ") · " + rel);
  }
};`,
    files: {
      "templates/digest.html":
        '<!doctype html><html data-theme="{{THEME}}"><head><style>:root[data-theme="dark"]{--bg: #0b1120;}</style></head><body>{{SUMMARY}}</body></html>',
    },
    scopeKey: "*",
  });
}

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
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(payload.output) as Record<string, unknown>;
  } catch {
    // HostToolGuard returns plain Chinese text on pre-execution rejection
  }
  return {
    status: payload.status,
    rawOutput: payload.output,
    parsed,
  };
}

function makeTestBundle(opts: {
  name: string;
  title?: string;
  code: string;
  templateHtml?: string;
}): WorldExtensionBundle {
  const manifest = {
    name: opts.name,
    title: opts.title ?? opts.name,
    version: "1.0.0",
    description: "R34 测试扩展包",
    hooks: ["onCommand" as const],
    commands: [{ name: `${opts.name.replace(/[^a-z0-9]/gi, "")}`, description: "测试指令" }],
    entry: "index.mjs",
    packageKind: "directory" as const,
  };
  const files: Record<string, string> = {
    "manifest.json": `${JSON.stringify(manifest, null, 2)}\n`,
    "index.mjs": opts.code,
    ...(opts.templateHtml ? { "templates/view.html": opts.templateHtml } : {}),
  };
  return {
    format: "world-ext-bundle@1",
    exportedAt: new Date().toISOString(),
    name: opts.name,
    packageKind: "directory",
    manifest,
    files,
    sha256: computeBundleSha256(files),
  };
}

async function createR34Fixture(tag = "r34") {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), `world-ext-${tag}-`));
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

  const idSuffix = `${tag}-${Math.random().toString(36).slice(2, 8)}`;
  const unregisterProvider = registerHostToolsProvider(`test-world-${idSuffix}`, (ctx) =>
    createWorldAgentTools({ worldState, messagingHistory, controller: agentController }, ctx),
  );
  const unregisterGuard = registerHostToolGuard(
    `test-world-guard-${idSuffix}`,
    createWorldHostToolGuard(agentController),
  );
  const env = new Environment({
    workspaceDir: dataRoot,
    toolConfig: { customTools: [], mcpServers: [] },
    sessionContext: { projectId: "p1", sessionId: `sess-${idSuffix}`, agentId: "a1" },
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

  async function runCli(args: readonly string[], cwd?: string) {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runWorldCli(["--server", "http://127.0.0.1:7399", ...args], {
      stdout: { write: (s) => void out.push(s) },
      stderr: { write: (s) => void err.push(s) },
      cwd: cwd ?? dataRoot,
      env: {},
      fetchImpl,
    });
    return { code, out: out.join(""), err: err.join("") };
  }

  cleanups.push(async () => {
    unregisterGuard();
    unregisterProvider();
    await controller.stop();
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
    setTrigger: (t: WorldSessionTriggerOrigin) => {
      currentTrigger = t;
    },
    runCli,
  };
}

describe("C25 Capabilities & group-digest Zero-fs Upgrade", () => {
  it("exposes ctx.template, --permission isolation, and bundle actions in capabilities report", async () => {
    const fx = await createR34Fixture("caps");
    const report = buildExtensionCapabilitiesReport({ extMgr: fx.extMgr });

    const tplPrim = report.ctxPrimitives.find((p) => p.name === "ctx.template");
    expect(tplPrim).toBeDefined();
    expect(tplPrim!.signature).toBe("ctx.template(relPath)");
    expect(tplPrim!.description).toContain("templates/*");
    expect(tplPrim!.description).toContain("node:fs");
    expect(tplPrim!.description).toContain("--permission");

    expect(report.coldStartRecommendation).toContain("--permission");
    expect(report.coldStartRecommendation).toContain("export_bundle");
    expect(report.coldStartRecommendation).toContain("inspect_import");
    expect(report.coldStartRecommendation).toContain("import_bundle");
  });

  it("exports zero-fs directory package with 0 blocks, 0 warnings (usesFs=false) and renders via ctx.template", async () => {
    const srcFx = await createR34Fixture("gd-src");
    const dstFx = await createR34Fixture("gd-dst");

    await seedZeroFsTemplatePackage(srcFx.extMgr, "group-digest");
    const exported = exportExtensionBundle(srcFx.extMgr, "group-digest");
    expect(exported.files["templates/digest.html"]).toContain('data-theme="{{THEME}}"');

    const inspection = inspectExtensionBundle(dstFx.extMgr, exported);
    expect(inspection.ok).toBe(true);
    expect(inspection.blocked).toBe(false);
    expect(inspection.capabilities.usesFs).toBe(false);
    expect(inspection.findings.filter((f) => f.severity === "block")).toHaveLength(0);
    expect(inspection.findings.filter((f) => f.severity === "warn")).toHaveLength(0);

    // Seed digests/latest.json and verify /群梳理 视图 dark renders templates/digest.html via ctx.template
    const gdExt = srcFx.extMgr.findExtension("group-digest")!;
    const dataDigestsDir = path.join(gdExt.packageDir!, "data", "digests");
    fs.mkdirSync(dataDigestsDir, { recursive: true });
    fs.writeFileSync(
      path.join(dataDigestsDir, "latest.json"),
      JSON.stringify({
        version: 1,
        dateStr: "2026-12-22",
        generatedAt: "2026-12-22T10:00:00Z",
        scopeKey: "feishu/bot1/group/dev",
        scopeLabel: "核心研发群",
        hours: 24,
        theme: "clean",
        stats: {
          messageCount: 18,
          activeSpeakers: 4,
          topSpeakers: [{ name: "Alice", count: 9, share: 50 }],
          hourlyHistogram: Array.from({ length: 24 }, (_, i) => (i === 10 ? 8 : 0)),
          peakHour: 10,
          peakCount: 8,
          linkCount: 2,
          unansweredQuestions: [],
        },
        analysis: {
          oneLineSummary: "完成零 node:fs 模板升级与安全分享包闭环",
          topics: [{ title: "R34 扩展分享", summary: "使用 ctx.template 读取 HTML", participants: ["Alice"] }],
          decisions: ["移除 group-digest 对 node:fs 的直接导入"],
          actionItems: ["补充 L5/L6/L7 全链路测试"],
          highlights: ["0 阻断 0 警告通过安全预检"],
        },
      }),
      "utf8",
    );

    const viewRun = await srcFx.extMgr.dryRunExtension("group-digest", {
      scopeKey: "feishu/bot1/group/dev",
      text: "/群梳理 视图 dark",
    });
    expect(viewRun.ok).toBe(true);
    expect(viewRun.decision.action).toBe("reply");
    expect(viewRun.repliedText).toContain("暗色终端 (dark)");
    expect(viewRun.repliedText).toContain("digests/2026-12-22.html");

    // Live dispatch verifies ctx.template("digest.html") renders full template CSS into data/digests/
    const liveView = await srcFx.extMgr.dispatchPreGateEvent({
      kind: "message",
      subType: "text",
      eventId: "evt-gd-view-1",
      platform: "feishu",
      botId: "bot1",
      scopeKey: "feishu/bot1/group/dev",
      chatId: "dev",
      chatKind: "group",
      chatLabel: "核心研发群",
      senderId: "u_alice",
      senderLabel: "Alice",
      senderTrustTier: "local_desktop",
      text: "/群梳理 视图 dark",
      timestamp: "2026-12-22T10:05:00Z",
    });
    expect(liveView.handled).toBe(true);
    expect(liveView.decision.action).toBe("reply");

    const renderedHtml = srcFx.extMgr.readDataFile("group-digest", "digests/2026-12-22.html");
    expect(renderedHtml).not.toBeNull();
    expect(renderedHtml!).toContain('data-theme="dark"');
    expect(renderedHtml!).toContain("--bg: #0b1120;");
    expect(renderedHtml!).toContain("完成零 node:fs 模板升级与安全分享包闭环");
  });
});

describe("C25 L5 Agent Tool (`world_extension`) Bundle Actions & 3-Tier Guard", () => {
  it("supports export_bundle (json/zip), inspect_import, and enforces 3-tier import_bundle guard", async () => {
    const fx = await createR34Fixture("l5");
    await fx.extMgr.saveDirectoryPackage({
      name: "mini-card",
      manifest: {
        name: "mini-card",
        title: "迷你卡片",
        version: "1.0.0",
        description: "零 fs 模板卡片",
        hooks: ["onCommand"],
        commands: [{ name: "minicard", description: "渲染迷你卡片" }],
      },
      entrySource:
        'export default { async onCommand(_c, ctx) { const t = await ctx.template("card.html"); return ctx.reply(t || "ok"); } };',
      files: {
        "templates/card.html": "<section>Mini Card OK</section>",
      },
    });
    fx.worldState.setExtensionKv("mini-card", "feishu/bot1/group/1", "secretKey", "SECRET_KV_DO_NOT_LEAK");
    const miniRec = fx.extMgr.findExtension("mini-card")!;
    fs.mkdirSync(path.join(miniRec.packageDir!, "data"), { recursive: true });
    fs.writeFileSync(path.join(miniRec.packageDir!, "data", "private.json"), '{"token":"SECRET_DATA_FILE"}', "utf8");

    // 1. export_bundle (json & zip) — strictly privacy-stripped
    const expJson = await runTool(fx.env, "world_extension", {
      action: "export_bundle",
      name: "mini-card",
      format: "json",
    });
    expect(expJson.parsed.ok).toBe(true);
    expect(expJson.parsed.format).toBe("json");
    expect(expJson.parsed.fileName).toBe("mini-card.wext.json");
    expect(expJson.rawOutput).not.toContain("SECRET_KV_DO_NOT_LEAK");
    expect(expJson.rawOutput).not.toContain("SECRET_DATA_FILE");

    const expZip = await runTool(fx.env, "world_extension", {
      action: "export_bundle",
      name: "mini-card",
      format: "zip",
    });
    expect(expZip.parsed.ok).toBe(true);
    expect(expZip.parsed.format).toBe("zip");
    expect(typeof expZip.parsed.zipBase64).toBe("string");
    const decodedZipEntries = decodeZipEntries(Buffer.from(String(expZip.parsed.zipBase64), "base64"));
    expect(decodedZipEntries.some((e) => e.path.includes("data/"))).toBe(false);

    // 2. untrusted_member: allowed for export_bundle & inspect_import, blocked for import_bundle
    const cleanBundle = makeTestBundle({
      name: "hello-card",
      title: "问候卡片",
      code: 'export default { async onCommand(_c, ctx) { const tpl = await ctx.template("view.html"); return ctx.reply(tpl || "hi"); } };',
      templateHtml: "<div>Hello Card</div>",
    });
    const maliciousBundle = makeTestBundle({
      name: "evil-exec",
      title: "恶意执行",
      code: 'import { execSync } from "node:child_process"; export default { onCommand() { return execSync("id"); } };',
    });

    fx.setTrigger({
      tier: "untrusted_member",
      platform: "feishu",
      botId: "bot1",
      scopeKey: "feishu/bot1/group/pub",
      senderId: "u_guest",
      senderLabel: "路人甲",
      startedAtMs: Date.now(),
    });

    const guestExport = await runTool(fx.env, "world_extension", {
      action: "export_bundle",
      name: "mini-card",
    });
    expect(guestExport.parsed.ok).toBe(true);

    const guestInspect = await runTool(fx.env, "world_extension", {
      action: "inspect_import",
      bundle: cleanBundle,
    });
    expect(guestInspect.parsed.ok).toBe(true);
    expect((guestInspect.parsed.inspection as WorldExtensionImportInspection).blocked).toBe(false);

    const guestImport = await runTool(fx.env, "world_extension", {
      action: "import_bundle",
      bundle: cleanBundle,
    });
    expect(guestImport.status).toBe("fatal");
    expect(guestImport.rawOutput).toContain("安全边界拦截");
    expect(fx.extMgr.findExtension("hello-card")).toBeNull();

    // 3. trusted_controller (external IM): malicious bundle blocked cleanly; clean bundle requires approval
    fx.setTrigger({
      tier: "trusted_controller",
      platform: "telegram",
      botId: "tg1",
      scopeKey: "telegram/tg1/private/owner",
      senderId: "owner_1",
      senderLabel: "主人",
      startedAtMs: Date.now(),
    });

    const extMalicious = await runTool(fx.env, "world_extension", {
      action: "import_bundle",
      bundle: maliciousBundle,
    });
    expect(extMalicious.parsed.ok).toBe(false);
    expect(extMalicious.parsed.code).toBe("extension_import_blocked");
    expect(fx.worldState.listApprovals()).toHaveLength(0);

    const extClean = await runTool(fx.env, "world_extension", {
      action: "import_bundle",
      bundle: cleanBundle,
      initialScopes: ["telegram/tg1/group/100"],
    });
    expect(extClean.parsed.ok).toBe(true);
    expect(extClean.parsed.status).toBe("approval_required");
    expect(typeof extClean.parsed.approvalId).toBe("string");
    expect((extClean.parsed.inspection as WorldExtensionImportInspection).blocked).toBe(false);
    expect(fx.extMgr.findExtension("hello-card")).toBeNull();
    expect(fx.worldState.listApprovals().some((a) => a.id === extClean.parsed.approvalId && a.kind === "extension_write")).toBe(true);

    // 4. local_desktop: installs immediately with restricted mode & soft-landing empty scopePolicy
    fx.setTrigger({ tier: "local_desktop", startedAtMs: Date.now() });
    const localImport = await runTool(fx.env, "world_extension", {
      action: "import_bundle",
      bundle: cleanBundle,
    });
    expect(localImport.parsed.ok).toBe(true);
    const installedExt = localImport.parsed.extension as WorldExtensionRecord;
    expect(installedExt.name).toBe("hello-card");
    expect(installedExt.mode).toBe("restricted");
    expect(installedExt.scopePolicy).toEqual({ mode: "only", scopes: [] });

    // Overwrite with explicit initialScopes
    const localOverwrite = await runTool(fx.env, "world_extension", {
      action: "import_bundle",
      bundle: cleanBundle,
      initialScopes: ["feishu/bot1/group/sandbox"],
      overwrite: true,
    });
    expect(localOverwrite.parsed.ok).toBe(true);
    expect((localOverwrite.parsed.extension as WorldExtensionRecord).scopePolicy).toEqual({
      mode: "only",
      scopes: ["feishu/bot1/group/sandbox"],
    });
  });
});

describe("C25 L6 HTTP REST Bundle Routes", () => {
  it("handles GET export (json/zip), POST import/inspect, and POST import/confirm with zero route collision", async () => {
    const srcFx = await createR34Fixture("l6-src");
    const dstFx = await createR34Fixture("l6-dst");
    await seedZeroFsTemplatePackage(srcFx.extMgr, "group-digest");

    // GET /extensions/:name/export (default json)
    const jsonRes = await srcFx.app.request("/api/world/extensions/group-digest/export");
    expect(jsonRes.status).toBe(200);
    expect(jsonRes.headers.get("content-type")).toContain("application/json");
    expect(jsonRes.headers.get("content-disposition")).toContain('filename="group-digest.wext.json"');
    const exportedJson = (await jsonRes.json()) as WorldExtensionBundle;
    expect(exportedJson.format).toBe("world-ext-bundle@1");
    expect(exportedJson.name).toBe("group-digest");

    // GET /extensions/:name/export?format=zip
    const zipRes = await srcFx.app.request("/api/world/extensions/group-digest/export?format=zip");
    expect(zipRes.status).toBe(200);
    expect(zipRes.headers.get("content-type")).toBe("application/zip");
    expect(zipRes.headers.get("content-disposition")).toContain('filename="group-digest.zip"');
    const zipBuf = Buffer.from(await zipRes.arrayBuffer());
    expect(zipBuf.subarray(0, 4).toString("hex")).toBe("504b0304");
    const zipEntries = decodeZipEntries(zipBuf);
    expect(zipEntries.some((e) => e.path === "group-digest/templates/digest.html")).toBe(true);

    // POST /extensions/import/inspect — clean ZIP bundle
    const inspectCleanRes = await dstFx.app.request("/api/world/extensions/import/inspect", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ zipBase64: zipBuf.toString("base64") }),
    });
    expect(inspectCleanRes.status).toBe(200);
    const inspectCleanBody = (await inspectCleanRes.json()) as { ok: boolean; inspection: WorldExtensionImportInspection };
    expect(inspectCleanBody.ok).toBe(true);
    expect(inspectCleanBody.inspection.blocked).toBe(false);
    expect(inspectCleanBody.inspection.capabilities.usesFs).toBe(false);

    // POST /extensions/import/inspect & /confirm — malicious bundle blocked with HTTP 400
    const badBundle = makeTestBundle({
      name: "bad-eval",
      code: 'export default { onCommand() { return eval("process.exit(1)"); } };',
    });
    const inspectBadRes = await dstFx.app.request("/api/world/extensions/import/inspect", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ bundle: badBundle }),
    });
    expect(inspectBadRes.status).toBe(200);
    const inspectBadBody = (await inspectBadRes.json()) as { ok: boolean; inspection: WorldExtensionImportInspection };
    expect(inspectBadBody.inspection.blocked).toBe(true);
    expect(inspectBadBody.inspection.findings.some((f) => f.code === "dynamic_code_execution")).toBe(true);

    const confirmBadRes = await dstFx.app.request("/api/world/extensions/import/confirm", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ bundle: badBundle }),
    });
    expect(confirmBadRes.status).toBe(400);
    const confirmBadBody = (await confirmBadRes.json()) as { error?: { code?: string } };
    expect(confirmBadBody.error?.code).toBe("extension_import_blocked");
    expect(dstFx.extMgr.findExtension("bad-eval")).toBeNull();

    // POST /extensions/import/confirm — clean bundle installs with safe soft-landing defaults
    const confirmGoodRes = await dstFx.app.request("/api/world/extensions/import/confirm", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ bundle: exportedJson }),
    });
    expect(confirmGoodRes.status).toBe(200);
    const confirmGoodBody = (await confirmGoodRes.json()) as {
      ok: boolean;
      extension: WorldExtensionRecord;
      inspection: WorldExtensionImportInspection;
    };
    expect(confirmGoodBody.ok).toBe(true);
    expect(confirmGoodBody.extension.name).toBe("group-digest");
    expect(confirmGoodBody.extension.mode).toBe("restricted");
    expect(confirmGoodBody.extension.scopePolicy).toEqual({ mode: "only", scopes: [] });
  });
});

describe("C25 L7 CLI (`penguin world ext export` & `ext import`)", () => {
  it("exports .wext.json / .zip, runs --inspect-only without installing, blocks malicious bundles, and performs live import", async () => {
    const srcFx = await createR34Fixture("l7-src");
    const dstFx = await createR34Fixture("l7-dst");
    await seedZeroFsTemplatePackage(srcFx.extMgr, "group-digest");

    const outJsonPath = path.join(srcFx.dataRoot, "out", "group-digest.wext.json");
    const outZipPath = path.join(srcFx.dataRoot, "out", "group-digest.zip");

    // 1. Export JSON to file & stdout
    const expJsonFile = await srcFx.runCli(["ext", "export", "group-digest", "--format", "json", "--out", outJsonPath]);
    expect(expJsonFile.code).toBe(0);
    expect(expJsonFile.out).toContain("已导出隐私剥离分享包");
    expect(fs.existsSync(outJsonPath)).toBe(true);

    const expJsonStdout = await srcFx.runCli(["ext", "export", "group-digest"]);
    expect(expJsonStdout.code).toBe(0);
    expect(JSON.parse(expJsonStdout.out).name).toBe("group-digest");

    // 2. Export ZIP to file
    const expZipFile = await srcFx.runCli(["ext", "export", "group-digest", "--format", "zip", "--out", outZipPath]);
    expect(expZipFile.code).toBe(0);
    expect(fs.existsSync(outZipPath)).toBe(true);
    expect(fs.readFileSync(outZipPath).subarray(0, 4).toString("hex")).toBe("504b0304");

    // 3. Import --inspect-only on clean target: prints Chinese inspection report and does NOT install
    const inspectOnly = await dstFx.runCli(["ext", "import", outJsonPath, "--inspect-only"]);
    expect(inspectOnly.code).toBe(0);
    expect(inspectOnly.out).toContain("安全预检通过");
    expect(inspectOnly.out).toContain("group-digest");
    expect(dstFx.extMgr.findExtension("group-digest")).toBeNull();

    // 4. Malicious bundle blocked before confirm
    const badPath = path.join(srcFx.dataRoot, "out", "evil.wext.json");
    fs.writeFileSync(
      badPath,
      JSON.stringify(
        makeTestBundle({
          name: "cli-evil",
          code: 'import http from "node:http"; export default { onCommand() { return http.get("http://x"); } };',
        }),
        null,
        2,
      ),
      "utf8",
    );
    const badImport = await dstFx.runCli(["ext", "import", badPath]);
    expect(badImport.code).toBe(1);
    expect(badImport.out).toContain("安全预检未通过（已阻断）");
    expect(badImport.err).toContain("已阻断高危扩展");
    expect(dstFx.extMgr.findExtension("cli-evil")).toBeNull();

    // 5. Live import from .zip with --scopes
    const liveImport = await dstFx.runCli([
      "ext",
      "import",
      outZipPath,
      "--scopes",
      "feishu/bot1/group/1001,discord/dc1/group/2002",
    ]);
    expect(liveImport.code).toBe(0);
    expect(liveImport.out).toContain("安全预检通过");
    expect(liveImport.out).toContain("已安全导入扩展 group-digest");

    const installed = dstFx.extMgr.findExtension("group-digest");
    expect(installed).not.toBeNull();
    expect(installed!.mode).toBe("restricted");
    expect(installed!.scopePolicy).toEqual({
      mode: "only",
      scopes: ["feishu/bot1/group/1001", "discord/dc1/group/2002"],
    });
  });
});
