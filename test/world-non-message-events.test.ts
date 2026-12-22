import { describe, expect, it, vi } from "vitest";
import { evaluateExplain } from "../src/capabilities/explain.js";
import { normalizeNonMessageFrame, normalizePlatformFrame } from "../src/engine/frame-normalizers.js";
import type {
  WorldAccountRecord,
  WorldBindingRecord,
  WorldExtensionRecord,
  WorldRegisteredCommandInfo,
} from "../src/shared/vocabulary.js";
import { DiscordGatewayClient } from "../src/transports/discord/discord-gateway.js";
import { FeishuWorldTransport } from "../src/transports/feishu/feishu-transport.js";
import { QQGatewayClient } from "../src/transports/qq/qq-gateway.js";
import { TelegramPollingController } from "../src/transports/telegram/telegram-polling.js";
import type { WorldTransportInboundPayload } from "../src/transports/types.js";

const NOW_ISO = "2026-12-22T04:00:00.000Z";

function makeBinding(overrides: Partial<WorldBindingRecord> = {}): WorldBindingRecord {
  return {
    name: "b-feishu-dev",
    scopeKey: "feishu/bot-1/group/oc_group1",
    sessionId: "sess-1",
    botId: "bot-1",
    platform: "feishu",
    chatKind: "group",
    chatLabel: "研发群",
    on: "mention",
    observe: false,
    back: "reply",
    emit: "final",
    split: false,
    markdown: true,
    retainHistory: false,
    enabled: true,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
    ...overrides,
  };
}

function makeAccount(overrides: Partial<WorldAccountRecord> = {}): WorldAccountRecord {
  return {
    name: "acc-feishu",
    platform: "feishu",
    botId: "bot-1",
    botLabel: "飞书助手",
    agentId: "agent-default",
    autoSession: false,
    defaultOn: "mention",
    defaultBack: "reply",
    retainHistory: false,
    enabled: true,
    config: {},
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
    ...overrides,
  };
}

function makeExtension(overrides: Partial<WorldExtensionRecord> = {}): WorldExtensionRecord {
  return {
    name: "point-checkin",
    title: "每日签到积分",
    description: "群内每日签到与积分排行",
    filePath: "/tmp/point-checkin.mjs",
    scopeKey: "*",
    enabled: true,
    mode: "standard",
    status: "active",
    consecutiveFailures: 0,
    activeRevision: 1,
    manifest: {
      name: "point-checkin",
      title: "每日签到积分",
      version: "1.0.0",
      description: "群内每日签到与积分排行",
      hooks: ["onCommand"],
      commands: [{ name: "签到", aliases: ["checkin"], description: "每日签到" }],
    },
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
    ...overrides,
  };
}

