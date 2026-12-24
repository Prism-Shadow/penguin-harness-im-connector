/**
 * Round 42 C49:
 * L4 Bot Display Name Resolution + Local DB & Quote-Index Speaker-Label Enrichment.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MessagingHistoryRepo, openWorldDb, WorldStateRepo } from "../src/storage/index.js";
import { deliverOutbound } from "../src/engine/delivery-checked.js";
import { lookupMessageQuoteRef } from "../src/engine/message-quote-index.js";
import { getScopeHistory } from "../src/engine/proactive-ops.js";
import {
  cleanBotDisplayName,
  DEFAULT_BOT_FALLBACK_LABEL,
  enrichHistoryMessagesSpeakerLabels,
  resolveBotDisplayName,
} from "../src/engine/speaker-labels.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()!();
  }
});

function createTempRepos(prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const handle = openWorldDb({ dataRoot: dir, skipMigration: true });
  const worldState = new WorldStateRepo(handle.db);
  const history = new MessagingHistoryRepo(handle.db);
  cleanups.push(() => {
    handle.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { worldState, history };
}

describe("Round 42 C49: cleanBotDisplayName & resolveBotDisplayName", () => {
  it("strips trailing parenthetical account/ID suffixes while preserving clean names", () => {
    expect(cleanBotDisplayName("阿卡林酱 (1906706705)", "1906706705")).toBe("阿卡林酱");
    expect(cleanBotDisplayName("阿卡林酱 (1906706705)")).toBe("阿卡林酱");
    expect(cleanBotDisplayName("Penguin World Bot (ou_585bf241...)")).toBe("Penguin World Bot");
    expect(cleanBotDisplayName("Feishu Helper (cli_a1b2c3d4)")).toBe("Feishu Helper");
    expect(cleanBotDisplayName("@HelianNuits_Bot")).toBe("@HelianNuits_Bot");
    expect(cleanBotDisplayName("Lolouch · Vi · Britiania")).toBe("Lolouch · Vi · Britiania");
    expect(cleanBotDisplayName("MyBot (id1)", "id1")).toBe("MyBot");
  });

  it("returns undefined for empty strings and generic placeholders", () => {
    expect(cleanBotDisplayName(undefined)).toBeUndefined();
    expect(cleanBotDisplayName("   ")).toBeUndefined();
    expect(cleanBotDisplayName("机器人回复")).toBeUndefined();
    expect(cleanBotDisplayName("AI 助手")).toBeUndefined();
    expect(cleanBotDisplayName("机器人回复 (1906706705)", "1906706705")).toBeUndefined();
    expect(cleanBotDisplayName("(1906706705)", "1906706705")).toBeUndefined();
  });

  it("resolves display name from account botLabel -> config fields -> account name -> fallback", () => {
    const { worldState } = createTempRepos("world-r42-resolve-");

    expect(resolveBotDisplayName(undefined, "qq", "1906706705")).toBe(DEFAULT_BOT_FALLBACK_LABEL);
    expect(resolveBotDisplayName(worldState, "qq", "1906706705")).toBe(DEFAULT_BOT_FALLBACK_LABEL);

    worldState.upsertAccount({
      name: "qq-main",
      platform: "qq",
      botId: "1906706705",
      botLabel: "阿卡林酱 (1906706705)",
      agentId: "agent-1",
    });
    expect(resolveBotDisplayName(worldState, "qq", "1906706705")).toBe("阿卡林酱");

    worldState.upsertAccount({
      name: "tg-main",
      platform: "telegram",
      botId: "tg_bot_1",
      botLabel: "机器人回复",
      agentId: "agent-1",
      config: { username: "@HelianNuits_Bot" },
    });
    expect(resolveBotDisplayName(worldState, "telegram", "tg_bot_1")).toBe("@HelianNuits_Bot");

    worldState.upsertAccount({
      name: "Lolouch · Vi · Britiania",
      platform: "discord",
      botId: "dc_bot_9",
      botLabel: "AI 助手",
      agentId: "agent-1",
      config: {},
    });
    expect(resolveBotDisplayName(worldState, "discord", "dc_bot_9")).toBe("Lolouch · Vi · Britiania");
  });
});

describe("Round 42 C49: deliverOutbound bot display name persistence & quote-index enrichment", () => {
  it("stores resolved real bot name in SQLite history and quote-ref index (text + per-image)", async () => {
    const { worldState, history } = createTempRepos("world-r42-deliver-");
    const scopeKey = "qq/1906706705/group/G_NAME";
    history.setPolicy(scopeKey, { retain: true });

    worldState.upsertAccount({
      name: "qq-akarin",
      platform: "qq",
      botId: "1906706705",
      botLabel: "阿卡林酱 (1906706705)",
      agentId: "agent-1",
    });

    const binding = {
      name: "qq-group-name",
      scopeKey,
      platform: "qq" as const,
      botId: "1906706705",
      chatKind: "group" as const,
      chatLabel: "研发群",
      sessionId: "sess-1",
      enabled: true,
      observe: false,
      retainHistory: true,
      on: "mention" as const,
      back: "reply" as const,
      emit: "final" as const,
      split: false,
      markdown: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const fakePort = {
      worldState,
      messagingHistory: history,
      transportSupervisor: {
        getTransport: () => ({}),
        sendMessage: async () => ({
          ok: true,
          remoteMessageId: "qq_msg_txt_1",
          msgIdx: "REFIDX_TXT_1",
          platformMessageIds: [
            { messageId: "qq_msg_txt_1", msgIdx: "REFIDX_TXT_1", kind: "text" as const },
            {
              messageId: "qq_msg_img_1",
              msgIdx: "REFIDX_IMG_1",
              fileName: "preview.png",
              kind: "image" as const,
            },
          ],
          attachments: [
            { kind: "image" as const, label: "preview.png", fileName: "preview.png" },
          ],
        }),
      },
      mounted: new Map(),
      outbox: [],
      wechatContextTokens: new Map(),
      now: () => Date.now(),
      log: () => {},
      bumpOutbound: () => {},
      recordActivity: () => ({}),
    };

    await deliverOutbound(fakePort as never, {
      binding,
      chatId: "G_NAME",
      text: "渲染图已生成，请查收",
      markdown: false,
    });

    const stored = history.query(scopeKey, { limit: 10 });
    expect(stored.messages).toHaveLength(1);
    expect(stored.messages[0]?.senderLabel).toBe("阿卡林酱");
    expect(stored.messages[0]?.eventId).toBe("qq_msg_txt_1");

    const textQuote = lookupMessageQuoteRef(history, scopeKey, ["qq_msg_txt_1", "REFIDX_TXT_1"]);
    expect(textQuote?.senderName).toBe("阿卡林酱");
    expect(textQuote?.text).toBe("渲染图已生成，请查收");

    const imgQuote = lookupMessageQuoteRef(history, scopeKey, ["qq_msg_img_1", "REFIDX_IMG_1"]);
    expect(imgQuote?.senderName).toBe("阿卡林酱");
    expect(imgQuote?.attachments).toEqual(["preview.png"]);
  });
});

describe("Round 42 C49: getScopeHistory local_db & remote speaker-label enrichment", () => {
  it("backfills legacy '机器人回复' / 'AI 助手' local_db rows and missing inbound senderLabel from world_recent_speakers", async () => {
    const { worldState, history } = createTempRepos("world-r42-history-local-");
    const scopeKey = "qq/1906706705/group/G_HIST";
    const otherScopeKey = "qq/1906706705/group/G_OTHER";

    worldState.upsertAccount({
      name: "qq-akarin",
      platform: "qq",
      botId: "1906706705",
      botLabel: "阿卡林酱 (1906706705)",
      agentId: "agent-1",
    });

    worldState.upsertRecentSpeaker({
      platform: "qq",
      botId: "1906706705",
      senderId: "user_same_scope",
      senderLabel: "Helian Nuits",
      scopeKey,
      chatLabel: "研发群",
    });
    worldState.upsertRecentSpeaker({
      platform: "qq",
      botId: "1906706705",
      senderId: "user_account_wide",
      senderLabel: "Alice",
      scopeKey: otherScopeKey,
      chatLabel: "另一个群",
    });

    history.setPolicy(scopeKey, { retain: true });
    const baseMs = Date.now() - 10_000;
    history.append(
      {
        scopeKey,
        eventId: "ev_in_1",
        platform: "qq",
        senderId: "user_same_scope",
        direction: "inbound",
        body: "帮我看看 PR",
        createdAtMs: baseMs,
      },
      baseMs,
    );
    history.append(
      {
        scopeKey,
        eventId: "ev_out_legacy_1",
        platform: "qq",
        senderId: "bot:1906706705",
        senderLabel: "机器人回复",
        direction: "outbound",
        body: "好的，正在查看",
        createdAtMs: baseMs + 1000,
      },
      baseMs + 1000,
    );
    history.append(
      {
        scopeKey,
        eventId: "ev_out_legacy_2",
        platform: "qq",
        senderId: "bot:1906706705",
        senderLabel: "AI 助手",
        direction: "outbound",
        body: "已合并完成",
        createdAtMs: baseMs + 2000,
      },
      baseMs + 2000,
    );
    history.append(
      {
        scopeKey,
        eventId: "ev_in_2",
        platform: "qq",
        senderId: "user_account_wide",
        direction: "inbound",
        body: "辛苦了",
        createdAtMs: baseMs + 3000,
      },
      baseMs + 3000,
    );
    history.append(
      {
        scopeKey,
        eventId: "ev_in_named",
        platform: "qq",
        senderId: "user_custom_only",
        senderLabel: "自定义昵称",
        direction: "inbound",
        body: "保留已有昵称",
        createdAtMs: baseMs + 4000,
      },
      baseMs + 4000,
    );

    const res = await getScopeHistory(
      {
        worldState,
        messagingHistory: history,
        transportSupervisor: {
          getTransport: () => undefined,
          fetchRemoteHistory: async () => ({ supported: false, ok: false }),
        } as never,
      },
      scopeKey,
      { limit: 20 },
    );

    expect(res.source).toBe("local_db");
    expect(res.messages.map((m) => ({ id: m.eventId, senderLabel: m.senderLabel }))).toEqual([
      { id: "ev_in_1", senderLabel: "Helian Nuits" },
      { id: "ev_out_legacy_1", senderLabel: "阿卡林酱" },
      { id: "ev_out_legacy_2", senderLabel: "阿卡林酱" },
      { id: "ev_in_2", senderLabel: "Alice" },
      { id: "ev_in_named", senderLabel: "自定义昵称" },
    ]);
  });

  it("enriches remote history messages with bot display name and world_recent_speakers fallback", async () => {
    const { worldState, history } = createTempRepos("world-r42-history-remote-");
    const scopeKey = "feishu/cli_bot_1/group/oc_chat_1";

    worldState.upsertAccount({
      name: "feishu-main",
      platform: "feishu",
      botId: "cli_bot_1",
      botLabel: "Penguin World Bot (ou_585bf241...)",
      agentId: "agent-1",
    });
    worldState.upsertRecentSpeaker({
      platform: "feishu",
      botId: "cli_bot_1",
      senderId: "ou_member_9",
      senderLabel: "张同学",
      scopeKey,
      chatLabel: "飞书研发群",
    });

    const res = await getScopeHistory(
      {
        worldState,
        messagingHistory: history,
        transportSupervisor: {
          getTransport: () => ({}),
          fetchRemoteHistory: async () => ({
            supported: true,
            ok: true,
            source: "remote" as const,
            messages: [
              {
                id: 1,
                scopeKey,
                eventId: "om_noise",
                platform: "feishu" as const,
                senderId: "ou_sys",
                direction: "inbound" as const,
                body: "请升级至最新版本客户端，以查看内容",
                createdAtMs: Date.now() - 3_000,
              },
              {
                id: 2,
                scopeKey,
                eventId: "om_in_1",
                platform: "feishu" as const,
                senderId: "ou_member_9",
                direction: "inbound" as const,
                body: "今天发版吗？",
                createdAtMs: Date.now() - 2_000,
              },
              {
                id: 3,
                scopeKey,
                eventId: "om_out_1",
                platform: "feishu" as const,
                senderId: "bot:cli_bot_1",
                direction: "outbound" as const,
                body: "正在准备发版",
                createdAtMs: Date.now() - 1_000,
              },
            ],
          }),
        } as never,
      },
      scopeKey,
      { limit: 20 },
    );

    expect(res.source).toBe("remote");
    expect(res.count).toBe(2);
    expect(res.messages.map((m) => ({ id: m.eventId, senderLabel: m.senderLabel }))).toEqual([
      { id: "om_in_1", senderLabel: "张同学" },
      { id: "om_out_1", senderLabel: "Penguin World Bot" },
    ]);
  });

  it("leaves outbound placeholder unchanged when no clean bot name exists", () => {
    const { worldState } = createTempRepos("world-r42-fallback-");
    const scopeKey = "telegram/bot_unknown/group/-100123";
    const msgs = enrichHistoryMessagesSpeakerLabels(worldState, scopeKey, "telegram", "bot_unknown", [
      {
        id: 1,
        scopeKey,
        eventId: "m1",
        platform: "telegram",
        senderId: "bot:bot_unknown",
        senderLabel: "机器人回复",
        direction: "outbound",
        body: "hi",
        createdAtMs: 1000,
      },
    ]);
    expect(msgs[0]?.senderLabel).toBe("机器人回复");
  });
});
