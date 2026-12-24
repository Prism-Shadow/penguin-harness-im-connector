/**
 * Issue #5: Cross-platform `/new` (alias `/reset`) session rotation command,
 * reserved verb protection, native `commands.sync` parity, and `group_reopen` approval preservation.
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
    expect(isUnifiedControlCommand("/reset@AkarinBot")).toBe(true);

    const registry = new WorldCommandRegistry();
    const matchReset = registry.resolveCommand("/reset", "qq/1906706705/group/G_RESET");
    expect(matchReset?.kind).toBe("builtin");
    expect(matchReset?.spec.name).toBe("new");
    expect(matchReset?.spec.permission).toBe("trusted_owner");

    const synced = collectSyncableMenuCommands(registry).map((c) => c.name);
    expect(synced).toContain("new");
    expect(synced).toContain("reset");
  });

  it("rotates QQ group binding for trusted owner on /reset and routes untrusted member to group_reopen approval", async () => {
    const { worldState, history } = createTempRepos("world-issue5-reset-");
    const scopeKey = "qq/1906706705/group/G_RESET";
    worldState.upsertAccount({
      name: "qq-akarin",
      platform: "qq",
      botId: "1906706705",
      botLabel: "阿卡林酱",
      agentId: "agent-1",
      config: {
        controllers: [{ senderId: "owner_1", label: "Helian", grantedAt: new Date().toISOString() }],
      },
    });
    worldState.upsertBinding({
      name: "qq-reset-group",
      scopeKey,
      sessionId: "sess-old-1",
      botId: "1906706705",
      platform: "qq",
      chatKind: "group",
      chatLabel: "研发群",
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
      findById: (id) => ({ sessionId: id, projectId: "proj-1", agentId: "agent-1", title: "研发群" }),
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
          title: args.title ?? "研发群",
        };
      },
    });
    await controller.start();
    cleanups.push(() => controller.stop());

    // 1. Untrusted group member sending /reset triggers group_reopen approval without mutating binding
    const untrusted = await controller.ingestFrame({
      platform: "qq",
      botId: "1906706705",
      scopeKey,
      frame: {
        t: "GROUP_AT_MESSAGE_CREATE",
        d: {
          id: "msg_untrusted_reset",
          group_openid: "G_RESET",
          content: "/reset",
          author: { member_openid: "random_user", username: "路人" },
        },
      },
    });
    expect(untrusted.outcome).toBe("approval_requested");
    expect(untrusted.approval?.kind).toBe("group_reopen");
    expect(worldState.findBinding("qq-reset-group")?.sessionId).toBe("sess-old-1");

    // 2. Trusted owner sending /reset rotates binding immediately to a fresh session
    const rotated = await controller.ingestFrame({
      platform: "qq",
      botId: "1906706705",
      scopeKey,
      frame: {
        t: "GROUP_AT_MESSAGE_CREATE",
        d: {
          id: "msg_owner_reset",
          group_openid: "G_RESET",
          content: "/reset",
          author: { member_openid: "owner_1", username: "Helian" },
        },
      },
    });
    expect(rotated.outcome).toBe("rotated");
    expect(rotated.oldSessionId).toBe("sess-old-1");
    expect(rotated.newSessionId).toBe("sess-fresh-1");
    expect(worldState.findBinding("qq-reset-group")?.sessionId).toBe("sess-fresh-1");
  });
});