describe("Four-Platform Non-Message Event Normalization", () => {
  it("normalizes Feishu member_join, member_leave, message_recall, and reaction_add frames", () => {
    const joinEvt = normalizeNonMessageFrame(
      "feishu",
      "fs-bot",
      {
        header: { event_id: "ev_fs_join_1", event_type: "im.chat.member.user.added_v1" },
        event: {
          chat_id: "oc_abc123",
          name: "核心研发群",
          users: [{ name: "张三", user_id: { open_id: "ou_new_1" } }],
        },
      },
      NOW_ISO,
    );
    expect(joinEvt).toMatchObject({
      kind: "notice",
      subType: "member_join",
      eventId: "ev_fs_join_1",
      platform: "feishu",
      botId: "fs-bot",
      scopeKey: "feishu/fs-bot/group/oc_abc123",
      chatId: "oc_abc123",
      chatKind: "group",
      chatLabel: "核心研发群",
      senderId: "ou_new_1",
      senderLabel: "张三",
      timestamp: NOW_ISO,
    });

    const leaveEvt = normalizeNonMessageFrame(
      "feishu",
      "fs-bot",
      {
        header: { event_id: "ev_fs_leave_1", event_type: "im.chat.member.user.deleted_v1" },
        event: {
          chat_id: "oc_abc123",
          users: [{ name: "李四", user_id: { open_id: "ou_left_2" } }],
        },
      },
      NOW_ISO,
    );
    expect(leaveEvt).toMatchObject({
      kind: "notice",
      subType: "member_leave",
      scopeKey: "feishu/fs-bot/group/oc_abc123",
      senderId: "ou_left_2",
      senderLabel: "李四",
    });

    const recallEvt = normalizeNonMessageFrame(
      "feishu",
      "fs-bot",
      {
        header: { event_id: "ev_fs_recall_1", event_type: "im.message.recalled_v1" },
        event: {
          chat_id: "oc_abc123",
          message_id: "om_recalled_9",
          recall_type: "message_owner",
        },
      },
      NOW_ISO,
    );
    expect(recallEvt).toMatchObject({
      kind: "notice",
      subType: "message_recall",
      scopeKey: "feishu/fs-bot/group/oc_abc123",
      targetMessageId: "om_recalled_9",
    });

    const reactionEvt = normalizeNonMessageFrame(
      "feishu",
      "fs-bot",
      {
        header: { event_id: "ev_fs_react_1", event_type: "im.message.reaction.created_v1" },
        event: {
          chat_id: "oc_abc123",
          message_id: "om_target_7",
          reaction_type: { emoji_type: "THUMBSUP" },
          user_id: { open_id: "ou_reactor_3" },
        },
      },
      NOW_ISO,
    );
    expect(reactionEvt).toMatchObject({
      kind: "reaction",
      subType: "reaction_add",
      scopeKey: "feishu/fs-bot/group/oc_abc123",
      targetMessageId: "om_target_7",
      reactionEmoji: "THUMBSUP",
      senderId: "ou_reactor_3",
    });

    // Regular Feishu chat messages return null cleanly
    expect(
      normalizeNonMessageFrame("feishu", "fs-bot", {
        header: { event_type: "im.message.receive_v1" },
        event: { message: { chat_id: "oc_abc123", content: '{"text":"hi"}' } },
      }),
    ).toBeNull();
  });

  it("normalizes Discord GUILD_MEMBER_ADD, GUILD_MEMBER_REMOVE, MESSAGE_DELETE, and MESSAGE_REACTION_ADD", () => {
    const joinEvt = normalizeNonMessageFrame(
      "discord",
      "dc-bot",
      {
        t: "GUILD_MEMBER_ADD",
        s: 42,
        d: {
          guild_id: "9001",
          user: { id: "u_101", username: "alice", global_name: "Alice" },
        },
      },
      NOW_ISO,
    );
    expect(joinEvt).toMatchObject({
      kind: "notice",
      subType: "member_join",
      platform: "discord",
      scopeKey: "discord/dc-bot/group/9001",
      senderId: "u_101",
      senderLabel: "Alice",
    });

    const leaveEvt = normalizeNonMessageFrame(
      "discord",
      "dc-bot",
      {
        t: "GUILD_MEMBER_REMOVE",
        d: { guild_id: "9001", user: { id: "u_102", username: "bob" } },
      },
      NOW_ISO,
    );
    expect(leaveEvt).toMatchObject({
      kind: "notice",
      subType: "member_leave",
      scopeKey: "discord/dc-bot/group/9001",
      senderId: "u_102",
      senderLabel: "bob",
    });

    const delEvt = normalizeNonMessageFrame(
      "discord",
      "dc-bot",
      {
        t: "MESSAGE_DELETE",
        d: { id: "msg_777", channel_id: "ch_55", guild_id: "9001" },
      },
      NOW_ISO,
    );
    expect(delEvt).toMatchObject({
      kind: "notice",
      subType: "message_recall",
      scopeKey: "discord/dc-bot/group/ch_55",
      targetMessageId: "msg_777",
    });

    const reactEvt = normalizeNonMessageFrame(
      "discord",
      "dc-bot",
      {
        t: "MESSAGE_REACTION_ADD",
        s: 88,
        d: {
          guild_id: "9001",
          channel_id: "ch_55",
          message_id: "msg_888",
          user_id: "u_103",
          emoji: { name: "🔥" },
          member: { user: { id: "u_103", username: "carol" } },
        },
      },
      NOW_ISO,
    );
    expect(reactEvt).toMatchObject({
      kind: "reaction",
      subType: "reaction_add",
      scopeKey: "discord/dc-bot/group/ch_55",
      targetMessageId: "msg_888",
      reactionEmoji: "🔥",
      senderId: "u_103",
      senderLabel: "carol",
    });

    // Normal Discord chat messages return null cleanly
    expect(
      normalizeNonMessageFrame("discord", "dc-bot", {
        t: "MESSAGE_CREATE",
        d: { id: "1", channel_id: "ch_55", content: "hello", author: { id: "u_1" } },
      }),
    ).toBeNull();
  });

  it("normalizes Telegram new_chat_members, left_chat_member, and message_reaction updates", () => {
    const joinEvt = normalizeNonMessageFrame(
      "telegram",
      "tg-bot",
      {
        update_id: 5001,
        message: {
          message_id: 91,
          chat: { id: -10012345, type: "supergroup", title: "极客群" },
          new_chat_members: [{ id: 8801, first_name: "小明", username: "xiaoming" }],
        },
      },
      NOW_ISO,
    );
    expect(joinEvt).toMatchObject({
      kind: "notice",
      subType: "member_join",
      eventId: "tg_upd_5001",
      scopeKey: "telegram/tg-bot/group/-10012345",
      chatLabel: "极客群",
      senderId: "8801",
      senderLabel: "小明",
    });

    const leaveEvt = normalizeNonMessageFrame(
      "telegram",
      "tg-bot",
      {
        update_id: 5002,
        message: {
          message_id: 92,
          chat: { id: -10012345, type: "supergroup" },
          left_chat_member: { id: 8802, username: "old_member" },
        },
      },
      NOW_ISO,
    );
    expect(leaveEvt).toMatchObject({
      kind: "notice",
      subType: "member_leave",
      senderId: "8802",
      senderLabel: "old_member",
    });

    const reactEvt = normalizeNonMessageFrame(
      "telegram",
      "tg-bot",
      {
        update_id: 5003,
        message_reaction: {
          chat: { id: -10012345, type: "supergroup", title: "极客群" },
          message_id: 777,
          user: { id: 8803, first_name: "小红" },
          old_reaction: [],
          new_reaction: [{ type: "emoji", emoji: "👍" }],
        },
      },
      NOW_ISO,
    );
    expect(reactEvt).toMatchObject({
      kind: "reaction",
      subType: "reaction_add",
      scopeKey: "telegram/tg-bot/group/-10012345",
      targetMessageId: "777",
      reactionEmoji: "👍",
      senderId: "8803",
      senderLabel: "小红",
    });

    // Normal Telegram text message returns null cleanly
    expect(
      normalizeNonMessageFrame("telegram", "tg-bot", {
        update_id: 5004,
        message: {
          message_id: 93,
          chat: { id: -10012345, type: "supergroup" },
          from: { id: 8801, first_name: "小明" },
          text: "普通群聊消息",
        },
      }),
    ).toBeNull();
  });

  it("normalizes QQ GROUP_ADD_ROBOT / group_increase, GROUP_DEL_ROBOT / group_decrease, and GROUP_MSG_RECALL / group_recall", () => {
    const addRobot = normalizeNonMessageFrame(
      "qq",
      "qq-bot",
      {
        t: "GROUP_ADD_ROBOT",
        s: 11,
        d: { group_openid: "GRP_1", op_member_openid: "OP_1" },
      },
      NOW_ISO,
    );
    expect(addRobot).toMatchObject({
      kind: "notice",
      subType: "member_join",
      scopeKey: "qq/qq-bot/group/GRP_1",
      senderId: "OP_1",
    });

    const obJoin = normalizeNonMessageFrame(
      "qq",
      "qq-bot",
      { notice_type: "group_increase", group_id: "123456", user_id: "654321" },
      NOW_ISO,
    );
    expect(obJoin).toMatchObject({
      kind: "notice",
      subType: "member_join",
      scopeKey: "qq/qq-bot/group/123456",
      senderId: "654321",
    });

    const delRobot = normalizeNonMessageFrame(
      "qq",
      "qq-bot",
      { t: "GROUP_DEL_ROBOT", d: { group_openid: "GRP_1", op_member_openid: "OP_2" } },
      NOW_ISO,
    );
    expect(delRobot).toMatchObject({
      kind: "notice",
      subType: "member_leave",
      scopeKey: "qq/qq-bot/group/GRP_1",
    });

    const recallEvt = normalizeNonMessageFrame(
      "qq",
      "qq-bot",
      { notice_type: "group_recall", group_id: "123456", user_id: "654321", message_id: "qq_msg_99" },
      NOW_ISO,
    );
    expect(recallEvt).toMatchObject({
      kind: "notice",
      subType: "message_recall",
      scopeKey: "qq/qq-bot/group/123456",
      targetMessageId: "qq_msg_99",
    });

    // Normal QQ message & invalid frames return null cleanly
    expect(
      normalizeNonMessageFrame("qq", "qq-bot", {
        t: "GROUP_AT_MESSAGE_CREATE",
        d: { id: "m1", group_openid: "GRP_1", content: "hello" },
      }),
    ).toBeNull();
    expect(normalizeNonMessageFrame("qq", "qq-bot", null)).toBeNull();
    expect(normalizeNonMessageFrame("wechat", "wx-bot", { foo: "bar" })).toBeNull();

    // Existing normalizer behavior remains 100% intact
    const normalQq = normalizePlatformFrame(
      {
        platform: "qq",
        botId: "qq-bot",
        frame: {
          t: "GROUP_AT_MESSAGE_CREATE",
          d: { id: "m1", group_openid: "GRP_1", content: "hi there", author: { member_openid: "u1" } },
        },
      },
      Date.now(),
    );
    expect(normalQq?.text).toBe("hi there");
  });
});

