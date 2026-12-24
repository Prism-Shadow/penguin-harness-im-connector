/**
 * Issue #8: Persist compact per-session extension command hint digest across graceful restarts,
 * hash IM guidance text so upgrades propagate once, and cleanly trim descriptions.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MessagingHistoryRepo, openWorldDb, WorldStateRepo } from "../src/storage/index.js";
import { WorldCommandRegistry } from "../src/engine/command-registry.js";
import {
  formatCompactCommandDesc,
  IM_COLLAB_GUIDANCE,
  SessionExtensionHintTracker,
} from "../src/engine/extension-runner.js";
import { WorldLiveController } from "../src/engine/index.js";
import type { WorldHostChannels, WorldHostRunner, WorldHostSessions } from "../src/shared/ports.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

describe("Issue #8: Persisted compact extension command hint digest", () => {
  it("trims command descriptions cleanly without dangling brackets, leading tags, or mid-word chops", () => {
    expect(formatCompactCommandDesc("梳理近期群聊话题、结论与待办，落盘 JSON")).toBe("梳理近期群聊话题、结论");
    expect(formatCompactCommandDesc("管理群内 RSS 订阅源或推送")).toBe("管理群内 RSS 订阅源");
    expect(formatCompactCommandDesc("每日签到（领取积分）")).toBe("每日签到");
    expect(formatCompactCommandDesc("查看群聊记录（含附件")).toBe("查看群聊记录");
    expect(formatCompactCommandDesc("(Beta) 每日新闻推送")).toBe("每日新闻推送");
    expect(formatCompactCommandDesc("（实验）群梳理助手")).toBe("群梳理助手");
    expect(formatCompactCommandDesc("Generate daily summary report")).toBe("Generate daily");
  });

  it("persists digests across clear() / graceful controller restart and re-emits when guidance text changes", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "world-issue8-hint-"));
    const handle = openWorldDb({ dataRoot: dir, skipMigration: true });
    const worldState = new WorldStateRepo(handle.db);
    const history = new MessagingHistoryRepo(handle.db);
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

    const scopeKey = "qq/bot_qq_demo/group/G_HINT";
    const tracker1 = new SessionExtensionHintTracker(64, worldState);
    const firstHint = tracker1.getHintIfChanged("sess-1", scopeKey, registry);
    expect(firstHint).toContain("/群梳理(");
    expect(firstHint).not.toContain("落盘 )");
    expect(tracker1.getImCollabGuidanceOnce("sess-1", scopeKey)).toBe(IM_COLLAB_GUIDANCE);

    // Graceful shutdown calls tracker.clear() -> MUST NOT wipe persisted SQLite state!
    tracker1.clear();
    const tracker2 = new SessionExtensionHintTracker(64, worldState);
    expect(tracker2.getHintIfChanged("sess-1", scopeKey, registry)).toBeNull();
    expect(tracker2.getImCollabGuidanceOnce("sess-1", scopeKey)).toBeNull();

    // Upgrading IM guidance text propagates once cleanly
    expect(tracker2.getImCollabGuidanceOnce("sess-1", scopeKey, "Updated IM guidance")).toBe("Updated IM guidance");
    expect(tracker2.getImCollabGuidanceOnce("sess-1", scopeKey, "Updated IM guidance")).toBeNull();

    // After clearSession (compaction / reset), hint re-injects once cleanly
    tracker2.clearSession("sess-1");
    expect(tracker2.getHintIfChanged("sess-1", scopeKey, registry)).toContain("/群梳理(");

    // Full WorldLiveController restart check (start -> ingest -> stopAsync -> new controller -> start -> ingest)
    worldState.upsertAccount({
      name: "qq-demo",
      platform: "qq",
      botId: "bot_qq_demo",
      botLabel: "DemoBot",
      agentId: "agent-1",
    });
    worldState.upsertBinding({
      name: "qq-hint-group",
      scopeKey,
      sessionId: "sess-ctrl-restart",
      botId: "bot_qq_demo",
      platform: "qq",
      chatKind: "group",
      chatLabel: "测试群",
      on: "all",
      retainHistory: true,
    });

    const captured: Array<Record<string, unknown>> = [];
    const makeDeps = () => {
      const listeners = new Set<(ev: { type: string; [k: string]: unknown }) => void>();
      const runner: WorldHostRunner = {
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
      const sessions: WorldHostSessions = {
        findById: (id) => ({ sessionId: id, projectId: "p1", agentId: "agent-1", title: "测试群" }),
      };
      const channels: WorldHostChannels = {
        get: () => ({
          subscribe: (fn) => {
            listeners.add(fn);
            return () => listeners.delete(fn);
          },
        }),
      };
      return { worldState, messagingHistory: history, runner, sessions, channels };
    };

    const ctrl1 = new WorldLiveController(makeDeps());
    await ctrl1.start();
    await ctrl1.ingestFrame({
      platform: "qq",
      botId: "bot_qq_demo",
      scopeKey,
      waitForReplyMs: 2_000,
      frame: { t: "GROUP_MESSAGE_CREATE", d: { id: "m_r1", group_openid: "G_HINT", content: "hi 1", author: { member_openid: "u1", username: "Alice" } } },
    });
    await ctrl1.stopAsync();

    // Restart with a fresh controller over the same SQLite DB -> imGuidance MUST NOT be re-injected!
    const ctrl2 = new WorldLiveController(makeDeps());
    await ctrl2.start();
    cleanups.push(() => ctrl2.stopAsync());
    await ctrl2.ingestFrame({
      platform: "qq",
      botId: "bot_qq_demo",
      scopeKey,
      waitForReplyMs: 2_000,
      frame: { t: "GROUP_MESSAGE_CREATE", d: { id: "m_r2", group_openid: "G_HINT", content: "hi 2", author: { member_openid: "u1", username: "Alice" } } },
    });

    expect(captured).toHaveLength(2);
    expect(captured[0]?.imGuidance).toBe(IM_COLLAB_GUIDANCE);
    expect(captured[1]?.imGuidance).toBeUndefined();
  });
});
