/**
 * Regression tests for the sliding inactivity watcher watchdog:
 * - Never kills an active IM session watcher or drops `activeTriggerBySession` while
 *   the host runner is actively running or mid-compaction past the 10-minute mark;
 * - Delivers the post-compaction final reply cleanly;
 * - Still cleans up idle/stuck zombie sessions once runner is no longer running or
 *   when the absolute hard ceiling is reached.
 */
import { describe, expect, it } from "vitest";
import { executeSerializedSessionTurn } from "../src/engine/turn-dispatcher.js";
import type { WorldBindingRecord, WorldDeliveryRecord } from "../src/shared/vocabulary.js";

function makeBinding(): WorldBindingRecord {
  return {
    name: "qq-watchdog-group",
    scopeKey: "qq/bot_demo/group/G_WATCHDOG",
    sessionId: "sess_watchdog_1",
    botId: "bot_demo",
    platform: "qq",
    chatKind: "group",
    chatLabel: "Demo Group",
    enabled: true,
    observe: false,
    retainHistory: false,
    on: "mention",
    back: "send",
    emit: "final",
    split: false,
    markdown: false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

function createHarness(opts: {
  inactivityMs: number;
  hardMaxMs: number;
  getRunnerStatus: () => string;
}) {
  const binding = makeBinding();
  const subs = new Set<(evt: { event: string; data: string }) => void>();
  const deliveredBodies: string[] = [];
  const logs: string[] = [];
  let nowMs = 1_800_000_000_000;

  const deliveryRecord: WorldDeliveryRecord = {
    id: "del_wd_1",
    bindingName: binding.name,
    scopeKey: binding.scopeKey,
    platform: "qq",
    botId: "bot_demo",
    chatLabel: binding.chatLabel,
    sessionId: binding.sessionId,
    eventId: "qq_ev_wd",
    accountFingerprint: "fp_qq",
    state: "waiting",
    stateLabel: "等待中",
    reason: "init",
    createdAt: new Date(nowMs).toISOString(),
    updatedAt: new Date(nowMs).toISOString(),
  };

  const activeTriggerBySession = new Map<string, unknown>();
  const activeTurnsBySession = new Map<string, unknown>();

  const port = {
    worldState: { findBinding: () => binding },
    messagingHistory: { getPolicy: () => ({ retain: false }) },
    transportSupervisor: {
      getTransport: () => ({ platform: "qq", botId: "bot_demo" }),
      sendTyping: async () => {},
      sendMessage: async () => ({ ok: true, remoteMessageId: "m1" }),
      callAction: async () => ({ ok: true }),
    },
    runner: {
      statusOf: () => opts.getRunnerStatus(),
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
    activeTurnsBySession,
    activeTriggerBySession,
    activeInboundSessions: new Map(),
    stopCallbackSessionAliases: new Map(),
    lastObservedUsageBySession: new Map(),
    watcherInactivityTtlMs: opts.inactivityMs,
    watcherHardMaxTtlMs: opts.hardMaxMs,
    now: () => nowMs,
    log: (line: string) => logs.push(line),
    bumpOutbound: () => {},
    isTrustedController: () => false, // Simulate untrusted_member to verify trust tracking never drops early!
    getAccountTurnProgressMode: () => "off" as const,
    computeAccountFingerprint: () => "fp_qq",
    transitionDelivery: () => {},
    recordActivity: () => ({}),
    deliverOutbound: async (args: { text: string }) => {
      deliveredBodies.push(args.text);
      return {
        id: `out_${deliveredBodies.length}`,
        scopeKey: binding.scopeKey,
        platform: "qq" as const,
        botId: "bot_demo",
        chatId: "G_WATCHDOG",
        sessionId: binding.sessionId,
        text: args.text,
        markdown: false,
        deliveredAt: new Date(nowMs).toISOString(),
        transportDelivered: true,
      };
    },
    evaluateOutboundFilters: async () => ({ action: "send" as const }),
  };

  const emit = (event: string, data: unknown) => {
    const payload = JSON.stringify(data);
    for (const fn of subs) fn({ event, data: payload });
  };

  const start = () =>
    executeSerializedSessionTurn(
      port as never,
      binding,
      {
        platform: "qq",
        botId: "bot_demo",
        chatKind: "group",
        chatId: "G_WATCHDOG",
        chatLabel: "Demo Group",
        eventId: "qq_ev_wd",
        senderId: "u_untrusted",
        mentioned: true,
        text: "深度审计",
        attachments: [],
        historyAttachments: [],
        timestampMs: nowMs,
        rawFrame: {},
      },
      [],
      deliveryRecord,
      { platform: "qq", botId: "bot_demo", frame: {} },
    );

  return {
    binding,
    emit,
    start,
    deliveredBodies,
    logs,
    activeTriggerBySession,
    advanceNow: (ms: number) => {
      nowMs += ms;
    },
  };
}

describe("Sliding watcher inactivity watchdog across long compaction turns", () => {
  it("stays alive past inactivity window while compacting/running, preserves activeTriggerBySession, and delivers final reply", async () => {
    let status = "running";
    const h = createHarness({
      inactivityMs: 60,
      hardMaxMs: 5_000,
      getRunnerStatus: () => status,
    });

    const done = h.start();
    await new Promise((r) => setTimeout(r, 15));
    h.emit("server_event", { type: "task_state", state: "running" });

    // Enter compaction and let 2x inactivityMs pass while runner is still active
    h.emit("message", { type: "event_msg", payload: { type: "compaction_begin" } });
    h.advanceNow(100);
    await new Promise((r) => setTimeout(r, 150));

    // Watcher MUST still be active AND trust tracking MUST NOT have been dropped!
    expect(h.activeTriggerBySession.has(h.binding.sessionId)).toBe(true);
    expect(h.logs.some((l) => l.includes("extending watcher watchdog"))).toBe(true);

    h.emit("message", { type: "event_msg", payload: { type: "compaction_end" } });
    h.emit("message", {
      type: "model_msg",
      payload: { type: "text", role: "assistant", text: "压缩完成后整理好的完整审计报告！" },
    });
    status = "idle";
    h.emit("server_event", { type: "task_state", state: "idle" });

    const receipts = await done;
    expect(receipts).toHaveLength(1);
    expect(h.deliveredBodies).toEqual(["压缩完成后整理好的完整审计报告！"]);
  });

  it("still times out cleanly when runner is no longer running (zombie watcher)", async () => {
    const h = createHarness({
      inactivityMs: 40,
      hardMaxMs: 5_000,
      getRunnerStatus: () => "idle",
    });

    const done = h.start();
    await new Promise((r) => setTimeout(r, 100));
    const receipts = await done;
    expect(receipts).toHaveLength(0);
    expect(h.activeTriggerBySession.has(h.binding.sessionId)).toBe(false);
    expect(h.logs.some((l) => l.includes("watcher safety timeout"))).toBe(true);
  });

  it("enforces hardMaxTtlMs even under continuous streaming events and times out stuck inCompaction when runner is idle", async () => {
    // 1. Continuous streaming events cannot starve hardMaxTtlMs
    const hHard = createHarness({
      inactivityMs: 40,
      hardMaxMs: 90,
      getRunnerStatus: () => "running",
    });
    const doneHard = hHard.start();
    const spammer = setInterval(() => {
      hHard.advanceNow(10);
      hHard.emit("message", {
        type: "model_msg",
        payload: { type: "partial_text", role: "assistant", text: "." },
      });
    }, 8);
    await doneHard;
    clearInterval(spammer);
    expect(hHard.logs.some((l) => l.includes("hard ceiling reached"))).toBe(true);
    expect(hHard.activeTriggerBySession.has(hHard.binding.sessionId)).toBe(false);

    // 2. Stuck inCompaction with idle runner times out at inactivityMs (not held until hardMaxMs)
    const hStuck = createHarness({
      inactivityMs: 40,
      hardMaxMs: 5_000,
      getRunnerStatus: () => "idle",
    });
    const doneStuck = hStuck.start();
    await new Promise((r) => setTimeout(r, 10));
    hStuck.emit("message", { type: "event_msg", payload: { type: "compaction_begin" } });
    hStuck.advanceNow(80);
    await doneStuck;
    expect(hStuck.logs.some((l) => l.includes("watcher safety timeout"))).toBe(true);
    expect(hStuck.activeTriggerBySession.has(hStuck.binding.sessionId)).toBe(false);
  });
});
