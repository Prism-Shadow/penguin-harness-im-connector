/**
 * Unit tests for World Command Menu Auto-Sync & Discord Native Extension Slash Commands (C36):
 * 1. L2 `sanitizeTelegramCommands` (filtering, normalization, dedupe, 256-char desc, 100 cap)
 * 2. L2 `buildDiscordSyncCommands` (empty fallback, rich defaults, extension aliases + `args`, Chinese filter)
 * 3. L2 `callTelegramAction` & `callDiscordAction` (`commands.sync` + platform-prefixed aliases)
 * 4. L4 `collectSyncableMenuCommands` & `createCommandMenuSyncCoordinator` (debounce, capability gate, digest dedupe, error isolation)
 * 5. L4 Discord `INTERACTION_CREATE` type=2 native slash command routing (`/digest args:72` & `/help`) + `interaction.ack`
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  WorldAccountRecord,
  WorldExtensionRecord,
  WorldPlatform,
  WorldTransportStatusInfo,
} from "../src/shared/vocabulary.js";
import {
  MessagingHistoryRepo,
  openWorldDb,
  WorldStateRepo,
  type MessagingHistory,
  type WorldState,
} from "../src/storage/index.js";
import {
  buildDiscordSyncCommands,
  sanitizeTelegramCommands,
} from "../src/transports/command-sync-helpers.js";
import { callTelegramAction, type TelegramActionsHost } from "../src/transports/telegram/telegram-actions.js";
import { callDiscordAction, type DiscordActionsHost } from "../src/transports/discord/discord-actions.js";
import { WorldCommandRegistry } from "../src/engine/command-registry.js";
import {
  collectSyncableMenuCommands,
  createCommandMenuSyncCoordinator,
} from "../src/engine/command-menu-sync.js";
import { WorldLiveController } from "../src/engine/controller.js";

function makeExtensionRecord(
  overrides: Partial<WorldExtensionRecord> & { name: string },
): WorldExtensionRecord {
  const now = new Date().toISOString();
  return {
    name: overrides.name,
    title: overrides.title ?? overrides.name,
    description: overrides.description ?? "",
    filePath: overrides.filePath ?? `/tmp/${overrides.name}.mjs`,
    scopeKey: overrides.scopeKey ?? "*",
    enabled: overrides.enabled ?? true,
    mode: overrides.mode ?? "standard",
    status: overrides.status ?? "active",
    consecutiveFailures: 0,
    activeRevision: 1,
    manifest: overrides.manifest ?? {
      name: overrides.name,
      title: overrides.title ?? overrides.name,
      version: "1.0.0",
      description: overrides.description ?? "",
      hooks: ["onCommand"],
      commands: [],
    },
    createdAt: now,
    updatedAt: now,
  };
}

function makeAccount(platform: WorldPlatform, botId: string, enabled = true): WorldAccountRecord {
  const now = new Date().toISOString();
  return {
    name: `${platform}-${botId}`,
    platform,
    botId,
    botLabel: `${platform}:${botId}`,
    agentId: "default_agent",
    autoSession: false,
    defaultOn: "mention",
    defaultBack: "reply",
    retainHistory: false,
    enabled,
    config: {},
    createdAt: now,
    updatedAt: now,
  };
}

function makeMockController(worldState: WorldState, messagingHistory: MessagingHistory): WorldLiveController {
  return new WorldLiveController({
    worldState,
    messagingHistory,
    channels: {
      get: () => ({ subscribe: () => () => {} }),
    },
    runner: {
      statusOf: () => "idle",
      startTask: async (sessionId: string) => ({ sessionId, queued: false }),
      keepLoaded: () => {},
    },
  });
}

describe("L2 Command Menu Sanitizer Helpers (C36)", () => {
  it("1. sanitizeTelegramCommands filters non-ASCII/invalid verbs, lowercases, deduplicates, truncates desc <=256, caps at 100", () => {
    const longDesc = "A".repeat(310);
    const result = sanitizeTelegramCommands([
      { name: "/签到", description: "每日签到" },
      { name: "/Digest", description: "  生成群聊梳理摘要  " },
      { command: "digest", description: "重复项应被去重" },
      { name: "bad-hyphen", description: "Telegram 不允许连字符" },
      { name: "with space", description: "包含空格" },
      { name: "a".repeat(33), description: "超过32字符" },
      { name: "summary_24h", description: "" },
      { name: "long_desc", description: longDesc },
    ]);

    expect(result).toEqual([
      { command: "digest", description: "生成群聊梳理摘要" },
      { command: "summary_24h", description: "执行 /summary_24h 指令" },
      { command: "long_desc", description: "A".repeat(256) },
    ]);

    const bulk = Array.from({ length: 130 }, (_, i) => ({
      name: `cmd_${i}`,
      description: `desc ${i}`,
    }));
    const capped = sanitizeTelegramCommands(bulk);
    expect(capped).toHaveLength(100);
    expect(capped[0]!.command).toBe("cmd_0");
    expect(capped[99]!.command).toBe("cmd_99");
  });

  it("2. buildDiscordSyncCommands falls back to defaults, preserves rich schemas (/relay, /share), adds extension aliases with optional args, and filters Chinese names", () => {
    const sixDefaults = [
      { name: "new", type: 1, description: "开启新对话" },
      { name: "status", type: 1, description: "查看状态" },
      { name: "stop", type: 1, description: "中止任务" },
      { name: "sessions", type: 1, description: "活跃会话" },
      {
        name: "relay",
        type: 1,
        description: "接力迁移",
        options: [{ type: 3, name: "target", description: "目标 scopeKey", required: false }],
      },
      {
        name: "share",
        type: 1,
        description: "跨群共享",
        options: [{ type: 3, name: "target", description: "目标群", required: false }],
      },
    ];

    expect(buildDiscordSyncCommands(undefined, sixDefaults)).toHaveLength(6);
    expect(buildDiscordSyncCommands([], sixDefaults)).toHaveLength(6);

    const dynamic = buildDiscordSyncCommands(
      [
        { name: "/relay", description: "会被 rich default 替换" },
        { name: "share", description: "也会保留 target 选项" },
        { name: "群梳理", description: "中文应被过滤" },
        { name: "/Digest", description: "群聊高信噪比梳理" },
        { name: "digest", description: "重复应去重" },
        { name: "summary", description: "群聊总结" },
        { name: "help", description: "查看帮助", hasArgs: false },
      ],
      sixDefaults,
    );

    expect(dynamic.map((c) => c.name)).toEqual(["relay", "share", "digest", "summary", "help"]);
    expect(dynamic[0]!.options).toEqual([
      { type: 3, name: "target", description: "目标 scopeKey", required: false },
    ]);
    expect(dynamic[1]!.options).toEqual([
      { type: 3, name: "target", description: "目标群", required: false },
    ]);
    expect(dynamic[2]).toEqual({
      name: "digest",
      description: "群聊高信噪比梳理",
      type: 1,
      options: [{ name: "args", description: "可选参数", type: 3, required: false }],
    });
    expect(dynamic[3]).toEqual({
      name: "summary",
      description: "群聊总结",
      type: 1,
      options: [{ name: "args", description: "可选参数", type: 3, required: false }],
    });
    expect(dynamic[4]).toEqual({
      name: "help",
      description: "查看帮助",
      type: 1,
    });
  });
});

describe("L2 Telegram & Discord commands.sync Actions (C36)", () => {
  let server: http.Server | null = null;

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
  });

  it("3a. callTelegramAction handles commands.sync and telegram.commands.sync via setMyCommands", async () => {
    const calls: Array<{ method: string; payload?: Record<string, unknown> }> = [];
    const host: TelegramActionsHost = {
      botId: "tg1",
      botToken: "123:secret",
      secrets: ["123:secret"],
      topicNameCache: new Map(),
      getSelfId: () => "123",
      setSelfIdentity: () => {},
      methodUrl: (m) => `https://api.telegram.org/bot123:secret/${m}`,
      callMethod: async (method, payload) => {
        calls.push({ method, payload });
        return { ok: true, status: 200, result: true as never };
      },
    };

    const res1 = await callTelegramAction(host, {
      scopeKey: "telegram/tg1/private/0",
      chatId: "0",
      chatKind: "private",
      action: "commands.sync",
      args: {
        commands: [
          { name: "status", description: "查看状态" },
          { name: "群梳理", description: "中文过滤" },
          { name: "digest", description: "群梳理摘要" },
        ],
      },
    });
    expect(res1.ok).toBe(true);
    expect(res1.result).toEqual({ syncedCount: 2, commands: ["status", "digest"] });
    expect(calls[0]).toEqual({
      method: "setMyCommands",
      payload: {
        commands: [
          { command: "status", description: "查看状态" },
          { command: "digest", description: "群梳理摘要" },
        ],
      },
    });

    const res2 = await callTelegramAction(host, {
      scopeKey: "telegram/tg1/private/0",
      chatId: "0",
      chatKind: "private",
      action: "telegram.commands.sync",
      args: { commands: [{ name: "help", description: "帮助" }] },
    });
    expect(res2.ok).toBe(true);
    expect(res2.result).toEqual({ syncedCount: 1, commands: ["help"] });
  });

  it("3b. callDiscordAction handles commands.sync and discord.commands.sync with dynamic commands", async () => {
    const putPayloads: Array<{ path: string; body: unknown }> = [];
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "null");
        putPayloads.push({ path: req.url ?? "", body: parsed });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(parsed));
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as AddressInfo).port;

    const host: DiscordActionsHost = {
      botId: "dc1",
      botToken: "dc_secret",
      apiBaseUrl: `http://127.0.0.1:${port}`,
      secrets: ["dc_secret"],
      channelCache: new Map(),
      authHeaders: (extra) => ({ authorization: "Bot dc_secret", ...(extra ?? {}) }),
      getSelfId: () => "10001",
      resolveApplicationId: async () => "9900112233",
      cacheChannelRecord: () => {},
      fetchChannelMeta: async () => null,
      computeChannelPermissions: () => ({
        sendMessages: true,
        createPublicThreads: true,
        addReactions: true,
        readMessageHistory: true,
        embedLinks: true,
        attachFiles: true,
        source: "test",
      }),
      editInteractionOriginalResponse: async () => ({ ok: true, status: 200 }),
    };

    const res1 = await callDiscordAction(host, {
      scopeKey: "discord/dc1/private/0",
      chatId: "0",
      chatKind: "private",
      action: "commands.sync",
      args: {
        global: true,
        commands: [
          { name: "status", description: "查看状态", hasArgs: false },
          { name: "relay", description: "接力迁移", hasArgs: true },
          { name: "群梳理", description: "中文应被过滤" },
          { name: "digest", description: "群聊梳理" },
        ],
      },
    });
    expect(res1.ok).toBe(true);
    expect(res1.result?.commands).toEqual(["status", "relay", "digest"]);
    expect(putPayloads[0]!.path).toBe("/applications/9900112233/commands");
    const sent = putPayloads[0]!.body as Array<Record<string, unknown>>;
    expect(sent[1]!.name).toBe("relay");
    expect(Array.isArray(sent[1]!.options)).toBe(true);
    expect(sent[2]).toEqual({
      name: "digest",
      description: "群聊梳理",
      type: 1,
      options: [{ name: "args", description: "可选参数", type: 3, required: false }],
    });

    const res2 = await callDiscordAction(host, {
      scopeKey: "discord/dc1/private/0",
      chatId: "0",
      chatKind: "private",
      action: "discord.commands.sync",
      args: { global: true },
    });
    expect(res2.ok).toBe(true);
    expect(res2.result?.commands).toEqual(["new", "status", "share"]);
  });
});

describe("L4 Command Menu Sync Coordinator (C36)", () => {
  it("4. debounces rapid updates, syncs ONLY online Telegram & Discord accounts, deduplicates digests, and swallows errors", async () => {
    const registry = new WorldCommandRegistry();
    registry.syncFromExtensions([
      makeExtensionRecord({
        name: "group-digest",
        manifest: {
          name: "group-digest",
          title: "群聊梳理",
          version: "1.0.0",
          description: "整理群聊高信噪比摘要",
          hooks: ["onCommand"],
          commands: [
            {
              name: "群梳理",
              aliases: ["digest", "summary"],
              description: "生成群聊高信噪比梳理",
              permission: "anyone",
            },
          ],
        },
      }),
    ]);

    const collected = collectSyncableMenuCommands(registry);
    const names = collected.map((c) => c.name);
    expect(names.indexOf("status")).toBeLessThan(names.indexOf("群梳理"));
    expect(names).toContain("群梳理");
    expect(names).toContain("digest");
    expect(names).toContain("summary");

    const accounts: WorldAccountRecord[] = [
      makeAccount("telegram", "tg_online"),
      makeAccount("telegram", "tg_offline"),
      makeAccount("discord", "dc_online"),
      makeAccount("qq", "qq_online"),
      makeAccount("feishu", "fs_online"),
      makeAccount("wechat", "wx_online"),
      makeAccount("github", "gh_online"),
    ];
    const statuses = new Map<string, WorldTransportStatusInfo["state"]>([
      ["telegram:tg_online", "connected"],
      ["telegram:tg_offline", "disconnected"],
      ["discord:dc_online", "connected"],
      ["qq:qq_online", "connected"],
      ["feishu:fs_online", "connected"],
      ["wechat:wx_online", "connected"],
      ["github:gh_online", "connected"],
    ]);

    const syncedCalls: Array<{ platform: WorldPlatform; botId: string; action: string }> = [];
    const warnings: string[] = [];
    let shouldThrowForDiscord = false;

    const coordinator = createCommandMenuSyncCoordinator({
      worldState: { listAccounts: () => accounts },
      transportSupervisor: {
        getStatus: (platform, botId) => ({
          platform,
          botId,
          mode: "live",
          state: statuses.get(`${platform}:${botId}`) ?? "disconnected",
          stateLabel: "test",
          reconnectAttempts: 0,
        }),
        callAction: async (platform, botId, req) => {
          syncedCalls.push({ platform, botId, action: req.action });
          if (shouldThrowForDiscord && platform === "discord") {
            throw new Error("Discord 503 temporary outage");
          }
          return { ok: true, action: req.action, result: { synced: true } };
        },
      },
      getCommandRegistry: () => registry,
      recordActivity: (input) => {
        warnings.push(`${input.status}:${input.summary}`);
      },
      debounceMs: 25,
    });

    // Rapid scheduleSync bursts collapse into a single debounced pass
    coordinator.scheduleSync("burst_1");
    coordinator.scheduleSync("burst_2");
    coordinator.scheduleSync("burst_3");
    await new Promise((r) => setTimeout(r, 80));

    expect(syncedCalls).toEqual([
      { platform: "telegram", botId: "tg_online", action: "commands.sync" },
      { platform: "discord", botId: "dc_online", action: "commands.sync" },
    ]);
    // NEVER calls qq / feishu / wechat / github / offline telegram
    expect(syncedCalls.some((c) => ["qq", "feishu", "wechat", "github"].includes(c.platform))).toBe(false);

    // Identical command digest is deduplicated (0 new calls)
    const dedupedRes = await coordinator.syncNow();
    expect(dedupedRes).toEqual({ synced: 0, skipped: 7, failed: 0 });
    expect(syncedCalls).toHaveLength(2);

    // Command change triggers a new sync; errors are swallowed cleanly without throwing
    registry.syncFromExtensions([]);
    shouldThrowForDiscord = true;
    const afterChange = await coordinator.syncNow();
    expect(afterChange.synced).toBe(1);
    expect(afterChange.failed).toBe(1);
    expect(warnings.some((w) => w.includes("discord:dc_online"))).toBe(true);

    // dispose cancels pending timers cleanly
    coordinator.scheduleSync("after_dispose");
    coordinator.dispose();
    await new Promise((r) => setTimeout(r, 50));
    expect(syncedCalls).toHaveLength(4);
  });
});

describe("L4 Discord Native Slash Command -> CommandRegistry / Extension onCommand (C36)", () => {
  it("5. routes Discord INTERACTION_CREATE type=2 /digest args:72 to extension onCommand and /help to CommandRegistry with immediate interaction.ack", async () => {
    const handle = openWorldDb(":memory:");
    const worldState = new WorldStateRepo(handle.db);
    const messagingHistory = new MessagingHistoryRepo(handle.db);
    const controller = makeMockController(worldState, messagingHistory);
    await controller.start();

    try {
      await controller.getExtensionManager().saveExtensionSource({
        name: "group-digest",
        title: "群聊梳理",
        description: "整理群聊摘要",
        sourceCode: `
export default {
  name: "group-digest",
  title: "群聊梳理",
  version: "1.0.0",
  description: "整理群聊高信噪比摘要",
  commands: [
    { name: "群梳理", aliases: ["digest", "summary"], description: "生成群聊高信噪比梳理", permission: "anyone" }
  ],
  async onCommand(cmd, ctx) {
    return {
      action: "reply",
      text: "DIGEST_OK:" + cmd.name + "|args=" + (cmd.args || []).join(",") + "|scope=" + (ctx.scopeKey || cmd.scopeKey),
    };
  },
};
`,
      });

      const supervisor = (
        controller as unknown as {
          transportSupervisor: {
            callAction: (
              platform: WorldPlatform,
              botId: string,
              req: { action: string; args?: Record<string, unknown> },
            ) => Promise<{ ok: boolean; action: string }>;
          };
        }
      ).transportSupervisor;
      const callActionSpy = vi
        .spyOn(supervisor, "callAction")
        .mockResolvedValue({ ok: true, action: "interaction.ack" });

      // 1) Native Discord Slash Command `/digest` with `{ args: "72" }`
      const digestRes = await controller.ingestFrame({
        platform: "discord",
        botId: "dc_bot_1",
        frame: {
          t: "INTERACTION_CREATE",
          d: {
            id: "inter_digest_1",
            type: 2,
            token: "tok_digest_1",
            application_id: "9900112233",
            guild_id: "7001",
            channel_id: "8001",
            thread_id: "8002",
            member: { user: { id: "u_alice", username: "Alice" } },
            data: {
              name: "digest",
              options: [{ name: "args", type: 3, value: "72" }],
            },
          },
        },
      });

      expect(digestRes.outcome).toBe("observed");
      expect(digestRes.reason).toBe("extension_reply");
      expect(digestRes.receipts).toHaveLength(1);
      expect(digestRes.receipts![0]!.chatId).toBe("8001");
      expect(digestRes.receipts![0]!.threadId).toBe("8002");
      expect(digestRes.receipts![0]!.text).toBe(
        "DIGEST_OK:digest|args=72|scope=discord/dc_bot_1/group/8001/thread/8002",
      );
      expect(callActionSpy).toHaveBeenCalledWith(
        "discord",
        "dc_bot_1",
        expect.objectContaining({
          action: "interaction.ack",
          args: expect.objectContaining({
            interactionId: "inter_digest_1",
            interactionToken: "tok_digest_1",
            callbackType: 5,
          }),
        }),
      );

      // 2) Native Discord Slash Command `/help`
      const helpRes = await controller.ingestFrame({
        platform: "discord",
        botId: "dc_bot_1",
        frame: {
          t: "INTERACTION_CREATE",
          d: {
            id: "inter_help_1",
            type: 2,
            token: "tok_help_1",
            application_id: "9900112233",
            guild_id: "7001",
            channel_id: "8001",
            member: { user: { id: "u_alice", username: "Alice" } },
            data: { name: "help", options: [] },
          },
        },
      });

      expect(helpRes.outcome).toBe("observed");
      expect(helpRes.reason).toBe("discord_slash_help");
      expect(helpRes.receipts).toHaveLength(1);
      expect(helpRes.receipts![0]!.text).toContain("可用指令列表");
      expect(helpRes.receipts![0]!.text).toContain("/群梳理");
      expect(helpRes.receipts![0]!.text).toContain("/digest");
      expect(callActionSpy).toHaveBeenCalledWith(
        "discord",
        "dc_bot_1",
        expect.objectContaining({
          action: "interaction.ack",
          args: expect.objectContaining({
            interactionId: "inter_help_1",
            interactionToken: "tok_help_1",
          }),
        }),
      );
    } finally {
      await controller.stopAsync();
      handle.close();
    }
  });
});
