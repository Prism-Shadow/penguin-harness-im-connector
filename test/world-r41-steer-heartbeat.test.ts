/**
 * Round 41 C44 Tests:
 * - Native `steerIfBusy` mid-turn soft steering (same sender / trusted owner)
 * - Strict zero-privilege-escalation (untrusted_member NEVER steers into trusted_controller turn)
 * - Reply anchor (`replyToMessageId`) & passive-reply window refresh on live steer
 * - Agent-aware silent-work & TTL heartbeat via `steerIfBusy: true` with ZERO hardcoded IM text
 * - Pending coalesced queue cancel (recall) & update (edit) primitives
 */
import { describe, expect, it } from "vitest";
import type { AmspRecord } from "@prismshadow/penguin-core";
import type {
  WorldBindingRecord,
  WorldDeliveryRecord,
  WorldOutboxReceipt,
} from "../src/shared/vocabulary.js";
import type { ActiveSessionTurn, NormalizedFrame } from "../src/engine/runtime-bridge.js";
import type { TurnDispatcherPort } from "../src/engine/turn-progress.js";
import {
  cancelPendingCoalescedMessage,
  enqueueCoalescedSessionTurn,
  markTurnUserVisibleReply,
  trySteerActiveSessionTurn,
  updatePendingCoalescedMessage,
} from "../src/engine/turn-queue.js";
import { createTurnFeedbackGuard } from "../src/engine/turn-ack.js";
import { buildSendMessageTool } from "../src/agent/tool-defs-messaging.js";
import type { WorldAgentToolsDeps } from "../src/agent/tool-types.js";

