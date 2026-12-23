/**
 * Round 41 C45 Tests:
 * - QQ 5-minute passive-reply window proactive fallback (`deliverInboundReply`)
 * - Strips expired `replyToMessageId` so transport sends proactively (`mode: "send"`)
 * - Respects `proactiveSend === false`, `allowProactiveTool === false`, and `isOfflineCatchUp === true`
 * - Cleanly transitions to `reply_expired` (NOT `uncertain`) when proactive fallback is rejected/throws
 * - Re-verifies binding/session/fingerprint safety (`verifySendChecked(..., { checkReplyTtl: false })`)
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WorldLiveController } from "../src/engine/controller.js";
import {
  defaultPlatformReplyTtlMs,
  type ActiveSessionTurn,
  type ActivityRecordInput,
  type DeliverOutboundArgs,
  type NormalizedFrame,
  type ScopePlatformPermissionState,
  type WorldIngestRequest,
} from "../src/engine/runtime-bridge.js";
import { deliverInboundReply } from "../src/engine/turn-output.js";
import type {
  LiveEditPlaceholderController,
  TurnDispatcherPort,
} from "../src/engine/turn-progress.js";
import type {
  WorldBindingRecord,
  WorldDeliveryRecord,
  WorldDeliveryState,
  WorldOutboxReceipt,
} from "../src/shared/vocabulary.js";
import { MessagingHistoryRepo, openWorldDb, WorldStateRepo } from "../src/storage/index.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    try {
      cleanups.pop()?.();
    } catch {
      // ignore temp cleanup errors
    }
  }
});

function makeBinding(overrides?: Partial<WorldBindingRecord>): WorldBindingRecord {
  const iso = new Date(1_700_000_000_000).toISOString();
  return {
    name: "qq-c45",
    scopeKey: "qq/bot_qq/group/grp_c45",
    platform: "qq",
    botId: "bot_qq",
    chatKind: "group",
    chatLabel: "研发群",
    sessionId: "sess-c45",
    enabled: true,
    observe: false,
    retainHistory: false,
    on: "mention",
    back: "reply",
    emit: "final",
    split: false,
    markdown: false,
    allowProactiveTool: true,
    createdAt: iso,
    updatedAt: iso,
    ...overrides,
  };
}

function makeFrame(overrides?: Partial<NormalizedFrame>): NormalizedFrame {
  return {
    platform: "qq",
    botId: "bot_qq",
    chatKind: "group",
    chatId: "grp_c45",
    chatLabel: "研发群",
    eventId: "qq_msg_origin_1",
    replyToMessageId: "qq_msg_origin_1",
    senderId: "member_1",
    senderLabel: "Alice",
    text: "帮我跑个长分析",
    mentioned: true,
    timestampMs: 1_700_000_000_000,
    attachments: [],
    historyAttachments: [],
    parts: [],
    rawFrame: {},
    ...overrides,
  };
}

function makeDelivery(
  binding: WorldBindingRecord,
  startedAtMs: number,
  replyTtlMs = defaultPlatformReplyTtlMs("qq"),
): WorldDeliveryRecord {
  const iso = new Date(startedAtMs).toISOString();
  return {
    id: "dlv_c45_1",
    bindingName: binding.name,
    scopeKey: binding.scopeKey,
    platform: binding.platform,
    botId: binding.botId,
    chatLabel: binding.chatLabel,
    sessionId: binding.sessionId,
    eventId: "qq_msg_origin_1",
    accountFingerprint: "fp_qq_stable",
    state: "waiting",
    stateLabel: "等待中",
    reason: "任务已入队",
    replyExpiresAtMs: startedAtMs + replyTtlMs,
    createdAt: iso,
    updatedAt: iso,
  };
}

function makePlaceholder(): LiveEditPlaceholderController {
  return {
    sendInitial: async () => {},
    updateProgressStep: () => {},
    tryCompleteInPlace: async () => false,
    finalizeSuppressed: async () => {},
    finalizeAfterPieces: async () => {},
    finalizeOnCleanup: () => {},
  };
}

function makeActiveTurn(binding: WorldBindingRecord, startedAtMs: number): ActiveSessionTurn {
  return {
    scopeKey: binding.scopeKey,
    sessionId: binding.sessionId,
    eventId: "qq_msg_origin_1",
    replyToMessageId: "qq_msg_origin_1",
    replyWindowResetAtMs: startedAtMs,
    aborted: false,
    forceFinish: () => {},
    startedAtMs,
    lastUserVisibleSendAtMs: startedAtMs,
    stepCount: 3,
  };
}

function createMockTurnPort(opts: {
  binding: WorldBindingRecord;
  nowMs: () => number;
  fingerprint?: () => string;
  scopePlatformPermissions?: Map<string, ScopePlatformPermissionState>;
  deliverOutboundImpl?: (args: DeliverOutboundArgs) => Promise<WorldOutboxReceipt>;
}) {
  const outboundCalls: DeliverOutboundArgs[] = [];
  const transitions: Array<{ state: WorldDeliveryState; reason: string; receiptId?: string }> = [];
  const activities: ActivityRecordInput[] = [];
  const logs: string[] = [];

  const port = {
    worldState: {
      findBinding: (name: string) => (name === opts.binding.name ? opts.binding : null),
    },
    now: opts.nowMs,
    log: (line: string) => logs.push(line),
    computeAccountFingerprint: () => (opts.fingerprint ? opts.fingerprint() : "fp_qq_stable"),
    evaluateOutboundFilters: async () => ({ action: "pass" as const }),
    transitionDelivery: (
      rec: WorldDeliveryRecord,
      state: WorldDeliveryState,
      reason: string,
      extra?: { receiptId?: string; chatLabel?: string },
    ) => {
      rec.state = state;
      rec.reason = reason;
      if (extra?.receiptId) rec.receiptId = extra.receiptId;
      transitions.push({ state, reason, ...(extra?.receiptId ? { receiptId: extra.receiptId } : {}) });
    },
    recordActivity: (input: ActivityRecordInput) => {
      activities.push(input);
      return input;
    },
    deliverOutbound: async (args: DeliverOutboundArgs): Promise<WorldOutboxReceipt> => {
      outboundCalls.push(args);
      if (opts.deliverOutboundImpl) {
        return await opts.deliverOutboundImpl(args);
      }
      return {
        id: `out_${outboundCalls.length}`,
        scopeKey: args.binding.scopeKey,
        platform: args.binding.platform,
        botId: args.binding.botId,
        chatId: args.chatId,
        ...(args.replyToMessageId ? { replyToMessageId: args.replyToMessageId } : {}),
        sessionId: args.binding.sessionId,
        text: args.text,
        markdown: args.markdown,
        deliveredAt: new Date(opts.nowMs()).toISOString(),
        transportDelivered: true,
      };
    },
    ...(opts.scopePlatformPermissions ? { scopePlatformPermissions: opts.scopePlatformPermissions } : {}),
  } as unknown as TurnDispatcherPort;

  return { port, outboundCalls, transitions, activities, logs };
}

describe("Round 41 C45: QQ 5-minute passive-reply window proactive fallback", () => {
  it("strips expired replyToMessageId and delivers via proactive fallback when a live QQ turn exceeds 5 minutes", async () => {
    const startMs = 1_700_000_000_000;
    const nowMs = startMs + 6 * 60_000; // 6 min > 5 min QQ passive window
    const binding = makeBinding();
    const frame = makeFrame();
    const deliveryRecord = makeDelivery(binding, startMs);
    const delivered: WorldOutboxReceipt[] = [];
    const { port, outboundCalls, transitions, activities } = createMockTurnPort({
      binding,
      nowMs: () => nowMs,
    });

    await deliverInboundReply({
      port,
      binding,
      frame,
      deliveryRecord,
      req: { platform: "qq", botId: "bot_qq", frame: {} },
      runSessionId: binding.sessionId,
      activeTurn: makeActiveTurn(binding, startMs),
      placeholder: makePlaceholder(),
      delivered,
      state: { finalDelivered: false },
      body: "分析已完成：所有测试均通过。",
    });

    expect(outboundCalls).toHaveLength(1);
    expect(outboundCalls[0]?.replyToMessageId).toBeUndefined();
    expect("replyToMessageId" in outboundCalls[0]!).toBe(false);
    expect(outboundCalls[0]?.text).toBe("分析已完成：所有测试均通过。");

    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.replyToMessageId).toBeUndefined();
    expect(deliveryRecord.state).toBe("delivered");
    expect(deliveryRecord.reason).toBe("被动回复窗口已过，已自动降级为主动消息补发成功。");
    expect(transitions).toHaveLength(1);
    expect(transitions[0]?.state).toBe("delivered");

    const infoLog = activities.find(
      (a) => a.kind === "delivery" && a.status === "info" && a.summary.includes("自动降级为主动消息补发成功"),
    );
    expect(infoLog).toBeDefined();
  });

  it("preserves reply_expired without calling deliverOutbound when platform proactiveSend is false", async () => {
    const startMs = 1_700_000_000_000;
    const nowMs = startMs + 6 * 60_000;
    const binding = makeBinding();
    const deliveryRecord = makeDelivery(binding, startMs);
    const delivered: WorldOutboxReceipt[] = [];
    const perms = new Map<string, ScopePlatformPermissionState>([
      [binding.scopeKey, { proactiveSend: false }],
    ]);
    const { port, outboundCalls } = createMockTurnPort({
      binding,
      nowMs: () => nowMs,
      scopePlatformPermissions: perms,
    });

    await deliverInboundReply({
      port,
      binding,
      frame: makeFrame(),
      deliveryRecord,
      req: { platform: "qq", botId: "bot_qq", frame: {} },
      runSessionId: binding.sessionId,
      activeTurn: makeActiveTurn(binding, startMs),
      placeholder: makePlaceholder(),
      delivered,
      state: { finalDelivered: false },
      body: "不应触发主动补发",
    });

    expect(outboundCalls).toHaveLength(0);
    expect(delivered).toHaveLength(0);
    expect(deliveryRecord.state).toBe("reply_expired");
  });

  it("preserves reply_expired without calling deliverOutbound when allowProactiveTool is false or isOfflineCatchUp is true", async () => {
    const startMs = 1_700_000_000_000;
    const nowMs = startMs + 6 * 60_000;

    // Case A: allowProactiveTool === false
    const bindingNoTool = makeBinding({ allowProactiveTool: false });
    const deliveryA = makeDelivery(bindingNoTool, startMs);
    const mockA = createMockTurnPort({ binding: bindingNoTool, nowMs: () => nowMs });
    await deliverInboundReply({
      port: mockA.port,
      binding: bindingNoTool,
      frame: makeFrame(),
      deliveryRecord: deliveryA,
      req: { platform: "qq", botId: "bot_qq", frame: {} },
      runSessionId: bindingNoTool.sessionId,
      activeTurn: makeActiveTurn(bindingNoTool, startMs),
      placeholder: makePlaceholder(),
      delivered: [],
      state: { finalDelivered: false },
      body: "禁止主动工具时不应补发",
    });
    expect(mockA.outboundCalls).toHaveLength(0);
    expect(deliveryA.state).toBe("reply_expired");

    // Case B: offline catch-up via req.metadata.isOfflineCatchUp === true
    const bindingOffline = makeBinding();
    const deliveryB = makeDelivery(bindingOffline, startMs);
    const mockB = createMockTurnPort({ binding: bindingOffline, nowMs: () => nowMs });
    await deliverInboundReply({
      port: mockB.port,
      binding: bindingOffline,
      frame: makeFrame({ metadata: { isOfflineCatchUp: true } }),
      deliveryRecord: deliveryB,
      req: { platform: "qq", botId: "bot_qq", frame: {}, metadata: { isOfflineCatchUp: true } },
      runSessionId: bindingOffline.sessionId,
      activeTurn: makeActiveTurn(bindingOffline, startMs),
      placeholder: makePlaceholder(),
      delivered: [],
      state: { finalDelivered: false },
      body: "离线补拉超时绝不降级为主动群发",
    });
    expect(mockB.outboundCalls).toHaveLength(0);
    expect(deliveryB.state).toBe("reply_expired");

    // Case C: direct top-level req.isOfflineCatchUp === true
    const deliveryC = makeDelivery(bindingOffline, startMs);
    const mockC = createMockTurnPort({ binding: bindingOffline, nowMs: () => nowMs });
    const reqDirectOffline = {
      platform: "qq",
      botId: "bot_qq",
      frame: {},
      isOfflineCatchUp: true,
    } as WorldIngestRequest;
    await deliverInboundReply({
      port: mockC.port,
      binding: bindingOffline,
      frame: makeFrame(),
      deliveryRecord: deliveryC,
      req: reqDirectOffline,
      runSessionId: bindingOffline.sessionId,
      activeTurn: makeActiveTurn(bindingOffline, startMs),
      placeholder: makePlaceholder(),
      delivered: [],
      state: { finalDelivered: false },
      body: "顶层离线标记同样不补发",
    });
    expect(mockC.outboundCalls).toHaveLength(0);
    expect(deliveryC.state).toBe("reply_expired");
  });

  it("transitions cleanly to reply_expired (NOT uncertain) when proactive fallback throws a platform quota/permission error", async () => {
    const startMs = 1_700_000_000_000;
    const nowMs = startMs + 6 * 60_000;
    const binding = makeBinding();
    const deliveryRecord = makeDelivery(binding, startMs);
    const delivered: WorldOutboxReceipt[] = [];
    const { port, outboundCalls } = createMockTurnPort({
      binding,
      nowMs: () => nowMs,
      deliverOutboundImpl: async () => {
        throw new Error("HTTP 403: QQ proactive quota exhausted (40034025)");
      },
    });

    await deliverInboundReply({
      port,
      binding,
      frame: makeFrame(),
      deliveryRecord,
      req: { platform: "qq", botId: "bot_qq", frame: {} },
      runSessionId: binding.sessionId,
      activeTurn: makeActiveTurn(binding, startMs),
      placeholder: makePlaceholder(),
      delivered,
      state: { finalDelivered: false },
      body: "补发配额已耗尽测试",
    });

    expect(outboundCalls).toHaveLength(1);
    expect(outboundCalls[0]?.replyToMessageId).toBeUndefined();
    expect(delivered).toHaveLength(0);
    expect(deliveryRecord.state).toBe("reply_expired");
    expect(deliveryRecord.reason).toContain("被动回复窗口已过，且主动补发失败：");
    expect(deliveryRecord.reason).toContain("QQ proactive quota exhausted");
  });

  it("transitions cleanly to reply_expired when live transport rejects proactive fallback with transportDelivered=false", async () => {
    const startMs = 1_700_000_000_000;
    const nowMs = startMs + 6 * 60_000;
    const binding = makeBinding();
    const deliveryRecord = makeDelivery(binding, startMs);
    const delivered: WorldOutboxReceipt[] = [];
    const { port, outboundCalls } = createMockTurnPort({
      binding,
      nowMs: () => nowMs,
      deliverOutboundImpl: async (args) => ({
        id: "out_rejected",
        scopeKey: args.binding.scopeKey,
        platform: args.binding.platform,
        botId: args.binding.botId,
        chatId: args.chatId,
        sessionId: args.binding.sessionId,
        text: args.text,
        markdown: args.markdown,
        deliveredAt: new Date(nowMs).toISOString(),
        transportDelivered: false,
        transportError: "HTTP 400: proactive message limit reached",
      }),
    });

    await deliverInboundReply({
      port,
      binding,
      frame: makeFrame(),
      deliveryRecord,
      req: { platform: "qq", botId: "bot_qq", frame: {} },
      runSessionId: binding.sessionId,
      activeTurn: makeActiveTurn(binding, startMs),
      placeholder: makePlaceholder(),
      delivered,
      state: { finalDelivered: false },
      body: "通道返回失败回执测试",
    });

    expect(outboundCalls).toHaveLength(1);
    expect(delivered).toHaveLength(0);
    expect(deliveryRecord.state).toBe("reply_expired");
    expect(deliveryRecord.reason).toContain("被动回复窗口已过，且主动补发失败：");
    expect(deliveryRecord.reason).toContain("proactive message limit reached");
  });

  it("end-to-end WorldLiveController: live QQ turn exceeding 5 minutes delivers proactively without expired msg_id", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "world-r41-c45-"));
    const handle = openWorldDb({ dataRoot: tmpDir, skipMigration: true });
    cleanups.push(() => {
      try {
        handle.close();
      } finally {
        try {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        } catch {
          // ignore Windows transient lock
        }
      }
    });

    const worldState = new WorldStateRepo(handle.db);
    const messagingHistory = new MessagingHistoryRepo(handle.db);

    let fakeNow = 1_700_000_000_000;
    const listeners = new Map<string, Set<(evt: { event: string; data: string }) => void>>();
    const emit = (sid: string, event: string, data: unknown) => {
      const payload = JSON.stringify(data);
      for (const fn of listeners.get(sid) ?? []) fn({ event, data: payload });
    };
    const channels = {
      get: (sid: string) => ({
        subscribe: (fn: (evt: { event: string; data: string }) => void) => {
          let set = listeners.get(sid);
          if (!set) {
            set = new Set();
            listeners.set(sid, set);
          }
          set.add(fn);
          return () => {
            set?.delete(fn);
          };
        },
      }),
    };
    const runner = {
      statusOf: () => "idle",
      keepLoaded: () => {},
      startTask: async (sid: string) => {
        setTimeout(() => {
          emit(sid, "server_event", { type: "task_state", state: "running" });
          // Simulate a 6-minute long AI task exceeding QQ's 5-minute passive reply window
          fakeNow += 6 * 60_000;
          emit(sid, "amsp", {
            type: "model_msg",
            payload: { role: "assistant", type: "text", text: "耗时6分钟的深度排查已完成" },
          });
          emit(sid, "server_event", { type: "task_state", state: "idle" });
        }, 5);
        return { sessionId: sid, queued: false };
      },
    };

    const binding = worldState.upsertBinding({
      name: "qq-e2e-c45",
      scopeKey: "qq/bot_e2e/group/grp_e2e",
      sessionId: "sess-e2e-c45",
      botId: "bot_e2e",
      platform: "qq",
      chatKind: "group",
      chatLabel: "QQ长任务测试群",
      on: "mention",
      back: "reply",
      emit: "final",
      enabled: true,
    });

    const controller = new WorldLiveController({
      worldState,
      messagingHistory,
      runner,
      channels,
      now: () => fakeNow,
    });
    await controller.start();

    const res = await controller.ingestFrame({
      platform: "qq",
      botId: "bot_e2e",
      waitForReplyMs: 2_000,
      frame: {
        t: "GROUP_AT_MESSAGE_CREATE",
        d: {
          id: "qq_e2e_msg_1",
          group_openid: "grp_e2e",
          content: "<@!bot_e2e> 跑一个6分钟的复杂分析",
          author: { member_openid: "user_1" },
        },
      },
    });
    await controller.stopAsync();

    expect(res.outcome).toBe("dispatched");
    expect(res.receipts).toHaveLength(1);
    expect(res.receipts?.[0]?.text).toBe("耗时6分钟的深度排查已完成");
    expect(res.receipts?.[0]?.replyToMessageId).toBeUndefined();
    expect(res.delivery?.state).toBe("delivered");
    expect(res.delivery?.reason).toBe("被动回复窗口已过，已自动降级为主动消息补发成功。");

    const outbox = controller.getOutbox({ scopeKey: binding.scopeKey });
    expect(outbox).toHaveLength(1);
    expect(outbox[0]?.replyToMessageId).toBeUndefined();
  });

  it("blocks proactive fallback with blocked_target_changed when account fingerprint drifts or binding session changes on recheck", async () => {
    const startMs = 1_700_000_000_000;
    const nowMs = startMs + 6 * 60_000;
    const binding = makeBinding();
    const deliveryRecord = makeDelivery(binding, startMs);
    const delivered: WorldOutboxReceipt[] = [];

    // First verifySendChecked sees matching fingerprint (returns reply_expired),
    // second recheck sees drifted fingerprint -> must block as blocked_target_changed!
    let fpChecks = 0;
    const { port, outboundCalls } = createMockTurnPort({
      binding,
      nowMs: () => nowMs,
      fingerprint: () => {
        fpChecks += 1;
        return fpChecks === 1 ? "fp_qq_stable" : "fp_qq_drifted";
      },
    });

    await deliverInboundReply({
      port,
      binding,
      frame: makeFrame(),
      deliveryRecord,
      req: { platform: "qq", botId: "bot_qq", frame: {} },
      runSessionId: binding.sessionId,
      activeTurn: makeActiveTurn(binding, startMs),
      placeholder: makePlaceholder(),
      delivered,
      state: { finalDelivered: false },
      body: "账号指纹漂移时绝不补发",
    });

    expect(fpChecks).toBe(2);
    expect(outboundCalls).toHaveLength(0);
    expect(delivered).toHaveLength(0);
    expect(deliveryRecord.state).toBe("blocked_target_changed");
  });
});
