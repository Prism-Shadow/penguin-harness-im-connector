/**
 * Issue #8: Persist compact per-session extension command hint digest across server restarts
 * and fix truncated descriptions with dangling parentheses/punctuation.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openWorldDb, WorldStateRepo } from "../src/storage/index.js";
import { WorldCommandRegistry } from "../src/engine/command-registry.js";
import {
  formatCompactCommandDesc,
  IM_COLLAB_GUIDANCE,
  SessionExtensionHintTracker,
} from "../src/engine/extension-runner.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

describe("Issue #8: Persisted compact extension command hint digest", () => {
  it("trims command descriptions cleanly without dangling brackets or trailing conjunctions", () => {
    expect(formatCompactCommandDesc("梳理近期群聊话题、结论与待办，落盘 JSON")).toBe("梳理近期群聊话题、结论");
    expect(formatCompactCommandDesc("管理群内 RSS 订阅源或推送")).toBe("管理群内 RSS 订阅源");
    expect(formatCompactCommandDesc("每日签到（领取积分）")).toBe("每日签到");
    expect(formatCompactCommandDesc("查看群聊记录（含附件")).toBe("查看群聊记录");
  });

  it("persists per-session hint digest and IM guidance across restarts and resets cleanly on clearSession", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "world-issue8-hint-"));
    const handle = openWorldDb({ dataRoot: dir, skipMigration: true });
    const worldState = new WorldStateRepo(handle.db);
    cleanups.push(() => {
      handle.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const registry = new WorldCommandRegistry();
    registry.syncFromExtensions([
      {
        name: "group-digest",
        displayName: "群梳理",
        kind: "directory",
        filePath: "/tmp/group-digest/index.mjs",
        enabled: true,
        mode: "standard",
        priority: 10,
        scopePolicy: { mode: "all" },
        manifest: {
          commands: [{ name: "群梳理", description: "梳理近期群聊话题、结论与待办，落盘 JSON" }],
        },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      } as never,
    ]);

    const scopeKey = "qq/1906706705/group/G_HINT";
    const tracker1 = new SessionExtensionHintTracker(64, worldState);
    const firstHint = tracker1.getHintIfChanged("sess-1", scopeKey, registry);
    expect(firstHint).toContain("/群梳理(");
    expect(firstHint).not.toContain("落盘 )");
    expect(tracker1.getImCollabGuidanceOnce("sess-1", scopeKey)).toBe(IM_COLLAB_GUIDANCE);

    // Simulate server restart with a brand-new tracker sharing the same SQLite worldState
    const tracker2 = new SessionExtensionHintTracker(64, worldState);
    expect(tracker2.getHintIfChanged("sess-1", scopeKey, registry)).toBeNull();
    expect(tracker2.getImCollabGuidanceOnce("sess-1", scopeKey)).toBeNull();

    // After clearSession (compaction / reset), hint re-injects once cleanly
    tracker2.clearSession("sess-1");
    expect(tracker2.getHintIfChanged("sess-1", scopeKey, registry)).toContain("/群梳理(");
  });
});
