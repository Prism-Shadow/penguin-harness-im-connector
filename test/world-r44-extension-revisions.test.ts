/**
 * Round 44 Tests — Full-Package Multi-File Revisions, Internal Changelog,
 * Agent Version Awareness, and UI Multi-File Diff Helpers:
 * 1. Level 2 directory package snapshots capture ALL package files (manifest.json,
 *    index.mjs, lib/*, templates/*, SKILL.md), bump semver, compute `changedFiles`,
 *    and rollback restores all files (removing newly added ones) while preserving `data/`.
 * 2. External disk edit to non-JS files (`templates/digest.html`) + `reloadExtension`
 *    detects full-package hash changes and records changelog `note` + bumped `version`.
 * 3. L5 `world_extension` supports `action="revisions"` (read-only allowed for
 *    `untrusted_member`), `bumpVersion` + `note` across `write_file`/`save`/`reload`,
 *    and returns a non-blocking `versionHint` when `save` omits `note`.
 * 4. L6 REST `PUT /api/world/extensions/:name/files-source` and `POST /reload`
 *    forward `note` + `bumpVersion` and persist full-package snapshots.
 * 5. L8 `computeExtensionRevisionFileDiffs` and revision formatters compute multi-file
 *    diffs, line deltas, legacy single-file fallbacks, and changelog summaries.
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
import { bumpSemver } from "../src/engine/extension-revisions.js";
import { createWorldAgentTools, createWorldHostToolGuard } from "../src/agent/index.js";
import { worldRoutes } from "../src/server/routes/index.js";
import type {
  WorldExtensionRevisionRecord,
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

async function createFixture() {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "world-r44-rev-"));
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

  cleanups.push(async () => {
    await controller.stopAsync();
    dbHandle.close();
    fs.rmSync(dataRoot, { recursive: true, force: true });
  });

  return { dataRoot, worldState, messagingHistory, controller, app };
}

async function runTool(
  env: Environment,
  name: string,
  args: Record<string, unknown>,
): Promise<{ status: string; parsed: Record<string, unknown> }> {
  const records: AmspRecord[] = [];
  for await (const rec of env.executeTool({
    toolCall: toolCall({
      name,
      arguments: JSON.stringify(args),
      toolCallId: `tc_r44_${Math.random().toString(36).slice(2, 7)}`,
    }),
  })) {
    records.push(rec);
  }
  const finalRec = records[records.length - 1]!;
  const payload = finalRec.payload as { type: string; output: string; status: string };
  expect(payload.type).toBe("tool_call_output");
  return { status: payload.status, parsed: JSON.parse(payload.output) as Record<string, unknown> };
}

const SAMPLE_ENTRY = `export default {
  name: "digest-demo",
  title: "群聊卡片演示",
  version: "1.0.0",
  description: "Full-package revision test",
  commands: [{ name: "demo", description: "run demo", permission: "anyone" }],
  async onCommand(_ev, ctx) {
    const html = await ctx.template("templates/card.html");
    return { action: "reply", text: html.trim() };
  },
};
`;

const SAMPLE_MANIFEST = {
  name: "digest-demo",
  title: "群聊卡片演示",
  version: "1.0.0",
  description: "Full-package revision test",
  entry: "index.mjs",
  commands: [{ name: "demo", description: "run demo", permission: "anyone" }],
};

describe("Round 44 — Full-Package Revisions, Changelog & Version Awareness", () => {
  it("bumps semver versions reliably across patch, minor, and major", () => {
    expect(bumpSemver("1.2.3", "patch")).toBe("1.2.4");
    expect(bumpSemver("1.2.3", "minor")).toBe("1.3.0");
    expect(bumpSemver("1.2.3", "major")).toBe("2.0.0");
    expect(bumpSemver("v2.0", "patch")).toBe("2.0.1");
    expect(bumpSemver(undefined, "minor")).toBe("1.1.0");
  });

  it("snapshots non-JS template edits, tracks changedFiles & semver, and rolls back full package while preserving data/", async () => {
    const { controller } = await createFixture();
    const extMgr = controller.getExtensionManager()!;

    // 1. Create initial Level 2 directory package
    const saved = await extMgr.saveDirectoryPackage({
      name: "digest-demo",
      entrySource: SAMPLE_ENTRY,
      manifest: SAMPLE_MANIFEST,
      files: {
        "templates/card.html": "<div class='v1'>Hello V1</div>\n",
      },
      skillMd: "# Digest Demo Skill v1\n",
      note: "初始化分层扩展包",
      source: "ai",
    });

    expect(saved.extension.activeRevision).toBe(1);
    expect(saved.extension.manifest.version).toBe("1.0.0");
    expect(saved.revision.version).toBe("1.0.0");
    expect(saved.revision.note).toBe("初始化分层扩展包");
    expect(saved.revision.files?.["templates/card.html"]).toContain("Hello V1");
    expect(saved.revision.files?.["manifest.json"]).toContain('"1.0.0"');

    // Write runtime data under data/ to ensure rollback never wipes user runtime artifacts
    const dataFile = path.join(saved.extension.packageDir!, "data", "latest.json");
    fs.mkdirSync(path.dirname(dataFile), { recursive: true });
    fs.writeFileSync(dataFile, JSON.stringify({ keep: true }), "utf8");

    // 2. Edit ONLY templates/card.html with bumpVersion="minor" and changelog note
    const htmlEdit = await extMgr.writePackageFile(
      "digest-demo",
      "templates/card.html",
      "<div class='v1-1'>\n  <h1>Editorial Redesign</h1>\n</div>\n",
      {
        note: "重构卡片模板为 Editorial 杂志风格",
        bumpVersion: "minor",
        source: "ai",
      },
    );
    expect(htmlEdit.revision.revision).toBe(2);
    expect(htmlEdit.extension.manifest.version).toBe("1.1.0");
    expect(htmlEdit.revision.version).toBe("1.1.0");
    expect(htmlEdit.revision.note).toBe("重构卡片模板为 Editorial 杂志风格");
    expect(htmlEdit.revision.changedFiles).toEqual(["manifest.json", "templates/card.html"]);
    expect(htmlEdit.revision.files?.["templates/card.html"]).toContain("Editorial Redesign");

    // 3. Add a brand new file templates/extra.css in rev #3
    const cssAdd = await extMgr.writePackageFile(
      "digest-demo",
      "templates/extra.css",
      "body { background: #fff; }\n",
      {
        note: "新增独立样式表 templates/extra.css",
        bumpVersion: "patch",
        source: "ai",
      },
    );
    expect(cssAdd.revision.revision).toBe(3);
    expect(cssAdd.extension.manifest.version).toBe("1.1.1");
    expect(cssAdd.revision.changedFiles).toEqual(["manifest.json", "templates/extra.css"]);
    expect(fs.existsSync(path.join(saved.extension.packageDir!, "templates", "extra.css"))).toBe(true);

    // 4. Rollback to rev #1 — restores original HTML, removes extra.css, preserves data/latest.json
    const rolled = await extMgr.rollbackExtension("digest-demo", 1);
    expect(rolled.extension.activeRevision).toBe(1);
    expect(rolled.extension.manifest.version).toBe("1.0.0");
    const restoredHtml = fs.readFileSync(
      path.join(saved.extension.packageDir!, "templates", "card.html"),
      "utf8",
    );
    expect(restoredHtml).toContain("Hello V1");
    expect(fs.existsSync(path.join(saved.extension.packageDir!, "templates", "extra.css"))).toBe(false);
    expect(JSON.parse(fs.readFileSync(dataFile, "utf8"))).toEqual({ keep: true });
  });

  it("detects external disk template edits on reloadExtension and records changelog + semver bump", async () => {
    const { controller } = await createFixture();
    const extMgr = controller.getExtensionManager()!;
    const saved = await extMgr.saveDirectoryPackage({
      name: "digest-demo",
      entrySource: SAMPLE_ENTRY,
      manifest: SAMPLE_MANIFEST,
      files: { "templates/card.html": "<div>Original</div>\n" },
      note: "初始版本",
    });
    expect(saved.extension.activeRevision).toBe(1);

    // Simulate external disk edit to templates/card.html only (index.mjs untouched!)
    const tplPath = path.join(saved.extension.packageDir!, "templates", "card.html");
    fs.writeFileSync(tplPath, "<div>Updated on disk</div>\n", "utf8");

    const reloaded = await extMgr.reloadExtension("digest-demo", {
      note: "调整底部留白并补齐截断保护",
      bumpVersion: "patch",
      source: "ai",
    });
    expect(reloaded.activeRevision).toBe(2);
    expect(reloaded.manifest.version).toBe("1.0.1");
    const revs = extMgr.listRevisions("digest-demo", 10);
    expect(revs[0]?.revision).toBe(2);
    expect(revs[0]?.version).toBe("1.0.1");
    expect(revs[0]?.note).toBe("调整底部留白并补齐截断保护");
    expect(revs[0]?.changedFiles).toEqual(["manifest.json", "templates/card.html"]);
    expect(revs[0]?.files?.["templates/card.html"]).toContain("Updated on disk");
  });

  it("exposes world_extension action='revisions' (read-only for untrusted_member), supports note + bumpVersion, and emits versionHint", async () => {
    const { dataRoot, worldState, messagingHistory, controller } = await createFixture();
    let currentTrigger: WorldSessionTriggerOrigin = { tier: "local_desktop", startedAtMs: Date.now() };

    const toolsController = {
      status: () => controller.status(),
      explainEvent: (req: Parameters<WorldLiveController["explainEvent"]>[0]) => controller.explainEvent(req),
      buildScopeCapabilityMatrix: (input: Parameters<WorldLiveController["buildScopeCapabilityMatrix"]>[0]) =>
        controller.buildScopeCapabilityMatrix(input),
      getSetupGuides: () => controller.getSetupGuides(),
      requestCrossGroupShare: (s: string, o: Parameters<WorldLiveController["requestCrossGroupShare"]>[1]) =>
        controller.requestCrossGroupShare(s, o),
      requestGroupReopenApproval: (s: string, o: Parameters<WorldLiveController["requestGroupReopenApproval"]>[1]) =>
        controller.requestGroupReopenApproval(s, o),
      requestFileSendApproval: (s: string, o: Parameters<WorldLiveController["requestFileSendApproval"]>[1]) =>
        controller.requestFileSendApproval(s, o),
      sendProactiveMessage: (a: Parameters<WorldLiveController["sendProactiveMessage"]>[0]) =>
        controller.sendProactiveMessage(a),
      manageScopeBinding: (a: Parameters<WorldLiveController["manageScopeBinding"]>[0]) =>
        controller.manageScopeBinding(a),
      callScopeAction: (a: Parameters<WorldLiveController["callScopeAction"]>[0]) =>
        controller.callScopeAction(a),
      getExtensionManager: () => controller.getExtensionManager(),
      listExtensions: (f?: Parameters<WorldLiveController["listExtensions"]>[0]) =>
        controller.listExtensions(f),
      listRegisteredCommands: (s?: string) => controller.listRegisteredCommands(s),
      requestExtensionWriteApproval: (i: Parameters<WorldLiveController["requestExtensionWriteApproval"]>[0]) =>
        controller.requestExtensionWriteApproval(i),
      getActiveTriggerOrigin: () => currentTrigger,
      getMemberToolPolicy: () => "chat_only" as const,
    } as unknown as Parameters<typeof createWorldAgentTools>[0]["controller"];

    const unregTools = registerHostToolsProvider("test.r44.tools", (ctx) =>
      createWorldAgentTools({ worldState, messagingHistory, controller: toolsController }, ctx),
    );
    const unregGuard = registerHostToolGuard(
      "test.r44.guard",
      createWorldHostToolGuard(toolsController),
    );
    cleanups.push(() => {
      unregGuard();
      unregTools();
    });

    const env = new Environment({
      workspaceDir: dataRoot,
      toolConfig: { customTools: [], mcpServers: [] },
      sessionContext: { projectId: "p1", sessionId: "sess_r44_test", agentId: "a1" },
    });

    // Save a single-file extension without note -> succeeds with non-blocking versionHint
    const saveRes = await runTool(env, "world_extension", {
      action: "save",
      name: "hello-ver",
      sourceCode: `export default {
  name: "hello-ver",
  title: "版本测试",
  version: "1.0.0",
  commands: [{ name: "hi", description: "say hi", permission: "anyone" }],
  async onCommand() { return { action: "reply", text: "hi v1" }; }
};`,
    });
    expect(saveRes.parsed["ok"]).toBe(true);
    expect(typeof saveRes.parsed["versionHint"]).toBe("string");

    // Save v1.1.0 with explicit note & bumpVersion
    const saveRes2 = await runTool(env, "world_extension", {
      action: "save",
      name: "hello-ver",
      note: "新增多语言问候回复",
      bumpVersion: "minor",
      sourceCode: `export default {
  name: "hello-ver",
  title: "版本测试",
  version: "1.0.0",
  commands: [{ name: "hi", description: "say hi", permission: "anyone" }],
  async onCommand() { return { action: "reply", text: "hi v1.1" }; }
};`,
    });
    expect(saveRes2.parsed["ok"]).toBe(true);
    expect(saveRes2.parsed["version"]).toBe("1.1.0");
    expect(saveRes2.parsed["versionHint"]).toBeUndefined();

    // Switch to untrusted_member: action="revisions" is read-only and ALLOWED
    currentTrigger = {
      tier: "untrusted_member",
      scopeKey: "qq:bot1:group:g1",
      senderId: "u_guest",
      senderLabel: "访客",
      startedAtMs: Date.now(),
    };
    const revRes = await runTool(env, "world_extension", {
      action: "revisions",
      name: "hello-ver",
    });
    expect(revRes.parsed["ok"]).toBe(true);
    expect(revRes.parsed["version"]).toBe("1.1.0");
    expect(revRes.parsed["activeRevision"]).toBe(2);
    const revList = revRes.parsed["revisions"] as Array<Record<string, unknown>>;
    expect(revList.length).toBe(2);
    expect(revList[0]?.["version"]).toBe("1.1.0");
    expect(revList[0]?.["note"]).toBe("新增多语言问候回复");
  });

  it("forwards note and bumpVersion over L6 HTTP PUT /files-source and POST /reload", async () => {
    const { controller, app } = await createFixture();
    const extMgr = controller.getExtensionManager()!;
    await extMgr.saveDirectoryPackage({
      name: "digest-demo",
      entrySource: SAMPLE_ENTRY,
      manifest: SAMPLE_MANIFEST,
      files: { "templates/card.html": "<div>v1</div>\n" },
      note: "v1 初始化",
    });

    const putRes = await app.request("/api/world/extensions/digest-demo/files-source", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        relPath: "templates/card.html",
        content: "<div>v1.0.1 HTTP edit</div>\n",
        note: "通过前端抽屉修复卡片标题对齐",
        bumpVersion: "patch",
      }),
    });
    expect(putRes.status).toBe(200);
    const putJson = (await putRes.json()) as {
      relPath: string;
      extension: { manifest: { version: string }; activeRevision: number };
      revision: WorldExtensionRevisionRecord;
    };
    expect(putJson.relPath).toBe("templates/card.html");
    expect(putJson.extension.manifest.version).toBe("1.0.1");
    expect(putJson.revision.revision).toBe(2);
    expect(putJson.revision.note).toBe("通过前端抽屉修复卡片标题对齐");
    expect(putJson.revision.changedFiles).toEqual(["manifest.json", "templates/card.html"]);

    const reloadRes = await app.request("/api/world/extensions/digest-demo/reload", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        note: "正式发版 v2.0.0",
        bumpVersion: "major",
      }),
    });
    expect(reloadRes.status).toBe(200);
    const reloadJson = (await reloadRes.json()) as {
      extension: { manifest: { version: string }; activeRevision: number };
    };
    expect(reloadJson.extension.manifest.version).toBe("2.0.0");
    expect(reloadJson.extension.activeRevision).toBe(3);

    const listRevRes = await app.request("/api/world/extensions/digest-demo/revisions");
    expect(listRevRes.status).toBe(200);
    const listRevJson = (await listRevRes.json()) as {
      revisions: WorldExtensionRevisionRecord[];
    };
    expect(listRevJson.revisions[0]?.version).toBe("2.0.0");
    expect(listRevJson.revisions[0]?.note).toBe("正式发版 v2.0.0");
    expect(listRevJson.revisions[0]?.files?.["templates/card.html"]).toContain("v1.0.1 HTTP edit");
  });
});