function makeBinding(sessionId = "sess-r41-1"): WorldBindingRecord {
  return {
    name: "qq-r41",
    scopeKey: "qq/bot1/group/g1",
    platform: "qq",
    botId: "bot1",
    chatKind: "group",
    chatLabel: "测试群",
    sessionId,
    enabled: true,
    observe: false,
    retainHistory: false,
    on: "mention",
    back: "reply",
    emit: "final",
    split: false,
    markdown: false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

function makeFrame(eventId: string, senderId: string, text: string): NormalizedFrame {
  return {
    platform: "qq",
    botId: "bot1",
    chatKind: "group",
    chatId: "g1",
    chatLabel: "测试群",
    eventId,
    replyToMessageId: eventId,
    senderId,
    senderLabel: senderId,
    text,
    mentioned: true,
    timestampMs: Date.now(),
    attachments: [],
    historyAttachments: [],
    parts: [],
    rawFrame: {},
  };
}

function makeDelivery(binding: WorldBindingRecord, eventId: string): WorldDeliveryRecord {
  return {
    id: `del_${eventId}`,
    bindingName: binding.name,
    scopeKey: binding.scopeKey,
    platform: binding.platform,
    botId: binding.botId,
    chatLabel: binding.chatLabel,
    sessionId: binding.sessionId,
    eventId,
    accountFingerprint: "fp",
    state: "waiting",
    stateLabel: "等待中",
    reason: "init",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

describe("Round 41 C44: steerIfBusy mid-turn soft steering & Agent-aware heartbeat", () => {
  it("steers same-tier running turns immediately, refreshes replyToMessageId, and blocks untrusted->trusted steering", async () => {
    const binding = makeBinding("sess-steer-1");
    let fakeNow = 1_700_000_000_000;
    const activeTurn: ActiveSessionTurn = {
      scopeKey: binding.scopeKey,
      sessionId: binding.sessionId,
      senderId: "owner_1",
      senderLabel: "主人",
      senderTrustTier: "trusted_controller",
      eventId: "msg_1",
      replyToMessageId: "msg_1",
      replyWindowResetAtMs: fakeNow,
      aborted: false,
      forceFinish: () => {},
      startedAtMs: fakeNow,
      lastUserVisibleSendAtMs: fakeNow,
      stepCount: 2,
    };
    const activeTurns = new Map([[binding.sessionId, activeTurn]]);
    const startCalls: Array<{ sid: string; opts: Record<string, unknown> }> = [];
    const transitions: string[] = [];

    const port = {
      now: () => fakeNow,
      activeTurnsBySession: activeTurns,
      isTrustedController: (_p: string, _b: string, senderId?: string) => senderId === "owner_1" || senderId === "owner_2",
      transitionDelivery: (_rec: WorldDeliveryRecord, state: string) => transitions.push(state),
      recordActivity: () => ({}),
      runner: {
        statusOf: () => "running",
        keepLoaded: () => {},
        startTask: async (sid: string, _input: AmspRecord[], opts: Record<string, unknown>) => {
          startCalls.push({ sid, opts });
          return { sessionId: sid, queued: false, steered: opts.steerIfBusy === true };
        },
      },
    } as unknown as TurnDispatcherPort;

    // 1. Untrusted member MUST NOT steer into an active trusted_controller turn
    const blocked = await trySteerActiveSessionTurn(port, {
      binding,
      frame: makeFrame("msg_untrusted", "random_user", "停下别合"),
      inputRecords: [],
      deliveryRecord: makeDelivery(binding, "msg_untrusted"),
    });
    expect(blocked.steered).toBe(false);
    expect(startCalls).toHaveLength(0);
    expect(activeTurn.replyToMessageId).toBe("msg_1");

    // 2. Owner steering their running turn succeeds immediately & refreshes reply anchor + TTL clock
    fakeNow += 120_000;
    const ok = await trySteerActiveSessionTurn(port, {
      binding,
      frame: makeFrame("msg_owner_stop", "owner_1", "先别合并这两个啊"),
      inputRecords: [],
      deliveryRecord: makeDelivery(binding, "msg_owner_stop"),
    });
    expect(ok.steered).toBe(true);
    expect(startCalls).toHaveLength(1);
    expect(startCalls[0]?.opts).toEqual({ queueIfBusy: false, steerIfBusy: true });
    expect(activeTurn.replyToMessageId).toBe("msg_owner_stop");
    expect(activeTurn.replyWindowResetAtMs).toBe(fakeNow);
    expect(transitions).toEqual(["delivered"]);
  });

  it("resets silent-work heartbeat clock when Agent emits a visible reply and never triggers on idle sessions", async () => {
    const binding = makeBinding("sess-hb-1");
    let fakeNow = 1_700_000_000_000;
    const activeTurn: ActiveSessionTurn = {
      scopeKey: binding.scopeKey,
      sessionId: binding.sessionId,
      eventId: "msg_hb_1",
      aborted: false,
      forceFinish: () => {},
      startedAtMs: fakeNow,
      lastUserVisibleSendAtMs: fakeNow,
      stepCount: 1,
    };
    const steered: string[] = [];
    let runnerState = "running";
    const port = {
      now: () => fakeNow,
      transportSupervisor: { getTransport: () => ({}) },
      runner: {
        statusOf: () => runnerState,
        keepLoaded: () => {},
        startTask: async (sid: string, input: unknown[], opts: Record<string, unknown>) => {
          const rec = input[0] as { payload?: { text?: string } } | undefined;
          steered.push(String(rec?.payload?.text ?? ""));
          return { sessionId: sid, queued: false, steered: opts.steerIfBusy === true };
        },
      },
    } as unknown as TurnDispatcherPort;

    const guard = createTurnFeedbackGuard({
      port,
      binding,
      frame: makeFrame("msg_hb_1", "owner_1", "跑个长任务"),
      activeTurn,
      isSettled: () => false,
      timings: { silentHeartbeatIntervalMs: 50, maxSilentHeartbeats: 2, passiveWindowSafetyDelayMs: 60_000, forceEnable: true },
    });
    guard.start();

    // Advance fakeNow only 20ms -> still within threshold, should NOT fire yet
    fakeNow += 20;
    await new Promise((r) => setTimeout(r, 70));
    expect(steered).toHaveLength(0);

    // Advance fakeNow past 50ms -> heartbeat steers once
    fakeNow += 60;
    await new Promise((r) => setTimeout(r, 80));
    expect(steered).toHaveLength(1);
    expect(steered[0]).toContain("World 运行时时钟提醒");

    // Once runner becomes idle, subsequent ticks must NOT spawn orphan turns
    runnerState = "idle";
    fakeNow += 100;
    await new Promise((r) => setTimeout(r, 80));
    guard.stop();
    expect(steered).toHaveLength(1);
  });

  it("supports cancelling recalled messages and updating edited text in pending coalesced queues", async () => {
    const binding = makeBinding("sess-queue-mut");
    const chains = new Map<string, Promise<void>>();
    const executed: Array<{ eventId: string; text: string }> = [];
    let releaseFirst!: () => void;
    const gate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    const transitions: string[] = [];
    const port = {
      sessionDispatchChains: chains,
      adjustQueuedDispatchCount: () => {},
      isTrustedController: () => false,
      transitionDelivery: (_d: WorldDeliveryRecord, state: string) => transitions.push(state),
      buildExternalInboundRecords: async (_b: WorldBindingRecord, f: { text: string }) => [
        { type: "model_msg", payload: { role: "user", type: "text", text: f.text } },
      ],
    } as unknown as TurnDispatcherPort;

    const executeTurn = async (p: { frame: NormalizedFrame }): Promise<WorldOutboxReceipt[]> => {
      executed.push({ eventId: p.frame.eventId, text: p.frame.text });
      if (executed.length === 1) await gate;
      return [];
    };

    const p1 = enqueueCoalescedSessionTurn(port, {
      binding,
      frame: makeFrame("e1", "u1", "第一条"),
      inputRecords: [],
      deliveryRecord: makeDelivery(binding, "e1"),
      req: { platform: "qq", botId: "bot1", frame: {} },
      executeTurn,
    });
    const p2 = enqueueCoalescedSessionTurn(port, {
      binding,
      frame: makeFrame("e2", "u2", "我要撤回这条"),
      inputRecords: [],
      deliveryRecord: makeDelivery(binding, "e2"),
      req: { platform: "qq", botId: "bot1", frame: {} },
      executeTurn,
    });
    const p3 = enqueueCoalescedSessionTurn(port, {
      binding,
      frame: makeFrame("e3", "u3", "原错字文本"),
      inputRecords: [],
      deliveryRecord: makeDelivery(binding, "e3"),
      req: { platform: "qq", botId: "bot1", frame: {} },
      executeTurn,
    });

    // Recall e2 while pending, edit e3 while pending
    expect(cancelPendingCoalescedMessage(chains, binding.scopeKey, "e2")).toEqual({
      removed: true,
      cancelledEntry: true,
    });
    expect(updatePendingCoalescedMessage(chains, binding.scopeKey, "e3", "修正后的清晰文本")).toBe(true);

    releaseFirst();
    await Promise.all([p1, p2, p3]);

    expect(executed).toEqual([
      { eventId: "e1", text: "第一条" },
      { eventId: "e3", text: "修正后的清晰文本" },
    ]);
    expect(transitions).toContain("blocked_target_changed");
  });

  it("uses stepped backoff (initial 18s -> subsequent 45s), explicit world_send_message guidance, pauses during compaction, and deduplicates unconsumed steers", async () => {
    const binding = makeBinding("sess-hb-dedupe");
    let fakeNow = 1_700_000_000_000;
    const activeTurn: ActiveSessionTurn = {
      scopeKey: binding.scopeKey,
      sessionId: binding.sessionId,
      eventId: "msg_hb_dedupe",
      aborted: false,
      forceFinish: () => {},
      startedAtMs: fakeNow,
      lastUserVisibleSendAtMs: fakeNow,
      inCompaction: true,
      pendingHeartbeatSteer: false,
      stepCount: 1,
    };
    const steered: string[] = [];
    const port = {
      now: () => fakeNow,
      transportSupervisor: { getTransport: () => ({}) },
      runner: {
        statusOf: () => "running",
        keepLoaded: () => {},
        startTask: async (sid: string, input: unknown[], opts: Record<string, unknown>) => {
          const rec = input[0] as { payload?: { text?: string } } | undefined;
          steered.push(String(rec?.payload?.text ?? ""));
          return { sessionId: sid, queued: false, steered: opts.steerIfBusy === true };
        },
      },
    } as unknown as TurnDispatcherPort;

    const guard = createTurnFeedbackGuard({
      port,
      binding,
      frame: makeFrame("msg_hb_dedupe", "owner_1", "看看 PR"),
      activeTurn,
      isSettled: () => false,
      timings: {
        initialSilentHeartbeatMs: 40,
        silentHeartbeatIntervalMs: 80,
        maxSilentHeartbeats: 3,
        passiveWindowSafetyDelayMs: 60_000,
        forceEnable: true,
      },
    });
    guard.start();

    // 1. While inCompaction === true, even past initial threshold, ZERO heartbeats stack!
    fakeNow += 120;
    await new Promise((r) => setTimeout(r, 95));
    expect(steered).toHaveLength(0);

    // 2. Once compaction finishes, exactly 1 actionable world_send_message reminder fires
    activeTurn.inCompaction = false;
    await new Promise((r) => setTimeout(r, 110));
    expect(steered).toHaveLength(1);
    expect(steered[0]).toContain("world_send_message");
    expect(activeTurn.pendingHeartbeatSteer).toBe(true);

    // 3. While pendingHeartbeatSteer === true (unconsumed by next model step), no duplicate fires!
    fakeNow += 200;
    await new Promise((r) => setTimeout(r, 120));
    expect(steered).toHaveLength(1);

    // 4. Once next request_begin clears pendingHeartbeatSteer and subsequent interval elapses, 2nd fires
    activeTurn.pendingHeartbeatSteer = false;
    fakeNow += 100;
    await new Promise((r) => setTimeout(r, 120));
    guard.stop();
    expect(steered).toHaveLength(2);
  });

  it("never fires silent-work heartbeat on 0-tool single-shot replies or when a final draft reply is already buffered", async () => {
    const binding = makeBinding("sess-hb-0tool");
    let fakeNow = 1_700_000_000_000;
    const activeTurn: ActiveSessionTurn = {
      scopeKey: binding.scopeKey,
      sessionId: binding.sessionId,
      eventId: "msg_0tool",
      aborted: false,
      forceFinish: () => {},
      startedAtMs: fakeNow,
      lastUserVisibleSendAtMs: fakeNow,
      stepCount: 0,
      hasDraftReply: false,
    };
    const steered: string[] = [];
    const port = {
      now: () => fakeNow,
      transportSupervisor: { getTransport: () => ({}) },
      runner: {
        statusOf: () => "running",
        keepLoaded: () => {},
        startTask: async (sid: string, input: unknown[], opts: Record<string, unknown>) => {
          const rec = input[0] as { payload?: { text?: string } } | undefined;
          steered.push(String(rec?.payload?.text ?? ""));
          return { sessionId: sid, queued: false, steered: opts.steerIfBusy === true };
        },
      },
    } as unknown as TurnDispatcherPort;

    const guard = createTurnFeedbackGuard({
      port,
      binding,
      frame: makeFrame("msg_0tool", "member_1", "温柔吐槽他"),
      activeTurn,
      isSettled: () => false,
      timings: {
        initialSilentHeartbeatMs: 40,
        silentHeartbeatIntervalMs: 60,
        maxSilentHeartbeats: 3,
        passiveWindowSafetyDelayMs: 60_000,
        forceEnable: true,
      },
    });
    guard.start();

    // 0-tool single-shot turn: even past 40ms, must NOT steer!
    fakeNow += 100;
    await new Promise((r) => setTimeout(r, 90));
    expect(steered).toHaveLength(0);

    // Even if stepCount > 0, once hasDraftReply is true, must NOT steer!
    activeTurn.stepCount = 2;
    activeTurn.hasDraftReply = true;
    fakeNow += 100;
    await new Promise((r) => setTimeout(r, 90));
    guard.stop();
    expect(steered).toHaveLength(0);
  });

  it("Round 42 C51: pre-send { replied: false } resets heartbeat timer without marking repliedInTurn, while post-send { replied: true } marks repliedInTurn", () => {
    const binding = makeBinding("sess-c51-mark");
    let fakeNow = 1_700_000_000_000;
    const activeTurn: ActiveSessionTurn = {
      scopeKey: binding.scopeKey,
      sessionId: binding.sessionId,
      eventId: "msg_c51_1",
      aborted: false,
      forceFinish: () => {},
      startedAtMs: fakeNow,
      lastUserVisibleSendAtMs: fakeNow,
      pendingHeartbeatSteer: true,
      stepCount: 3,
    };
    const activeTurns = new Map([[binding.sessionId, activeTurn]]);

    // Pre-send reset during multi-image upload: refreshes clock & clears pending steer, NOT repliedInTurn
    fakeNow += 40_000;
    markTurnUserVisibleReply(activeTurns, () => fakeNow, binding.sessionId, binding.scopeKey, {
      replied: false,
    });
    expect(activeTurn.lastUserVisibleSendAtMs).toBe(fakeNow);
    expect(activeTurn.pendingHeartbeatSteer).toBe(false);
    expect(activeTurn.repliedInTurn).toBeUndefined();

    // Post-send confirmation once sendProactiveMessage succeeds: marks repliedInTurn = true
    fakeNow += 9_000;
    markTurnUserVisibleReply(activeTurns, () => fakeNow, binding.sessionId, binding.scopeKey, {
      replied: true,
    });
    expect(activeTurn.lastUserVisibleSendAtMs).toBe(fakeNow);
    expect(activeTurn.pendingHeartbeatSteer).toBe(false);
    expect(activeTurn.repliedInTurn).toBe(true);
  });

  it("Round 42 C51: suppresses short passive-reply window urgency steer once activeTurn.repliedInTurn === true", async () => {
    const binding = makeBinding("sess-c51-ttl");
    const fakeNow = 1_700_000_000_000;
    const activeTurn: ActiveSessionTurn = {
      scopeKey: binding.scopeKey,
      sessionId: binding.sessionId,
      eventId: "msg_c51_ttl",
      aborted: false,
      forceFinish: () => {},
      startedAtMs: fakeNow,
      replyWindowResetAtMs: fakeNow,
      lastUserVisibleSendAtMs: fakeNow,
      stepCount: 2,
      repliedInTurn: true,
    };
    const steered: string[] = [];
    const port = {
      now: () => fakeNow,
      transportSupervisor: { getTransport: () => ({}) },
      runner: {
        statusOf: () => "running",
        keepLoaded: () => {},
        startTask: async (sid: string, input: unknown[], opts: Record<string, unknown>) => {
          const rec = input[0] as { payload?: { text?: string } } | undefined;
          steered.push(String(rec?.payload?.text ?? ""));
          return { sessionId: sid, queued: false, steered: opts.steerIfBusy === true };
        },
      },
    } as unknown as TurnDispatcherPort;

    const guard = createTurnFeedbackGuard({
      port,
      binding,
      frame: makeFrame("msg_c51_ttl", "owner_1", "总结并画图发群里"),
      activeTurn,
      isSettled: () => false,
      timings: {
        initialSilentHeartbeatMs: 60_000,
        silentHeartbeatIntervalMs: 60_000,
        maxSilentHeartbeats: 1,
        passiveWindowSafetyDelayMs: 45,
        forceEnable: true,
      },
    });
    guard.start();

    await new Promise((r) => setTimeout(r, 110));
    guard.stop();
    expect(steered).toHaveLength(0);

    // Control check: when repliedInTurn is false, passive-reply TTL urgency steer DOES fire
    activeTurn.repliedInTurn = false;
    const guardUnreplied = createTurnFeedbackGuard({
      port,
      binding,
      frame: makeFrame("msg_c51_ttl", "owner_1", "总结并画图发群里"),
      activeTurn,
      isSettled: () => false,
      timings: {
        initialSilentHeartbeatMs: 60_000,
        silentHeartbeatIntervalMs: 60_000,
        maxSilentHeartbeats: 1,
        passiveWindowSafetyDelayMs: 45,
        forceEnable: true,
      },
    });
    guardUnreplied.start();
    await new Promise((r) => setTimeout(r, 110));
    guardUnreplied.stop();
    expect(steered).toHaveLength(1);
    expect(steered[0]).toContain("World 平台时效提醒");
  });

  it("Round 42 C51: world_send_message calls markTurnUserVisibleReply({ replied: false }) before slow upload resolves and { replied: true } after res.ok", async () => {
    const binding = makeBinding("sess-c51-tool");
    const timeline: string[] = [];
    let shouldSucceed = true;

    const deps = {
      worldState: {
        listBindings: () => [binding],
        listDiscoveredScopes: () => [],
      },
      messagingHistory: {},
      controller: {
        getActiveTriggerOrigin: () => ({
          tier: "trusted_controller" as const,
          platform: "qq" as const,
          botId: "bot1",
          scopeKey: binding.scopeKey,
          chatKind: "group" as const,
          chatLabel: binding.chatLabel,
          senderId: "owner_1",
          eventId: "evt_c51_img",
          startedAtMs: Date.now(),
        }),
        markTurnUserVisibleReply: (
          sessionId?: string,
          scopeKey?: string,
          opts?: { replied?: boolean },
        ) => {
          timeline.push(`mark:${sessionId}:${scopeKey}:replied=${String(opts?.replied)}`);
        },
        sendProactiveMessage: async () => {
          timeline.push("send:start");
          await new Promise((r) => setTimeout(r, 60));
          timeline.push("send:end");
          return shouldSucceed
            ? { ok: true, reason: "sent" }
            : { ok: false, code: "upload_failed", reason: "network timeout" };
        },
      },
    } as unknown as WorldAgentToolsDeps;

    const tool = buildSendMessageTool(deps, {
      sessionId: binding.sessionId,
      agentId: "main",
      workspaceDir: process.cwd(),
    });
    const execCtx = {
      toolCallId: "tc_c51_1",
      workspaceDir: process.cwd(),
      signal: new AbortController().signal,
    };

    // 1. Successful slow upload: pre-send { replied: false } -> send:start -> send:end -> post-send { replied: true }
    for await (const _ of tool.execute({ text: "最终报告 + 2张图" }, execCtx)) {
      // drain generator
    }
    expect(timeline).toEqual([
      `mark:${binding.sessionId}:${binding.scopeKey}:replied=false`,
      "send:start",
      "send:end",
      `mark:${binding.sessionId}:${binding.scopeKey}:replied=true`,
    ]);

    // 2. Failed slow upload: pre-send { replied: false } fires, post-send { replied: true } must NOT fire
    timeline.length = 0;
    shouldSucceed = false;
    for await (const _ of tool.execute({ text: "重试上传" }, execCtx)) {
      // drain generator
    }
    expect(timeline).toEqual([
      `mark:${binding.sessionId}:${binding.scopeKey}:replied=false`,
      "send:start",
      "send:end",
    ]);
  });
});
