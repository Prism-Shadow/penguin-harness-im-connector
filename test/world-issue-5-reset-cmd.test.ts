/**
 * Issue #5: Cross-platform `/new` (alias `/reset`) session rotation command,
 * reserved verb protection, native Discord `/reset` routing, unmentioned owner rotation,
 * and `group_reopen` approval preservation.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MessagingHistoryRepo, openWorldDb, WorldStateRepo } from "../src/storage/index.js";
import {
  SYSTEM_RESERVED_COMMANDS,
  WorldCommandRegistry,
} from "../src/engine/command-registry.js";
import { collectSyncableMenuCommands } from "../src/engine/command-menu-sync.js";
import { isUnifiedControlCommand } from "../src/engine/im-commands.js";
import { WorldLiveController } from "../src/engine/index.js";
import type { WorldHostChannels, WorldHostRunner, WorldHostSessions } from "../src/shared/ports.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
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

describe("Issue #5: Cross-platform /new (alias /reset) session rotation", () => {
  it("reserves new & reset, registers /new with reset alias, and includes both in commands.sync", () => {
    expect(SYSTEM_RESERVED_COMMANDS.has("new")).toBe(true);
    expect(SYSTEM_RESERVED_COMMANDS.has("reset")).toBe(true);
    expect(isUnifiedControlCommand("/new")).toBe(true);
    expect(isUnifiedControlCommand("/reset")).toBe(true);
    expect(isUnifiedControlCommand("/reset@DemoBot")).toBe(true);

    const registry = new WorldCommandRegistry();
    const matchReset = registry.resolveCommand("/reset", "qq/bot_qq_demo/group/G_RESET");
    expect(matchReset?.kind).toBe("builtin");
    expect(matchReset?.spec.name).toBe("new");
    expect(matchReset?.spec.permission).toBe("trusted_owner");

    const synced = collectSyncableMenuCommands(registry).map((c) => c.name);
    expect(synced).toContain("new");
    expect(synced).toContain("reset");
  });

  it("rotates bindings on both mentioned & unmentioned owner /reset, prevents unmentioned untrusted spam, and handles Discord native /reset", async () => {
    const { worldState, history } = createTempRepos("world-issue5-reset-");
    const qqScope = "qq/bot_qq_demo/group/G_RESET";
    const dcScope = "discord/bot_dc_demo/group/ch_reset";

    worldState.upsertAccount({
      name: "qq-demo",
      platform: "qq",
      botId: "bot_qq_demo",
      botLabel: "DemoQQBot",
      agentId: "agent-1",
      config: {
        controllers: [{ senderId: "owner_1", label: "OwnerOne", grantedAt: new Date().toISOString() }],
      },
    });
    worldState.upsertBinding({
      name: "qq-reset-group",
      scopeKey: qqScope,
      sessionId: "sess-old-1",
      botId: "bot_qq_demo",
      platform: "qq",
      chatKind: "group",
      chatLabel: "测试群",
      on: "mention",
      retainHistory: true,
    });
    worldState.upsertAccount({
      name: "dc-demo",
      platform: "discord",
      botId: "bot_dc_demo",
      botLabel: "DemoDiscordBot",
      agentId: "agent-1",
      config: {
        controllers: [{ senderId: "dc_owner_1", label: "OwnerOne", grantedAt: new Date().toISOString() }],
      },
    });
    worldState.upsertBinding({
      name: "dc-reset-channel",
      scopeKey: dcScope,
      sessionId: "sess-dc-old",
      botId: "bot_dc_demo",
      platform: "discord",
      chatKind: "group",
      chatLabel: "#general",
      on: "mention",
      retainHistory: true,
    });

    let createdCounter = 0;
    const runner: WorldHostRunner = {
      statusOf: () => "idle",
      startTask: async (sid) => ({ sessionId: sid, queued: false }),
      keepLoaded: () => {},
    };
    const sessions: WorldHostSessions = {
      findById: (id) => ({ sessionId: id, projectId: "proj-1", agentId: "agent-1", title: "测试群" }),
    };
    const channels: WorldHostChannels = {
      get: () => ({ subscribe: () => () => {} }),
    };

    const controller = new WorldLiveController({
      worldState,
      messagingHistory: history,
      runner,
      sessions,
      channels,
      createSession: async (args) => {
        createdCounter += 1;
        return {
          sessionId: `sess-fresh-${createdCounter}`,
          projectId: args.projectId,
          agentId: args.agentId,
          title: args.title ?? "测试群",
        };
      },
    });
    await controller.start();
    cleanups.push(() => controller.stop());

    // 1. Unmentioned untrusted /reset in on:mention group is ignored (no approval spam)
    const unmentionedUntrusted = await controller.ingestFrame({
      platform: "qq",
      botId: "bot_qq_demo",
      scopeKey: qqScope,
      frame: {
        t: "GROUP_MESSAGE_CREATE",
        d: {
          id: "msg_unmentioned_untrusted",
          group_openid: "G_RESET",
          content: "/reset",
          author: { member_openid: "member_2", username: "MemberTwo" },
        },
      },
    });
    expect(unmentionedUntrusted.outcome).toBe("ignored");
    expect(unmentionedUntrusted.reason).toBe("not_mentioned");
    expect(worldState.findBinding("qq-reset-group")?.sessionId).toBe("sess-old-1");

    // 2. Mentioned untrusted /reset triggers group_reopen approval without mutating binding
    const mentionedUntrusted = await controller.ingestFrame({
      platform: "qq",
      botId: "bot_qq_demo",
      scopeKey: qqScope,
      frame: {
        t: "GROUP_AT_MESSAGE_CREATE",
        d: {
          id: "msg_mentioned_untrusted",
          group_openid: "G_RESET",
          content: "/reset",
          author: { member_openid: "member_2", username: "MemberTwo" },
        },
      },
    });
    expect(mentionedUntrusted.outcome).toBe("approval_requested");
    expect(mentionedUntrusted.approval?.kind).toBe("group_reopen");
    expect(worldState.findBinding("qq-reset-group")?.sessionId).toBe("sess-old-1");

    // 3. Unmentioned trusted owner /reset in on:mention group STILL rotates binding cleanly (no orphan session!)
    const unmentionedOwner = await controller.ingestFrame({
      platform: "qq",
      botId: "bot_qq_demo",
      scopeKey: qqScope,
      frame: {
        t: "GROUP_MESSAGE_CREATE",
        d: {
          id: "msg_unmentioned_owner",
          group_openid: "G_RESET",
          content: "/reset",
          author: { member_openid: "owner_1", username: "OwnerOne" },
        },
      },
    });
    expect(unmentionedOwner.outcome).toBe("rotated");
    expect(unmentionedOwner.bindingNames).toEqual(["qq-reset-group"]);
    expect(unmentionedOwner.oldSessionId).toBe("sess-old-1");
    expect(unmentionedOwner.newSessionId).toBe("sess-fresh-1");
    expect(worldState.findBinding("qq-reset-group")?.sessionId).toBe("sess-fresh-1");

    // 4. Native Discord INTERACTION_CREATE /reset routes via BUILTIN_DISCORD_SLASH_VERBS and rotates binding
    const dcRotated = await controller.ingestFrame({
      platform: "discord",
      botId: "bot_dc_demo",
      scopeKey: dcScope,
      frame: {
        t: "INTERACTION_CREATE",
        d: {
          id: "inter_dc_reset_1",
          type: 2,
          channel_id: "ch_reset",
          guild_id: "guild_1",
          member: { user: { id: "dc_owner_1", username: "OwnerOne" } },
          data: { name: "reset", options: [] },
        },
      },
    });
    expect(dcRotated.outcome).toBe("rotated");
    expect(dcRotated.oldSessionId).toBe("sess-dc-old");
    expect(dcRotated.newSessionId).toBe("sess-fresh-2");
    expect(worldState.findBinding("dc-reset-channel")?.sessionId).toBe("sess-fresh-2");
  });
});
