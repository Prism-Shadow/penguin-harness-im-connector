/**
 * Comprehensive E2E Verification Suite for C7a:
 * 5 Representative AstrBot-Market Local Extensions running inside ONE real
 * `WorldLiveController` + ONE persistent Node ESM ExtensionHost worker.
 *
 * Extensions verified verbatim from `examples/extensions/*.mjs`:
 * 1. `point-checkin.mjs`    — /签到, /积分, /排行, /help integration, 0-Token KV persistence
 * 2. `weather-query.mjs`    — /天气 <城市> via local mock HTTP server + restricted-mode block
 * 3. `group-guard.mjs`      — Feishu member_join welcome, spam/keyword 0-Token guard, /群管重置 waitNextMessage
 * 4. `scheduled-digest.mjs` — Workflow × Agent hybrid (0-Token idle drop -> handoff with watermark advance)
 * 5. `reply-polish.mjs`     — Outbound redaction, [INTERNAL_DRAFT] drop, onAfterSend audit, fail-closed + 3-strike auto-rollback
 */
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AmspRecord } from "@prismshadow/penguin-core";
import { MessagingHistoryRepo, openWorldDb, WorldStateRepo, type WorldDbHandle } from "../src/storage/index.js";
import {
  WorldLiveController,
  type WorldChannelEvent,
  type WorldChannelsPort,
  type WorldTaskRunnerPort,
} from "../src/engine/index.js";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_EXT_DIR = path.resolve(THIS_DIR, "../examples/extensions");

function loadExampleExtensionSource(fileName: string): string {
  const fullPath = path.join(EXAMPLES_EXT_DIR, fileName);
  return fs.readFileSync(fullPath, "utf8");
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 2_000,
  intervalMs = 20,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  if (!predicate()) {
    throw new Error(`Condition not satisfied within ${timeoutMs}ms`);
  }
}

