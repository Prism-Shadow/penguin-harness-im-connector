import { describe, expect, it } from "vitest";
import { openWorldDb, WorldStateRepo } from "../src/storage/index.js";

describe("World Extensions Storage (C1: Registry, Rolling 20 Revisions & Isolated KV)", () => {
  it("persists extensions, deduplicates identical revision snapshots, and enforces 20-revision retention", () => {
    const handle = openWorldDb(":memory:");
    try {
      const repo = new WorldStateRepo(handle.db);
      const created = repo.upsertExtension({
        name: "point-checkin",
        title: "群签到积分",
        description: "每日签到与积分榜",
        filePath: "/tmp/world-extensions/point-checkin.mjs",
        scopeKey: "feishu/bot1/group/g1",
        manifest: {
          name: "point-checkin",
          title: "群签到积分",
          version: "1.0.0",
          description: "每日签到与积分榜",
          hooks: ["onCommand"],
          commands: [{ name: "签到", description: "每日签到领积分", permission: "anyone" }],
        },
      });
      expect(created.name).toBe("point-checkin");
      expect(created.mode).toBe("standard");
      expect(created.status).toBe("active");
      expect(created.manifest.commands?.[0]?.name).toBe("签到");

      const rev1 = repo.recordExtensionRevision({
        extName: "point-checkin",
        contentSha256: "sha-1",
        sourceCode: "export default { version: '1' };",
        note: "initial",
        source: "local",
      });
      // Identical SHA deduplicates
      const rev1Dup = repo.recordExtensionRevision({
        extName: "point-checkin",
        contentSha256: "sha-1",
        sourceCode: "export default { version: '1' };",
        source: "local",
      });
      expect(rev1Dup.revision).toBe(rev1.revision);

      // Push 24 more revisions -> only latest 20 kept
      for (let i = 2; i <= 25; i++) {
        repo.recordExtensionRevision({
          extName: "point-checkin",
          contentSha256: `sha-${i}`,
          sourceCode: `export default { version: '${i}' };`,
          source: i % 2 === 0 ? "ai" : "local",
        });
      }
      const list = repo.listExtensionRevisions("point-checkin", 50);
      expect(list.length).toBe(20);
      expect(list[0]!.revision).toBe(25);
      expect(list[0]!.status).toBe("active");
      expect(list[list.length - 1]!.revision).toBe(6);

      // Mark rev 25 tripped and verify last healthy lookup returns rev 24
      repo.markExtensionRevisionStatus("point-checkin", 25, "tripped");
      const healthy = repo.findLastHealthyExtensionRevision("point-checkin", 25);
      expect(healthy?.revision).toBe(24);
    } finally {
      handle.close();
    }
  });

  it("isolates extension KV strictly by (ext_name, scope_key, key) and cleans up on delete", () => {
    const handle = openWorldDb(":memory:");
    try {
      const repo = new WorldStateRepo(handle.db);
      repo.upsertExtension({
        name: "ext-a",
        filePath: "/tmp/a.mjs",
      });
      repo.upsertExtension({
        name: "ext-b",
        filePath: "/tmp/b.mjs",
      });

      repo.setExtensionKv("ext-a", "feishu/b/group/1", "user:u1", { points: 42, streak: 3 });
      repo.setExtensionKv("ext-a", "feishu/b/group/2", "user:u1", { points: 7, streak: 1 });
      repo.setExtensionKv("ext-b", "feishu/b/group/1", "user:u1", { points: 999 });

      expect(repo.getExtensionKv("ext-a", "feishu/b/group/1", "user:u1")).toEqual({ points: 42, streak: 3 });
      expect(repo.getExtensionKv("ext-a", "feishu/b/group/2", "user:u1")).toEqual({ points: 7, streak: 1 });
      expect(repo.getExtensionKv("ext-b", "feishu/b/group/1", "user:u1")).toEqual({ points: 999 });
      expect(repo.getExtensionKv("ext-a", "feishu/b/group/1", "missing")).toBeUndefined();

      const listed = repo.listExtensionKv("ext-a", { scopeKey: "feishu/b/group/1", prefix: "user:" });
      expect(listed).toHaveLength(1);
      expect(listed[0]!.key).toBe("user:u1");

      expect(repo.deleteExtensionKv("ext-a", "feishu/b/group/1", "user:u1")).toBe(true);
      expect(repo.getExtensionKv("ext-a", "feishu/b/group/1", "user:u1")).toBeUndefined();

      // Deleting extension cascades its revisions & KV
      expect(repo.deleteExtension("ext-a")).toBe(true);
      expect(repo.listExtensionKv("ext-a")).toHaveLength(0);
      expect(repo.getExtensionKv("ext-b", "feishu/b/group/1", "user:u1")).toEqual({ points: 999 });
    } finally {
      handle.close();
    }
  });

  it("supports extension_write approval kind with proper Chinese label", () => {
    const handle = openWorldDb(":memory:");
    try {
      const repo = new WorldStateRepo(handle.db);
      const apr = repo.createApproval({
        kind: "extension_write",
        title: "审批扩展代码写入",
        summary: "外部会话请求写入扩展 demo-ext",
        impact: "将在本机写入并加载扩展代码",
        payload: { extName: "demo-ext" },
      });
      expect(apr.kind).toBe("extension_write");
      expect(apr.kindLabel).toBe("扩展插件代码写入");
      expect(repo.findApproval(apr.id)?.kind).toBe("extension_write");
    } finally {
      handle.close();
    }
  });
});
