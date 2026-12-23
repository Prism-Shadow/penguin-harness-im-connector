/**
 * Comprehensive unit & integration tests for Round 32 C13 Foundation:
 * - Atomic `ctx.kv.incr` (SQLite upsert, concurrent increments, non-numeric reset, dry-run isolation)
 * - `ctx.scopes(filter)` (bound + discovered aggregation, platform & enabledOnly filters, online flag)
 * - `manifest.priority` ordering & `manifest.observe: true` non-short-circuiting observer mode
 * - `ctx.history` default platform system-noise filtering & `includeSystemNoise: true` opt-in
 * - Stateful multi-step `dryRunExtension({ steps: [...] })`, `mockSessionText`, and button interaction dry-run
 * - 50-entry per-extension persistent runtime log ring buffer (`listExtensionLogs`, `clearExtensionLogs`)
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AmspRecord } from "@prismshadow/penguin-core";
import { MessagingHistoryRepo, openWorldDb, WorldStateRepo } from "../src/storage/index.js";
import {
  WorldLiveController,
  type WorldChannelEvent,
  type WorldChannelsPort,
  type WorldTaskRunnerPort,
} from "../src/engine/index.js";

interface Harness {
  dir: string;
  worldState: WorldStateRepo;
  history: MessagingHistoryRepo;
  controller: WorldLiveController;
  cleanup: () => Promise<void>;
}

const activeHarnesses: Harness[] = [];

async function createHarness(): Promise<Harness> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "world-ext-r32-c13-"));
  const handle = openWorldDb({ dataRoot: dir, skipMigration: true });
  const worldState = new WorldStateRepo(handle.db);
  const history = new MessagingHistoryRepo(handle.db);

  const listeners = new Map<string, Set<(evt: WorldChannelEvent) => void>>();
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
    async startTask(sessionId: string, _input: AmspRecord[]) {
      return { sessionId, queued: false };
    },
  };

  const controller = new WorldLiveController({
    worldState,
    messagingHistory: history,
    runner,
    channels,
    dataRoot: dir,
  });
  await controller.start();

  const harness: Harness = {
    dir,
    worldState,
    history,
    controller,
    cleanup: async () => {
      await controller.stopAsync();
      try {
        handle.close();
      } catch {
        // ignore
      }
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore transient Windows file lock
      }
    },
  };
  activeHarnesses.push(harness);
  return harness;
}

afterEach(async () => {
  while (activeHarnesses.length > 0) {
    await activeHarnesses.pop()!.cleanup();
  }
});

describe("Round 32 C13 — Extension Runtime Core Foundation", () => {
  it("supports atomic ctx.kv.incr persistence, concurrent increments, non-numeric recovery, and dryRun isolation", async () => {
    const h = await createHarness();
    const mgr = h.controller.getExtensionManager();
    const scope = "telegram/bot-kv/group/-100";

    // Direct L1 atomic SQLite checks (missing, positive, negative, non-numeric reset)
    expect(h.worldState.incrExtensionKv("counter-ext", scope, "hits", 1).value).toBe(1);
    expect(h.worldState.incrExtensionKv("counter-ext", scope, "hits", 4).value).toBe(5);
    expect(h.worldState.incrExtensionKv("counter-ext", scope, "hits", -2).value).toBe(3);

    h.worldState.setExtensionKv("counter-ext", scope, "bad_str", "not-a-number");
    expect(h.worldState.incrExtensionKv("counter-ext", scope, "bad_str", 7).value).toBe(7);

    h.worldState.setExtensionKv("counter-ext", scope, "bad_bool", true);
    expect(h.worldState.incrExtensionKv("counter-ext", scope, "bad_bool", 2).value).toBe(2);

    // Worker-side ctx.kv.incr via live command & concurrent invocations
    await mgr.saveExtensionSource({
      name: "counter-ext",
      sourceCode: `export default {
        name: "counter-ext",
        title: "Counter",
        commands: [{ name: "bump", description: "Increment counter" }],
        async onCommand(cmd, ctx) {
          const delta = Number(cmd.args?.[0] ?? 1);
          const count = await ctx.kv.incr("clicks", Number.isFinite(delta) ? delta : 1);
          if (typeof count !== "number") throw new Error("expected number from ctx.kv.incr");
          return ctx.reply("clicks=" + count);
        },
      };`,
    });

    const makeEvt = (idx: number) => ({
      kind: "message" as const,
      subType: "text" as const,
      eventId: `ev_${idx}`,
      platform: "telegram" as const,
      botId: "bot-kv",
      scopeKey: scope,
      chatId: "-100",
      chatKind: "group" as const,
      senderId: "u1",
      senderTrustTier: "trusted_controller" as const,
      text: "/bump 1",
      timestamp: new Date().toISOString(),
    });

    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) => mgr.dispatchPreGateEvent(makeEvt(i))),
    );
    expect(results.every((r) => r.handled && r.decision.action === "reply")).toBe(true);
    expect(h.worldState.getExtensionKv("counter-ext", scope, "clicks")).toBe(6);

    // Dry-run increment must see 6 -> 11 ephemerally without mutating live KV (stays 6)
    const dry = await mgr.dryRunExtension("counter-ext", {
      scopeKey: scope,
      text: "/bump 5",
    });
    expect(dry.ok).toBe(true);
    expect(dry.repliedText).toBe("clicks=11");
    expect(h.worldState.getExtensionKv("counter-ext", scope, "clicks")).toBe(6);
  });

  it("enumerates bound and discovered scopes via ctx.scopes(filter) with platform and enabledOnly filters", async () => {
    const h = await createHarness();
    const mgr = h.controller.getExtensionManager();

    h.worldState.upsertBinding({
      name: "tg-main",
      scopeKey: "telegram/tg1/group/-1001",
      sessionId: "sess-1",
      botId: "tg1",
      platform: "telegram",
      chatKind: "group",
      chatLabel: "TG Dev Group",
      enabled: true,
    });
    h.worldState.upsertBinding({
      name: "fs-disabled",
      scopeKey: "feishu/fs1/group/oc_99",
      sessionId: "sess-2",
      botId: "fs1",
      platform: "feishu",
      chatKind: "group",
      chatLabel: "Feishu Muted",
      enabled: false,
    });
    h.worldState.upsertDiscoveredScope({
      scopeKey: "feishu/fs1/group/oc_new",
      platform: "feishu",
      botId: "fs1",
      chatKind: "group",
      chatLabel: "Feishu Discovered",
      whitelistHint: "hint",
      seenAt: new Date().toISOString(),
    });

    await mgr.saveExtensionSource({
      name: "scope-lister",
      sourceCode: `export default {
        name: "scope-lister",
        title: "Scope Lister",
        commands: [{ name: "scopes", description: "List scopes" }],
        async onCommand(cmd, ctx) {
          const all = await ctx.scopes();
          const feishuOnly = await ctx.scopes({ platform: "feishu" });
          const enabledOnly = await ctx.scopes({ enabledOnly: true });
          return ctx.reply(JSON.stringify({ all, feishuOnly, enabledOnly }));
        },
      };`,
    });

    const dry = await mgr.dryRunExtension("scope-lister", { text: "/scopes" });
    expect(dry.ok).toBe(true);
    const parsed = JSON.parse(dry.repliedText ?? "{}") as {
      all: Array<{ scopeKey: string; bound: boolean; enabled: boolean; online?: boolean }>;
      feishuOnly: Array<{ scopeKey: string; platform: string }>;
      enabledOnly: Array<{ scopeKey: string; enabled: boolean }>;
    };

    expect(parsed.all.map((s) => s.scopeKey)).toEqual([
      "feishu/fs1/group/oc_99",
      "feishu/fs1/group/oc_new",
      "telegram/tg1/group/-1001",
    ]);
    const discoveredItem = parsed.all.find((s) => s.scopeKey === "feishu/fs1/group/oc_new");
    expect(discoveredItem?.bound).toBe(false);
    expect(discoveredItem?.enabled).toBe(false);
    expect(typeof discoveredItem?.online).toBe("boolean");

    expect(parsed.feishuOnly.map((s) => s.scopeKey)).toEqual([
      "feishu/fs1/group/oc_99",
      "feishu/fs1/group/oc_new",
    ]);
    expect(parsed.enabledOnly.map((s) => s.scopeKey)).toEqual(["telegram/tg1/group/-1001"]);
  });

  it("enforces manifest.priority ordering and non-short-circuiting observe: true mode", async () => {
    const h = await createHarness();
    const mgr = h.controller.getExtensionManager();
    const scope = "telegram/bot-p/group/-200";

    // Low-priority responder (default 100) saved FIRST to prove priority beats creation order
    await mgr.saveExtensionSource({
      name: "ext-responder",
      sourceCode: `export default {
        name: "ext-responder",
        title: "Responder",
        priority: 100,
        async onEvent(ev, ctx) {
          const order = (await ctx.kv.get("order", "*")) || [];
          order.push("responder");
          await ctx.kv.set("order", order, "*");
          return ctx.reply("handled-by-responder:" + ev.text);
        },
      };`,
    });

    // High-priority observer (priority 10, observe: true) tries to reply & drop, must NOT hijack pipeline
    await mgr.saveExtensionSource({
      name: "ext-observer",
      sourceCode: `export default {
        name: "ext-observer",
        title: "Observer",
        priority: 10,
        observe: true,
        async onEvent(ev, ctx) {
          const count = await ctx.kv.incr("seen", 1);
          await ctx.kv.set("lastText", ev.text);
          // Even if an observer returns reply(), observe: true must let downstream extensions run
          return ctx.reply("observer-should-not-hijack:" + count);
        },
      };`,
    });

    // Mid-priority modifier (priority 50) runs after observer(10) and before responder(100)
    await mgr.saveExtensionSource({
      name: "ext-tagger",
      sourceCode: `export default {
        name: "ext-tagger",
        title: "Tagger",
        priority: 50,
        async onEvent(ev) {
          return { action: "modify", textOverride: "[tagged]" + (ev.text ?? "") };
        },
      };`,
    });

    expect(h.worldState.findExtension("ext-observer")?.manifest.priority).toBe(10);
    expect(h.worldState.findExtension("ext-observer")?.manifest.observe).toBe(true);

    const dispatched = await mgr.dispatchPreGateEvent({
      kind: "message",
      subType: "text",
      eventId: "ev_prio_1",
      platform: "telegram",
      botId: "bot-p",
      scopeKey: scope,
      chatId: "-200",
      chatKind: "group",
      senderId: "u2",
      senderTrustTier: "untrusted_member",
      text: "hello world",
      timestamp: new Date().toISOString(),
    });

    expect(dispatched.handled).toBe(true);
    expect(dispatched.extName).toBe("ext-responder");
    expect(dispatched.decision.action).toBe("reply");
    if (dispatched.decision.action === "reply") {
      expect(dispatched.decision.text).toBe("handled-by-responder:[tagged]hello world");
    }
    // Wait for background observe: true task to settle, then verify its side effects persisted
    await mgr.flushObserveTasks();
    expect(h.worldState.getExtensionKv("ext-observer", scope, "seen")).toBe(1);
    expect(h.worldState.getExtensionKv("ext-observer", scope, "lastText")).toBe("hello world");
  });

  it("filters platform system-noise messages by default in ctx.history and restores them with includeSystemNoise: true", async () => {
    const h = await createHarness();
    const mgr = h.controller.getExtensionManager();
    const scope = "feishu/bot-fs/group/oc_clean";

    h.history.setPolicy(scope, { retain: true, maxMessages: 100, ttlMs: 86_400_000 });
    const now = Date.now();
    h.history.append({
      scopeKey: scope,
      eventId: "m1",
      platform: "feishu",
      senderId: "u1",
      senderLabel: "Alice",
      direction: "inbound",
      body: "Hello real discussion",
      createdAtMs: now - 4000,
    });
    h.history.append({
      scopeKey: scope,
      eventId: "m2",
      platform: "feishu",
      senderId: "bot",
      direction: "outbound",
      body: "请升级至最新版本客户端，以查看内容",
      createdAtMs: now - 3000,
    });
    h.history.append({
      scopeKey: scope,
      eventId: "m3",
      platform: "feishu",
      senderId: "u2",
      direction: "inbound",
      body: "This message was recalled",
      createdAtMs: now - 2000,
    });
    h.history.append({
      scopeKey: scope,
      eventId: "m4",
      platform: "feishu",
      senderId: "bot",
      direction: "outbound",
      body: '{"template":"blue","header":{"title":"card"}}',
      createdAtMs: now - 1000,
    });

    await mgr.saveExtensionSource({
      name: "hist-inspector",
      sourceCode: `export default {
        name: "hist-inspector",
        title: "History Inspector",
        commands: [{ name: "hist", description: "Check history" }],
        async onCommand(cmd, ctx) {
          const clean = await ctx.history({ limit: 20 });
          const raw = await ctx.history({ limit: 20, includeSystemNoise: true });
          return ctx.reply(JSON.stringify({
            cleanBodies: clean.messages.map((m) => m.body),
            rawBodies: raw.messages.map((m) => m.body),
          }));
        },
      };`,
    });

    const dry = await mgr.dryRunExtension("hist-inspector", {
      scopeKey: scope,
      platform: "feishu",
      text: "/hist",
    });
    expect(dry.ok).toBe(true);
    const parsed = JSON.parse(dry.repliedText ?? "{}") as {
      cleanBodies: string[];
      rawBodies: string[];
    };
    expect(parsed.cleanBodies).toEqual(["Hello real discussion"]);
    expect(parsed.rawBodies).toHaveLength(4);
    expect(parsed.rawBodies).toContain("请升级至最新版本客户端，以查看内容");
    expect(parsed.rawBodies).toContain("This message was recalled");
  });

  it("supports multi-step stateful dryRunExtension with shared ephemeral KV/files, mockSessionText, and button interactions", async () => {
    const h = await createHarness();
    const mgr = h.controller.getExtensionManager();
    const scope = "telegram/bot-dry/group/-300";

    await mgr.saveExtensionSource({
      name: "stateful-ext",
      sourceCode: `export default {
        name: "stateful-ext",
        title: "Stateful DryRun",
        commands: [
          { name: "init", description: "Init KV and file" },
          { name: "inspect", description: "Read KV, file, and mocked session" },
        ],
        async onCommand(cmd, ctx) {
          if (cmd.name === "init") {
            const c = await ctx.kv.incr("stepCount", 2);
            if (typeof c !== "number") throw new Error("expected number from dryRun ctx.kv.incr");
            await ctx.files.write("notes/run.txt", "draft-v1:" + c);
            ctx.log("step1-wrote");
            return ctx.reply("init-ok:" + c);
          }
          if (cmd.name === "inspect") {
            const c = await ctx.kv.incr("stepCount", 3);
            if (typeof c !== "number") throw new Error("expected number from dryRun ctx.kv.incr");
            const fileText = await ctx.files.read("notes/run.txt");
            const llm = await ctx.session.run({ prompt: "Summarize draft" });
            const parsed = JSON.parse(llm.text);
            ctx.log("step2-read");
            return ctx.reply("count=" + c + "|file=" + fileText + "|summary=" + parsed.summary);
          }
        },
        async onEvent(ev, ctx) {
          if (ev.kind === "interaction" && ev.subType === "button") {
            return ctx.reply("btn=" + ev.rawMeta?.buttonId + "|msg=" + ev.targetMessageId);
          }
        },
      };`,
    });

    const batch = await mgr.dryRunExtension("stateful-ext", {
      scopeKey: scope,
      steps: [
        { text: "/init" },
        { text: "/inspect", mockSessionText: JSON.stringify({ summary: "all-good" }) },
        { buttonId: "approve_42", targetMessageId: "msg_99", rawMeta: { extra: true } },
      ],
    });

    expect(batch.ok).toBe(true);
    expect(batch.sideEffects).toBe(false);
    expect(batch.steps).toHaveLength(3);
    expect(batch.steps?.[0]?.repliedText).toBe("init-ok:2");
    expect(batch.steps?.[1]?.repliedText).toBe("count=5|file=draft-v1:2|summary=all-good");
    expect(batch.steps?.[1]?.logs.some((l) => l.includes("[dryRun:session.run:mock]"))).toBe(true);
    expect(batch.steps?.[2]?.repliedText).toBe("btn=approve_42|msg=msg_99");
    expect(batch.repliedText).toBe("btn=approve_42|msg=msg_99");

    // Live KV and disk data directory MUST remain completely untouched after dry-run batch!
    expect(h.worldState.getExtensionKv("stateful-ext", scope, "stepCount")).toBeUndefined();
    expect(mgr.readDataFile("stateful-ext", "notes/run.txt")).toBeNull();
  });

  it("records up to 50 runtime log entries per extension including ctx.log, duration, and errors", async () => {
    const h = await createHarness();
    const mgr = h.controller.getExtensionManager();
    const scope = "telegram/bot-log/group/-400";

    await mgr.saveExtensionSource({
      name: "logger-ext",
      sourceCode: `export default {
        name: "logger-ext",
        title: "Logger",
        commands: [{ name: "ping", description: "Ping or boom" }],
        async onCommand(cmd, ctx) {
          if (cmd.rawArgs.trim() === "boom") {
            throw new Error("intentional_boom");
          }
          ctx.log("ping:" + cmd.rawArgs.trim());
          return ctx.reply("pong:" + cmd.rawArgs.trim());
        },
      };`,
    });

    // Trigger 52 successful invocations + 1 error -> rolling cap is 50
    for (let i = 1; i <= 52; i += 1) {
      await mgr.dispatchPreGateEvent({
        kind: "message",
        subType: "text",
        eventId: `log_ev_${i}`,
        platform: "telegram",
        botId: "bot-log",
        scopeKey: scope,
        chatId: "-400",
        chatKind: "group",
        senderId: "u1",
        senderTrustTier: "trusted_controller",
        text: `/ping #${i}`,
        timestamp: new Date().toISOString(),
      });
    }
    const errRes = await mgr.dispatchPreGateEvent({
      kind: "message",
      subType: "text",
      eventId: "log_ev_boom",
      platform: "telegram",
      botId: "bot-log",
      scopeKey: scope,
      chatId: "-400",
      chatKind: "group",
      senderId: "u1",
      senderTrustTier: "trusted_controller",
      text: "/ping boom",
      timestamp: new Date().toISOString(),
    });
    expect(errRes.error).toContain("intentional_boom");

    const logs = mgr.listExtensionLogs("logger-ext");
    expect(logs).toHaveLength(50);
    // Newest entry is the error
    expect(logs[0]?.ok).toBe(false);
    expect(logs[0]?.action).toBe("error");
    expect(logs[0]?.error).toContain("intentional_boom");
    expect(typeof logs[0]?.durationMs).toBe("number");
    // Next entry is #52 with ctx.log captured
    expect(logs[1]?.ok).toBe(true);
    expect(logs[1]?.action).toBe("reply");
    expect(logs[1]?.logs).toContain("ping:#52");
    expect(logs[1]?.detail).toContain("pong:#52");

    // Limit parameter & clearExtensionLogs
    expect(mgr.listExtensionLogs("logger-ext", 5)).toHaveLength(5);
    mgr.clearExtensionLogs("logger-ext");
    expect(mgr.listExtensionLogs("logger-ext")).toHaveLength(0);
  });
});
