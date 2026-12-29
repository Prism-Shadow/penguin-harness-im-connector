import assert from "node:assert/strict";
import { describe, it } from "vitest";
import {
  classifyHumanPresence,
  formatCoalescedWorkerNotifications,
  WorkerNotificationCoalescer,
} from "../src/engine/notification-coalescer.js";
import {
  startWorkerPrCiWatcher,
  type PrChecksSnapshot,
} from "../src/engine/pr-ci-watcher.js";
import { buildOriginalUserIntentAnchor } from "../src/engine/worktree-workers.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("World Project Harness: intent preservation, attention coalescing & PR CI wake", () => {
  it("preserves verbatim triggering user intent anchor for background & handover Workers", () => {
    const fakeHost = {
      messagingHistory: {
        query: () => ({
          messages: [
            {
              id: 10,
              scopeKey: "feishu/bot1/group/oc_1",
              eventId: "om_older",
              platform: "feishu" as const,
              senderId: "ou_1",
              senderLabel: "Alice",
              direction: "inbound" as const,
              body: "先别改公开 API 名字，也不要动数据库迁移",
              createdAtMs: 1_000,
            },
            {
              id: 11,
              scopeKey: "feishu/bot1/group/oc_1",
              eventId: "om_reply",
              platform: "feishu" as const,
              senderId: "ou_bot",
              senderLabel: "Bot",
              direction: "outbound" as const,
              body: "收到",
              createdAtMs: 2_000,
            },
          ],
        }),
      } as never,
    };

    const anchor = buildOriginalUserIntentAnchor(fakeHost, "feishu/bot1/group/oc_1", "om_older");
    assert.ok(anchor);
    assert.ok(anchor.includes("Alice"));
    assert.ok(anchor.includes("先别改公开 API 名字"));
    assert.ok(anchor.includes("world_read_history"));
  });

  it("holds updates during Active conversation and merges them cleanly on Quiet Wake", async () => {
    let nowMs = 1_000_000;
    const delivered: Array<{ scopeKey: string; text: string; count: number }> = [];
    const coalescer = new WorkerNotificationCoalescer({
      now: () => nowMs,
      activeWindowMs: 60_000,
      quietDelayMs: 60,
      maxHoldMs: 500,
      deliver: async ({ scopeKey, text, items }) => {
        delivered.push({ scopeKey, text, count: items.length });
      },
    });

    try {
      const scopeKey = "feishu/bot1/group/oc_active";
      coalescer.recordUserActivity(scopeKey, nowMs);
      nowMs += 5_000;

      const s1 = await coalescer.enqueue({
        scopeKey,
        platform: "feishu",
        sessionId: "w-1",
        outcome: "completed",
        summary: "已完成模块 A 重构",
        prUrl: "https://github.com/org/repo/pull/101",
        createdAtMs: nowMs,
      });
      const s2 = await coalescer.enqueue({
        scopeKey,
        platform: "feishu",
        sessionId: "w-2",
        outcome: "completed",
        summary: "已修复模块 B 边界条件",
        createdAtMs: nowMs,
      });
      assert.equal(s1, "held_active");
      assert.equal(s2, "held_active");
      assert.equal(delivered.length, 0);

      // User keeps talking -> resets quiet timer slightly
      coalescer.recordUserActivity(scopeKey, nowMs + 10);
      await sleep(30);
      assert.equal(delivered.length, 0);

      // User stops talking -> Quiet Wake fires 1 coalesced message with both results
      await sleep(80);
      assert.equal(delivered.length, 1);
      assert.equal(delivered[0]?.count, 2);
      assert.ok(delivered[0]?.text.includes("后台任务汇总（共 2 项）"));
      assert.ok(delivered[0]?.text.includes("pull/101"));
      assert.ok(delivered[0]?.text.includes("模块 B"));
    } finally {
      coalescer.dispose();
    }
  });

  it("enforces Time Limit Wake so continuous user chatter never starves updates", async () => {
    let nowMs = 2_000_000;
    const delivered: string[] = [];
    const coalescer = new WorkerNotificationCoalescer({
      now: () => nowMs,
      activeWindowMs: 60_000,
      quietDelayMs: 200,
      maxHoldMs: 80,
      deliver: async ({ text }) => {
        delivered.push(text);
      },
    });

    try {
      const scopeKey = "discord/bot1/group/ch_busy";
      coalescer.recordUserActivity(scopeKey, nowMs);
      await coalescer.enqueue({
        scopeKey,
        platform: "discord",
        sessionId: "w-timelimit",
        outcome: "completed",
        summary: "超时兜底汇报验证",
        createdAtMs: nowMs,
      });
      await sleep(35);
      coalescer.recordUserActivity(scopeKey, nowMs + 35);
      await sleep(80);
      assert.equal(delivered.length, 1);
      assert.ok(delivered[0]?.includes("超时兜底汇报验证"));
    } finally {
      coalescer.dispose();
    }
  });

  it("holds routine updates during Away (>30m) and flushes Catch-up Wake when user returns", async () => {
    let nowMs = 10_000_000;
    const delivered: string[] = [];
    const coalescer = new WorkerNotificationCoalescer({
      now: () => nowMs,
      awayThresholdMs: 30 * 60_000,
      awayTimeLimitMs: 60_000,
      getLastHumanActivityMs: () => nowMs - 45 * 60_000,
      deliver: async ({ text }) => {
        delivered.push(text);
      },
    });

    try {
      const scopeKey = "feishu/bot1/group/oc_away";
      assert.equal(classifyHumanPresence(nowMs - 45 * 60_000, nowMs), "away");

      const res = await coalescer.enqueue({
        scopeKey,
        platform: "feishu",
        sessionId: "w-away",
        outcome: "completed",
        summary: "夜间构建与测试已全部通过",
        createdAtMs: nowMs,
      });
      assert.equal(res, "held_away");
      assert.equal(delivered.length, 0);
      assert.equal(coalescer.getPendingCount(scopeKey), 1);

      // User returns and sends a message -> immediate Catch-up Wake
      coalescer.recordUserActivity(scopeKey, nowMs + 1000);
      await sleep(20);
      assert.equal(delivered.length, 1);
      assert.ok(delivered[0]?.includes("你离开期间共有 1 项后台任务更新"));
      assert.ok(delivered[0]?.includes("夜间构建与测试已全部通过"));
    } finally {
      coalescer.dispose();
    }
  });

  it("delivers immediately for short passive-reply window platforms (QQ) so msg_id never expires", async () => {
    const nowMs = 5_000_000;
    const delivered: Array<{ text: string; replyToMessageId?: string }> = [];
    const coalescer = new WorkerNotificationCoalescer({
      now: () => nowMs,
      quietDelayMs: 500,
      deliver: async ({ text, replyToMessageId }) => {
        delivered.push({ text, replyToMessageId });
      },
    });

    try {
      const scopeKey = "qq/1906706705/group/g1";
      coalescer.recordUserActivity(scopeKey, nowMs);
      const mode = await coalescer.enqueue({
        scopeKey,
        platform: "qq",
        sessionId: "w-qq",
        outcome: "completed",
        summary: "QQ 窗口内立刻回流",
        replyToMessageId: "qq_msg_1",
        isBackgroundTask: true,
        createdAtMs: nowMs,
      });
      assert.equal(mode, "sent_now");
      assert.equal(delivered.length, 1);
      assert.equal(delivered[0]?.replyToMessageId, "qq_msg_1");
    } finally {
      coalescer.dispose();
    }
  });

  it("wakes Worker silently on PR CI failure, then unsubscribes & notifies on CI green", async () => {
    const snapshots: PrChecksSnapshot[] = [
      { ok: true, passed: 0, failed: 0, pending: 1, checkRuns: [{ name: "ci", status: "in_progress", conclusion: null }], statuses: [] },
      { ok: true, passed: 0, failed: 1, pending: 0, checkRuns: [{ name: "unit-test", status: "completed", conclusion: "failure", htmlUrl: "https://ci/1" }], statuses: [] },
      { ok: true, passed: 2, failed: 0, pending: 0, checkRuns: [{ name: "unit-test", status: "completed", conclusion: "success" }], statuses: [] },
    ];
    let pollIdx = 0;
    const wokePrompts: string[] = [];
    const notified: Array<{ outcome: string; ciNote: string }> = [];
    const watchers = new Set<() => void>();

    const stop = startWorkerPrCiWatcher(
      {
        activeWatchers: watchers,
        runner: {
          statusOf: () => "idle",
          startTask: async (_sid: string, content: unknown[]) => {
            wokePrompts.push(JSON.stringify(content));
            return { queued: false };
          },
        } as never,
        findGitHubBotId: () => "6296498",
        fetchPrChecks: async () => snapshots[Math.min(pollIdx++, snapshots.length - 1)]!,
        updateWorkerStatus: () => {},
        notifyOutcome: async ({ outcome, ciNote }) => {
          notified.push({ outcome, ciNote });
        },
        recordActivity: () => ({ id: "a1", kind: "action", status: "ok", summary: "", at: "" }),
      },
      {
        sessionId: "worker-ci-1",
        scopeKey: "qq/1906706705/group/g1",
        notifyScopeKey: "qq/1906706705/group/g1",
        owner: "SXP-Simon",
        repo: "world-sandbox-test",
        prNumber: 42,
        prUrl: "https://github.com/SXP-Simon/world-sandbox-test/pull/42",
        initialSummary: "已创建 PR #42",
      },
      { initialDelayMs: 15, pollIntervalMs: 25, maxPolls: 10, maxAutoFixAttempts: 2 },
    );

    try {
      await sleep(140);
      assert.equal(wokePrompts.length, 1);
      assert.ok(wokePrompts[0]?.includes("unit-test(failure)"));
      assert.equal(notified.length, 1);
      assert.equal(notified[0]?.outcome, "completed");
      assert.ok(notified[0]?.ciNote.includes("CI 全绿"));
      assert.equal(watchers.size, 0);
    } finally {
      stop();
    }
  });

  it("stops retrying and escalates to human after maxAutoFixAttempts consecutive CI failures", async () => {
    const wokePrompts: string[] = [];
    const notified: Array<{ outcome: string; summary: string }> = [];
    const watchers = new Set<() => void>();
    let failCount = 0;

    const stop = startWorkerPrCiWatcher(
      {
        activeWatchers: watchers,
        runner: {
          statusOf: () => "idle",
          startTask: async (_sid: string, content: unknown[]) => {
            wokePrompts.push(JSON.stringify(content));
            return { queued: false };
          },
        } as never,
        findGitHubBotId: () => "6296498",
        fetchPrChecks: async () => {
          failCount += 1;
          return {
            ok: true,
            passed: 0,
            failed: 1,
            pending: 0,
            checkRuns: [{ name: `lint-${failCount}`, status: "completed", conclusion: "failure" }],
            statuses: [],
          };
        },
        updateWorkerStatus: () => {},
        notifyOutcome: async ({ outcome, summary }) => {
          notified.push({ outcome, summary });
        },
        recordActivity: () => ({ id: "a2", kind: "action", status: "error", summary: "", at: "" }),
      },
      {
        sessionId: "worker-ci-fail",
        scopeKey: "feishu/bot/group/g1",
        notifyScopeKey: "feishu/bot/group/g1",
        owner: "SXP-Simon",
        repo: "world-sandbox-test",
        prNumber: 43,
        prUrl: "https://github.com/SXP-Simon/world-sandbox-test/pull/43",
        initialSummary: "已创建 PR #43",
      },
      { initialDelayMs: 15, pollIntervalMs: 20, maxPolls: 10, maxAutoFixAttempts: 2 },
    );

    try {
      await sleep(140);
      assert.equal(wokePrompts.length, 2);
      assert.equal(notified.length, 1);
      assert.equal(notified[0]?.outcome, "failed");
      assert.ok(notified[0]?.summary.includes("需要人工介入"));
      assert.equal(watchers.size, 0);
    } finally {
      stop();
    }
  });

  it("formats coalesced updates cleanly without duplicating boilerplate", () => {
    const text = formatCoalescedWorkerNotifications([
      { scopeKey: "s", sessionId: "1", outcome: "awaiting_human", summary: "等待确认合并 PR #9", prUrl: "https://github.com/a/b/pull/9", createdAtMs: 1 },
      { scopeKey: "s", sessionId: "2", outcome: "completed", summary: "文档同步完成", branch: "docs/fix", createdAtMs: 2 },
    ]);
    assert.ok(text.includes("[待确认]"));
    assert.ok(text.includes("[已完成]"));
    assert.ok(text.includes("pull/9"));
  });
});
