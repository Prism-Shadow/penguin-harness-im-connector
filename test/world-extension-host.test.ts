/**
 * Integration & benchmark tests for Persistent Single-Process ExtensionHost Runtime (C3)
 * and WorldLiveController extension lifecycle wiring.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AmspRecord } from "@prismshadow/penguin-core";
import { MessagingHistoryRepo, openWorldDb, WorldStateRepo } from "../src/storage/index.js";
import {
  matchesCronExpression,
  WorldLiveController,
  type WorldChannelEvent,
  type WorldChannelsPort,
  type WorldTaskRunnerPort,
} from "../src/engine/index.js";

interface TestHarness {
  dir: string;
  worldState: WorldStateRepo;
  history: MessagingHistoryRepo;
  controller: WorldLiveController;
  dispatchedInputs: Array<{ sessionId: string; texts: string[] }>;
  emitAssistantReply: (sessionId: string, text: string) => void;
  cleanup: () => Promise<void>;
}

const activeHarnesses: TestHarness[] = [];

async function createTestHarness(): Promise<TestHarness> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "world-ext-host-test-"));
  const handle = openWorldDb({ dataRoot: dir, skipMigration: true });
  const worldState = new WorldStateRepo(handle.db);
  const history = new MessagingHistoryRepo(handle.db);

  const listeners = new Map<string, Set<(evt: WorldChannelEvent) => void>>();
  const channels: WorldChannelsPort = {
    get(sessionId: string) {
      let set = listeners.get(sessionId);
      if (!set) {
        set = new Set();
        listeners.set(sessionId, set);
      }
      const current = set;
      return {
        subscribe(fn) {
          current.add(fn);
          return () => current.delete(fn);
        },
      };
    },
  };

  const emitEvent = (sessionId: string, evt: WorldChannelEvent) => {
    for (const fn of [...(listeners.get(sessionId) ?? [])]) {
      fn(evt);
    }
  };

  const emitAssistantReply = (sessionId: string, text: string) => {
    emitEvent(sessionId, { event: "server_event", data: JSON.stringify({ type: "task_state", state: "running" }) });
    emitEvent(sessionId, {
      event: "message",
      data: JSON.stringify({ type: "model_msg", payload: { type: "text", role: "assistant", text } }),
    });
    emitEvent(sessionId, { event: "server_event", data: JSON.stringify({ type: "task_state", state: "idle" }) });
  };

  const dispatchedInputs: Array<{ sessionId: string; texts: string[] }> = [];
  const runner: WorldTaskRunnerPort = {
    statusOf: () => "idle",
    keepLoaded: () => {},
    async startTask(sessionId: string, input: AmspRecord[]) {
      const texts = input
        .map((r) => ((r.payload as { text?: string } | undefined)?.text ?? ""))
        .filter(Boolean);
      dispatchedInputs.push({ sessionId, texts });
      return { sessionId, queued: false };
    },
  };

  const controller = new WorldLiveController({
    worldState,
    messagingHistory: history,
    runner,
    channels,
    dataRoot: dir,
  });
  await controller.start();

  const harness: TestHarness = {
    dir,
    worldState,
    history,
    controller,
    dispatchedInputs,
    emitAssistantReply,
    cleanup: async () => {
      await controller.stopAsync();
      try {
        handle.close();
      } catch {
        // ignore
      }
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore Windows transient lock
      }
    },
  };
  activeHarnesses.push(harness);
  return harness;
}

afterEach(async () => {
  while (activeHarnesses.length > 0) {
    const h = activeHarnesses.pop()!;
    await h.cleanup();
  }
});

describe("WorldExtensionHost & WorldExtensionManager (C3)", () => {
  it("handles zero-Token /签到 reply with persistent ctx.kv even on unbound/mention-only scopes & updates /help", async () => {
    const h = await createTestHarness();
    const mgr = h.controller.getExtensionManager();

    const { extension } = await mgr.scaffoldExtension({
      name: "daily-checkin",
      templateId: "point-checkin",
      scopeKey: "*",
    });
    expect(extension.manifest.commands?.[0]?.name).toBe("签到");

    // 1. Unbound scope: /签到 works with 0 Agent calls!
    const r1 = await h.controller.ingestFrame({
      platform: "telegram",
      botId: "bot1",
      frame: {
        message: {
          message_id: 101,
          chat: { id: -100999, type: "supergroup", title: "未绑定群" },
          from: { id: 42, first_name: "Alice" },
          text: "/签到",
        },
      },
    });
    expect(r1.outcome).toBe("observed");
    expect(r1.reason).toBe("extension_reply");
    expect(r1.receipts?.[0]?.text).toContain("Alice 签到成功");
    expect(r1.receipts?.[0]?.text).toContain("10 积分");
    expect(h.dispatchedInputs).toHaveLength(0);

    // 2. Duplicate same-day check-in reads persisted ctx.kv!
    const r2 = await h.controller.ingestFrame({
      platform: "telegram",
      botId: "bot1",
      frame: {
        message: {
          message_id: 102,
          chat: { id: -100999, type: "supergroup", title: "未绑定群" },
          from: { id: 42, first_name: "Alice" },
          text: "/qd",
        },
      },
    });
    expect(r2.outcome).toBe("observed");
    expect(r2.receipts?.[0]?.text).toContain("今天已经签到过啦");
    expect(mgr.listExtensionKv("daily-checkin").length).toBe(1);

    // 3. Built-in /help includes both built-in and extension commands!
    const helpRes = await h.controller.ingestFrame({
      platform: "telegram",
      botId: "bot1",
      frame: {
        message: {
          message_id: 103,
          chat: { id: -100999, type: "supergroup", title: "未绑定群" },
          from: { id: 42, first_name: "Alice" },
          text: "/help",
        },
      },
    });
    expect(helpRes.outcome).toBe("observed");
    expect(helpRes.reason).toBe("im_help_command");
    expect(helpRes.receipts?.[0]?.text).toContain("/stop");
    expect(helpRes.receipts?.[0]?.text).toContain("/签到");
  });

  it("supports handoffToAgent decision to dispatch directly into bound Session Agent Loop", async () => {
    const h = await createTestHarness();
    const scopeKey = "telegram/bot1/group/-10010";
    h.worldState.upsertBinding({
      name: "tg-dev",
      scopeKey,
      sessionId: "sess-handoff-1",
      botId: "bot1",
      platform: "telegram",
      chatKind: "group",
      chatLabel: "开发群",
      on: "mention",
      back: "reply",
      emit: "final",
      enabled: true,
    });

    const mgr = h.controller.getExtensionManager();
    await mgr.saveExtensionSource({
      name: "triage-handoff",
      scopeKey: "telegram/*",
      sourceCode: `export default {
  name: "triage-handoff",
  title: "工单分诊转交",
  commands: [{ name: "工单", description: "提交工单给 AI" }],
  async onCommand(cmd, ctx) {
    return ctx.handoffToAgent("请优先排查线上故障：" + cmd.rawArgs);
  },
};`,
    });

    const res = await h.controller.ingestFrame({
      platform: "telegram",
      botId: "bot1",
      scopeKey,
      frame: {
        message: {
          message_id: 201,
          chat: { id: -10010, type: "supergroup", title: "开发群" },
          from: { id: 7, first_name: "Bob" },
          text: "/工单 登录接口 502",
        },
      },
    });

    expect(res.outcome).toBe("dispatched");
    expect(res.sessionId).toBe("sess-handoff-1");
    expect(h.dispatchedInputs).toHaveLength(1);
    expect(h.dispatchedInputs[0]!.texts.join("\n")).toContain("请优先排查线上故障：登录接口 502");
  });

  it("supports ctx.waitNextMessage multi-turn interactive flow without blocking other users", async () => {
    const h = await createTestHarness();
    const scopeKey = "telegram/bot1/group/-10020";
    h.worldState.upsertBinding({
      name: "tg-wait",
      scopeKey,
      sessionId: "sess-wait-1",
      botId: "bot1",
      platform: "telegram",
      chatKind: "group",
      chatLabel: "交互群",
      on: "mention",
      back: "send",
      emit: "final",
      enabled: true,
    });

    const mgr = h.controller.getExtensionManager();
    await mgr.saveExtensionSource({
      name: "interactive-survey",
      scopeKey,
      sourceCode: `export default {
  name: "interactive-survey",
  title: "多轮问卷",
  commands: [{ name: "问卷", description: "发起两步交互问卷" }],
  async onCommand(cmd, ctx) {
    await ctx.send(cmd.scopeKey, "请输入你的昵称：");
    const next = await ctx.waitNextMessage({ timeoutMs: 5000 });
    if (!next) return ctx.reply("等待超时");
    return ctx.reply("收到昵称：" + next.text);
  },
};`,
    });

    // Turn 1 starts waiting asynchronously
    const turn1Promise = h.controller.ingestFrame({
      platform: "telegram",
      botId: "bot1",
      scopeKey,
      frame: {
        message: {
          message_id: 301,
          chat: { id: -10020, type: "supergroup", title: "交互群" },
          from: { id: 88, first_name: "Carol" },
          text: "/问卷",
        },
      },
    });

    // Wait briefly until the prompt from ctx.send appears in outbox
    await new Promise<void>((resolve) => {
      const check = () => {
        if (h.controller.getOutbox({ scopeKey }).some((o) => o.text.includes("请输入你的昵称"))) {
          resolve();
        } else {
          setTimeout(check, 20);
        }
      };
      check();
    });

    // Another user's message does NOT steal Carol's waiter!
    const otherUserRes = await h.controller.ingestFrame({
      platform: "telegram",
      botId: "bot1",
      scopeKey,
      frame: {
        message: {
          message_id: 302,
          chat: { id: -10020, type: "supergroup", title: "交互群" },
          from: { id: 99, first_name: "Dave" },
          text: "路过插话",
        },
      },
    });
    expect(otherUserRes.reason).not.toBe("extension_waiter_consumed");

    // Carol sends her follow-up reply -> resolves waiter cleanly with 0 Token!
    const turn2Res = await h.controller.ingestFrame({
      platform: "telegram",
      botId: "bot1",
      scopeKey,
      frame: {
        message: {
          message_id: 303,
          chat: { id: -10020, type: "supergroup", title: "交互群" },
          from: { id: 88, first_name: "Carol" },
          text: "企鹅工程师",
        },
      },
    });
    expect(turn2Res.outcome).toBe("observed");
    expect(turn2Res.reason).toBe("extension_waiter_consumed");

    const turn1Res = await turn1Promise;
    expect(turn1Res.outcome).toBe("observed");
    expect(turn1Res.reason).toBe("extension_reply");
    expect(turn1Res.receipts?.[0]?.text).toBe("收到昵称：企鹅工程师");
    expect(h.dispatchedInputs).toHaveLength(0);
  });

  it("supports deterministic onSchedule trigger and 5-field cron matching", async () => {
    expect(matchesCronExpression("30 9 * * 1-5", new Date(2026, 0, 5, 9, 30))).toBe(true); // Monday
    expect(matchesCronExpression("30 9 * * 1-5", new Date(2026, 0, 4, 9, 30))).toBe(false); // Sunday
    expect(matchesCronExpression("*/15 * * * *", new Date(2026, 0, 5, 10, 45))).toBe(true);

    const h = await createTestHarness();
    const scopeKey = "telegram/bot1/group/-10030";
    h.worldState.upsertBinding({
      name: "tg-digest",
      scopeKey,
      sessionId: "sess-digest-1",
      botId: "bot1",
      platform: "telegram",
      chatKind: "group",
      chatLabel: "摘要群",
      on: "all",
      back: "send",
      emit: "final",
      retainHistory: true,
      enabled: true,
    });
    h.history.setPolicy(scopeKey, { retain: true });
    h.history.append({
      scopeKey,
      eventId: "hist-1",
      platform: "telegram",
      senderId: "u1",
      senderLabel: "张三",
      direction: "inbound",
      body: "今天发布了 v2.0 版本",
      createdAtMs: Date.now(),
    });

    const mgr = h.controller.getExtensionManager();
    await mgr.scaffoldExtension({
      name: "group-digest",
      templateId: "scheduled-digest",
      scopeKey,
    });

    await mgr.triggerScheduleNow("group-digest", "hourly-digest", scopeKey);
    const outbox = h.controller.getOutbox({ scopeKey });
    expect(outbox.some((o) => o.text.includes("近期聊天速览") && o.text.includes("发布了 v2.0"))).toBe(true);
  });

  it("supports onBeforeSend text decoration and enforces STRICT FAIL-CLOSED on error", async () => {
    const h = await createTestHarness();
    const scopeKey = "telegram/bot1/group/-10040";
    h.worldState.upsertBinding({
      name: "tg-out",
      scopeKey,
      sessionId: "sess-out-1",
      botId: "bot1",
      platform: "telegram",
      chatKind: "group",
      chatLabel: "出站测试群",
      on: "all",
      back: "reply",
      emit: "final",
      enabled: true,
    });

    const mgr = h.controller.getExtensionManager();
    await mgr.saveExtensionSource({
      name: "outbound-decorator",
      scopeKey,
      sourceCode: `export default {
  name: "outbound-decorator",
  title: "出站修饰",
  async onBeforeSend(payload, ctx) {
    if (payload.text.includes("CRASH_ME")) {
      throw new Error("simulated outbound boom");
    }
    return { action: "modify", textOverride: "[已审阅] " + payload.text };
  },
};`,
    });

    // 1. Normal reply gets decorated
    const ingest1 = h.controller.ingestFrame({
      platform: "telegram",
      botId: "bot1",
      scopeKey,
      waitForReplyMs: 3000,
      frame: {
        message: {
          message_id: 401,
          chat: { id: -10040, type: "supergroup", title: "出站测试群" },
          from: { id: 1, first_name: "U" },
          text: "hello",
        },
      },
    });
    setTimeout(() => h.emitAssistantReply("sess-out-1", "原始回复内容"), 40);
    const res1 = await ingest1;
    expect(res1.receipts?.[0]?.text).toBe("[已审阅] 原始回复内容");

    // 2. Error in onBeforeSend MUST fail-closed (drop, NEVER leak raw text!)
    const outCountBefore = h.controller.getOutbox({ scopeKey }).length;
    const ingest2 = h.controller.ingestFrame({
      platform: "telegram",
      botId: "bot1",
      scopeKey,
      waitForReplyMs: 3000,
      frame: {
        message: {
          message_id: 402,
          chat: { id: -10040, type: "supergroup", title: "出站测试群" },
          from: { id: 1, first_name: "U" },
          text: "trigger crash",
        },
      },
    });
    setTimeout(() => h.emitAssistantReply("sess-out-1", "SECRET_LEAK CRASH_ME"), 40);
    await ingest2;
    const outboxAfter = h.controller.getOutbox({ scopeKey });
    expect(outboxAfter.length).toBe(outCountBefore);
    expect(outboxAfter.some((o) => o.text.includes("SECRET_LEAK"))).toBe(false);
  });

  it("hot-reloads v1 -> v2 in the SAME worker PID, rejects syntax errors before touching disk, and enforces dryRun zero side-effects", async () => {
    const h = await createTestHarness();
    const mgr = h.controller.getExtensionManager();

    const v1 = await mgr.saveExtensionSource({
      name: "hot-demo",
      sourceCode: `export default {
  name: "hot-demo",
  commands: [{ name: "ver", description: "version" }],
  async onCommand(cmd, ctx) {
    await ctx.kv.set("hits", ((await ctx.kv.get("hits")) || 0) + 1);
    return ctx.reply("version-1");
  },
};`,
    });
    const pid1 = mgr.getWorkerPid();
    expect(pid1).toBeTruthy();

    // Dry-run executes with zero KV side effects
    const dry = await mgr.dryRunExtension("hot-demo", { text: "/ver" });
    expect(dry.ok).toBe(true);
    expect(dry.sideEffects).toBe(false);
    expect(dry.repliedText).toBe("version-1");
    expect(mgr.listExtensionKv("hot-demo")).toHaveLength(0);

    // Syntax error is rejected BEFORE overwriting disk!
    await expect(
      mgr.saveExtensionSource({
        name: "hot-demo",
        sourceCode: `export default { broken((( syntax`,
      }),
    ).rejects.toThrow(/语法检查/);
    expect(fs.readFileSync(v1.extension.filePath, "utf8")).toContain("version-1");

    // Path traversal rejected
    await expect(
      mgr.saveExtensionSource({
        name: "../escape",
        sourceCode: `export default {}`,
      }),
    ).rejects.toThrow(/非法/);

    // Hot reload v2 in SAME worker PID!
    await mgr.saveExtensionSource({
      name: "hot-demo",
      sourceCode: `export default {
  name: "hot-demo",
  commands: [{ name: "ver", description: "version" }],
  async onCommand(cmd, ctx) {
    return ctx.reply("version-2");
  },
};`,
    });
    const pid2 = mgr.getWorkerPid();
    expect(pid2).toBe(pid1);

    const dry2 = await mgr.dryRunExtension("hot-demo", { text: "/ver" });
    expect(dry2.ok).toBe(true);
    expect(dry2.repliedText).toBe("version-2");
  });

  it("blocks ctx.fetch in restricted mode and recovers automatically after worker crash", async () => {
    const h = await createTestHarness();
    const mgr = h.controller.getExtensionManager();

    await mgr.saveExtensionSource({
      name: "net-ext",
      mode: "restricted",
      sourceCode: `export default {
  name: "net-ext",
  commands: [{ name: "pingnet", description: "test fetch" }, { name: "alive", description: "test alive" }],
  async onCommand(cmd, ctx) {
    if (cmd.name === "pingnet") {
      await ctx.fetch("https://example.com");
      return ctx.reply("fetched");
    }
    return ctx.reply("worker-ok");
  },
};`,
    });

    const restrictedDry = await mgr.dryRunExtension("net-ext", { text: "/pingnet" });
    expect(restrictedDry.ok).toBe(false);
    expect(restrictedDry.error).toContain("EXTENSION_RESTRICTED_NETWORK");

    // Kill the persistent worker process externally -> next call auto-respawns & reloads!
    const oldPid = mgr.getWorkerPid()!;
    expect(oldPid).toBeGreaterThan(0);
    process.kill(oldPid, "SIGKILL");
    await new Promise((r) => setTimeout(r, 150));

    const recovered = await mgr.dryRunExtension("net-ext", { text: "/alive" });
    expect(recovered.ok).toBe(true);
    expect(recovered.repliedText).toBe("worker-ok");
    const newPid = mgr.getWorkerPid()!;
    expect(newPid).toBeGreaterThan(0);
    expect(newPid).not.toBe(oldPid);
  });

  it("triggers 3-strike circuit breaker auto-rollback to last healthy revision & supports extension_write approval", async () => {
    const h = await createTestHarness();
    const mgr = h.controller.getExtensionManager();

    // Revision 1 (healthy)
    const rev1 = await mgr.saveExtensionSource({
      name: "breaker-ext",
      sourceCode: `export default {
  name: "breaker-ext",
  commands: [{ name: "go", description: "run" }],
  async onCommand(cmd, ctx) {
    return ctx.reply("healthy-rev-1");
  },
};`,
    });
    expect(rev1.revision.revision).toBe(1);

    // Revision 2 (throws at runtime)
    const rev2 = await mgr.saveExtensionSource({
      name: "breaker-ext",
      sourceCode: `export default {
  name: "breaker-ext",
  commands: [{ name: "go", description: "run" }],
  async onCommand() {
    throw new Error("runtime failure in rev 2");
  },
};`,
    });
    expect(rev2.revision.revision).toBe(2);

    const makeEvent = (n: number) => ({
      kind: "message" as const,
      subType: "text" as const,
      eventId: `e-${n}`,
      platform: "telegram" as const,
      botId: "bot1",
      scopeKey: "telegram/bot1/group/-10050",
      chatId: "-10050",
      chatKind: "group" as const,
      senderId: "u1",
      senderTrustTier: "trusted_controller" as const,
      text: "/go",
      timestamp: new Date().toISOString(),
    });

    // 3 consecutive failures trip the circuit breaker & auto-rollback to rev #1!
    for (let i = 1; i <= 3; i += 1) {
      const res = await mgr.dispatchPreGateEvent(makeEvent(i));
      expect(res.error).toContain("runtime failure in rev 2");
    }

    const afterTrip = mgr.findExtension("breaker-ext")!;
    expect(afterTrip.activeRevision).toBe(1);
    expect(afterTrip.status).toBe("active");
    expect(h.worldState.getExtensionRevision("breaker-ext", 2)?.status).toBe("tripped");

    // 4th call automatically runs restored healthy rev #1!
    const fourth = await mgr.dispatchPreGateEvent(makeEvent(4));
    expect(fourth.handled).toBe(true);
    expect(fourth.decision).toEqual({ action: "reply", text: "healthy-rev-1" });

    // Approval flow for extension_write
    const { approval } = h.controller.requestExtensionWriteApproval({
      name: "approved-ext",
      sourceCode: `export default {
  name: "approved-ext",
  title: "审批通过的扩展",
  commands: [{ name: "hi", description: "say hi" }],
  async onCommand(cmd, ctx) { return ctx.reply("hello from approved"); },
};`,
    });
    expect(approval.kind).toBe("extension_write");
    const resolved = await h.controller.resolveApprovalWithGuard(approval.id, {
      decision: "approved",
      resolvedBy: "owner",
    });
    expect(resolved.status).toBe("accepted");
    if (resolved.status === "accepted") {
      expect(resolved.effect.applied).toBe(true);
    }
    expect(mgr.findExtension("approved-ext")?.status).toBe("active");
  });

  it("benchmark: loads 10 extensions into 1 persistent worker and dispatches 20 sequential calls with avg < 20ms", async () => {
    const h = await createTestHarness();
    const mgr = h.controller.getExtensionManager();

    for (let i = 1; i <= 10; i += 1) {
      await mgr.saveExtensionSource({
        name: `bench-ext-${i}`,
        sourceCode: `export default {
  name: "bench-ext-${i}",
  commands: [{ name: "bench${i}", description: "bench ${i}" }],
  async onCommand(cmd, ctx) {
    return ctx.reply("ok-${i}:" + cmd.rawArgs);
  },
};`,
      });
    }

    const pid = mgr.getWorkerPid();
    expect(pid).toBeTruthy();

    // Warmup 1 call
    await mgr.dispatchPreGateEvent({
      kind: "message",
      subType: "text",
      eventId: "warm-0",
      platform: "telegram",
      botId: "bot1",
      scopeKey: "telegram/bot1/group/-10090",
      chatId: "-10090",
      chatKind: "group",
      senderId: "u1",
      senderTrustTier: "trusted_controller",
      text: "/bench1 warmup",
      timestamp: new Date().toISOString(),
    });

    const totalDispatches = 20;
    const t0 = performance.now();
    for (let i = 0; i < totalDispatches; i += 1) {
      const idx = (i % 10) + 1;
      const res = await mgr.dispatchPreGateEvent({
        kind: "message",
        subType: "text",
        eventId: `bench-${i}`,
        platform: "telegram",
        botId: "bot1",
        scopeKey: "telegram/bot1/group/-10090",
        chatId: "-10090",
        chatKind: "group",
        senderId: "u1",
        senderTrustTier: "trusted_controller",
        text: `/bench${idx} run-${i}`,
        timestamp: new Date().toISOString(),
      });
      expect(res.handled).toBe(true);
      expect(res.decision).toEqual({ action: "reply", text: `ok-${idx}:run-${i}` });
    }
    const elapsedMs = performance.now() - t0;
    const avgMs = elapsedMs / totalDispatches;
    console.log(
      `[benchmark] 10 extensions, 1 persistent worker (pid=${pid}), ${totalDispatches} sequential dispatches: total=${elapsedMs.toFixed(2)}ms, avg=${avgMs.toFixed(2)}ms`,
    );
    expect(mgr.getWorkerPid()).toBe(pid);
    expect(avgMs).toBeLessThan(20);
  });
});
