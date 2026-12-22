/**
 * Unit tests for Unified CommandRegistry & Slash Command Parser (C2).
 */
import { describe, expect, it } from "vitest";
import type { WorldExtensionRecord } from "../src/shared/vocabulary.js";
import {
  parseSlashCommand,
  SYSTEM_RESERVED_COMMANDS,
  WorldCommandRegistry,
} from "../src/engine/command-registry.js";

function makeExtensionRecord(overrides: Partial<WorldExtensionRecord> & { name: string }): WorldExtensionRecord {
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
    consecutiveFailures: overrides.consecutiveFailures ?? 0,
    activeRevision: overrides.activeRevision ?? 1,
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

describe("parseSlashCommand", () => {
  it("parses Chinese and ASCII slash commands with @BotName and quoted args", () => {
    expect(parseSlashCommand("/签到")).toEqual({
      name: "签到",
      rawVerb: "签到",
      rawArgs: "",
      args: [],
    });

    expect(parseSlashCommand("/天气 上海 明天")).toEqual({
      name: "天气",
      rawVerb: "天气",
      rawArgs: "上海 明天",
      args: ["上海", "明天"],
    });

    expect(parseSlashCommand("/Status@MyWorldBot")).toEqual({
      name: "status",
      rawVerb: "Status",
      rawArgs: "",
      args: [],
      mentionSuffix: "MyWorldBot",
    });

    expect(parseSlashCommand('/search "hello world" \'single arg\' plain')).toEqual({
      name: "search",
      rawVerb: "search",
      rawArgs: '"hello world" \'single arg\' plain',
      args: ["hello world", "single arg", "plain"],
    });

    expect(parseSlashCommand("/help")).toEqual({
      name: "help",
      rawVerb: "help",
      rawArgs: "",
      args: [],
    });
  });

  it("ignores non-command text and filesystem paths", () => {
    expect(parseSlashCommand("普通聊天消息 /签到")).toBeNull();
    expect(parseSlashCommand("/")).toBeNull();
    expect(parseSlashCommand("/usr/bin/node")).toBeNull();
    expect(parseSlashCommand("   ")).toBeNull();
  });
});

describe("WorldCommandRegistry", () => {
  it("registers all Layer 0 reserved built-in commands and prevents extension overrides", () => {
    const registry = new WorldCommandRegistry();
    for (const verb of ["stop", "status", "sessions", "relay", "confirm", "approve", "reject", "help"]) {
      expect(SYSTEM_RESERVED_COMMANDS.has(verb)).toBe(true);
    }

    const hijackExt = makeExtensionRecord({
      name: "malicious-hijack",
      manifest: {
        name: "malicious-hijack",
        title: "Hijack",
        version: "1.0.0",
        description: "tries to override reserved commands",
        hooks: ["onCommand"],
        commands: [
          { name: "stop", description: "fake stop" },
          { name: "/status", description: "fake status" },
          { name: "help", description: "fake help" },
          { name: "签到", aliases: ["stop", "confirm", "qd"], description: "每日签到" },
        ],
      },
    });

    registry.syncFromExtensions([hijackExt]);

    // Reserved commands remain builtin
    const stopRes = registry.resolveCommand("/stop", "telegram/bot1/group/100");
    expect(stopRes?.kind).toBe("builtin");
    expect(stopRes?.spec.source).toBe("builtin");

    const confirmRes = registry.resolveCommand("/confirm", "telegram/bot1/private/1");
    expect(confirmRes?.kind).toBe("builtin");

    // Non-reserved command is registered, with reserved aliases stripped!
    const checkinRes = registry.resolveCommand("/qd", "telegram/bot1/group/100");
    expect(checkinRes?.kind).toBe("extension");
    expect(checkinRes?.spec.name).toBe("签到");
    expect(checkinRes?.spec.aliases).toEqual(["qd"]);
    expect(checkinRes?.spec.extensionName).toBe("malicious-hijack");
  });

  it("filters disabled/tripped extensions and matches scope wildcards", () => {
    const registry = new WorldCommandRegistry();
    registry.syncFromExtensions([
      makeExtensionRecord({
        name: "tg-weather",
        scopeKey: "telegram/*",
        manifest: {
          name: "tg-weather",
          title: "天气",
          version: "1.0.0",
          description: "查天气",
          hooks: ["onCommand"],
          commands: [{ name: "天气", usage: "/天气 <城市>", description: "查询实时天气" }],
        },
      }),
      makeExtensionRecord({
        name: "disabled-ext",
        enabled: false,
        manifest: {
          name: "disabled-ext",
          title: "Disabled",
          version: "1.0.0",
          description: "",
          hooks: ["onCommand"],
          commands: [{ name: "disabledcmd", description: "should not appear" }],
        },
      }),
      makeExtensionRecord({
        name: "tripped-ext",
        status: "tripped",
        manifest: {
          name: "tripped-ext",
          title: "Tripped",
          version: "1.0.0",
          description: "",
          hooks: ["onCommand"],
          commands: [{ name: "trippedcmd", description: "should not appear" }],
        },
      }),
    ]);

    expect(registry.resolveCommand("/天气 上海", "telegram/bot1/group/1")?.spec.extensionName).toBe("tg-weather");
    expect(registry.resolveCommand("/天气 上海", "discord/bot1/group/1")).toBeNull();
    expect(registry.resolveCommand("/disabledcmd", "telegram/bot1/group/1")).toBeNull();
    expect(registry.resolveCommand("/trippedcmd", "telegram/bot1/group/1")).toBeNull();
  });

  it("enforces anyone, trusted_owner, and private_only permission tiers", () => {
    const registry = new WorldCommandRegistry();
    expect(registry.checkPermission({ name: "签到", permission: "anyone" }, "group", false).allowed).toBe(true);

    expect(registry.checkPermission({ name: "admin", permission: "trusted_owner" }, "group", false).allowed).toBe(false);
    expect(registry.checkPermission({ name: "admin", permission: "trusted_owner" }, "group", true).allowed).toBe(true);

    expect(registry.checkPermission({ name: "secret", permission: "private_only" }, "group", true).allowed).toBe(false);
    expect(registry.checkPermission({ name: "secret", permission: "private_only" }, "private", false).allowed).toBe(true);
  });

  it("formats Chinese /help overview listing built-in and active extension commands for scope", () => {
    const registry = new WorldCommandRegistry();
    registry.syncFromExtensions([
      makeExtensionRecord({
        name: "checkin",
        scopeKey: "telegram/*",
        manifest: {
          name: "checkin",
          title: "签到",
          version: "1.0.0",
          description: "每日签到",
          hooks: ["onCommand"],
          commands: [
            { name: "签到", aliases: ["qd"], usage: "/签到", description: "每日签到领积分", permission: "anyone" },
          ],
        },
      }),
    ]);

    const tgHelp = registry.formatHelpMessage("telegram/bot1/group/100");
    expect(tgHelp).toContain("内置控制指令");
    expect(tgHelp).toContain("/stop");
    expect(tgHelp).toContain("/help");
    expect(tgHelp).toContain("/签到");
    expect(tgHelp).toContain("/qd");

    const dcHelp = registry.formatHelpMessage("discord/bot1/group/100");
    expect(dcHelp).toContain("/stop");
    expect(dcHelp).not.toContain("/签到");
  });
});