describe("Four-Platform Transport Non-Message Event Passthrough", () => {
  it("forwards Feishu, Discord, Telegram, and QQ non-message frames to onInbound", async () => {
    const inbound: WorldTransportInboundPayload[] = [];
    const onInbound = (payload: WorldTransportInboundPayload) => {
      inbound.push(payload);
    };

    // 1. Feishu transport passthrough
    const feishu = new FeishuWorldTransport({
      botId: "fs-1",
      credentials: { appId: "cli_test", appSecret: "sec_test" },
      callbacks: { onInbound },
    });
    await (
      feishu as unknown as {
        dispatchFeishuPayload: (frame: Record<string, unknown>) => Promise<void>;
      }
    ).dispatchFeishuPayload({
      header: { event_id: "ev_1", event_type: "im.chat.member.user.added_v1" },
      event: { chat_id: "oc_1", name: "测试群", users: [{ name: "小王", user_id: { open_id: "ou_1" } }] },
    });
    expect(inbound.at(-1)).toMatchObject({
      platform: "feishu",
      botId: "fs-1",
      scopeKey: "feishu/fs-1/group/oc_1",
      chatLabel: "测试群",
    });

    // 2. Discord gateway passthrough
    const discord = new DiscordGatewayClient({
      botId: "dc-1",
      botToken: "tok",
      apiBaseUrl: "http://127.0.0.1:1",
      secrets: [],
      reconnectBaseMs: 100,
      reconnectMaxMs: 1000,
      callbacks: { onInbound },
      authHeaders: () => ({}),
      getStatus: () => ({
        platform: "discord",
        botId: "dc-1",
        mode: "live",
        state: "connected",
        stateLabel: "已连接",
        reconnectAttempts: 0,
      }),
      setStatus: () => {},
      getSelfId: () => "bot_self",
      setSelfId: () => {},
      getApplicationId: () => "bot_self",
      setApplicationId: () => {},
      downloadAttachment: async () => null,
    });
    await (
      discord as unknown as { handleDispatchEvent: (p: Record<string, unknown>) => Promise<void> }
    ).handleDispatchEvent({
      t: "GUILD_MEMBER_ADD",
      s: 7,
      d: { guild_id: "g_1", user: { id: "u_9", username: "neo" } },
    });
    expect(inbound.at(-1)).toMatchObject({
      platform: "discord",
      botId: "dc-1",
      scopeKey: "discord/dc-1/group/g_1",
    });

    // 3. Telegram polling passthrough (new_chat_members + message_reaction)
    const telegram = new TelegramPollingController({
      botId: "tg-1",
      secrets: [],
      pollIntervalMs: 1000,
      isOfficialApi: false,
      explicitPollInterval: true,
      reconnectBaseMs: 100,
      reconnectMaxMs: 1000,
      mediaGroupDebounceMs: 100,
      callbacks: { onInbound },
      topicNameCache: new Map(),
      getSelfId: () => "999",
      getStatus: () => ({
        platform: "telegram",
        botId: "tg-1",
        mode: "live",
        state: "connected",
        stateLabel: "已连接",
        reconnectAttempts: 0,
      }),
      setStatus: () => {},
      callMethod: vi.fn(async () => ({ ok: true, status: 200 })),
      downloadAttachment: async () => null,
    });
    const processItem = (
      telegram as unknown as { processUpdateItem: (item: unknown) => Promise<void> }
    ).processUpdateItem.bind(telegram);
    await processItem({
      update_id: 101,
      message: {
        message_id: 10,
        chat: { id: -10099, type: "supergroup" },
        new_chat_members: [{ id: 55, first_name: "新手" }],
      },
    });
    expect(inbound.at(-1)).toMatchObject({
      platform: "telegram",
      scopeKey: "telegram/tg-1/group/-10099",
    });
    await processItem({
      update_id: 102,
      message_reaction: {
        chat: { id: -10099, type: "supergroup" },
        message_id: 11,
        new_reaction: [{ type: "emoji", emoji: "❤️" }],
      },
    });
    expect(inbound.at(-1)).toMatchObject({
      platform: "telegram",
      scopeKey: "telegram/tg-1/group/-10099",
    });

    // 4. QQ gateway passthrough
    const qq = new QQGatewayClient({
      botId: "qq-1",
      appId: "app-1",
      secrets: [],
      reconnectBaseMs: 100,
      reconnectMaxMs: 1000,
      callbacks: { onInbound },
      getStatus: () => ({
        platform: "qq",
        botId: "qq-1",
        mode: "live",
        state: "connected",
        stateLabel: "已连接",
        reconnectAttempts: 0,
      }),
      setStatus: () => {},
      getAccessToken: async () => "tok",
      resolveGatewayUrl: async () => "ws://127.0.0.1:1",
      clearGroupBotStateCache: () => {},
      fetchGroupName: async () => null,
      fetchGroupBotState: async () => null,
      downloadAttachment: async () => null,
    });
    await (
      qq as unknown as { handleDispatchEvent: (p: Record<string, unknown>) => Promise<void> }
    ).handleDispatchEvent({
      t: "GROUP_ADD_ROBOT",
      s: 3,
      d: { group_openid: "qq_g1", op_member_openid: "op_1" },
    });
    expect(inbound.at(-1)).toMatchObject({
      platform: "qq",
      botId: "qq-1",
      scopeKey: "qq/qq-1/group/qq_g1",
    });
  });
});

