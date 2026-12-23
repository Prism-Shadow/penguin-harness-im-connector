/**
 * Round 33 C18 Governance Foundation Tests:
 * - ScopePolicy (`all` / `only` / `except`) across `onEvent`, `onCommand`, `onBeforeSend`, and `wext:` buttons
 * - SQLite persistent runtime logs surviving full `WorldLiveController` restart, rolling 50-row cap, and stats
 * - Timezone-aware Cron matching + idempotent missed-window catch-up on startup
 * - Extension `data/` directory quota enforcement with oldest-archive auto-eviction and protected index files
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AmspRecord } from "@prismshadow/penguin-core";
import { MessagingHistoryRepo, openWorldDb, WorldStateRepo } from "../src/storage/index.js";
import {
  enforceExtensionDataDirQuota,
  findMissedCronCatchUpWindow,
  formatCronWindowKey,
  matchesCronExpressionInTimezone,
  writeExtensionDataFile,
  WorldControllerError,
  WorldLiveController,
  type WorldChannelEvent,
  type WorldChannelsPort,
  type WorldTaskRunnerPort,
} from "../src/engine/index.js";

interface TestInstance {
  dir: string;
  handle: ReturnType<typeof openWorldDb>;
  worldState: WorldStateRepo;
  history: MessagingHistoryRepo;
  controller: WorldLiveController;
  stopOnly: () => Promise<void>;
  cleanup: () => Promise<void>;
}

const tempDirsToClean: string[] = [];
const activeInstances: TestInstance[] = [];

async function openControllerAt(
  dir: string,
  opts?: { now?: () => number; autoReplyText?: string },
): Promise<TestInstance> {
  const handle = openWorldDb({ dataRoot: dir, skipMigration: true });
  const worldState = new WorldStateRepo(handle.db);
  const history = new MessagingHistoryRepo(handle.db);

  const listeners = new Map<string, Set<(evt: WorldChannelEvent) => void>>();
  const emit = (sessionId: string, evt: WorldChannelEvent) => {
    for (const fn of listeners.get(sessionId) ?? []) fn(evt);
  };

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

  let sessSeq = 0;
  const runner: WorldTaskRunnerPort = {
    statusOf: () => "idle",
    keepLoaded: () => {},
    async startTask(sessionId: string, _input: AmspRecord[]) {
      if (opts?.autoReplyText !== undefined) {
        setTimeout(() => {
          emit(sessionId, {
            event: "server_event",
            data: JSON.stringify({ type: "task_state", state: "running" }),
          });
          emit(sessionId, {
            event: "record",
            data: JSON.stringify({
              type: "model_msg",
              payload: { type: "text", role: "assistant", text: opts.autoReplyText },
            }),
          });
          emit(sessionId, {
            event: "server_event",
            data: JSON.stringify({ type: "task_state", state: "idle" }),
          });
        }, 5);
      }
      return { sessionId, queued: false };
    },
  };

  const controller = new WorldLiveController({
    worldState,
    messagingHistory: history,
    runner,
    channels,
    dataRoot: dir,
    ...(opts?.now ? { now: opts.now } : {}),
    createSession: async (args) => ({
      sessionId: `sess-gov-${++sessSeq}`,
      projectId: args.projectId,
      agentId: args.agentId,
    }),
  });
  await controller.start();

  const stopOnly = async () => {
    await controller.stopAsync();
    try {
      handle.close();
    } catch {
      // ignore already closed
    }
  };

  const inst: TestInstance = {
    dir,
    handle,
    worldState,
    history,
    controller,
    stopOnly,
    cleanup: async () => {
      await stopOnly();
    },
  };
  activeInstances.push(inst);
  return inst;
}

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirsToClean.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeInstances.length > 0) {
    await activeInstances.pop()!.cleanup();
  }
  while (tempDirsToClean.length > 0) {
    const dir = tempDirsToClean.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore transient Windows lock
    }
  }
});

describe("Round 33 C18 — Extension Governance Foundation", () => {
  it("enforces scopePolicy (only / except / all) across onEvent, onCommand, onBeforeSend, and wext: buttons", async () => {
    const dir = makeTempDir("world-ext-r33-scope-");
    const inst = await openControllerAt(dir);
    const mgr = inst.controller.getExtensionManager();

    const scopeA = "telegram/bot-sp/group/-1001";
    const scopeB = "telegram/bot-sp/group/-1002";

    await mgr.saveExtensionSource({
      name: "scoped-gov",
      scopeKey: "*",
      sourceCode: `export default {
        name: "scoped-gov",
        title: "Scoped Governance",
        commands: [{ name: "govping", description: "Governance ping" }],
        async onCommand(cmd, ctx) {
          return ctx.reply("cmd:" + ctx.scopeKey);
        },
        async onEvent(event, ctx) {
          if (event.kind === "interaction" && event.subType === "button") {
            return ctx.reply("btn:" + (event.rawMeta?.buttonId || "") + "@" + ctx.scopeKey);
          }
          if (event.text === "hello-gov") {
            return ctx.reply("evt:" + ctx.scopeKey);
          }
          return { action: "next" };
        },
        async onBeforeSend(payload) {
          return { action: "modify", textOverride: "[gov] " + payload.text };
        },
      };`,
    });

    const probeAllFour = async (scopeKey: string, suffix: string) => {
      const chatId = scopeKey.split("/").pop() ?? "-1";
      const evtRes = await mgr.dispatchPreGateEvent({
        kind: "message",
        subType: "text",
        eventId: `ev_${suffix}`,
        platform: "telegram",
        botId: "bot-sp",
        scopeKey,
        chatId,
        chatKind: "group",
        senderId: "u1",
        senderTrustTier: "trusted_controller",
        text: "hello-gov",
        timestamp: new Date().toISOString(),
      });
      const cmdRes = await mgr.dispatchPreGateEvent({
        kind: "message",
        subType: "text",
        eventId: `cmd_${suffix}`,
        platform: "telegram",
        botId: "bot-sp",
        scopeKey,
        chatId,
        chatKind: "group",
        senderId: "u1",
        senderTrustTier: "trusted_controller",
        text: "/govping",
        timestamp: new Date().toISOString(),
      });
      const sendRes = await mgr.dispatchBeforeSend({
        scopeKey,
        platform: "telegram",
        sessionId: "sess-1",
        bindingName: "b1",
        source: "inbound_reply",
        text: "raw",
        markdown: true,
        origin: {},
      });
      const btnRes = await inst.controller.ingestFrame({
        platform: "telegram",
        botId: "bot-sp",
        scopeKey,
        frame: {
          type: "interaction.created",
          interactionId: `btn_${suffix}`,
          callbackData: "wext:scoped-gov:act1",
          chatId,
          chatKind: "group",
          senderId: "u1",
        },
      });
      return { evtRes, cmdRes, sendRes, btnRes };
    };

    // 1. mode = "only" -> only scopeA allowed
    const updatedOnly = mgr.setExtensionScopePolicy("scoped-gov", { mode: "only", scopes: [scopeA] });
    expect(updatedOnly.scopePolicy).toEqual({ mode: "only", scopes: [scopeA] });
    expect(mgr.listCommands(scopeA).some((c) => c.name === "govping")).toBe(true);
    expect(mgr.listCommands(scopeB).some((c) => c.name === "govping")).toBe(false);

    const onlyA = await probeAllFour(scopeA, "onlyA");
    expect(onlyA.evtRes.decision).toMatchObject({ action: "reply", text: `evt:${scopeA}` });
    expect(onlyA.cmdRes.decision).toMatchObject({ action: "reply", text: `cmd:${scopeA}` });
    expect(onlyA.sendRes).toMatchObject({ action: "modify", textOverride: "[gov] raw" });
    expect(onlyA.btnRes.reason).toBe("extension_button_reply");

    const onlyB = await probeAllFour(scopeB, "onlyB");
    expect(onlyB.evtRes.handled).toBe(false);
    expect(onlyB.cmdRes.handled).toBe(false);
    expect(onlyB.sendRes.action).toBe("next");
    expect(onlyB.btnRes.reason).toBe("extension_button_scope_mismatch");

    // 2. mode = "except" -> scopeB blocked, scopeA allowed
    mgr.setExtensionScopePolicy("scoped-gov", { mode: "except", scopes: [scopeB] });
    const excA = await probeAllFour(scopeA, "excA");
    expect(excA.evtRes.decision).toMatchObject({ action: "reply", text: `evt:${scopeA}` });
    expect(excA.cmdRes.decision).toMatchObject({ action: "reply", text: `cmd:${scopeA}` });
    expect(excA.sendRes).toMatchObject({ action: "modify", textOverride: "[gov] raw" });
    expect(excA.btnRes.reason).toBe("extension_button_reply");

    const excB = await probeAllFour(scopeB, "excB");
    expect(excB.evtRes.handled).toBe(false);
    expect(excB.cmdRes.handled).toBe(false);
    expect(excB.sendRes.action).toBe("next");
    expect(excB.btnRes.reason).toBe("extension_button_scope_mismatch");

    // 3. mode = "all" -> both allowed
    mgr.setExtensionScopePolicy("scoped-gov", { mode: "all", scopes: [] });
    const allB = await probeAllFour(scopeB, "allB");
    expect(allB.evtRes.decision).toMatchObject({ action: "reply", text: `evt:${scopeB}` });
    expect(allB.cmdRes.decision).toMatchObject({ action: "reply", text: `cmd:${scopeB}` });
    expect(allB.sendRes).toMatchObject({ action: "modify", textOverride: "[gov] raw" });
    expect(allB.btnRes.reason).toBe("extension_button_reply");
  });

  it("persists runtime logs and stats in SQLite across full controller restart with rolling 50-row cap", async () => {
    const dir = makeTempDir("world-ext-r33-logs-");
    let fakeClock = Date.parse("2026-12-22T10:00:00.000Z");
    const inst1 = await openControllerAt(dir, {
      now: () => {
        fakeClock += 1_000;
        return fakeClock;
      },
      autoReplyText: "llm-summary-ok",
    });
    const mgr1 = inst1.controller.getExtensionManager();
    const scope = "telegram/bot-log/group/-500";

    await mgr1.saveExtensionSource({
      name: "persist-logger",
      sourceCode: `export default {
        name: "persist-logger",
        title: "Persistent Logger",
        commands: [{ name: "runlog", description: "Run log test" }],
        async onCommand(cmd, ctx) {
          const arg = cmd.rawArgs.trim();
          if (arg === "boom") throw new Error("log_boom");
          if (arg === "ai") {
            const res = await ctx.session.run("summarize");
            ctx.log("ai:" + res.text);
            return ctx.reply("ai-done:" + res.text);
          }
          ctx.log("step:" + arg);
          return ctx.reply("ok:" + arg);
        },
      };`,
    });

    // 52 regular invocations -> exceeds 50 rolling cap
    for (let i = 1; i <= 52; i += 1) {
      await mgr1.dispatchPreGateEvent({
        kind: "message",
        subType: "text",
        eventId: `pl_ev_${i}`,
        platform: "telegram",
        botId: "bot-log",
        scopeKey: scope,
        chatId: "-500",
        chatKind: "group",
        senderId: "u1",
        senderTrustTier: "trusted_controller",
        text: `/runlog #${i}`,
        timestamp: new Date(fakeClock).toISOString(),
      });
    }

    // 1 invocation calling ctx.session.run
    const aiRes = await mgr1.dispatchPreGateEvent({
      kind: "message",
      subType: "text",
      eventId: "pl_ev_ai",
      platform: "telegram",
      botId: "bot-log",
      scopeKey: scope,
      chatId: "-500",
      chatKind: "group",
      senderId: "u1",
      senderTrustTier: "trusted_controller",
      text: "/runlog ai",
      timestamp: new Date(fakeClock).toISOString(),
    });
    expect(aiRes.decision).toMatchObject({ action: "reply", text: "ai-done:llm-summary-ok" });

    // 1 failing invocation
    const errRes = await mgr1.dispatchPreGateEvent({
      kind: "message",
      subType: "text",
      eventId: "pl_ev_err",
      platform: "telegram",
      botId: "bot-log",
      scopeKey: scope,
      chatId: "-500",
      chatKind: "group",
      senderId: "u1",
      senderTrustTier: "trusted_controller",
      text: "/runlog boom",
      timestamp: new Date(fakeClock).toISOString(),
    });
    expect(errRes.error).toContain("log_boom");

    // Full stop & close SQLite DB, then reopen brand-new WorldLiveController on same dir
    await inst1.stopOnly();
    const inst2 = await openControllerAt(dir);
    const mgr2 = inst2.controller.getExtensionManager();

    const logs = mgr2.listExtensionLogs("persist-logger");
    expect(logs).toHaveLength(50);
    expect(logs[0]?.ok).toBe(false);
    expect(logs[0]?.action).toBe("error");
    expect(logs[0]?.error).toContain("log_boom");
    expect(logs[1]?.ok).toBe(true);
    expect(logs[1]?.sessionRuns).toBe(1);
    expect(logs[1]?.logs).toContain("ai:llm-summary-ok");
    expect(logs[2]?.detail).toContain("ok:#52");

    const stats = mgr2.getExtensionLogStats("persist-logger");
    expect(stats.totalRuns).toBe(50);
    expect(stats.totalSessionRuns).toBe(1);
    expect(stats.errorRuns).toBe(1);
    expect(stats.avgDurationMs).toBeGreaterThanOrEqual(0);
    expect(typeof stats.lastRunAt).toBe("string");

    // Deleting extension also removes persisted logs and schedule runs
    await mgr2.deleteExtension("persist-logger");
    expect(mgr2.listExtensionLogs("persist-logger")).toHaveLength(0);
    expect(mgr2.getExtensionLogStats("persist-logger").totalRuns).toBe(0);
  });

  it("matches cron expressions in IANA timezones and runs missed catch-up once within catchUpWindowMs", async () => {
    // 2026-12-22T01:00:00Z = 09:00 Asia/Shanghai (UTC+8), 20:00 Dec 21 America/New_York (UTC-5)
    const shanghaiNineAm = Date.parse("2026-12-22T01:00:00.000Z");
    expect(matchesCronExpressionInTimezone("0 9 * * *", shanghaiNineAm, "Asia/Shanghai")).toBe(true);
    expect(matchesCronExpressionInTimezone("0 9 * * *", shanghaiNineAm, "UTC")).toBe(false);
    expect(matchesCronExpressionInTimezone("0 20 * * *", shanghaiNineAm, "America/New_York")).toBe(true);
    expect(formatCronWindowKey(shanghaiNineAm, "Asia/Shanghai")).toBe("2026-12-22T09:00@Asia/Shanghai");

    // Pure catch-up window checks
    const at1130Shanghai = Date.parse("2026-12-22T03:30:00.000Z");
    expect(
      findMissedCronCatchUpWindow({
        cron: "0 9 * * *",
        nowMs: at1130Shanghai,
        timezone: "Asia/Shanghai",
        catchUpWindowMs: 6 * 3_600_000,
      }),
    ).toBe("2026-12-22T09:00@Asia/Shanghai");
    expect(
      findMissedCronCatchUpWindow({
        cron: "0 9 * * *",
        nowMs: at1130Shanghai,
        lastWindowKey: "2026-12-22T09:00@Asia/Shanghai",
        timezone: "Asia/Shanghai",
        catchUpWindowMs: 6 * 3_600_000,
      }),
    ).toBeNull();
    // Outside 2h catch-up window (2.5h late)
    expect(
      findMissedCronCatchUpWindow({
        cron: "0 9 * * *",
        nowMs: at1130Shanghai,
        timezone: "Asia/Shanghai",
        catchUpWindowMs: 2 * 3_600_000,
      }),
    ).toBeNull();

    // End-to-end startup catch-up across controller restarts
    const dir = makeTempDir("world-ext-r33-cron-");
    const inst0 = await openControllerAt(dir, { now: () => Date.parse("2026-12-22T00:00:00.000Z") });
    const mgr0 = inst0.controller.getExtensionManager();

    await mgr0.saveExtensionSource({
      name: "daily-catchup",
      sourceCode: `export default {
        name: "daily-catchup",
        title: "Daily Catch-Up",
        schedules: [
          { id: "morning-ok", cron: "0 9 * * *", timezone: "Asia/Shanghai", catchUpWindowMs: ${6 * 3_600_000} },
          { id: "morning-stale", cron: "0 9 * * *", timezone: "Asia/Shanghai", catchUpWindowMs: ${2 * 3_600_000} },
        ],
        async onSchedule(payload, ctx) {
          await ctx.kv.incr("runs:" + payload.scheduleId, 1, "*");
          await ctx.kv.set("lastWindow:" + payload.scheduleId, payload.windowKey || "", "*");
          return { action: "next" };
        },
      };`,
    });
    await inst0.stopOnly();

    // Restart #1 at 11:30 Asia/Shanghai (2.5h after 09:00): morning-ok catches up ONCE, morning-stale skipped
    const inst1 = await openControllerAt(dir, { now: () => at1130Shanghai });
    expect(inst1.worldState.getExtensionKv("daily-catchup", "*", "runs:morning-ok")).toBe(1);
    expect(inst1.worldState.getExtensionKv("daily-catchup", "*", "lastWindow:morning-ok")).toBe(
      "2026-12-22T09:00@Asia/Shanghai",
    );
    expect(inst1.worldState.getExtensionKv("daily-catchup", "*", "runs:morning-stale")).toBeUndefined();
    expect(inst1.worldState.getExtensionScheduleRun("daily-catchup", "morning-ok")?.windowKey).toBe(
      "2026-12-22T09:00@Asia/Shanghai",
    );
    await inst1.stopOnly();

    // Restart #2 at 12:00 Asia/Shanghai: already ran for 09:00 window -> MUST NOT re-run
    const at1200Shanghai = Date.parse("2026-12-22T04:00:00.000Z");
    const inst2 = await openControllerAt(dir, { now: () => at1200Shanghai });
    expect(inst2.worldState.getExtensionKv("daily-catchup", "*", "runs:morning-ok")).toBe(1);
    expect(inst2.worldState.getExtensionKv("daily-catchup", "*", "runs:morning-stale")).toBeUndefined();
  });

  it("enforces data/ quota by auto-evicting oldest archive files while preserving protected index files", () => {
    const dir = makeTempDir("world-ext-r33-quota-");
    const dataDir = path.join(dir, "data");
    fs.mkdirSync(path.join(dataDir, "digests"), { recursive: true });

    const writeTimed = (rel: string, content: string, ageSec: number) => {
      const full = path.join(dataDir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, "utf8");
      const t = new Date(Date.now() - ageSec * 1000);
      fs.utimesSync(full, t, t);
    };

    // Protected files (even though oldest!) must NEVER be evicted
    writeTimed("digests/latest.json", "L".repeat(40), 1000);
    writeTimed("index.jsonl", "I".repeat(40), 950);
    // Evictable archive files (oldest -> newest)
    writeTimed("digests/2026-12-01.md", "A".repeat(60), 500);
    writeTimed("digests/2026-12-02.md", "B".repeat(60), 300);
    writeTimed("digests/2026-12-03.md", "C".repeat(60), 100);

    // Current total = 260B across 5 files. Write 60B with maxTotalBytes=220, maxFiles=4.
    // Should evict 2026-12-01.md (60B) AND 2026-12-02.md (60B) -> 260 - 120 + 60 = 200B <= 220B, 4 files <= 4.
    const info = writeExtensionDataFile(
      dataDir,
      "digest-ext",
      "digests/2026-12-04.md",
      "D".repeat(60),
      { maxTotalBytes: 220, maxFiles: 4 },
    );
    expect(info.relPath).toBe("digests/2026-12-04.md");
    expect(fs.existsSync(path.join(dataDir, "digests/latest.json"))).toBe(true);
    expect(fs.existsSync(path.join(dataDir, "index.jsonl"))).toBe(true);
    expect(fs.existsSync(path.join(dataDir, "digests/2026-12-01.md"))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, "digests/2026-12-02.md"))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, "digests/2026-12-03.md"))).toBe(true);
    expect(fs.existsSync(path.join(dataDir, "digests/2026-12-04.md"))).toBe(true);

    // When protected files + incoming file still exceed maxTotalBytes, throws data_dir_quota_exceeded
    let caught: unknown;
    try {
      enforceExtensionDataDirQuota(dataDir, "digests/huge.md", 150, { maxTotalBytes: 200, maxFiles: 10 });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(WorldControllerError);
    expect((caught as WorldControllerError).code).toBe("data_dir_quota_exceeded");
    // Protected files must still be intact even when quota fails
    expect(fs.existsSync(path.join(dataDir, "digests/latest.json"))).toBe(true);
    expect(fs.existsSync(path.join(dataDir, "index.jsonl"))).toBe(true);
  });
});