describe("World Extensions E2E Suite — 5 AstrBot-Market Local Extensions (C7a)", () => {
  let tempDataRoot = "";
  let dbHandle: WorldDbHandle;
  let worldState: WorldStateRepo;
  let history: MessagingHistoryRepo;
  let controller: WorldLiveController;

  let agentCalls = 0;
  const dispatchedInputs: Array<{ sessionId: string; texts: string[] }> = [];
  const listeners = new Map<string, Set<(evt: WorldChannelEvent) => void>>();

  let weatherServer: http.Server | null = null;
  let weatherBaseUrl = "";
  let weatherRequestCount = 0;

  let initialWorkerPid: number | null = null;

  const emitEvent = (sessionId: string, evt: WorldChannelEvent) => {
    for (const fn of [...(listeners.get(sessionId) ?? [])]) {
      fn(evt);
    }
  };

  const emitAssistantReply = (sessionId: string, text: string) => {
    emitEvent(sessionId, {
      event: "server_event",
      data: JSON.stringify({ type: "task_state", state: "running" }),
    });
    emitEvent(sessionId, {
      event: "message",
      data: JSON.stringify({ type: "model_msg", payload: { type: "text", role: "assistant", text } }),
    });
    emitEvent(sessionId, {
      event: "server_event",
      data: JSON.stringify({ type: "task_state", state: "idle" }),
    });
  };

  beforeAll(async () => {
    tempDataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "world-ext-e2e-"));
    dbHandle = openWorldDb({ dbPath: ":memory:", skipMigration: true });
    worldState = new WorldStateRepo(dbHandle.db);
    history = new MessagingHistoryRepo(dbHandle.db);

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

    const runner: WorldTaskRunnerPort = {
      statusOf: () => "idle",
      keepLoaded: () => {},
      async startTask(sessionId: string, input: AmspRecord[]) {
        agentCalls += 1;
        const texts = input
          .map((r) => ((r.payload as { text?: string } | undefined)?.text ?? ""))
          .filter(Boolean);
        dispatchedInputs.push({ sessionId, texts });
        return { sessionId, queued: false };
      },
    };

    // Start deterministic local mock wttr.in HTTP server (zero external network flakiness)
    weatherServer = http.createServer((req, res) => {
      weatherRequestCount += 1;
      const url = new URL(req.url || "/", "http://127.0.0.1");
      const city = decodeURIComponent(url.pathname.replace(/^\/+/, "") || "北京");
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          nearest_area: [{ areaName: [{ value: city }] }],
          current_condition: [
            {
              temp_C: "22",
              FeelsLikeC: "21",
              humidity: "45",
              windspeedKmph: "12",
              winddir16Point: "NE",
              lang_zh: [{ value: "晴朗少云" }],
              weatherDesc: [{ value: "Sunny" }],
            },
          ],
        }),
      );
    });
    await new Promise<void>((resolve) => {
      weatherServer!.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = weatherServer.address() as AddressInfo;
    weatherBaseUrl = `http://127.0.0.1:${addr.port}`;

    controller = new WorldLiveController({
      worldState,
      messagingHistory: history,
      runner,
      channels,
      dataRoot: tempDataRoot,
    });
    await controller.start();

    // Load ALL 5 real example extensions into ONE WorldLiveController via saveExtensionSource
    const mgr = controller.getExtensionManager();
    const extFiles = [
      { name: "point-checkin", file: "point-checkin.mjs" },
      { name: "weather-query", file: "weather-query.mjs" },
      { name: "group-guard", file: "group-guard.mjs" },
      { name: "scheduled-digest", file: "scheduled-digest.mjs" },
      { name: "reply-polish", file: "reply-polish.mjs" },
    ];

    for (const item of extFiles) {
      const saved = await mgr.saveExtensionSource({
        name: item.name,
        sourceCode: loadExampleExtensionSource(item.file),
        scopeKey: "*",
        enabled: true,
      });
      expect(saved.extension.status).toBe("active");
      expect(saved.revision.revision).toBe(1);
    }

    initialWorkerPid = mgr.getWorkerPid();
    expect(initialWorkerPid).toBeGreaterThan(0);
    expect(mgr.listExtensions()).toHaveLength(5);
  });

  afterAll(async () => {
    await controller.stopAsync();
    if (weatherServer) {
      await new Promise<void>((resolve) => weatherServer!.close(() => resolve()));
      weatherServer = null;
    }
    try {
      dbHandle.close();
    } catch {
      // ignore
    }
    try {
      fs.rmSync(tempDataRoot, { recursive: true, force: true });
    } catch {
      // ignore transient Windows file lock
    }
  });

  it("1. point-checkin.mjs: zero-Token /签到, /积分, /排行 on mention-only group + /help listing", async () => {
    const scopeKey = "telegram/bot-e2e/group/-100101";
    worldState.upsertBinding({
      name: "tg-checkin-mention-only",
      scopeKey,
      sessionId: "sess-checkin-1",
      botId: "bot-e2e",
      platform: "telegram",
      chatKind: "group",
      chatLabel: "签到积分群",
      on: "mention",
      back: "reply",
      emit: "final",
      enabled: true,
    });

    const mgr = controller.getExtensionManager();
    const callsBefore = agentCalls;

    // Alice runs /签到 without @ on a mention-only group -> 0 LLM calls!
    const rAlice1 = await controller.ingestFrame({
      platform: "telegram",
      botId: "bot-e2e",
      scopeKey,
      frame: {
        message: {
          message_id: 1001,
          chat: { id: -100101, type: "supergroup", title: "签到积分群" },
          from: { id: 101, first_name: "Alice" },
          text: "/签到",
        },
      },
    });
    expect(rAlice1.outcome).toBe("observed");
    expect(rAlice1.reason).toBe("extension_reply");
    expect(rAlice1.receipts?.[0]?.text).toContain("Alice 签到成功");
    expect(rAlice1.receipts?.[0]?.text).toContain("连续签到 1 天");
    expect(agentCalls).toBe(callsBefore);

    // Verify persisted KV entry in SQLite
    const aliceKv = worldState.getExtensionKv("point-checkin", scopeKey, "user:101") as {
      points: number;
      streak: number;
      totalCheckins: number;
      label: string;
    };
    expect(aliceKv).toBeDefined();
    expect(aliceKv.points).toBeGreaterThanOrEqual(10);
    expect(aliceKv.points).toBeLessThanOrEqual(30);
    expect(aliceKv.streak).toBe(1);
    expect(aliceKv.totalCheckins).toBe(1);

    // Alice checks /积分 -> 0 LLM calls
    const rPoints = await controller.ingestFrame({
      platform: "telegram",
      botId: "bot-e2e",
      scopeKey,
      frame: {
        message: {
          message_id: 1002,
          chat: { id: -100101, type: "supergroup", title: "签到积分群" },
          from: { id: 101, first_name: "Alice" },
          text: "/积分",
        },
      },
    });
    expect(rPoints.outcome).toBe("observed");
    expect(rPoints.receipts?.[0]?.text).toContain("Alice 的积分档案");
    expect(rPoints.receipts?.[0]?.text).toContain(`当前积分：${aliceKv.points}`);
    expect(agentCalls).toBe(callsBefore);

    // Duplicate same-day check-in via alias /qd -> blocked with 0 LLM calls
    const rAliceDup = await controller.ingestFrame({
      platform: "telegram",
      botId: "bot-e2e",
      scopeKey,
      frame: {
        message: {
          message_id: 1003,
          chat: { id: -100101, type: "supergroup", title: "签到积分群" },
          from: { id: 101, first_name: "Alice" },
          text: "/qd",
        },
      },
    });
    expect(rAliceDup.outcome).toBe("observed");
    expect(rAliceDup.receipts?.[0]?.text).toContain("今天已经签到过啦");
    expect(agentCalls).toBe(callsBefore);

    // Second user Bob checks in via /checkin -> 0 LLM calls
    const rBob = await controller.ingestFrame({
      platform: "telegram",
      botId: "bot-e2e",
      scopeKey,
      frame: {
        message: {
          message_id: 1004,
          chat: { id: -100101, type: "supergroup", title: "签到积分群" },
          from: { id: 202, first_name: "Bob" },
          text: "/checkin",
        },
      },
    });
    expect(rBob.outcome).toBe("observed");
    expect(rBob.receipts?.[0]?.text).toContain("Bob 签到成功");
    expect(agentCalls).toBe(callsBefore);

    const bobKv = worldState.getExtensionKv("point-checkin", scopeKey, "user:202") as {
      points: number;
      streak: number;
      label: string;
    };
    expect(bobKv.points).toBeGreaterThanOrEqual(10);
    expect(bobKv.points).toBeLessThanOrEqual(30);

    // /排行 shows leaderboard sorted by points descending -> 0 LLM calls
    const rRank = await controller.ingestFrame({
      platform: "telegram",
      botId: "bot-e2e",
      scopeKey,
      frame: {
        message: {
          message_id: 1005,
          chat: { id: -100101, type: "supergroup", title: "签到积分群" },
          from: { id: 101, first_name: "Alice" },
          text: "/排行",
        },
      },
    });
    const rankText = rRank.receipts?.[0]?.text ?? "";
    expect(rankText).toContain("本群积分排行榜");
    const sorted = [
      { id: "101", label: "Alice", points: aliceKv.points },
      { id: "202", label: "Bob", points: bobKv.points },
    ].sort((a, b) => (b.points !== a.points ? b.points - a.points : a.id.localeCompare(b.id)));
    expect(rankText).toContain(`🥇 ${sorted[0]!.label} — ${sorted[0]!.points} 积分`);
    expect(rankText).toContain(`🥈 ${sorted[1]!.label} — ${sorted[1]!.points} 积分`);
    expect(rankText.indexOf(sorted[0]!.label)).toBeLessThan(rankText.indexOf(sorted[1]!.label));
    expect(agentCalls).toBe(callsBefore);

    // /help lists /签到, /积分, /排行 alongside built-ins -> 0 LLM calls
    const rHelp = await controller.ingestFrame({
      platform: "telegram",
      botId: "bot-e2e",
      scopeKey,
      frame: {
        message: {
          message_id: 1006,
          chat: { id: -100101, type: "supergroup", title: "签到积分群" },
          from: { id: 101, first_name: "Alice" },
          text: "/help",
        },
      },
    });
    const helpText = rHelp.receipts?.[0]?.text ?? "";
    expect(helpText).toContain("/stop");
    expect(helpText).toContain("/status");
    expect(helpText).toContain("/签到");
    expect(helpText).toContain("/积分");
    expect(helpText).toContain("/排行");
    expect(mgr.getWorkerPid()).toBe(initialWorkerPid);
    expect(agentCalls).toBe(callsBefore);
  });

  it("2. weather-query.mjs: zero-Token /天气 北京 against local mock server + restricted-mode network isolation", async () => {
    const scopeKey = "telegram/bot-e2e/group/-100102";
    const mgr = controller.getExtensionManager();
    const callsBefore = agentCalls;

    // Configure deterministic local mock base URL in SQLite KV
    worldState.setExtensionKv("weather-query", scopeKey, "api_base", weatherBaseUrl);

    // Missing city -> friendly usage hint, 0 LLM calls
    const rUsage = await controller.ingestFrame({
      platform: "telegram",
      botId: "bot-e2e",
      scopeKey,
      frame: {
        message: {
          message_id: 2001,
          chat: { id: -100102, type: "supergroup", title: "天气测试群" },
          from: { id: 301, first_name: "Chen" },
          text: "/天气",
        },
      },
    });
    expect(rUsage.outcome).toBe("observed");
    expect(rUsage.receipts?.[0]?.text).toContain("/天气 <城市>");
    expect(agentCalls).toBe(callsBefore);

    // Standard mode: /天气 北京 -> hits local mock server, returns formatted Chinese weather, 0 LLM calls
    const reqsBefore = weatherRequestCount;
    const rBeijing = await controller.ingestFrame({
      platform: "telegram",
      botId: "bot-e2e",
      scopeKey,
      frame: {
        message: {
          message_id: 2002,
          chat: { id: -100102, type: "supergroup", title: "天气测试群" },
          from: { id: 301, first_name: "Chen" },
          text: "/天气 北京",
        },
      },
    });
    expect(rBeijing.outcome).toBe("observed");
    expect(rBeijing.reason).toBe("extension_reply");
    const weatherText = rBeijing.receipts?.[0]?.text ?? "";
    expect(weatherText).toContain("北京 实时天气");
    expect(weatherText).toContain("晴朗少云");
    expect(weatherText).toContain("22°C");
    expect(weatherText).toContain("45%");
    expect(weatherText).toContain("12 km/h");
    expect(weatherRequestCount).toBe(reqsBefore + 1);
    expect(agentCalls).toBe(callsBefore);

    // Switch weather-query to restricted mode -> ctx.fetch blocked cleanly with Chinese notice!
    const restricted = mgr.setExtensionMode("weather-query", "restricted");
    expect(restricted.mode).toBe("restricted");

    const reqsBeforeRestricted = weatherRequestCount;
    const rBlocked = await controller.ingestFrame({
      platform: "telegram",
      botId: "bot-e2e",
      scopeKey,
      frame: {
        message: {
          message_id: 2003,
          chat: { id: -100102, type: "supergroup", title: "天气测试群" },
          from: { id: 301, first_name: "Chen" },
          text: "/天气 上海",
        },
      },
    });
    expect(rBlocked.outcome).toBe("observed");
    expect(rBlocked.reason).toBe("extension_reply");
    expect(rBlocked.receipts?.[0]?.text).toContain("受限模式");
    expect(rBlocked.receipts?.[0]?.text).toContain("EXTENSION_RESTRICTED_NETWORK");
    expect(weatherRequestCount).toBe(reqsBeforeRestricted);
    expect(agentCalls).toBe(callsBefore);

    // Restore standard mode
    mgr.setExtensionMode("weather-query", "standard");
  });

  it("3. group-guard.mjs: Feishu member_join welcome, 3x spam & keyword warning, and owner /群管重置 waitNextMessage confirmation", async () => {
    const scopeKey = "feishu/fs-guard/group/oc_guard_01";
    worldState.upsertAccount({
      name: "acc-feishu-guard",
      platform: "feishu",
      botId: "fs-guard",
      botLabel: "飞书群管",
      agentId: "agent-default",
      autoSession: false,
      defaultOn: "mention",
      defaultBack: "reply",
      retainHistory: false,
      enabled: true,
      config: {
        controllers: [{ senderId: "ou_owner_01", label: "群主大人", grantedAt: new Date().toISOString() }],
      },
    });
    worldState.upsertBinding({
      name: "fs-guard-group",
      scopeKey,
      sessionId: "sess-guard-1",
      botId: "fs-guard",
      platform: "feishu",
      chatKind: "group",
      chatLabel: "飞书群管测试群",
      on: "mention",
      back: "reply",
      emit: "final",
      enabled: true,
    });

    const mgr = controller.getExtensionManager();
    const callsBefore = agentCalls;

    // 3a. Raw Feishu `im.chat.member.user.added_v1` frame -> triggers member_join -> 0-Token welcome!
    // Note: `sender.sender_type: "system"` ensures `normalizeFeishuFrame` returns null and delegates
    // cleanly to `normalizeNonMessageFrame` -> `runNonMessageExtensionEvent`.
    const rJoin = await controller.ingestFrame({
      platform: "feishu",
      botId: "fs-guard",
      frame: {
        header: { event_id: "ev_fs_join_e2e_1", event_type: "im.chat.member.user.added_v1" },
        event: {
          sender: { sender_type: "system" },
          chat_id: "oc_guard_01",
          name: "飞书群管测试群",
          users: [{ name: "新同学小林", user_id: { open_id: "ou_new_lin" } }],
        },
      },
    });
    expect(rJoin.outcome).toBe("observed");
    expect(rJoin.reason).toBe("extension_event_reply");
    expect(rJoin.receipts?.[0]?.text).toContain("欢迎 新同学小林 加入本群");
    expect(agentCalls).toBe(callsBefore);

    const sendFeishuText = (msgId: string, openId: string, name: string, text: string) =>
      controller.ingestFrame({
        platform: "feishu",
        botId: "fs-guard",
        scopeKey,
        frame: {
          header: { event_id: `hdr_${msgId}`, event_type: "im.message.receive_v1" },
          event: {
            sender: { sender_type: "user", sender_id: { open_id: openId }, name },
            message: {
              message_id: msgId,
              chat_id: "oc_guard_01",
              chat_type: "group",
              message_type: "text",
              content: JSON.stringify({ text }),
            },
          },
        },
      });

    // 3b. Blocked keyword ("代刷广告") -> immediate 0-Token warning
    const rKeyword = await sendFeishuText("om_kw_1", "ou_spammer_1", "小广告", "低价代刷广告欢迎联系");
    expect(rKeyword.outcome).toBe("observed");
    expect(rKeyword.reason).toBe("extension_reply");
    expect(rKeyword.receipts?.[0]?.text).toContain("代刷广告");
    expect(agentCalls).toBe(callsBefore);

    // 3c. 3 repeated identical messages -> 1st & 2nd pass quietly, 3rd triggers 0-Token spam warning!
    const rSpam1 = await sendFeishuText("om_sp_1", "ou_spammer_1", "小刷屏", "复制粘贴刷屏消息");
    expect(rSpam1.reason).not.toBe("extension_reply");
    const rSpam2 = await sendFeishuText("om_sp_2", "ou_spammer_1", "小刷屏", "复制粘贴刷屏消息");
    expect(rSpam2.reason).not.toBe("extension_reply");
    const rSpam3 = await sendFeishuText("om_sp_3", "ou_spammer_1", "小刷屏", "复制粘贴刷屏消息");
    expect(rSpam3.outcome).toBe("observed");
    expect(rSpam3.reason).toBe("extension_reply");
    expect(rSpam3.receipts?.[0]?.text).toContain("刷屏警告");
    expect(rSpam3.receipts?.[0]?.text).toContain("3 次");
    expect(agentCalls).toBe(callsBefore);

    // Confirm spam KV exists before reset
    expect(mgr.listExtensionKv("group-guard", { scopeKey, prefix: "spam:" }).length).toBe(1);

    // 3d. Non-owner is denied `/群管重置` (permission: "trusted_owner")
    const rDenied = await sendFeishuText("om_rst_deny", "ou_spammer_1", "普通群友", "/群管重置");
    expect(rDenied.outcome).toBe("denied");
    expect(rDenied.receipts?.[0]?.text).toContain("权限不足");
    expect(agentCalls).toBe(callsBefore);

    // 3e. Trusted owner runs `/群管重置` + confirms "确认" via ctx.waitNextMessage -> clears spam KV with 0 LLM calls!
    const resetTurnPromise = sendFeishuText("om_rst_1", "ou_owner_01", "群主大人", "/群管重置");

    await waitForCondition(() =>
      controller.getOutbox({ scopeKey }).some((o) => o.text.includes("确认") && o.text.includes("防刷屏")),
    );

    // Another member chatting does NOT steal owner's confirmation waiter
    const rBystander = await sendFeishuText("om_other_1", "ou_bystander", "路人甲", "我随便插句话");
    expect(rBystander.reason).not.toBe("extension_waiter_consumed");

    // Owner confirms with "确认"
    const rConfirm = await sendFeishuText("om_rst_2", "ou_owner_01", "群主大人", "确认");
    expect(rConfirm.outcome).toBe("observed");
    expect(rConfirm.reason).toBe("extension_waiter_consumed");

    const rResetDone = await resetTurnPromise;
    expect(rResetDone.outcome).toBe("observed");
    expect(rResetDone.reason).toBe("extension_reply");
    expect(rResetDone.receipts?.[0]?.text).toContain("✅ 已清空本群防刷屏记录");
    expect(mgr.listExtensionKv("group-guard", { scopeKey, prefix: "spam:" })).toHaveLength(0);
    expect(agentCalls).toBe(callsBefore);
  });

  it("4. scheduled-digest.mjs: 0-Token idle drop -> handoff with new messages & watermark advance -> 0-Token re-trigger", async () => {
    const scopeKey = "telegram/bot-e2e/group/-100104";
    worldState.upsertBinding({
      name: "tg-digest-group",
      scopeKey,
      sessionId: "sess-digest-e2e",
      botId: "bot-e2e",
      platform: "telegram",
      chatKind: "group",
      chatLabel: "项目同步群",
      on: "mention",
      back: "reply",
      emit: "final",
      retainHistory: true,
      enabled: true,
    });
    history.setPolicy(scopeKey, { retain: true });

    const mgr = controller.getExtensionManager();
    const callsBefore = agentCalls;

    // 4a. No history yet -> daily-digest schedule drops with 0 Token!
    const idleSchedule = await mgr.triggerScheduleNow("scheduled-digest", "daily-digest", scopeKey);
    expect(idleSchedule.decision).toEqual({
      action: "drop",
      reason: "no_new_messages_zero_token",
    });
    expect(agentCalls).toBe(callsBefore);

    // Manual /摘要检查 when idle -> 0-Token reply, 0 LLM calls!
    const idleCmd = await controller.ingestFrame({
      platform: "telegram",
      botId: "bot-e2e",
      scopeKey,
      frame: {
        message: {
          message_id: 4001,
          chat: { id: -100104, type: "supergroup", title: "项目同步群" },
          from: { id: 401, first_name: "PM" },
          text: "/摘要检查",
        },
      },
    });
    expect(idleCmd.outcome).toBe("observed");
    expect(idleCmd.reason).toBe("extension_reply");
    expect(idleCmd.receipts?.[0]?.text).toContain("自上次检查以来暂无新消息，无需唤醒 AI 总结。");
    expect(agentCalls).toBe(callsBefore);

    // 4b. Inject 2 new history messages -> daily-digest returns handoff prompt & advances KV cursor!
    const tNow = Date.now();
    history.append({
      scopeKey,
      eventId: "hist-evt-1",
      platform: "telegram",
      senderId: "u_dev1",
      senderLabel: "前端小张",
      direction: "inbound",
      body: "登录页 OAuth 回调修复已合入 main 分支",
      createdAtMs: tNow + 10,
    });
    history.append({
      scopeKey,
      eventId: "hist-evt-2",
      platform: "telegram",
      senderId: "u_dev2",
      senderLabel: "后端小李",
      direction: "inbound",
      body: "今晚 20:00 预发布环境升级数据库索引，预计影响 2 分钟",
      createdAtMs: tNow + 20,
    });

    const activeSchedule = await mgr.triggerScheduleNow("scheduled-digest", "daily-digest", scopeKey);
    expect(activeSchedule.decision.action).toBe("handoff");
    if (activeSchedule.decision.action === "handoff") {
      expect(activeSchedule.decision.prompt).toContain("登录页 OAuth 回调修复已合入 main 分支");
      expect(activeSchedule.decision.prompt).toContain("今晚 20:00 预发布环境升级数据库索引");
      expect(activeSchedule.decision.prompt).toContain("3 点摘要");
    }
    expect(worldState.getExtensionKv("scheduled-digest", scopeKey, "last_event_id")).toBe("hist-evt-2");

    // 4c. Trigger daily-digest again with no newer messages -> 0-Token drop!
    const secondSchedule = await mgr.triggerScheduleNow("scheduled-digest", "daily-digest", scopeKey);
    expect(secondSchedule.decision).toEqual({
      action: "drop",
      reason: "no_new_messages_zero_token",
    });
    expect(agentCalls).toBe(callsBefore);

    // 4d. Inject 3rd message & run /digest command -> Workflow × Agent handoff dispatches to bound Session!
    history.append({
      scopeKey,
      eventId: "hist-evt-3",
      platform: "telegram",
      senderId: "u_qa",
      senderLabel: "测试小王",
      direction: "inbound",
      body: "冒烟回归全部通过，准许发版",
      createdAtMs: tNow + 30,
    });
    const manualHandoff = await controller.ingestFrame({
      platform: "telegram",
      botId: "bot-e2e",
      scopeKey,
      frame: {
        message: {
          message_id: 4002,
          chat: { id: -100104, type: "supergroup", title: "项目同步群" },
          from: { id: 401, first_name: "PM" },
          text: "/digest",
        },
      },
    });
    expect(manualHandoff.outcome).toBe("dispatched");
    expect(manualHandoff.sessionId).toBe("sess-digest-e2e");
    expect(agentCalls).toBe(callsBefore + 1);
    const lastPrompt = dispatchedInputs.at(-1)?.texts.join("\n") ?? "";
    expect(lastPrompt).toContain("冒烟回归全部通过，准许发版");
    expect(lastPrompt).not.toContain("登录页 OAuth 回调修复");
    expect(worldState.getExtensionKv("scheduled-digest", scopeKey, "last_event_id")).toBe("hist-evt-3");
  });

  it("5. reply-polish.mjs: redaction, [INTERNAL_DRAFT] drop, onAfterSend audit, fail-closed v2 + 3-strike auto-rollback to v1", async () => {
    const scopeKey = "telegram/bot-e2e/group/-100105";
    const sessionId = "sess-polish-e2e";
    worldState.upsertBinding({
      name: "tg-polish-group",
      scopeKey,
      sessionId,
      botId: "bot-e2e",
      platform: "telegram",
      chatKind: "group",
      chatLabel: "出站审计群",
      on: "all",
      back: "reply",
      emit: "final",
      enabled: true,
    });

    const mgr = controller.getExtensionManager();

    // Configure optional signature footer in KV
    worldState.setExtensionKv("reply-polish", scopeKey, "footer", "— Penguin Guard");

    const runAgentTurn = async (msgId: number, inboundText: string, assistantText: string) => {
      const beforeCount = dispatchedInputs.length;
      const ingestPromise = controller.ingestFrame({
        platform: "telegram",
        botId: "bot-e2e",
        scopeKey,
        waitForReplyMs: 5_000,
        frame: {
          message: {
            message_id: msgId,
            chat: { id: -100105, type: "supergroup", title: "出站审计群" },
            from: { id: 501, first_name: "Ops" },
            text: inboundText,
          },
        },
      });
      await waitForCondition(() => dispatchedInputs.length > beforeCount, 3_000);
      emitAssistantReply(sessionId, assistantText);
      return await ingestPromise;
    };

    // 5a. Normal agent reply containing phone & API key -> redacted + footer appended + stats incremented
    const rRedacted = await runAgentTurn(
      5001,
      "请核对联系人与密钥状态",
      "请联系 13912345678，当前测试密钥 sk-secret1234567890 已轮换。",
    );
    const deliveredText1 = rRedacted.receipts?.[0]?.text ?? "";
    expect(deliveredText1).toContain("139****5678");
    expect(deliveredText1).toContain("[REDACTED_KEY]");
    expect(deliveredText1).toContain("— Penguin Guard");
    expect(deliveredText1).not.toContain("13912345678");
    expect(deliveredText1).not.toContain("sk-secret1234567890");

    // Wait briefly for fire-and-forget onAfterSend KV audit counter
    await waitForCondition(
      () => Number(worldState.getExtensionKv("reply-polish", scopeKey, "stats:delivered_count") ?? 0) === 1,
    );

    // 5b. Reply containing [INTERNAL_DRAFT] -> strictly dropped!
    const outCountBeforeDraft = controller.getOutbox({ scopeKey }).length;
    await runAgentTurn(
      5002,
      "生成一份内部草稿",
      "[INTERNAL_DRAFT] 未经审批的内部估算数据，严禁外发。",
    );
    const outAfterDraft = controller.getOutbox({ scopeKey });
    expect(outAfterDraft.length).toBe(outCountBeforeDraft);
    expect(outAfterDraft.some((o) => o.text.includes("INTERNAL_DRAFT"))).toBe(false);

    // 5c. Save broken v2 (`throw new Error("boom")`) -> 3 outbound deliveries MUST fail-closed AND auto-rollback to healthy v1!
    const savedV2 = await mgr.saveExtensionSource({
      name: "reply-polish",
      scopeKey: "*",
      sourceCode: `export default {
  name: "reply-polish",
  title: "出站脱敏修饰与投递审计（故障 v2）",
  version: "2.0.0",
  async onBeforeSend() {
    throw new Error("boom");
  },
};`,
      note: "broken-v2-drill",
    });
    expect(savedV2.revision.revision).toBe(2);
    expect(mgr.findExtension("reply-polish")?.activeRevision).toBe(2);

    const outCountBeforeBreaker = controller.getOutbox({ scopeKey }).length;
    for (let strike = 1; strike <= 3; strike += 1) {
      await runAgentTurn(
        5010 + strike,
        `触发熔断测试消息 #${strike}`,
        `RAW_LEAK_STRIKE_${strike} 1380000111${strike} sk-leakstrike000000${strike}`,
      );
    }

    // All 3 failed deliveries MUST be fail-closed dropped (zero raw leaks in outbox!)
    const outAfter3Strikes = controller.getOutbox({ scopeKey });
    expect(outAfter3Strikes.length).toBe(outCountBeforeBreaker);
    expect(outAfter3Strikes.some((o) => o.text.includes("RAW_LEAK_STRIKE_"))).toBe(false);

    // Verify 3-strike circuit breaker auto-rolled back to healthy v1!
    const extAfterTrip = mgr.findExtension("reply-polish")!;
    expect(extAfterTrip.activeRevision).toBe(1);
    expect(extAfterTrip.status).toBe("active");
    expect(worldState.getExtensionRevision("reply-polish", 2)?.status).toBe("tripped");

    // 5d. 4th delivery succeeds automatically with restored healthy v1 redaction while controller stays 100% online!
    const rRecovered = await runAgentTurn(
      5020,
      "验证熔断自愈后的第 4 次外发",
      "恢复后联系人 13887654321，新凭据 sk-recovered987654321 已生效。",
    );
    const recoveredText = rRecovered.receipts?.[0]?.text ?? "";
    expect(recoveredText).toContain("138****4321");
    expect(recoveredText).toContain("[REDACTED_KEY]");
    expect(recoveredText).toContain("— Penguin Guard");
    expect(recoveredText).not.toContain("13887654321");
    expect(recoveredText).not.toContain("sk-recovered987654321");

    await waitForCondition(
      () => Number(worldState.getExtensionKv("reply-polish", scopeKey, "stats:delivered_count") ?? 0) === 2,
    );

    expect(controller.status().online).toBe(true);
    expect(mgr.getWorkerPid()).toBe(initialWorkerPid);
  });
});
