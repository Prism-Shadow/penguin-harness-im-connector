/**
 * C5 Integration & Unit Tests:
 * - L5 `world_extension` Agent Tool + 3-tier `HostToolGuard` self-modification boundary
 * - L6 `/api/world/extensions*`, `/api/world/commands`, and `/api/world/overview` REST contract
 * - L7 `penguin world ext ...` HTTP-only CLI subcommands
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
import { WorldLiveController } from "../src/engine/index.js";
import {
  createWorldAgentTools,
  createWorldHostToolGuard,
  type WorldAgentToolsController,
} from "../src/agent/index.js";
import { worldRoutes } from "../src/server/routes/index.js";
import { runWorldCli } from "../src/cli/world-entry.js";
import type {
  WorldExtensionDryRunResult,
  WorldExtensionKvEntry,
  WorldExtensionRecord,
  WorldExtensionRevisionRecord,
  WorldExtensionRunResult,
  WorldExtensionTemplateInfo,
  WorldOverviewResponse,
  WorldRegisteredCommandInfo,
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
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "world-ext-c5-"));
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

  cleanups.push(async () => {
    await controller.stopAsync();
    dbHandle.close();
    fs.rmSync(dataRoot, { recursive: true, force: true });
  });

  return { dataRoot, worldState, messagingHistory, controller, app };
}

function makeCliFetch(app: Hono<AppEnv>): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const u = new URL(rawUrl);
    return await app.request(`${u.pathname}${u.search}`, {
      method: init?.method ?? "GET",
      headers: init?.headers,
      body: init?.body,
    });
  }) as typeof fetch;
}

async function execCli(
  app: Hono<AppEnv>,
  args: string[],
  cwd?: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const code = await runWorldCli(["--server", "http://127.0.0.1:7364", ...args], {
    stdout: { write: (s) => { stdout += s; } },
    stderr: { write: (s) => { stderr += s; } },
    fetchImpl: makeCliFetch(app),
    ...(cwd ? { cwd } : {}),
  });
  return { code, stdout, stderr };
}

const SAMPLE_PING_EXT_V1 = `export default {
  name: "ping-ext",
  title: "Ping 助手",
  version: "1.0.0",
  description: "零 Token 处理 /ping 并记录调用次数",
  commands: [
    { name: "ping", aliases: ["p"], usage: "/ping", description: "测试扩展响应", permission: "anyone" },
  ],
  async onCommand(cmd, ctx) {
    const count = Number((await ctx.kv.get("hits")) || 0) + 1;
    await ctx.kv.set("hits", count);
    ctx.log("ping hit", count);
    return ctx.reply("pong#" + count + " from " + (cmd.senderLabel || "user"));
  },
};
`;

const SAMPLE_PING_EXT_V2 = `export default {
  name: "ping-ext",
  title: "Ping 助手 v2",
  version: "2.0.0",
  description: "更新版 /ping 响应",
  commands: [
    { name: "ping", aliases: ["p"], usage: "/ping", description: "测试扩展响应 v2", permission: "anyone" },
  ],
  async onCommand(cmd, ctx) {
    return ctx.reply("pong-v2:" + (cmd.rawArgs || "ok"));
  },
};
`;

async function createAgentEnvFixture(
  tag: string,
  getTrigger: () => WorldSessionTriggerOrigin,
  onBlock?: (toolName: string) => void,
) {
  const live = await createLiveFixture();
  const { dataRoot, worldState, messagingHistory, controller } = live;
  const agentController: WorldAgentToolsController = {
    status: () => controller.status(),
    explainEvent: (req) => controller.explainEvent(req),
    buildScopeCapabilityMatrix: (input) => controller.buildScopeCapabilityMatrix(input),
    getSetupGuides: () => controller.getSetupGuides(),
    requestCrossGroupShare: (s, o) => controller.requestCrossGroupShare(s, o),
    requestGroupReopenApproval: (s, o) => controller.requestGroupReopenApproval(s, o),
    requestFileSendApproval: (s, o) => controller.requestFileSendApproval(s, o),
    sendProactiveMessage: (a) => controller.sendProactiveMessage(a),
    manageScopeBinding: (a) => controller.manageScopeBinding(a),
    callScopeAction: (a) => controller.callScopeAction(a),
    getExtensionManager: () => controller.getExtensionManager(),
    listExtensions: (f) => controller.listExtensions(f),
    listRegisteredCommands: (s) => controller.listRegisteredCommands(s),
    requestExtensionWriteApproval: (i) => controller.requestExtensionWriteApproval(i),
    getActiveTriggerOrigin: getTrigger,
    getMemberToolPolicy: () => "chat_only",
    ...(onBlock ? { recordToolGuardBlock: (i) => onBlock(i.toolName) } : {}),
  };
  const unregTools = registerHostToolsProvider(`test.${tag}.tools`, (ctx) =>
    createWorldAgentTools({ worldState, messagingHistory, controller: agentController }, ctx),
  );
  const unregGuard = registerHostToolGuard(`test.${tag}.guard`, createWorldHostToolGuard(agentController));
  cleanups.push(() => { unregGuard(); unregTools(); });
  const env = new Environment({
    workspaceDir: dataRoot,
    toolConfig: { customTools: [], mcpServers: [] },
    sessionContext: { projectId: "p1", sessionId: `sess_${tag}`, agentId: "a1" },
  });
  return { ...live, env };
}

describe("C5: World Extension Agent Tool, Security Guard, REST API & CLI", () => {
  it("L5 world_extension: local_desktop full lifecycle (templates, scaffold, save + auto dry_run, commands, kv, rollback, delete)", async () => {
    const trigger: WorldSessionTriggerOrigin = { tier: "local_desktop", startedAtMs: Date.now() };
    const { worldState, env } = await createAgentEnvFixture("c5.desktop", () => trigger);

    expect(env.toolPermission("world_extension")).toBe("rw");

    // 1. templates
    const tplRes = await runTool(env, "world_extension", { action: "templates" });
    expect(tplRes.parsed.ok).toBe(true);
    expect((tplRes.parsed.templates as WorldExtensionTemplateInfo[]).map((t) => t.id)).toContain("point-checkin");

    // 2. scaffold from template -> auto dry-runs /签到
    const scafRes = await runTool(env, "world_extension", {
      action: "scaffold",
      name: "daily-checkin",
      templateId: "point-checkin",
    });
    expect(scafRes.parsed.ok).toBe(true);
    const scafDry = scafRes.parsed.dryRun as WorldExtensionDryRunResult;
    expect(scafDry.ok).toBe(true);
    expect(scafDry.sideEffects).toBe(false);
    expect(scafDry.decision.action).toBe("reply");
    expect(scafDry.repliedText).toContain("签到成功");

    // 3. save custom ESM v1 -> auto dry-runs first command /ping
    const save1 = await runTool(env, "world_extension", {
      action: "save",
      name: "ping-ext",
      sourceCode: SAMPLE_PING_EXT_V1,
    });
    expect(save1.parsed.ok).toBe(true);
    expect((save1.parsed.revision as WorldExtensionRevisionRecord).source).toBe("ai");
    const save1Dry = save1.parsed.dryRun as WorldExtensionDryRunResult;
    expect(save1Dry.ok).toBe(true);
    expect(save1Dry.repliedText).toContain("pong#1");

    // 4. commands includes both builtin /help & extension /ping
    const cmdsRes = await runTool(env, "world_extension", { action: "commands" });
    expect(cmdsRes.parsed.ok).toBe(true);
    const cmdNames = (cmdsRes.parsed.commands as WorldRegisteredCommandInfo[]).map((c) => c.name);
    expect(cmdNames).toContain("help");
    expect(cmdNames).toContain("ping");

    // 5. kv persisted after real dispatch (dry_run does not mutate KV)
    const kvBefore = await runTool(env, "world_extension", { action: "kv", name: "ping-ext" });
    expect(kvBefore.parsed.count).toBe(0);
    worldState.setExtensionKv("ping-ext", "telegram/b1/group/-1001", "hits", 7);
    const kvAfter = await runTool(env, "world_extension", {
      action: "kv",
      name: "ping-ext",
      scopeKey: "telegram/b1/group/-1001",
    });
    expect(kvAfter.parsed.count).toBe(1);
    expect((kvAfter.parsed.entries as WorldExtensionKvEntry[])[0]?.value).toBe(7);

    // 6. save v2 -> dry_run -> rollback to rev #1 -> verify v1 restored
    const save2 = await runTool(env, "world_extension", {
      action: "save",
      name: "ping-ext",
      sourceCode: SAMPLE_PING_EXT_V2,
      dryRunText: "/ping hello",
    });
    expect(save2.parsed.ok).toBe(true);
    expect((save2.parsed.dryRun as WorldExtensionDryRunResult).repliedText).toBe("pong-v2:hello");

    const rb = await runTool(env, "world_extension", {
      action: "rollback",
      name: "ping-ext",
      revision: 1,
    });
    expect(rb.parsed.ok).toBe(true);
    expect((rb.parsed.extension as WorldExtensionRecord).activeRevision).toBe(1);

    const dryAfterRb = await runTool(env, "world_extension", {
      action: "dry_run",
      name: "ping-ext",
      text: "/ping",
      scopeKey: "telegram/b1/group/-1001",
    });
    expect(dryAfterRb.parsed.ok).toBe(true);
    expect((dryAfterRb.parsed.dryRun as WorldExtensionDryRunResult).repliedText).toContain("pong#8");

    // 7. toggle, mode, read, list, delete
    const modeRes = await runTool(env, "world_extension", {
      action: "mode",
      name: "ping-ext",
      mode: "restricted",
    });
    expect((modeRes.parsed.extension as WorldExtensionRecord).mode).toBe("restricted");

    const toggleOff = await runTool(env, "world_extension", {
      action: "toggle",
      name: "ping-ext",
      enabled: false,
    });
    expect((toggleOff.parsed.extension as WorldExtensionRecord).enabled).toBe(false);

    const readRes = await runTool(env, "world_extension", { action: "read", name: "ping-ext" });
    expect(readRes.parsed.content).toContain("pong#");

    const delRes = await runTool(env, "world_extension", { action: "delete", name: "ping-ext" });
    expect(delRes.parsed.deleted).toBe(true);
  });

  it("L5 security guard: trusted_controller from IM triggers extension_write approval (and approving applies it); untrusted_member blocked by HostToolGuard", async () => {
    let currentTrigger: WorldSessionTriggerOrigin = {
      tier: "trusted_controller",
      platform: "telegram",
      botId: "b1",
      scopeKey: "telegram/b1/private/9001",
      senderId: "9001",
      startedAtMs: Date.now(),
    };
    const blockedTools: string[] = [];
    const { controller, env } = await createAgentEnvFixture(
      "c5.sec",
      () => currentTrigger,
      (name) => blockedTools.push(name),
    );

    // 1. External-chat trusted_controller attempting save -> syntax checked + dry-run -> approval_required
    const pendingRes = await runTool(env, "world_extension", {
      action: "save",
      name: "ping-ext",
      sourceCode: SAMPLE_PING_EXT_V1,
    });
    expect(pendingRes.parsed.ok).toBe(true);
    expect(pendingRes.parsed.status).toBe("approval_required");
    expect(typeof pendingRes.parsed.approvalId).toBe("string");
    const candidateDry = pendingRes.parsed.dryRun as WorldExtensionDryRunResult;
    expect(candidateDry.ok).toBe(true);
    expect(candidateDry.repliedText).toContain("pong#1");
    // Extension is NOT yet activated before owner approval
    expect(controller.listExtensions()).toHaveLength(0);

    // 2. Owner approves in 待处理中心 -> extension is saved & hot-loaded!
    const approvalId = pendingRes.parsed.approvalId as string;
    const resolved = await controller.resolveApprovalWithGuard(approvalId, {
      decision: "approved",
      resolvedBy: "local_owner",
      viewVersion: 1,
    });
    expect(resolved.status).toBe("accepted");
    if (resolved.status === "accepted") {
      expect(resolved.effect.applied).toBe(true);
    }
    expect(controller.listExtensions().map((e) => e.name)).toContain("ping-ext");

    // 3. Broken syntax from external chat fails immediately without creating approval
    const badRes = await runTool(env, "world_extension", {
      action: "save",
      name: "broken-ext",
      sourceCode: "export default {{{ invalid syntax",
    });
    expect(badRes.parsed.ok).toBe(false);
    expect(badRes.parsed.code).toBe("extension_syntax_error");

    // 4. untrusted_member blocked by HostToolGuard on write actions, allowed on read-only actions
    currentTrigger = {
      tier: "untrusted_member",
      platform: "telegram",
      botId: "b1",
      scopeKey: "telegram/b1/group/-1001",
      senderId: "u_stranger",
      startedAtMs: Date.now(),
    };

    const readAllowed = await runTool(env, "world_extension", { action: "list" });
    expect(readAllowed.parsed.ok).toBe(true);
    expect(readAllowed.parsed.count).toBe(1);

    const dryAllowed = await runTool(env, "world_extension", {
      action: "dry_run",
      name: "ping-ext",
      text: "/ping",
    });
    expect(dryAllowed.parsed.ok).toBe(true);

    for (const writeAction of ["save", "scaffold", "delete", "toggle", "mode", "rollback"] as const) {
      const records: AmspRecord[] = [];
      for await (const rec of env.executeTool({
        toolCall: toolCall({
          name: "world_extension",
          arguments: JSON.stringify({ action: writeAction, name: "ping-ext" }),
          toolCallId: `tc_block_${writeAction}`,
        }),
      })) {
        records.push(rec);
      }
      const last = records[records.length - 1]!.payload as { status: string; output: string };
      expect(last.status).not.toBe("completed");
      expect(last.output).toContain("安全边界拦截");
    }
    expect(blockedTools).toContain("world_extension:save");
    expect(blockedTools).toContain("world_extension:delete");
  });

  it("L6 REST routes + overview: all extension & command endpoints and error mapping", async () => {
    const { app, worldState } = await createLiveFixture();

    // 1. GET /api/world/extensions (initial empty + templates + builtin commands)
    const list0 = await app.request("/api/world/extensions");
    expect(list0.status).toBe(200);
    const list0Body = (await list0.json()) as {
      extensions: WorldExtensionRecord[];
      commands: WorldRegisteredCommandInfo[];
      templates: WorldExtensionTemplateInfo[];
    };
    expect(list0Body.extensions).toEqual([]);
    expect(list0Body.templates.length).toBe(4);
    expect(list0Body.commands.some((c) => c.name === "help")).toBe(true);

    // 2. POST /api/world/extensions with templateId (scaffold)
    const scafRes = await app.request("/api/world/extensions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "checkin-bot", templateId: "point-checkin" }),
    });
    expect(scafRes.status).toBe(201);
    const scafBody = (await scafRes.json()) as {
      extension: WorldExtensionRecord;
      revision: WorldExtensionRevisionRecord;
    };
    expect(scafBody.extension.name).toBe("checkin-bot");
    expect(scafBody.revision.revision).toBe(1);

    // 3. POST /api/world/extensions with sourceCode (save)
    const createRes = await app.request("/api/world/extensions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "ping-ext", sourceCode: SAMPLE_PING_EXT_V1 }),
    });
    expect(createRes.status).toBe(201);

    // 4. GET /api/world/extensions/:name/source
    const srcRes = await app.request("/api/world/extensions/ping-ext/source");
    expect(srcRes.status).toBe(200);
    const srcBody = (await srcRes.json()) as {
      name: string;
      filePath: string;
      content: string;
      sha256: string;
      activeRevision: number;
      updatedAt: string;
    };
    expect(srcBody.name).toBe("ping-ext");
    expect(srcBody.content).toContain("pong#");
    expect(srcBody.sha256.length).toBeGreaterThan(10);
    expect(srcBody.activeRevision).toBe(1);

    // 5. PUT /api/world/extensions/:name/source -> rev #2
    const putRes = await app.request("/api/world/extensions/ping-ext/source", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: SAMPLE_PING_EXT_V2, note: "v2 update" }),
    });
    expect(putRes.status).toBe(200);
    const putBody = (await putRes.json()) as {
      extension: WorldExtensionRecord;
      revision: WorldExtensionRevisionRecord;
      source: { content: string; activeRevision: number };
    };
    expect(putBody.revision.revision).toBe(2);
    expect(putBody.source.activeRevision).toBe(2);

    // 6. POST /api/world/extensions/:name/dry-run
    const dryRes = await app.request("/api/world/extensions/ping-ext/dry-run", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "/ping world" }),
    });
    expect(dryRes.status).toBe(200);
    const dryBody = (await dryRes.json()) as WorldExtensionDryRunResult;
    expect(dryBody.ok).toBe(true);
    expect(dryBody.repliedText).toBe("pong-v2:world");

    // 7. PATCH /api/world/extensions/:name (mode, scopeKey, enabled)
    const patchRes = await app.request("/api/world/extensions/ping-ext", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "restricted", scopeKey: "telegram/b1/group/-1001", enabled: false }),
    });
    expect(patchRes.status).toBe(200);
    const patchBody = (await patchRes.json()) as { extension: WorldExtensionRecord };
    expect(patchBody.extension.mode).toBe("restricted");
    expect(patchBody.extension.scopeKey).toBe("telegram/b1/group/-1001");
    expect(patchBody.extension.enabled).toBe(false);

    // Re-enable + reload
    await app.request("/api/world/extensions/ping-ext", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: true }),
    });
    const reloadRes = await app.request("/api/world/extensions/ping-ext/reload", { method: "POST" });
    expect(reloadRes.status).toBe(200);
    const reloadBody = (await reloadRes.json()) as { ok: boolean; extension: WorldExtensionRecord };
    expect(reloadBody.ok).toBe(true);

    // 8. Revisions & Rollback
    const revsRes = await app.request("/api/world/extensions/ping-ext/revisions");
    expect(revsRes.status).toBe(200);
    const revsBody = (await revsRes.json()) as { revisions: WorldExtensionRevisionRecord[] };
    expect(revsBody.revisions.length).toBeGreaterThanOrEqual(2);

    const rbRes = await app.request("/api/world/extensions/ping-ext/rollback", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ revision: 1 }),
    });
    expect(rbRes.status).toBe(200);
    const rbBody = (await rbRes.json()) as {
      extension: WorldExtensionRecord;
      revision: WorldExtensionRevisionRecord;
    };
    expect(rbBody.extension.activeRevision).toBe(1);
    expect(rbBody.revision.revision).toBe(1);

    // 9. KV & Commands & Overview
    worldState.setExtensionKv("ping-ext", "telegram/b1/group/-1001", "user:1", { score: 42 });
    const kvRes = await app.request(
      "/api/world/extensions/ping-ext/kv?scopeKey=telegram%2Fb1%2Fgroup%2F-1001&prefix=user:",
    );
    expect(kvRes.status).toBe(200);
    const kvBody = (await kvRes.json()) as { entries: WorldExtensionKvEntry[] };
    expect(kvBody.entries).toHaveLength(1);

    const cmdsRes = await app.request("/api/world/commands?scopeKey=telegram%2Fb1%2Fgroup%2F-1001");
    expect(cmdsRes.status).toBe(200);
    const cmdsBody = (await cmdsRes.json()) as { commands: WorldRegisteredCommandInfo[] };
    expect(cmdsBody.commands.some((c) => c.name === "ping")).toBe(true);

    const ovRes = await app.request("/api/world/overview");
    expect(ovRes.status).toBe(200);
    const ovBody = (await ovRes.json()) as WorldOverviewResponse;
    expect((ovBody.extensions ?? []).map((e) => e.name)).toContain("ping-ext");
    expect((ovBody.commands ?? []).some((c) => c.name === "ping")).toBe(true);

    // 10. Error handling: path traversal, syntax error, 404
    const badPath = await app.request("/api/world/extensions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "../escape", sourceCode: SAMPLE_PING_EXT_V1 }),
    });
    expect(badPath.status).toBe(400);

    const badSyntax = await app.request("/api/world/extensions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "bad-syn", sourceCode: "export default {{{" }),
    });
    expect(badSyntax.status).toBe(400);

    const notFound = await app.request("/api/world/extensions/nonexistent/source");
    expect(notFound.status).toBe(404);

    // 11. DELETE
    const delRes = await app.request("/api/world/extensions/ping-ext", { method: "DELETE" });
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ ok: true, deleted: true });
  });

  it("L7 CLI: penguin world ext subcommands talk purely over HTTP", async () => {
    const { app, dataRoot } = await createLiveFixture();

    const tpl = await execCli(app, ["ext", "templates", "--json"]);
    expect(tpl.code).toBe(0);
    expect(JSON.parse(tpl.stdout).count).toBe(4);

    const created = await execCli(app, ["ext", "create", "cli-checkin", "--template", "point-checkin", "--json"]);
    expect(created.code).toBe(0);
    expect(JSON.parse(created.stdout).extension.name).toBe("cli-checkin");

    const ls = await execCli(app, ["ext", "ls"]);
    expect(ls.code).toBe(0);
    expect(ls.stdout).toContain("cli-checkin");

    const read = await execCli(app, ["ext", "read", "cli-checkin"]);
    expect(read.code).toBe(0);
    expect(read.stdout).toContain("签到");

    const localFile = path.join(dataRoot, "local-ping.mjs");
    fs.writeFileSync(localFile, SAMPLE_PING_EXT_V2, "utf8");
    const saved = await execCli(app, ["ext", "save", "cli-checkin", "--file", localFile, "--note", "cli-v2", "--json"]);
    expect(saved.code).toBe(0);
    expect(JSON.parse(saved.stdout).revision.revision).toBe(2);

    const tested = await execCli(app, ["ext", "test", "cli-checkin", "--text", "/ping hi", "--json"]);
    expect(tested.code).toBe(0);
    expect(JSON.parse(tested.stdout).repliedText).toBe("pong-v2:hi");

    const revs = await execCli(app, ["ext", "revisions", "cli-checkin", "--json"]);
    expect(revs.code).toBe(0);
    expect(JSON.parse(revs.stdout).count).toBeGreaterThanOrEqual(2);

    const rb = await execCli(app, ["ext", "rollback", "cli-checkin", "1", "--json"]);
    expect(rb.code).toBe(0);
    expect(JSON.parse(rb.stdout).extension.activeRevision).toBe(1);

    const togOff = await execCli(app, ["ext", "toggle", "cli-checkin", "--off"]);
    expect(togOff.code).toBe(0);
    const togOn = await execCli(app, ["ext", "toggle", "cli-checkin", "--on"]);
    expect(togOn.code).toBe(0);

    const mode = await execCli(app, ["ext", "mode", "cli-checkin", "restricted"]);
    expect(mode.code).toBe(0);

    const reload = await execCli(app, ["ext", "reload", "cli-checkin"]);
    expect(reload.code).toBe(0);

    const cmds = await execCli(app, ["ext", "commands"]);
    expect(cmds.code).toBe(0);
    expect(cmds.stdout).toContain("/help");

    const kv = await execCli(app, ["ext", "kv", "cli-checkin"]);
    expect(kv.code).toBe(0);

    const del = await execCli(app, ["ext", "delete", "cli-checkin", "--json"]);
    expect(del.code).toBe(0);
    expect(JSON.parse(del.stdout)).toEqual({ ok: true, deleted: true });
  });
});

const SAMPLE_PKG_FILES: Record<string, string> = {
  "manifest.json": JSON.stringify({
    name: "digest-pkg",
    title: "分层日报插件",
    version: "1.0.0",
    entry: "index.mjs",
    configSchema: [
      { key: "topN", label: "榜单人数", type: "number", default: 3 },
      { key: "tag", label: "标题前缀", type: "string", default: "日报" },
    ],
  }, null, 2),
  "lib/fmt.mjs": 'export function fmtTitle(tag, n) { return `[${tag}:top${n}]`; }\n',
  "SKILL.md": "# Digest Skill\nBe concise.\n",
  "index.mjs": `import { fmtTitle } from "./lib/fmt.mjs";
export default function setup(api) {
  api.command({ name: "report", description: "生成日报", permission: "anyone" }, async (_cmd, ctx) => {
    const cfg = await ctx.config.get();
    const head = fmtTitle(cfg.tag, cfg.topN);
    await ctx.files.write("reports/daily.md", head + "\\nhello");
    const html = await ctx.files.write("reports/card.html", "<h1>" + head + "</h1>");
    return ctx.reply({ text: head + " " + html.url, files: [{ dataFile: "reports/daily.md" }] });
  });
}
`,
};

const jsonReq = (app: Hono<AppEnv>, method: string, url: string, body: unknown) =>
  app.request(url, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

describe("C9: Level 2 Multi-File Packages, Per-Scope Config, Data-Files & CLI", () => {
  it("L6 REST routes: package create, files-source, config, data-files + HTML CSP & CLI parity", async () => {
    const { app, controller } = await createLiveFixture();

    const createRes = await jsonReq(app, "POST", "/api/world/extensions", { name: "digest-pkg", files: SAMPLE_PKG_FILES });
    expect(createRes.status).toBe(201);
    expect(((await createRes.json()) as { extension: WorldExtensionRecord }).extension.packageKind).toBe("directory");

    const listFilesRes = await app.request("/api/world/extensions/digest-pkg/files-source");
    expect(listFilesRes.status).toBe(200);
    const listFiles = (await listFilesRes.json()) as { packageKind: string; files: Array<{ relPath: string }> };
    expect(listFiles.packageKind).toBe("directory");
    expect(listFiles.files.map((f) => f.relPath)).toEqual(["index.mjs", "lib/fmt.mjs", "manifest.json", "SKILL.md"]);

    const readFmt = (await (await app.request("/api/world/extensions/digest-pkg/files-source?relPath=lib/fmt.mjs")).json()) as {
      content: string; sha256: string;
    };
    expect(readFmt.content).toContain("fmtTitle");
    expect(readFmt.sha256.length).toBe(64);

    expect((await jsonReq(app, "PUT", "/api/world/extensions/digest-pkg/files-source", { relPath: "lib/fmt.mjs", content: "export function {{{" })).status).toBe(400);
    expect((await jsonReq(app, "PUT", "/api/world/extensions/digest-pkg/files-source", {
      relPath: "lib/fmt.mjs",
      content: 'export function fmtTitle(tag, n) { return `<${tag}#${n}>`; }\n',
    })).status).toBe(200);

    const cfg0 = (await (await app.request("/api/world/extensions/digest-pkg/config")).json()) as { schema: unknown[]; effective: Record<string, unknown> };
    expect(cfg0.schema).toHaveLength(2);
    expect(cfg0.effective).toEqual({ topN: 3, tag: "日报" });

    expect((await jsonReq(app, "PATCH", "/api/world/extensions/digest-pkg/config", { scopeKey: "*", config: { topN: 5 } })).status).toBe(200);
    expect((await jsonReq(app, "PATCH", "/api/world/extensions/digest-pkg/config", { scopeKey: "telegram/b1/group/-1001", config: { tag: "周报" } })).status).toBe(200);
    const scopedCfg = (await (await app.request("/api/world/extensions/digest-pkg/config?scopeKey=telegram%2Fb1%2Fgroup%2F-1001")).json()) as {
      effective: Record<string, unknown>; persisted: Record<string, unknown>; scopes: string[];
    };
    expect(scopedCfg.effective).toEqual({ topN: 5, tag: "周报" });
    expect(scopedCfg.persisted).toEqual({ tag: "周报" });
    expect(scopedCfg.scopes).toEqual(["*", "telegram/b1/group/-1001"]);

    const runRes = await controller.getExtensionManager().dispatchPreGateEvent({
      kind: "message", subType: "text", eventId: "ev_c9_1", platform: "telegram", botId: "b1",
      scopeKey: "telegram/b1/group/-1001", chatId: "-1001", chatKind: "group",
      senderTrustTier: "trusted_controller", text: "/report", timestamp: new Date().toISOString(),
    });
    expect(runRes.decision.action).toBe("reply");
    if (runRes.decision.action === "reply") expect(runRes.decision.text).toContain("<周报#5>");

    const dataList = (await (await app.request("/api/world/extensions/digest-pkg/data-files?prefix=reports/")).json()) as {
      files: Array<{ relPath: string; url: string }>;
    };
    expect(dataList.files.map((f) => f.relPath)).toEqual(["reports/card.html", "reports/daily.md"]);
    for (const targetUrl of [
      dataList.files[0]!.url,
      "/api/world/extensions/digest-pkg/data-files/reports/card.html",
      "/api/world/extensions/digest-pkg/data-files?path=reports/card.html",
    ]) {
      const dl = await app.request(targetUrl);
      expect(dl.status).toBe(200);
      expect(dl.headers.get("content-type")).toContain("text/html");
      expect(dl.headers.get("x-content-type-options")).toBe("nosniff");
      expect(dl.headers.get("content-security-policy")).toBe(
        "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data: https:; font-src 'self' data:; script-src 'none'",
      );
      expect(await dl.text()).toContain("<h1><周报#5></h1>");
    }

    expect((await app.request("/api/world/extensions/digest-pkg/data-files/..%2Fmanifest.json")).status).toBe(400);
    expect((await app.request("/api/world/extensions/digest-pkg/data-files?path=..%2Fmanifest.json")).status).toBe(400);
    expect((await app.request("/api/world/extensions/digest-pkg/data-files/missing.txt")).status).toBe(404);

    // L7 CLI parity: files, config, data
    const cliFiles = await execCli(app, ["ext", "files", "digest-pkg", "--json"]);
    expect(cliFiles.code).toBe(0);
    expect(JSON.parse(cliFiles.stdout).count).toBe(4);
    expect((await execCli(app, ["ext", "files", "digest-pkg", "--read", "SKILL.md"])).stdout).toContain("Digest Skill");
    const cliSetCfg = await execCli(app, ["ext", "config", "digest-pkg", "--scope", "telegram/b1/group/-1001", "--set", '{"topN":9}', "--json"]);
    expect(cliSetCfg.code).toBe(0);
    expect(JSON.parse(cliSetCfg.stdout).effective.topN).toBe(9);
    expect((await execCli(app, ["ext", "config", "digest-pkg", "--scope", "telegram/b1/group/-1001"])).stdout).toContain("周报");
    const cliData = await execCli(app, ["ext", "data", "digest-pkg", "--json"]);
    expect(cliData.code).toBe(0);
    expect(JSON.parse(cliData.stdout).count).toBe(2);
    expect((await execCli(app, ["ext", "data", "digest-pkg", "--read", "reports/daily.md"])).stdout).toContain("<周报#5>");
  });

  it("L5 world_extension C9 actions & 3-tier guard (save_package, list/read/write_file, config, data_files)", async () => {
    let trigger: WorldSessionTriggerOrigin = { tier: "local_desktop", startedAtMs: Date.now() };
    const { controller, env } = await createAgentEnvFixture("c9.tools", () => trigger);

    const saved = await runTool(env, "world_extension", { action: "save_package", name: "digest-pkg", files: SAMPLE_PKG_FILES });
    expect(saved.parsed.ok).toBe(true);
    expect((saved.parsed.dryRun as WorldExtensionDryRunResult).repliedText).toContain("[日报:top3]");
    expect((await runTool(env, "world_extension", { action: "list_files", name: "digest-pkg" })).parsed.count).toBe(4);
    expect((await runTool(env, "world_extension", { action: "read_file", name: "digest-pkg", relPath: "SKILL.md" })).parsed.content).toContain("Digest Skill");

    const wf = await runTool(env, "world_extension", {
      action: "write_file", name: "digest-pkg", relPath: "lib/fmt.mjs",
      content: 'export function fmtTitle(tag, n) { return `(${tag}:${n})`; }\n',
    });
    expect(wf.parsed.ok).toBe(true);
    expect((wf.parsed.dryRun as WorldExtensionDryRunResult).repliedText).toContain("(日报:3)");

    const setCfg = await runTool(env, "world_extension", { action: "set_config", name: "digest-pkg", scopeKey: "*", config: { topN: 8 } });
    expect((setCfg.parsed.effective as Record<string, unknown>).topN).toBe(8);
    expect(((await runTool(env, "world_extension", { action: "get_config", name: "digest-pkg" })).parsed.effective as Record<string, unknown>).topN).toBe(8);

    await controller.getExtensionManager().dispatchPreGateEvent({
      kind: "message", subType: "text", eventId: "ev_c9_l5", platform: "telegram", botId: "b1",
      scopeKey: "telegram/b1/group/-1", chatId: "-1", chatKind: "group",
      senderTrustTier: "trusted_controller", text: "/report", timestamp: new Date().toISOString(),
    });
    expect((await runTool(env, "world_extension", { action: "data_files", name: "digest-pkg" })).parsed.count).toBe(2);
    const dfRead = await runTool(env, "world_extension", { action: "data_files", name: "digest-pkg", relPath: "reports/daily.md" });
    expect(dfRead.parsed.ok).toBe(true);
    expect(dfRead.parsed.content).toContain("(日报:8)");

    trigger = { tier: "trusted_controller", platform: "telegram", botId: "b1", scopeKey: "telegram/b1/private/1", senderId: "1", startedAtMs: Date.now() };
    expect((await runTool(env, "world_extension", { action: "save_package", name: "ext-pkg-2", files: SAMPLE_PKG_FILES })).parsed.status).toBe("approval_required");
    expect((await runTool(env, "world_extension", { action: "write_file", name: "digest-pkg", relPath: "SKILL.md", content: "# Updated\n" })).parsed.status).toBe("approval_required");

    trigger = { tier: "untrusted_member", platform: "telegram", botId: "b1", scopeKey: "telegram/b1/group/-1", senderId: "u2", startedAtMs: Date.now() };
    for (const ro of [
      { action: "list_files", name: "digest-pkg" },
      { action: "read_file", name: "digest-pkg", relPath: "SKILL.md" },
      { action: "get_config", name: "digest-pkg" },
      { action: "data_files", name: "digest-pkg" },
    ]) {
      expect((await runTool(env, "world_extension", ro)).parsed.ok).toBe(true);
    }
    for (const wa of ["save_package", "write_file", "set_config"]) {
      const recs: AmspRecord[] = [];
      for await (const r of env.executeTool({
        toolCall: toolCall({ name: "world_extension", arguments: JSON.stringify({ action: wa, name: "digest-pkg" }), toolCallId: `tc_c9_${wa}` }),
      })) recs.push(r);
      const last = recs[recs.length - 1]!.payload as { status: string; output: string };
      expect(last.status).not.toBe("completed");
      expect(last.output).toContain("安全边界拦截");
    }
  });
});

describe("C40: L6 POST /extensions/run & L7 CLI ext run", () => {
  it("POST /api/world/extensions/run executes /签到, supports deliver:true, and rejects invalid/reserved calls", async () => {
    const { app } = await createLiveFixture();
    const scopeA = "telegram/b1/group/-100401";
    const scopeB = "telegram/b1/group/-100402";
    expect((await jsonReq(app, "POST", "/api/world/extensions", { name: "checkin-run", templateId: "point-checkin" })).status).toBe(201);

    expect((await jsonReq(app, "POST", "/api/world/extensions/run", { commandText: "/签到" })).status).toBe(400);

    const runRes = await jsonReq(app, "POST", "/api/world/extensions/run", { commandText: "/签到", scopeKey: scopeA });
    expect(runRes.status).toBe(200);
    const runBody = (await runRes.json()) as WorldExtensionRunResult;
    expect(runBody).toMatchObject({ ok: true, delivered: false, extName: "checkin-run", command: "签到" });
    expect(runBody.text).toContain("签到成功");
    expect(typeof runBody.durationMs).toBe("number");

    const deliverRes = await jsonReq(app, "POST", "/api/world/extensions/run", { commandText: "/签到", scopeKey: scopeB, deliver: true });
    expect(deliverRes.status).toBe(200);
    const deliverBody = (await deliverRes.json()) as WorldExtensionRunResult;
    expect(deliverBody).toMatchObject({ ok: true, delivered: true });
    expect(deliverBody.text).toContain("签到成功");
    expect(deliverBody.hint).toContain("NO_REPLY");
    expect(typeof deliverBody.receiptId).toBe("string");

    const reservedRes = await jsonReq(app, "POST", "/api/world/extensions/run", { commandText: "/stop", scopeKey: scopeA });
    expect(reservedRes.status).toBe(400);
    expect((await reservedRes.json()) as WorldExtensionRunResult).toMatchObject({ ok: false, errorCode: "reserved_control_command" });

    const unknownRes = await jsonReq(app, "POST", "/api/world/extensions/run", { commandText: "/nonexistent_cmd_xyz", scopeKey: scopeA });
    expect(unknownRes.status).toBe(404);
    expect((await unknownRes.json()) as WorldExtensionRunResult).toMatchObject({ ok: false, errorCode: "command_not_found" });
  });

  it("L7 CLI: penguin world ext run executes /签到 end-to-end (--json, human-readable, --deliver, errors)", async () => {
    const { app } = await createLiveFixture();
    const scopeJson = "telegram/b1/group/-100411";
    const scopeHuman = "telegram/b1/group/-100412";

    const helpRes = await execCli(app, ["ext", "--help"]);
    expect(helpRes.code).toBe(0);
    expect(helpRes.stdout).toContain("ext run <commandText>");
    expect((await execCli(app, ["ext", "create", "cli-run-checkin", "--template", "point-checkin", "--json"])).code).toBe(0);

    const jsonRun = await execCli(app, ["ext", "run", "/签到", "--scope", scopeJson, "--json"]);
    expect(jsonRun.code).toBe(0);
    const parsedJson = JSON.parse(jsonRun.stdout) as WorldExtensionRunResult;
    expect(parsedJson).toMatchObject({ ok: true, delivered: false, extName: "cli-run-checkin", command: "签到" });
    expect(parsedJson.text).toContain("签到成功");
    expect(typeof parsedJson.durationMs).toBe("number");

    const humanRun = await execCli(app, ["ext", "run", "/签到", "--scope", scopeHuman, "--name", "cli-run-checkin", "--deliver"]);
    expect(humanRun.code).toBe(0);
    expect(humanRun.stdout).toContain("cli-run-checkin");
    expect(humanRun.stdout).toContain("/签到");
    expect(humanRun.stdout).toContain("delivered=true");
    expect(humanRun.stdout).toContain("签到成功");

    const stopRun = await execCli(app, ["ext", "run", "/stop", "--scope", scopeJson]);
    expect(stopRun.code).toBe(1);
    expect(stopRun.stderr).toContain("保留指令");

    const noScope = await execCli(app, ["ext", "run", "/签到"]);
    expect(noScope.code).toBe(1);
    expect(noScope.stderr).toContain("--scope");
  });
});
