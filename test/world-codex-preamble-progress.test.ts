/**
 * Codex-style tool progress projection (`extractToolProgressLabel`), streaming text
 * detection (`partial_text`/`text_delta` -> `hasDraftReply`), live_edit heartbeat
 * suppression, and zero-extra-turn preamble guidance.
 */
import { describe, expect, it } from "vitest";
import { createTurnFeedbackGuard } from "../src/engine/turn-ack.js";
import { IM_COLLAB_GUIDANCE } from "../src/engine/extension-runner.js";
import { extractToolProgressLabel } from "../src/engine/turn-progress.js";
import { executeSerializedSessionTurn } from "../src/engine/turn-dispatcher.js";
import type { WorldBindingRecord, WorldDeliveryRecord } from "../src/shared/vocabulary.js";

function makeLiveEditBinding(): WorldBindingRecord {
  return {
    name: "tg-live-progress",
    scopeKey: "telegram/tg_demo/group/-1001",
    sessionId: "sess_tg_prog",
    botId: "tg_demo",
    platform: "telegram",
    chatKind: "group",
    chatLabel: "Dev Group",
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

describe("Codex-style tool description projection & streaming draft awareness", () => {
  it("extracts human-readable description from tool_call args (JSON string or object) and maps friendly fallbacks", () => {
    expect(
      extractToolProgressLabel(
        { arguments: JSON.stringify({ description: "查询 SXP-Simon/Panache 最近 PR 状态", cmd: "gh ..." }) },
        "exec_command",
      ),
    ).toBe("查询 SXP-Simon/Panache 最近 PR 状态");

    expect(
      extractToolProgressLabel(
        { args: { description: "抓取 https://example.com/secret?token=abc 页面" } },
        "exec_command",
      ),
    ).toBe("抓取 [URL] 页面");

    expect(
      extractToolProgressLabel(
        { args: { action: "github.pr.list" } },
        "world_call_action",
      ),
    ).toBe("调用 github.pr.list");

    expect(extractToolProgressLabel({}, "world_read_history")).toBe("读取群聊记录");
  });

  it("projects exec_command.description onto live_edit card and sets hasDraftReply on partial_text streaming", async () => {
    const binding = makeLiveEditBinding();
    const subs = new Set<(evt: { event: string; data: string }) => void>();
    const editedTexts: string[] = [];
    const emit = (event: string, data: unknown) => {
      const payload = JSON.stringify(data);
      for (const fn of subs) fn({ event, data: payload });
    };

    let nowMs = 1_798_300_000_000;
    const deliveryRecord: WorldDeliveryRecord = {
      id: "del_tg_1",
      bindingName: binding.name,
      scopeKey: binding.scopeKey,
      platform: "telegram",
      botId: "tg_demo",
      chatLabel: binding.chatLabel,
      sessionId: binding.sessionId,
      eventId: "tg_ev_1",
      accountFingerprint: "fp_tg",
      state: "waiting",
      stateLabel: "等待中",
      reason: "init",
      createdAt: new Date(nowMs).toISOString(),
      updatedAt: new Date(nowMs).toISOString(),
    };
    const activeTurnsBySession = new Map<string, { hasDraftReply?: boolean; latestToolProgressLabel?: string; liveEditProgressActive?: boolean }>();

    const port = {
      worldState: { findBinding: () => binding },
      messagingHistory: { getPolicy: () => ({ retain: false }) },
      transportSupervisor: {
        getTransport: () => ({ platform: "telegram", botId: "tg_demo" }),
        sendTyping: async () => {},
        sendMessage: async () => ({ ok: true, remoteMessageId: "tg_msg_99" }),
        callAction: async (_p: string, _b: string, req: { action: string; args?: Record<string, unknown> }) => {
          if (req.action === "telegram.message.edit" && typeof req.args?.text === "string") {
            editedTexts.push(req.args.text);
          }
          return { ok: true };
        },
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
      activeTurnsBySession,
      activeTriggerBySession: new Map(),
      activeInboundSessions: new Map(),
      stopCallbackSessionAliases: new Map(),
      lastObservedUsageBySession: new Map(),
      now: () => nowMs,
      log: () => {},
      bumpOutbound: () => {},
      isTrustedController: () => true,
      getAccountTurnProgressMode: () => "live_edit" as const,
      computeAccountFingerprint: () => "fp_tg",
      transitionDelivery: () => {},
      recordActivity: () => ({}),
      deliverOutbound: async () => ({
        id: "out_1",
        scopeKey: binding.scopeKey,
        platform: "telegram",
        botId: "tg_demo",
        chatId: "-1001",
        sessionId: binding.sessionId,
        text: "done",
        markdown: false,
        deliveredAt: new Date(nowMs).toISOString(),
        transportDelivered: true,
      }),
      evaluateOutboundFilters: async () => ({ action: "send" as const }),
    };

    const turnPromise = executeSerializedSessionTurn(
      port as never,
      binding,
      {
        platform: "telegram",
        botId: "tg_demo",
        chatKind: "group",
        chatId: "-1001",
        chatLabel: "Dev Group",
        eventId: "tg_ev_1",
        replyToMessageId: "tg_ev_1",
        senderId: "owner_1",
        mentioned: true,
        text: "看看仓库 PR",
        attachments: [],
        historyAttachments: [],
        timestampMs: nowMs,
        rawFrame: {},
      },
      [],
      deliveryRecord,
      { platform: "telegram", botId: "tg_demo", frame: {} },
    );

    await new Promise((r) => setTimeout(r, 15));
    emit("server_event", { type: "task_state", state: "running" });
    nowMs += 4_000;
    emit("message", {
      type: "model_msg",
      payload: {
        type: "tool_call",
        name: "exec_command",
        arguments: JSON.stringify({ description: "查询仓库最近 Open PR 列表", cmd: "echo ok" }),
      },
    });
    await new Promise((r) => setTimeout(r, 20));

    const active = activeTurnsBySession.get(binding.sessionId);
    expect(active?.liveEditProgressActive).toBe(true);
    expect(active?.latestToolProgressLabel).toBe("查询仓库最近 Open PR 列表");
    expect(editedTexts.some((t) => t.includes("查询仓库最近 Open PR 列表"))).toBe(true);

    // Streaming partial_text immediately sets hasDraftReply so late heartbeats cannot fire mid-generation
    emit("message", {
      type: "model_msg",
      payload: { type: "partial_text", role: "assistant", text: "整理好了，以下是最新进展" },
    });
    expect(active?.hasDraftReply).toBe(true);

    emit("message", {
      type: "model_msg",
      payload: { type: "text", role: "assistant", text: "整理好了，以下是最新进展：共 3 个 PR。" },
    });
    emit("server_event", { type: "task_state", state: "idle" });
    await turnPromise;
    expect(editedTexts.at(-1)).toContain("共 3 个 PR");
  });

  it("suppresses silent heartbeat steers when liveEditProgressActive is true and embeds latestToolProgressLabel on non-live_edit platforms", async () => {
    const binding = makeLiveEditBinding();
    let fakeNow = Date.now();
    const steered: string[] = [];
    const makePort = () => ({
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
    });
    const baseFrame = {
      platform: "telegram" as const,
      botId: "tg_demo",
      chatKind: "group" as const,
      chatId: "-1001",
      chatLabel: "Dev Group",
      eventId: "tg_e1",
      senderId: "u1",
      mentioned: true,
      text: "查一下",
      attachments: [],
      historyAttachments: [],
      timestampMs: fakeNow,
      rawFrame: {},
    };

    // 1. liveEditProgressActive === true -> zero heartbeat steers!
    const liveTurn = {
      scopeKey: binding.scopeKey,
      sessionId: binding.sessionId,
      eventId: "tg_e1",
      aborted: false,
      forceFinish: () => {},
      startedAtMs: fakeNow,
      lastUserVisibleSendAtMs: fakeNow,
      stepCount: 2,
      liveEditProgressActive: true,
      latestToolProgressLabel: "查询仓库最近 Open PR 列表",
    };
    const g1 = createTurnFeedbackGuard({
      port: makePort() as never,
      binding,
      frame: baseFrame,
      activeTurn: liveTurn,
      isSettled: () => false,
      timings: { initialSilentHeartbeatMs: 40, silentHeartbeatIntervalMs: 40, forceEnable: true },
    });
    g1.start();
    fakeNow += 120;
    await new Promise((r) => setTimeout(r, 90));
    g1.stop();
    expect(steered).toHaveLength(0);

    // 2. Non-live_edit platform -> includes latestToolProgressLabel in heartbeat reminder
    const qqTurn = { ...liveTurn, liveEditProgressActive: false };
    const g2 = createTurnFeedbackGuard({
      port: makePort() as never,
      binding: { ...binding, platform: "qq" },
      frame: { ...baseFrame, platform: "qq" },
      activeTurn: qqTurn,
      isSettled: () => false,
      timings: { initialSilentHeartbeatMs: 40, silentHeartbeatIntervalMs: 40, passiveWindowSafetyDelayMs: 60_000, forceEnable: true },
    });
    g2.start();
    fakeNow += 120;
    await new Promise((r) => setTimeout(r, 90));
    g2.stop();
    expect(steered).toHaveLength(1);
    expect(steered[0]).toContain("当前步骤：查询仓库最近 Open PR 列表");
    expect(IM_COLLAB_GUIDANCE).toContain("自然开场短句");
  });
});
