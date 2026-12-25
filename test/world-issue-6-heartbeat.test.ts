/**
 * Issue #6: Heartbeat anti-premature-steer defaults (45s initial / 60s interval / max 2)
 * and suppression once a visible reply has already been delivered in the current turn.
 */
import { describe, expect, it } from "vitest";
import {
  createTurnFeedbackGuard,
  DEFAULT_INITIAL_SILENT_HEARTBEAT_MS,
  DEFAULT_MAX_SILENT_HEARTBEATS,
  DEFAULT_SILENT_HEARTBEAT_INTERVAL_MS,
} from "../src/engine/turn-ack.js";
import type { WorldBindingRecord } from "../src/shared/vocabulary.js";

function makeBinding(): WorldBindingRecord {
  return {
    name: "qq-hb-issue6",
    scopeKey: "qq/bot1/group/g1",
    sessionId: "sess-hb-issue6",
    botId: "bot1",
    platform: "qq",
    chatKind: "group",
    chatLabel: "测试群",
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

describe("Issue #6: Heartbeat anti-premature-steer", () => {
  it("raises initial threshold to 45s, interval to 60s, max silent heartbeats to 2, and suppresses after repliedInTurn", async () => {
    expect(DEFAULT_INITIAL_SILENT_HEARTBEAT_MS).toBe(45_000);
    expect(DEFAULT_SILENT_HEARTBEAT_INTERVAL_MS).toBe(60_000);
    expect(DEFAULT_MAX_SILENT_HEARTBEATS).toBe(2);

    const binding = makeBinding();
    let fakeNow = Date.now();
    const steered: string[] = [];
    const activeTurn = {
      scopeKey: binding.scopeKey,
      sessionId: binding.sessionId,
      eventId: "e_hb_1",
      aborted: false,
      forceFinish: () => {},
      startedAtMs: fakeNow,
      lastUserVisibleSendAtMs: fakeNow,
      stepCount: 2,
      repliedInTurn: true,
    };
    const port = {
      now: () => fakeNow,
      transportSupervisor: {
        sendTyping: async () => false,
        getTransport: () => ({}),
      },
      log: () => {},
      runner: {
        statusOf: () => "running",
        keepLoaded: () => {},
        startTask: async (sid: string, input: Array<{ payload?: { text?: string } }>) => {
          steered.push(String(input[0]?.payload?.text ?? ""));
          return { sessionId: sid, queued: false, steered: true };
        },
      },
    };
    const guard = createTurnFeedbackGuard({
      port: port as never,
      binding,
      frame: {
        platform: "qq",
        botId: "bot1",
        chatKind: "group",
        chatId: "g1",
        chatLabel: "测试群",
        eventId: "e_hb_1",
        senderId: "u1",
        mentioned: true,
        text: "查一下",
        attachments: [],
        historyAttachments: [],
        timestampMs: fakeNow,
        rawFrame: {},
      },
      activeTurn,
      isSettled: () => false,
      timings: {
        initialSilentHeartbeatMs: 40,
        silentHeartbeatIntervalMs: 40,
        passiveWindowSafetyDelayMs: 60_000,
        forceEnable: true,
      },
    });
    guard.start();
    fakeNow += 120;
    await new Promise((r) => setTimeout(r, 90));
    guard.stop();
    expect(steered).toHaveLength(0);

    // Control: when repliedInTurn is false, heartbeat fires with anti-duplicate reminder wording
    activeTurn.repliedInTurn = false;
    const guard2 = createTurnFeedbackGuard({
      port: port as never,
      binding,
      frame: {
        platform: "qq",
        botId: "bot1",
        chatKind: "group",
        chatId: "g1",
        chatLabel: "测试群",
        eventId: "e_hb_1",
        senderId: "u1",
        mentioned: true,
        text: "查一下",
        attachments: [],
        historyAttachments: [],
        timestampMs: fakeNow,
        rawFrame: {},
      },
      activeTurn,
      isSettled: () => false,
      timings: {
        initialSilentHeartbeatMs: 40,
        silentHeartbeatIntervalMs: 40,
        passiveWindowSafetyDelayMs: 60_000,
        forceEnable: true,
      },
    });
    guard2.start();
    fakeNow += 120;
    await new Promise((r) => setTimeout(r, 90));
    guard2.stop();
    expect(steered).toHaveLength(1);
    expect(steered[0]).toContain("切勿调用 world_read_history 复查或重复发送");
    expect(steered[0]).toContain("如宿主支持");
  });

  it("prevents duplicate delivery when a long final reply is followed by world_read_history and repeated on idle", async () => {
    const { executeSerializedSessionTurn } = await import("../src/engine/turn-dispatcher.js");
    const binding = makeBinding();
    const subs = new Set<(evt: { event: string; data: string }) => void>();
    const sentBodies: string[] = [];
    const emit = (event: string, data: unknown) => {
      const payload = JSON.stringify(data);
      for (const fn of subs) fn({ event, data: payload });
    };

    const fullEssay =
      "看完了！这是一个超过 280 字的完整长篇分析结论，用来验证当模型输出完整最终回答后，若迟到心跳触发模型再调一次 world_read_history 自查并把同样正文再输出一遍，系统不会先把长篇回答当开场白冲出一次、又在 idle 时重复投递第二次。" +
      "补充细节：".repeat(30) +
      "结论完毕。";

    const deliveryRecord = {
      id: "del_dup_1",
      bindingName: binding.name,
      scopeKey: binding.scopeKey,
      platform: binding.platform,
      botId: binding.botId,
      chatLabel: binding.chatLabel,
      sessionId: binding.sessionId,
      eventId: "e_dup_1",
      accountFingerprint: "fp_1",
      state: "waiting" as const,
      stateLabel: "等待中",
      reason: "init",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const port = {
      worldState: { findBinding: () => binding },
      messagingHistory: { getPolicy: () => ({ retain: false }) },
      transportSupervisor: {
        getTransport: () => ({ platform: "qq", botId: "bot1" }),
        sendTyping: async () => {},
        callAction: async () => ({ ok: true }),
      },
      runner: {
        statusOf: () => "idle",
        keepLoaded: () => {},
        startTask: async (sid: string) => ({ sessionId: sid, queued: false }),
      },
      channels: {
        get: () => ({
          subscribe: (fn: (evt: { event: string; data: string }) => void) => {
            subs.add(fn);
            return () => subs.delete(fn);
          },
        }),
      },
      outbox: [],
      deliveries: [deliveryRecord],
      activeWatchers: new Set(),
      activeTurnsBySession: new Map(),
      activeTriggerBySession: new Map(),
      activeInboundSessions: new Map(),
      lastObservedUsageBySession: new Map(),
      now: () => Date.now(),
      log: () => {},
      bumpOutbound: () => {},
      isTrustedController: () => true,
      getAccountTurnProgressMode: () => "off" as const,
      computeAccountFingerprint: () => "fp_1",
      transitionDelivery: () => {},
      recordActivity: () => ({}),
      deliverOutbound: async (args: { text: string }) => {
        sentBodies.push(args.text);
        return {
          id: `rcpt_${sentBodies.length}`,
          scopeKey: binding.scopeKey,
          platform: "qq",
          botId: "bot1",
          chatId: "g1",
          sessionId: binding.sessionId,
          text: args.text,
          markdown: false,
          deliveredAt: new Date().toISOString(),
          transportDelivered: true,
        };
      },
      evaluateOutboundFilters: async () => ({ action: "send" as const }),
    };

    const frame = {
      platform: "qq" as const,
      botId: "bot1",
      chatKind: "group" as const,
      chatId: "g1",
      chatLabel: "测试群",
      eventId: "e_dup_1",
      replyToMessageId: "e_dup_1",
      senderId: "owner_1",
      mentioned: true,
      text: "来看看",
      attachments: [],
      historyAttachments: [],
      timestampMs: Date.now(),
      rawFrame: {},
    };

    const turnPromise = executeSerializedSessionTurn(
      port as never,
      binding,
      frame,
      [],
      deliveryRecord as never,
      { platform: "qq", botId: "bot1", frame: {} },
    );
    await new Promise((r) => setTimeout(r, 10));
    emit("server_event", { type: "task_state", state: "running" });
    emit("message", { type: "model_msg", payload: { type: "text", role: "assistant", text: fullEssay } });
    emit("message", { type: "model_msg", payload: { type: "tool_call", name: "world_read_history" } });
    await new Promise((r) => setTimeout(r, 20));
    // Must NOT have flushed the long essay prematurely before idle!
    expect(sentBodies).toHaveLength(0);
    emit("message", { type: "model_msg", payload: { type: "text", role: "assistant", text: `${fullEssay}\n` } });
    emit("server_event", { type: "task_state", state: "idle" });
    await turnPromise;

    expect(sentBodies).toHaveLength(1);
    expect(sentBodies[0]).toContain("看完了！");
  });

  it("still flushes short opening milestones (<= 280 chars) before real work tools while deduping identical idle text", async () => {
    const { executeSerializedSessionTurn } = await import("../src/engine/turn-dispatcher.js");
    const binding = makeBinding();
    const subs = new Set<(evt: { event: string; data: string }) => void>();
    const sentBodies: string[] = [];
    const emit = (event: string, data: unknown) => {
      const payload = JSON.stringify(data);
      for (const fn of subs) fn({ event, data: payload });
    };

    const deliveryRecord = {
      id: "del_dup_2",
      bindingName: binding.name,
      scopeKey: binding.scopeKey,
      platform: binding.platform,
      botId: binding.botId,
      chatLabel: binding.chatLabel,
      sessionId: binding.sessionId,
      eventId: "e_dup_2",
      accountFingerprint: "fp_1",
      state: "waiting" as const,
      stateLabel: "等待中",
      reason: "init",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const port = {
      worldState: { findBinding: () => binding },
      messagingHistory: { getPolicy: () => ({ retain: false }) },
      transportSupervisor: {
        getTransport: () => ({ platform: "qq", botId: "bot1" }),
        sendTyping: async () => {},
        callAction: async () => ({ ok: true }),
      },
      runner: {
        statusOf: () => "idle",
        keepLoaded: () => {},
        startTask: async (sid: string) => ({ sessionId: sid, queued: false }),
      },
      channels: {
        get: () => ({
          subscribe: (fn: (evt: { event: string; data: string }) => void) => {
            subs.add(fn);
            return () => subs.delete(fn);
          },
        }),
      },
      outbox: [],
      deliveries: [deliveryRecord],
      activeWatchers: new Set(),
      activeTurnsBySession: new Map(),
      activeTriggerBySession: new Map(),
      activeInboundSessions: new Map(),
      lastObservedUsageBySession: new Map(),
      now: () => Date.now(),
      log: () => {},
      bumpOutbound: () => {},
      isTrustedController: () => true,
      getAccountTurnProgressMode: () => "off" as const,
      computeAccountFingerprint: () => "fp_1",
      transitionDelivery: () => {},
      recordActivity: () => ({}),
      deliverOutbound: async (args: { text: string }) => {
        sentBodies.push(args.text);
        return {
          id: `rcpt_${sentBodies.length}`,
          scopeKey: binding.scopeKey,
          platform: "qq",
          botId: "bot1",
          chatId: "g1",
          sessionId: binding.sessionId,
          text: args.text,
          markdown: false,
          deliveredAt: new Date().toISOString(),
          transportDelivered: true,
        };
      },
      evaluateOutboundFilters: async () => ({ action: "send" as const }),
    };

    const frame = {
      platform: "qq" as const,
      botId: "bot1",
      chatKind: "group" as const,
      chatId: "g1",
      chatLabel: "测试群",
      eventId: "e_dup_2",
      replyToMessageId: "e_dup_2",
      senderId: "owner_1",
      mentioned: true,
      text: "查仓库",
      attachments: [],
      historyAttachments: [],
      timestampMs: Date.now(),
      rawFrame: {},
    };

    const turnPromise = executeSerializedSessionTurn(
      port as never,
      binding,
      frame,
      [],
      deliveryRecord as never,
      { platform: "qq", botId: "bot1", frame: {} },
    );
    await new Promise((r) => setTimeout(r, 10));
    emit("server_event", { type: "task_state", state: "running" });
    emit("message", {
      type: "model_msg",
      payload: { type: "text", role: "assistant", text: "好的，我马上查下这个仓库的最新提交。" },
    });
    emit("message", { type: "model_msg", payload: { type: "tool_call", name: "exec_command" } });
    await new Promise((r) => setTimeout(r, 20));
    expect(sentBodies).toHaveLength(1);
    // Identical text repeated on idle -> deduped!
    emit("message", {
      type: "model_msg",
      payload: { type: "text", role: "assistant", text: "好的，我马上查下这个仓库的最新提交。  " },
    });
    emit("server_event", { type: "task_state", state: "idle" });
    await turnPromise;

    expect(sentBodies).toHaveLength(1);
    expect(sentBodies[0]).toBe("好的，我马上查下这个仓库的最新提交。");
  });
});
