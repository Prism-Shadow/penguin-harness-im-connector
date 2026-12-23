/**
 * Unit tests for Slash Command & CommandRegistry Consistency Fixes (R43):
 * 1. Discord Native Slash `handoff` decision routes into bound Session Agent Loop
 *    (and returns clean unbound guidance when no enabled binding exists)
 * 2. CommandRegistry resolves same-scope command collisions deterministically by
 *    extension `priority` ASC, then `extensionName` ASC
 * 3. L4 `command-menu-sync` sends platform-agnostic `{ commands }` with zero
 *    `platform === "discord"` branching; L2 Discord `commands.sync` defaults to
 *    global scope when no guildId is provided on bot-level/private sync
 * 4. Non-ASCII commands without an ASCII alias emit a non-blocking `warn` finding
 *    in `inspectExtensionBundle` and `world_extension` save/save_package responses
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  WorldAccountRecord,
  WorldExtensionRecord,
  WorldPlatform,
} from "../src/shared/vocabulary.js";
import {
  MessagingHistoryRepo,
  openWorldDb,
  WorldStateRepo,
} from "../src/storage/index.js";
import { WorldCommandRegistry } from "../src/engine/command-registry.js";
import { createCommandMenuSyncCoordinator } from "../src/engine/command-menu-sync.js";
import { WorldLiveController } from "../src/engine/controller.js";
import type { WorldChannelEvent } from "../src/engine/runtime-bridge.js";
import {
  collectNonAsciiCommandWarnings,
  inspectExtensionBundle,
} from "../src/engine/extension-security.js";
import { exportExtensionBundle } from "../src/engine/extension-bundle.js";
import {
  callDiscordAction,
  type DiscordActionsHost,
} from "../src/transports/discord/discord-actions.js";
import { createWorldAgentTools } from "../src/agent/index.js";
import type { AmspRecord, HostToolContext, ToolExecutionContext } from "@prismshadow/penguin-core";

function makeExt(overrides: Partial<WorldExtensionRecord> & { name: string }): WorldExtensionRecord {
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

function makeAccount(platform: WorldPlatform, botId: string): WorldAccountRecord {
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
    enabled: true,
    config: {},
    createdAt: now,
    updatedAt: now,
  };
}

async function runTool(
  tool: { execute: (args: Record<string, unknown>, ctx: ToolExecutionContext) => AsyncGenerator<unknown, unknown, unknown> },
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const execCtx = { toolCallId: "tc_r43", signal: new AbortController().signal } as unknown as ToolExecutionContext;
  let last: unknown;
  for await (const ev of tool.execute(args, execCtx)) {
    const rec = ev as Record<string, unknown>;
    const nested = (rec?.data ?? rec?.partialToolCallOutput ?? rec?.payload) as Record<string, unknown> | undefined;
    const raw =
      typeof rec?.output === "string"
        ? rec.output
        : typeof nested?.output === "string"
          ? nested.output
          : typeof rec?.content === "string"
            ? rec.content
            : undefined;
    if (raw) {
      try {
        last = JSON.parse(raw);
      } catch {
        // ignore non-json
      }
    }
  }
  return (last ?? {}) as Record<string, unknown>;
}

describe("R43 Slash Command & CommandRegistry Consistency", () => {
  let server: http.Server | null = null;

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
  });

  it("1. Discord Native Slash routes extension handoff into bound Session Agent Loop and returns clean guidance when unbound", async () => {
    const handle = openWorldDb(":memory:");
    const worldState = new WorldStateRepo(handle.db);
    const messagingHistory = new MessagingHistoryRepo(handle.db);
    const startedTasks: Array<{ sessionId: string; records: AmspRecord[] }> = [];
    const subscribers = new Set<(ev: WorldChannelEvent) => void>();

    const controller = new WorldLiveController({
      worldState,
      messagingHistory,
      channels: {
        get: () => ({
          subscribe: (fn: (ev: WorldChannelEvent) => void) => {
            subscribers.add(fn);
            return () => {
              subscribers.delete(fn);
            };
          },
        }),
      },
      runner: {
        statusOf: () => "idle",
        startTask: async (sessionId: string, records: readonly AmspRecord[]) => {
          startedTasks.push({ sessionId, records: [...records] });
          queueMicrotask(() => {
            for (const fn of subscribers) {
              fn({ event: "amsp", data: { type: "message", role: "assistant", content: "AGENT_HANDOFF_DONE" } });
              fn({ event: "status", data: { status: "idle" } });
            }
          });
          return { sessionId, queued: false };
        },
        keepLoaded: () => {},
      },
    });
    await controller.start();

    try {
      await controller.getExtensionManager().saveExtensionSource({
        name: "triage-helper",
        title: "智能分诊",
        sourceCode: `
export default {
  name: "triage-helper",
  title: "智能分诊",
  version: "1.0.0",
  commands: [{ name: "triage", description: "转交 AI 分诊", permission: "anyone" }],
  async onCommand(cmd) {
    return { action: "handoff", prompt: "HANDOFF_PROMPT:" + (cmd.rawArgs || "default") };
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
      vi.spyOn(supervisor, "callAction").mockResolvedValue({ ok: true, action: "interaction.ack" });

      // (a) Unbound channel receives clean guidance instead of silent discord_slash_unhandled
      const unboundRes = await controller.ingestFrame({
        platform: "discord",
        botId: "dc_bot_1",
        frame: {
          t: "INTERACTION_CREATE",
          d: {
            id: "inter_handoff_unbound",
            type: 2,
            token: "tok_unbound",
            application_id: "9900112233",
            guild_id: "7001",
            channel_id: "8999",
            member: { user: { id: "u_bob", username: "Bob" } },
            data: { name: "triage", options: [{ name: "args", type: 3, value: "bug-1" }] },
          },
        },
      });
      expect(unboundRes.outcome).toBe("ignored");
      expect(unboundRes.reason).toBe("discord_slash_handoff_unbound");
      expect(unboundRes.receipts?.[0]?.text).toContain("尚未绑定可用会话");
      expect(startedTasks).toHaveLength(0);

      // (b) Bound channel dispatches handoff prompt into bound Session Agent Loop
      worldState.upsertBinding({
        name: "dc-general",
        scopeKey: "discord/dc_bot_1/group/8001",
        sessionId: "sess_dc_8001",
        botId: "dc_bot_1",
        platform: "discord",
        chatKind: "group",
        chatLabel: "#常规",
        on: "mention",
        observe: false,
        back: "reply",
        emit: "final",
        split: false,
        markdown: true,
        retainHistory: false,
        enabled: true,
      });

      const boundRes = await controller.ingestFrame({
        platform: "discord",
        botId: "dc_bot_1",
        frame: {
          t: "INTERACTION_CREATE",
          d: {
            id: "inter_handoff_bound",
            type: 2,
            token: "tok_bound",
            application_id: "9900112233",
            guild_id: "7001",
            channel_id: "8001",
            member: { user: { id: "u_bob", username: "Bob" } },
            data: { name: "triage", options: [{ name: "args", type: 3, value: "issue-42" }] },
          },
        },
      });
      expect(boundRes.outcome).toBe("dispatched");
      expect(startedTasks).toHaveLength(1);
      expect(startedTasks[0]!.sessionId).toBe("sess_dc_8001");
      const dispatchedJson = JSON.stringify(startedTasks[0]!.records);
      expect(dispatchedJson).toContain("HANDOFF_PROMPT:issue-42");
    } finally {
      await controller.stopAsync();
      handle.close();
    }
  });

  it("2. CommandRegistry resolves same-scope collisions by priority ASC then extensionName ASC regardless of load order", () => {
    const extLowPrio = makeExt({
      name: "alpha-slow",
      manifest: {
        name: "alpha-slow",
        title: "Alpha",
        version: "1.0.0",
        description: "Low priority",
        priority: 200,
        hooks: ["onCommand"],
        commands: [{ name: "ping", description: "low", permission: "anyone" }],
      },
    });
    const extHighPrio = makeExt({
      name: "zeta-fast",
      manifest: {
        name: "zeta-fast",
        title: "Zeta",
        version: "1.0.0",
        description: "High priority",
        priority: 10,
        hooks: ["onCommand"],
        commands: [{ name: "ping", description: "high", permission: "anyone" }],
      },
    });
    const extTieA = makeExt({
      name: "aaa-tie",
      manifest: {
        name: "aaa-tie",
        title: "A",
        version: "1.0.0",
        description: "Tie A",
        priority: 50,
        hooks: ["onCommand"],
        commands: [{ name: "tie", description: "A", permission: "anyone" }],
      },
    });
    const extTieB = makeExt({
      name: "bbb-tie",
      manifest: {
        name: "bbb-tie",
        title: "B",
        version: "1.0.0",
        description: "Tie B",
        priority: 50,
        hooks: ["onCommand"],
        commands: [{ name: "tie", description: "B", permission: "anyone" }],
      },
    });

    const reg1 = new WorldCommandRegistry();
    reg1.syncFromExtensions([extLowPrio, extHighPrio, extTieB, extTieA]);
    expect(reg1.resolveCommand("/ping", "qq/b1/group/1")?.spec.extensionName).toBe("zeta-fast");
    expect(reg1.resolveCommand("/tie", "qq/b1/group/1")?.spec.extensionName).toBe("aaa-tie");

    // Reverse registration order -> identical deterministic winners
    const reg2 = new WorldCommandRegistry();
    reg2.syncFromExtensions([extHighPrio, extLowPrio, extTieA, extTieB]);
    expect(reg2.resolveCommand("/ping", "qq/b1/group/1")?.spec.extensionName).toBe("zeta-fast");
    expect(reg2.resolveCommand("/tie", "qq/b1/group/1")?.spec.extensionName).toBe("aaa-tie");
  });

  it("3. L4 command-menu-sync omits platform-specific args and L2 Discord commands.sync defaults to global on bot-level sync", async () => {
    const registry = new WorldCommandRegistry();
    const seenArgs: Array<{ platform: WorldPlatform; args?: Record<string, unknown> }> = [];
    const coordinator = createCommandMenuSyncCoordinator({
      worldState: { listAccounts: () => [makeAccount("discord", "dc1"), makeAccount("telegram", "tg1")] },
      transportSupervisor: {
        getStatus: (platform, botId) => ({
          platform,
          botId,
          mode: "live",
          state: "connected",
          stateLabel: "ok",
          reconnectAttempts: 0,
        }),
        callAction: async (platform, _botId, req) => {
          seenArgs.push({ platform, args: req.args });
          return { ok: true, action: req.action, result: { synced: true } };
        },
      },
      getCommandRegistry: () => registry,
    });

    await coordinator.syncNow();
    const dcCall = seenArgs.find((c) => c.platform === "discord");
    expect(dcCall?.args).toBeDefined();
    expect("global" in (dcCall?.args ?? {})).toBe(false);

    // L2 Discord commands.sync receives `{ commands }` without `global: true` on private/0 -> hits global endpoint
    const paths: string[] = [];
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        paths.push(req.url ?? "");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(Buffer.concat(chunks).toString("utf8") || "[]");
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as AddressInfo).port;

    const host: DiscordActionsHost = {
      botId: "dc1",
      botToken: "dc_secret",
      apiBaseUrl: `http://127.0.0.1:${port}`,
      secrets: ["dc_secret"],
      channelCache: new Map([["8001", { id: "8001", guildId: "7001" }]]),
      authHeaders: (extra) => ({ authorization: "Bot dc_secret", ...(extra ?? {}) }),
      getSelfId: () => "10001",
      resolveApplicationId: async () => "9900112233",
      cacheChannelRecord: () => {},
      fetchChannelMeta: async () => ({ id: "8001", guildId: "7001" }),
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

    const globalRes = await callDiscordAction(host, {
      scopeKey: "discord/dc1/private/0",
      chatId: "0",
      chatKind: "private",
      action: "commands.sync",
      args: { commands: [{ name: "status", description: "状态" }] },
    });
    expect(globalRes.ok).toBe(true);
    expect(globalRes.result?.scope).toBe("global");
    expect(paths[0]).toBe("/applications/9900112233/commands");

    // Explicit group channel still syncs to guild scope cleanly
    const guildRes = await callDiscordAction(host, {
      scopeKey: "discord/dc1/group/8001",
      chatId: "8001",
      chatKind: "group",
      action: "commands.sync",
      args: { commands: [{ name: "status", description: "状态" }] },
    });
    expect(guildRes.ok).toBe(true);
    expect(guildRes.result?.scope).toBe("guild");
    expect(paths[1]).toBe("/applications/9900112233/guilds/7001/commands");
  });

  it("4. Non-ASCII commands without an ASCII alias emit a non-blocking warn hint on inspect and world_extension save", async () => {
    const pureCnWarnings = collectNonAsciiCommandWarnings([
      { name: "日报", description: "生成日报", permission: "anyone" },
      { name: "群梳理", aliases: ["digest"], description: "群梳理", permission: "anyone" },
    ]);
    expect(pureCnWarnings).toHaveLength(1);
    expect(pureCnWarnings[0]!.severity).toBe("warn");
    expect(pureCnWarnings[0]!.code).toBe("non_ascii_command_no_alias");
    expect(pureCnWarnings[0]!.message).toContain("/日报");
    expect(pureCnWarnings[0]!.message).toContain("Telegram/Discord");

    const handle = openWorldDb(":memory:");
    const worldState = new WorldStateRepo(handle.db);
    const messagingHistory = new MessagingHistoryRepo(handle.db);
    const controller = new WorldLiveController({
      worldState,
      messagingHistory,
      channels: { get: () => ({ subscribe: () => () => {} }) },
      runner: {
        statusOf: () => "idle",
        startTask: async (sessionId: string) => ({ sessionId, queued: false }),
        keepLoaded: () => {},
      },
    });
    await controller.start();

    try {
      const tools = createWorldAgentTools(
        { worldState, messagingHistory, controller },
        { sessionId: "desktop_sess" } as HostToolContext,
      );
      const extTool = tools.find((t) => t.name === "world_extension")!;

      // Save Chinese-only command -> succeeds (non-blocking) AND includes `warnings`
      const saveRes = await runTool(extTool, {
        action: "save",
        name: "cn-daily",
        sourceCode: `
export default {
  name: "cn-daily",
  title: "中文日报",
  version: "1.0.0",
  commands: [{ name: "日报", description: "中文日报", permission: "anyone" }],
  async onCommand() { return { action: "reply", text: "ok" }; },
};
`,
      });
      expect(saveRes.ok).toBe(true);
      expect(Array.isArray(saveRes.warnings)).toBe(true);
      expect((saveRes.warnings as string[])[0]).toContain("/日报");

      // Bundle inspection also surfaces non-blocking warn finding
      const bundle = exportExtensionBundle(controller.getExtensionManager(), "cn-daily");
      const inspection = inspectExtensionBundle(controller.getExtensionManager(), bundle);
      expect(inspection.blocked).toBe(false);
      expect(inspection.findings.some((f) => f.severity === "warn" && f.code === "non_ascii_command_no_alias")).toBe(true);

      // Save with ASCII alias -> zero warnings
      const saveWithAliasRes = await runTool(extTool, {
        action: "save",
        name: "cn-daily-ok",
        sourceCode: `
export default {
  name: "cn-daily-ok",
  title: "中文日报",
  version: "1.0.0",
  commands: [{ name: "日报", aliases: ["daily"], description: "中文日报", permission: "anyone" }],
  async onCommand() { return { action: "reply", text: "ok" }; },
};
`,
      });
      expect(saveWithAliasRes.ok).toBe(true);
      expect(saveWithAliasRes.warnings).toBeUndefined();
    } finally {
      await controller.stopAsync();
      handle.close();
    }
  });
});
