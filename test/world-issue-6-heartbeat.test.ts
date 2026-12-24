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
      transportSupervisor: { getTransport: () => ({}) },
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
    expect(steered[0]).toContain("切勿重复发送");
    expect(steered[0]).toContain("如宿主支持");
  });
});