describe("8-Step Explain Pipeline Upgrade (Slash Commands & Non-Message Events)", () => {
  const scopeKey = "feishu/bot-1/group/oc_group1";
  const bindings = [makeBinding({ scopeKey })];
  const accounts = [makeAccount()];

  it("short-circuits extension slash command (/签到) at Step 3 with 0 Token and delivers via Step 8", () => {
    const checkinExt = makeExtension();
    const commands: WorldRegisteredCommandInfo[] = [
      {
        name: "签到",
        aliases: ["checkin"],
        usage: "/签到",
        description: "每日签到",
        permission: "anyone",
        source: "extension",
        extensionName: "point-checkin",
        scopeKey: "*",
      },
    ];

    const res = evaluateExplain(
      { scopeKey, platform: "feishu", text: "/签到", mentioned: false },
      { bindings, accounts, isHistoryRetained: () => false, extensions: [checkinExt], commands },
    );
    expect(res.pipelineSteps).toHaveLength(8);
    expect(res.pipelineSteps!.map((s) => s.key)).toEqual([
      "ingest",
      "identity",
      "fast_path",
      "inbound_gate",
      "fifo_queue",
      "execute_guard",
      "outbound_gate",
      "deliver",
    ]);
    expect(res.pipelineSteps![0]!.state).toBe("done");
    expect(res.pipelineSteps![1]!.state).toBe("done");
    expect(res.pipelineSteps![2]!.state).toBe("done");
    expect(res.pipelineSteps![2]!.extensionName).toBe("point-checkin");
    expect(res.pipelineSteps![2]!.fact).toContain("/签到");
    expect(res.pipelineSteps![2]!.fact).toContain("0 Token");
    expect(res.pipelineSteps![3]!.state).toBe("pending");
    expect(res.pipelineSteps![4]!.state).toBe("pending");
    expect(res.pipelineSteps![5]!.state).toBe("pending");
    expect(res.pipelineSteps![6]!.state).toBe("pending");
    expect(res.pipelineSteps![7]!.state).toBe("done");
    expect(res.pipelineSteps![7]!.fact).toContain("sendChecked");
  });

  it("short-circuits built-in slash commands (/help, /status, /stop, /sessions, /relay) at Step 3", () => {
    for (const cmd of ["/help", "/status", "/stop", "/sessions", "/relay"]) {
      const res = evaluateExplain(
        { scopeKey, platform: "feishu", text: cmd },
        { bindings, accounts, isHistoryRetained: () => false },
      );
      expect(res.pipelineSteps).toHaveLength(8);
      expect(res.pipelineSteps![2]!.state).toBe("done");
      expect(res.pipelineSteps![2]!.extensionName).toBeUndefined();
      expect(res.pipelineSteps![2]!.fact).toContain("Layer 0");
      expect(res.pipelineSteps![2]!.fact).toContain(cmd);
      expect(res.pipelineSteps![3]!.state).toBe("pending");
      expect(res.pipelineSteps![4]!.state).toBe("pending");
      expect(res.pipelineSteps![5]!.state).toBe("pending");
      expect(res.pipelineSteps![7]!.state).toBe("done");
    }
  });

  it("handles notice (member_join) with matching group-guard extension vs without any extension", () => {
    const guardExt = makeExtension({
      name: "group-guard",
      title: "入群迎新守卫",
      scopeKey: "feishu/bot-1/*",
      manifest: {
        name: "group-guard",
        title: "入群迎新守卫",
        version: "1.0.0",
        description: "新成员入群自动欢迎",
        hooks: ["onEvent"],
      },
    });

    const matched = evaluateExplain(
      {
        scopeKey,
        platform: "feishu",
        eventKind: "notice",
        eventSubType: "member_join",
      },
      { bindings, accounts, isHistoryRetained: () => false, extensions: [guardExt] },
    );
    expect(matched.pipelineSteps).toHaveLength(8);
    expect(matched.pipelineSteps![0]!.state).toBe("done");
    expect(matched.pipelineSteps![0]!.fact).toContain("入群通知 (notice/member_join)");
    expect(matched.pipelineSteps![2]!.state).toBe("done");
    expect(matched.pipelineSteps![2]!.extensionName).toBe("group-guard");
    expect(matched.pipelineSteps![2]!.fact).toContain("入群迎新守卫");
    expect(matched.pipelineSteps![3]!.state).toBe("pending");
    expect(matched.pipelineSteps![7]!.state).toBe("done");

    const unmatched = evaluateExplain(
      {
        scopeKey,
        platform: "feishu",
        eventKind: "notice",
        eventSubType: "member_join",
      },
      { bindings, accounts, isHistoryRetained: () => false, extensions: [] },
    );
    expect(unmatched.pipelineSteps).toHaveLength(8);
    expect(unmatched.pipelineSteps![0]!.fact).toContain("入群通知 (notice/member_join)");
    expect(unmatched.pipelineSteps![2]!.state).toBe("stopped");
    expect(unmatched.pipelineSteps![2]!.fact).toContain("无扩展订阅此类非消息事件，已静默忽略（0 Token）");
    expect(unmatched.pipelineSteps![3]!.state).toBe("pending");
    expect(unmatched.pipelineSteps![7]!.state).toBe("pending");
  });

  it("handles schedule event with matching scheduled-digest extension", () => {
    const digestExt = makeExtension({
      name: "scheduled-digest",
      title: "每日定时摘要",
      scopeKey,
      manifest: {
        name: "scheduled-digest",
        title: "每日定时摘要",
        version: "1.0.0",
        description: "定时发送群摘要",
        hooks: ["onSchedule"],
        schedules: [{ id: "daily-9am", cron: "0 9 * * *" }],
      },
    });

    const res = evaluateExplain(
      { scopeKey, platform: "feishu", eventKind: "schedule" },
      { bindings, accounts, isHistoryRetained: () => false, extensions: [digestExt] },
    );
    expect(res.pipelineSteps).toHaveLength(8);
    expect(res.pipelineSteps![0]!.fact).toContain("定时触发 (schedule)");
    expect(res.pipelineSteps![2]!.state).toBe("done");
    expect(res.pipelineSteps![2]!.extensionName).toBe("scheduled-digest");
    expect(res.pipelineSteps![2]!.fact).toContain("每日定时摘要");
    expect(res.pipelineSteps![3]!.state).toBe("pending");
    expect(res.pipelineSteps![7]!.state).toBe("done");
  });
});
