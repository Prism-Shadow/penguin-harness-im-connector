/**
 * Codex-style tool progress projection (`extractToolProgressLabel`), streaming text
 * detection (`partial_text`/`text_delta` -> `hasDraftReply`), live_edit heartbeat
 * suppression, and zero-extra-turn preamble guidance.
 */
import { describe, expect, it } from "vitest";
import { getPlatformInterimReplyBudget } from "../src/capabilities/index.js";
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
    expect(steered[0]).toContain("最近步骤：查询仓库最近 Open PR 列表");
    expect(steered[0]).toContain("无需调 world_send_message");
    expect(steered[0]!.length).toBeLessThan(150);
    expect(IM_COLLAB_GUIDANCE).toContain("自然开场短句");
    expect(IM_COLLAB_GUIDANCE).toContain("自然进展短句");

    // 3. Passive window urgency steer defers when hasDraftReply is true (prevents wasted NO_REPLY tail turn!)
    const ttlSteered: string[] = [];
    const ttlPort = {
      now: () => fakeNow,
      transportSupervisor: { getTransport: () => ({}) },
      runner: {
        statusOf: () => "running",
        keepLoaded: () => {},
        startTask: async (sid: string, input: Array<{ payload?: { text?: string } }>) => {
          ttlSteered.push(String(input[0]?.payload?.text ?? ""));
          return { sessionId: sid, queued: false, steered: true };
        },
      },
    };
    const draftTurn = {
      ...qqTurn,
      hasDraftReply: true,
      lastUserVisibleSendAtMs: fakeNow,
    };
    const g3 = createTurnFeedbackGuard({
      port: ttlPort as never,
      binding: { ...binding, platform: "qq", back: "reply" },
      frame: { ...baseFrame, platform: "qq" },
      activeTurn: draftTurn,
      isSettled: () => false,
      timings: {
        initialSilentHeartbeatMs: 60_000,
        silentHeartbeatIntervalMs: 60_000,
        passiveWindowSafetyDelayMs: 40,
        forceEnable: true,
      },
    });
    g3.start();
    await new Promise((r) => setTimeout(r, 90));
    g3.stop();
    expect(ttlSteered).toHaveLength(0);
  });

  it("redacts secrets, tokens, non-HTTP URIs, env vars, and local user paths from progress labels", () => {
    expect(
      extractToolProgressLabel(
        { args: { description: "用 sk-proj-abc1234567890123456789012 调试" } },
        "exec_command",
      ),
    ).not.toContain("sk-proj-");

    expect(
      extractToolProgressLabel(
        { args: { description: "运行 GITHUB_TOKEN=ghp_1234567890abcdefghij 查询" } },
        "exec_command",
      ),
    ).not.toContain("ghp_");

    expect(
      extractToolProgressLabel(
        { args: { description: "连接 postgres://admin:secret@db.internal:5432/app" } },
        "exec_command",
      ),
    ).toBe("连接 [URL]");

    expect(
      extractToolProgressLabel(
        { args: { description: "读取 C:\\Users\\Alice\\.ssh\\id_rsa 排查" } },
        "read_file",
      ),
    ).toBe("读取 [PATH] 排查");

    // Pure URL / placeholder description falls back to friendly tool label instead of "[URL]"
    expect(
      extractToolProgressLabel(
        { args: { description: "https://example.com/secret" } },
        "exec_command",
      ),
    ).toBe("执行命令");
  });

  it("keeps liveEditProgressActive false when sendInitial fails, keeps repliedInTurn false on QQ interim preamble, resets hasDraftReply on split NO_REPLY, and disables GitHub interim spam", async () => {
    expect(getPlatformInterimReplyBudget("github")).toBe(0);

    // 1. sendInitial fails -> liveEditProgressActive MUST stay false
    const tgBinding = makeLiveEditBinding();
    const subs = new Set<(evt: { event: string; data: string }) => void>();
    const emit = (event: string, data: unknown) => {
      const payload = JSON.stringify(data);
      for (const fn of subs) fn({ event, data: payload });
    };
    const nowMs = 1_798_300_000_000;
    const deliveryRecord: WorldDeliveryRecord = {
      id: "del_fail_1",
      bindingName: tgBinding.name,
      scopeKey: tgBinding.scopeKey,
      platform: "telegram",
      botId: "tg_demo",
      chatLabel: tgBinding.chatLabel,
      sessionId: tgBinding.sessionId,
      eventId: "tg_ev_fail",
      accountFingerprint: "fp_tg",
      state: "waiting",
      stateLabel: "等待中",
      reason: "init",
      createdAt: new Date(nowMs).toISOString(),
      updatedAt: new Date(nowMs).toISOString(),
    };
    const activeTurns = new Map<string, { hasDraftReply?: boolean; liveEditProgressActive?: boolean; repliedInTurn?: boolean; latestToolProgressLabel?: string }>();
    const makePort = (binding: WorldBindingRecord, sendInitialOk: boolean) => ({
      worldState: { findBinding: () => binding },
      messagingHistory: { getPolicy: () => ({ retain: false }) },
      transportSupervisor: {
        getTransport: () => ({ platform: binding.platform, botId: binding.botId }),
        sendTyping: async () => {},
        sendMessage: async () => (sendInitialOk ? { ok: true, remoteMessageId: "m1" } : { ok: false }),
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
      activeTurnsBySession: activeTurns,
      activeTriggerBySession: new Map(),
      activeInboundSessions: new Map(),
      stopCallbackSessionAliases: new Map(),
      lastObservedUsageBySession: new Map(),
      now: () => nowMs,
      log: () => {},
      bumpOutbound: () => {},
      isTrustedController: () => true,
      getAccountTurnProgressMode: () => (binding.platform === "telegram" ? ("live_edit" as const) : ("reaction" as const)),
      computeAccountFingerprint: () => "fp_tg",
      transitionDelivery: () => {},
      recordActivity: () => ({}),
      deliverOutbound: async () => ({
        id: "out_1",
        scopeKey: binding.scopeKey,
        platform: binding.platform,
        botId: binding.botId,
        chatId: "c1",
        sessionId: binding.sessionId,
        text: "ok",
        markdown: false,
        deliveredAt: new Date(nowMs).toISOString(),
        transportDelivered: true,
      }),
      evaluateOutboundFilters: async () => ({ action: "send" as const }),
    });

    const p1 = executeSerializedSessionTurn(
      makePort(tgBinding, false) as never,
      tgBinding,
      {
        platform: "telegram",
        botId: "tg_demo",
        chatKind: "group",
        chatId: "-1001",
        chatLabel: "Dev Group",
        eventId: "tg_ev_fail",
        senderId: "u1",
        mentioned: true,
        text: "test",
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
    const t1 = activeTurns.get(tgBinding.sessionId);
    expect(t1?.liveEditProgressActive).toBe(false);

    // Arg-less tool_start for same tool must NOT clobber richer description from model_msg(tool_call)
    emit("message", {
      type: "model_msg",
      payload: { type: "tool_call", name: "exec_command", arguments: JSON.stringify({ description: "跑全量单测" }) },
    });
    emit("server_event", { type: "tool_start", tool: "exec_command" });
    expect(t1?.latestToolProgressLabel).toBe("跑全量单测");

    // Token-split NO_REPLY ("NO" partial_text -> "NO_REPLY" final text) resets hasDraftReply to false
    emit("message", { type: "model_msg", payload: { type: "partial_text", role: "assistant", text: "NO" } });
    expect(t1?.hasDraftReply).toBe(true);
    emit("message", { type: "model_msg", payload: { type: "text", role: "assistant", text: "NO_REPLY" } });
    expect(t1?.hasDraftReply).toBe(false);
    emit("server_event", { type: "task_state", state: "idle" });
    await p1;

    // 2. QQ interim opening preamble must NOT set repliedInTurn=true (preserves heartbeat & 5m TTL steer)
    const qqBinding: WorldBindingRecord = {
      ...tgBinding,
      name: "qq-interim",
      scopeKey: "qq/bot_qq/group/g1",
      sessionId: "sess_qq_interim",
      botId: "bot_qq",
      platform: "qq",
    };
    const p2 = executeSerializedSessionTurn(
      makePort(qqBinding, true) as never,
      qqBinding,
      {
        platform: "qq",
        botId: "bot_qq",
        chatKind: "group",
        chatId: "g1",
        chatLabel: "QQ Group",
        eventId: "qq_ev_1",
        senderId: "u1",
        mentioned: true,
        text: "查一下仓库",
        attachments: [],
        historyAttachments: [],
        timestampMs: nowMs,
        rawFrame: {},
      },
      [],
      { ...deliveryRecord, scopeKey: qqBinding.scopeKey, platform: "qq", botId: "bot_qq", sessionId: qqBinding.sessionId },
      { platform: "qq", botId: "bot_qq", frame: {} },
    );
    await new Promise((r) => setTimeout(r, 15));
    emit("server_event", { type: "task_state", state: "running" });
    emit("message", { type: "model_msg", payload: { type: "text", role: "assistant", text: "好的，我先帮你查下仓库。" } });
    emit("message", { type: "model_msg", payload: { type: "tool_call", name: "exec_command", arguments: JSON.stringify({ description: "查仓库" }) } });
    await new Promise((r) => setTimeout(r, 15));
    const t2 = activeTurns.get(qqBinding.sessionId);
    expect(t2?.repliedInTurn).not.toBe(true);
    emit("server_event", { type: "task_state", state: "idle" });
    await p2;
  });
});
