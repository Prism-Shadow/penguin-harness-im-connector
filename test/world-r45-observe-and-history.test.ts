/**
 * Round 45 Tests — Non-Blocking Background `observe: true` & Pre-Extension Inbound History:
 * 1. Slow `observe: true` extensions run asynchronously in the background without blocking
 *    `dispatchPreGateEvent` or downstream extensions/main Agent, while still persisting KV
 *    and draining cleanly via `flushObserveTasks()`.
 * 2. Throwing `observe: true` extensions never crash or delay the main pipeline.
 * 3. Inbound messages in bound scopes with `retainHistory: true` are persisted to local
 *    `messaging_history_messages` BEFORE `runExtensionPreGate`, so extension `drop` or
 *    `reply` short-circuits never cause user utterances to vanish from group history
 *    (sensitive/control commands remain excluded).
 * 4. Built-in `room-sense` yields immediately on `event.mentioned === true` and does not
 *    drop when `reaction.add` returns `{ ok: false }` (e.g. platforms without reaction support).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { MessagingHistoryRepo, WorldStateRepo, openWorldDb } from "../src/storage/index.js";
import { WorldLiveController } from "../src/engine/index.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function createHarness() {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "world-r45-obs-"));
  const dbHandle = openWorldDb(":memory:");
  const worldState = new WorldStateRepo(dbHandle.db);
  const messagingHistory = new MessagingHistoryRepo(dbHandle.db);

  const taskCalls: Array<{ sessionId: string }> = [];
  const controller = new WorldLiveController({
    worldState,
    messagingHistory,
    dataRoot,
    runner: {
      statusOf: () => "idle",
      startTask: async (sessionId: string) => {
        taskCalls.push({ sessionId });
        return { sessionId, queued: false };
      },
      keepLoaded: () => {},
      ensureLoaded: async () => {},
    },
    channels: { get: () => ({ subscribe: () => () => {} }) },
  });
  await controller.start();

  cleanups.push(async () => {
    await controller.stopAsync();
    dbHandle.close();
    fs.rmSync(dataRoot, { recursive: true, force: true });
  });

  return { dataRoot, worldState, messagingHistory, controller, taskCalls };
}

describe("Round 45 — Non-Blocking observe: true & Pre-Extension Inbound History", () => {
  it("runs slow observe: true extensions in the background without blocking dispatchPreGateEvent", async () => {
    const h = await createHarness();
    const mgr = h.controller.getExtensionManager()!;
    const scope = "qq/bot1/group/G_ASYNC";

    // Slow observer (priority 10, observe: true) sleeps 280ms before writing KV
    await mgr.saveExtensionSource({
      name: "slow-observer",
      sourceCode: `export default {
        name: "slow-observer",
        title: "Slow Observer",
        priority: 10,
        observe: true,
        async onEvent(ev, ctx) {
          await new Promise((r) => setTimeout(r, 280));
          await ctx.kv.set("observedText", ev.text);
          return { action: "drop", reason: "must_be_ignored" };
        },
      };`,
    });

    // Fast responder (priority 100) runs right away
    await mgr.saveExtensionSource({
      name: "fast-responder",
      sourceCode: `export default {
        name: "fast-responder",
        title: "Fast Responder",
        priority: 100,
        async onEvent(ev, ctx) {
          return ctx.reply("fast:" + ev.text);
        },
      };`,
    });

    const t0 = Date.now();
    const res = await mgr.dispatchPreGateEvent({
      kind: "message",
      subType: "text",
      eventId: "ev_bg_1",
      platform: "qq",
      botId: "bot1",
      scopeKey: scope,
      chatId: "G_ASYNC",
      chatKind: "group",
      senderId: "u1",
      senderTrustTier: "trusted_controller",
      text: "ping-fast",
      timestamp: new Date().toISOString(),
    });
    const elapsedMs = Date.now() - t0;

    expect(res.handled).toBe(true);
    expect(res.extName).toBe("fast-responder");
    expect(res.decision.action).toBe("reply");
    // Must return well before the 280ms background observer completes
    expect(elapsedMs).toBeLessThan(180);

    // Wait for background observer to settle and confirm its KV side effect persisted
    await mgr.flushObserveTasks();
    expect(h.worldState.getExtensionKv("slow-observer", scope, "observedText")).toBe("ping-fast");
  });

  it("isolates throwing observe: true extensions so main pipeline still succeeds immediately", async () => {
    const h = await createHarness();
    const mgr = h.controller.getExtensionManager()!;
    const scope = "qq/bot1/group/G_ERR";

    await mgr.saveExtensionSource({
      name: "broken-observer",
      sourceCode: `export default {
        name: "broken-observer",
        title: "Broken Observer",
        priority: 5,
        observe: true,
        async onEvent() {
          throw new Error("boom in background observer");
        },
      };`,
    });

    const res = await mgr.dispatchPreGateEvent({
      kind: "message",
      subType: "text",
      eventId: "ev_bg_err_1",
      platform: "qq",
      botId: "bot1",
      scopeKey: scope,
      chatId: "G_ERR",
      chatKind: "group",
      senderId: "u1",
      senderTrustTier: "untrusted_member",
      text: "hello",
      timestamp: new Date().toISOString(),
    });

    expect(res.handled).toBe(false);
    expect(res.decision.action).toBe("next");
    await expect(mgr.flushObserveTasks()).resolves.toBeUndefined();
  });

  it("records inbound group history BEFORE pre_gate extension drop/reply while still skipping control commands", async () => {
    const h = await createHarness();
    const mgr = h.controller.getExtensionManager()!;
    const scopeKey = "telegram/bot_hist/group/-5001";

    h.worldState.upsertBinding({
      name: "bind_hist",
      platform: "telegram",
      botId: "bot_hist",
      scopeKey,
      chatKind: "group",
      chatLabel: "历史留痕测试群",
      sessionId: "sess_hist_1",
      on: "mention",
      observe: false,
      back: "reply",
      emit: "final",
      enabled: true,
    });
    h.messagingHistory.setPolicy(scopeKey, { retain: true });

    // Extension that drops any message containing "dropme"
    await mgr.saveExtensionSource({
      name: "dropper-ext",
      sourceCode: `export default {
        name: "dropper-ext",
        title: "Dropper",
        async onEvent(ev) {
          if ((ev.text || "").includes("dropme")) {
            return { action: "drop", reason: "test_dropped" };
          }
          return { action: "next" };
        },
      };`,
    });

    // 1. Message dropped by extension must STILL be preserved in local messaging history
    const dropRes = await h.controller.ingestFrame({
      platform: "telegram",
      botId: "bot_hist",
      scopeKey,
      frame: {
        message: {
          message_id: 101,
          date: Math.floor(Date.now() / 1000),
          chat: { id: -5001, type: "supergroup", title: "历史留痕测试群" },
          from: { id: 77, first_name: "Simon" },
          text: "请帮我看一下 dropme 这个项目",
        },
      },
    });
    expect(dropRes.outcome).toBe("ignored");
    expect(dropRes.reason).toBe("test_dropped");

    // 2. Control command `/stop` must still NOT be recorded in messaging history
    await h.controller.ingestFrame({
      platform: "telegram",
      botId: "bot_hist",
      scopeKey,
      frame: {
        message: {
          message_id: 102,
          date: Math.floor(Date.now() / 1000),
          chat: { id: -5001, type: "supergroup", title: "历史留痕测试群" },
          from: { id: 77, first_name: "Simon" },
          text: "/stop",
        },
      },
    });

    const saved = h.messagingHistory.query(scopeKey, { limit: 10 }).messages;
    expect(saved.some((m) => m.body.includes("dropme"))).toBe(true);
    expect(saved.some((m) => m.body.trim() === "/stop")).toBe(false);
  });

  it("room-sense yields immediately on @mention and does not drop when reaction.add fails", async () => {
    const extPath = path.resolve(process.cwd(), "examples/extensions/room-sense/index.mjs");
    const extMod = (await import(pathToFileURL(extPath).href)) as {
      default: { onEvent: (payload: unknown, ctx: unknown) => Promise<{ action: string }> };
    };
    const onEvent = extMod.default.onEvent;

    let sessionRuns = 0;
    const kv = new Map<string, unknown>();
    const makeCtx = (actionOk: boolean) => ({
      scopeKey: "qq/1906706705/group/G1",
      config: { get: async () => ({ cooldownSeconds: 0, quietStartHour: 0, quietEndHour: 0, minBatchMessages: 1, allowReaction: true }) },
      kv: {
        get: async (k: string) => kv.get(k) ?? null,
        set: async (k: string, v: unknown) => { kv.set(k, v); },
        del: async (k: string) => { kv.delete(k); },
      },
      history: async () => ({ messages: [] }),
      session: {
        run: async () => {
          sessionRuns += 1;
          return { ok: true, text: "REACT:eyes" };
        },
      },
      action: async () => ({ ok: actionOk }),
      reply: (text: string) => ({ action: "reply", text }),
    });

    // 1. @mentioned message -> 0ms yield, zero session runs
    const mentionRes = await onEvent(
      {
        kind: "message",
        chatKind: "group",
        scopeKey: "qq/1906706705/group/G1",
        eventId: "m1",
        mentioned: true,
        text: "来抄作业，帮我看看怎么改？",
        timestamp: "2026-12-23T14:00:00Z",
      },
      makeCtx(true),
    );
    expect(mentionRes.action).toBe("next");
    expect(sessionRuns).toBe(0);

    // 2. Unmentioned message on platform where reaction.add fails (ok: false) -> must NOT drop
    const unsupportedReactRes = await onEvent(
      {
        kind: "message",
        chatKind: "group",
        scopeKey: "qq/1906706705/group/G1",
        eventId: "m2",
        mentioned: false,
        text: "这个怎么解决？",
        timestamp: "2026-12-23T14:01:00Z",
      },
      makeCtx(false),
    );
    expect(sessionRuns).toBe(1);
    expect(unsupportedReactRes.action).toBe("next");
  });
});
