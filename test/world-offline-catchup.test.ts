/**
 * End-to-end tests for Laptop Offline Catch-Up Storm Governance & Persistent Transport Watermarks (P3).
 *
 * Covers:
 * 1. Watermark SQLite persistence across restart + `stopAsync()` flush (Telegram `nextOffset` hydration)
 * 2. Telegram pending-updates batch drain:
 *    - `skip_to_now`: 20 offline updates -> 0 AI turns, 0 group replies, watermark advanced & local history retained
 *    - `digest_batch`: 20 offline updates -> strictly 1 AI turn, digest <= 4000 chars with head + tail + `world_read_history`
 *    - `digestTarget: "owner_dm"` -> notifies trusted owner DM cleanly
 *    - `replay_recent`: <= 5 recent DM updates replayed sequentially; > 5 auto-downgrades to `digest_batch`
 * 3. GitHub offline Issue + 2 Issue comments + 1 PR review comment recovered without baseline loss + 0 duplicates on 2nd restart
 * 4. Discord & Feishu REST cold-start catch-up (`GET /channels/:id/messages?after=...` & generic `fetchHistory` fallback)
 * 5. `maxPassiveReplyAgeMs` Stale Passive Group Reply TTL Lock (`stale_offline_reply_blocked` hard block)
 * 6. `isOfflineCatchUp` & `offlineAgeMs` pass-through in external filter script stdin JSON
 */
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AmspRecord } from "@prismshadow/penguin-core";
import {
  buildOfflineDigestEnvelope,
  WorldLiveController,
  type WorldChannelEvent,
  type WorldChannelsPort,
  type WorldTaskRunnerPort,
} from "../src/engine/index.js";
import { verifySendChecked } from "../src/engine/delivery-checked.js";
import { MessagingHistoryRepo, openWorldDb, WorldStateRepo } from "../src/storage/index.js";
import { GitHubWorldTransport } from "../src/transports/github/github-transport.js";
import { DiscordWorldTransport } from "../src/transports/discord/discord-transport.js";
import { runColdStartCatchUp, TransportWatermarkTracker } from "../src/engine/offline-catchup.js";
import type { WorldPlatformTransport } from "../src/transports/types.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    try {
      await fn();
    } catch {
      // ignore teardown errors
    }
  }
});

function createTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "world-offline-catchup-"));
  const handle = openWorldDb({ dataRoot: dir, skipMigration: true });
  cleanups.push(() => {
    try {
      handle.close();
    } finally {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore Windows transient lock
      }
    }
  });
  return {
    dir,
    db: handle.db,
    worldState: new WorldStateRepo(handle.db),
    messagingHistory: new MessagingHistoryRepo(handle.db),
  };
}

function createFakeRuntime(autoReplyText?: string) {
  const listeners = new Map<string, Set<(evt: WorldChannelEvent) => void>>();
  const startedTasks: Array<{ sessionId: string; records: AmspRecord[] }> = [];

  const channels: WorldChannelsPort = {
    get(key: string) {
      return {
        subscribe(listener: (evt: WorldChannelEvent) => void) {
          let set = listeners.get(key);
          if (!set) {
            set = new Set();
            listeners.set(key, set);
          }
          set.add(listener);
          return () => {
            set?.delete(listener);
          };
        },
      };
    },
  };

  const emit = (sessionId: string, evt: WorldChannelEvent) => {
    for (const fn of listeners.get(sessionId) ?? []) fn(evt);
  };

  const runner: WorldTaskRunnerPort = {
    statusOf: () => "idle",
    keepLoaded: () => {},
    startTask: async (sessionId: string, input: unknown[]) => {
      startedTasks.push({ sessionId, records: [...(input as AmspRecord[])] });
      if (autoReplyText !== undefined) {
        queueMicrotask(() => {
          emit(sessionId, { event: "server_event", data: JSON.stringify({ type: "task_state", state: "running" }) });
          emit(sessionId, {
            event: "record",
            data: JSON.stringify({
              type: "model_msg",
              payload: { type: "text", role: "assistant", text: autoReplyText },
            }),
          });
          emit(sessionId, { event: "server_event", data: JSON.stringify({ type: "task_state", state: "idle" }) });
        });
      } else {
        queueMicrotask(() => {
          emit(sessionId, { event: "server_event", data: JSON.stringify({ type: "task_state", state: "running" }) });
          emit(sessionId, { event: "server_event", data: JSON.stringify({ type: "task_state", state: "idle" }) });
        });
      }
      return { sessionId, queued: false };
    },
  };

  return { channels, runner, startedTasks };
}

async function startMockHttpServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, url: URL, body: string) => void,
): Promise<string> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      handler(req, res, url, body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  );
  return `http://127.0.0.1:${port}`;
}

function makeTelegramUpdate(updateId: number, chatId: number, text: string, opts?: { chatType?: "supergroup" | "private"; dateSec?: number; fromId?: number; fromName?: string }) {
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      from: { id: opts?.fromId ?? 9001, is_bot: false, first_name: opts?.fromName ?? "Alice" },
      chat: { id: chatId, type: opts?.chatType ?? "supergroup", title: "Offline Group" },
      date: opts?.dateSec ?? Math.floor(Date.now() / 1000) - 600,
      text,
    },
  };
}

describe("world/offline-catchup storm governance & persistent watermarks", () => {
  it("1. Persists Telegram watermark in SQLite on `stopAsync()` and hydrates `nextOffset` across restart", async () => {
    const { worldState, messagingHistory } = createTempDb();
    const { channels, runner } = createFakeRuntime();
    let pendingUpdates = [makeTelegramUpdate(100, -1001, "@bot hi before shutdown")];
    const requestedOffsets: Array<number | undefined> = [];

    const apiBaseUrl = await startMockHttpServer((_req, res, url, body) => {
      res.setHeader("content-type", "application/json");
      if (url.pathname.endsWith("/getMe")) {
        res.end(JSON.stringify({ ok: true, result: { id: 777, username: "mybot" } }));
        return;
      }
      if (url.pathname.endsWith("/getUpdates")) {
        const parsed = body ? (JSON.parse(body) as { offset?: number }) : {};
        requestedOffsets.push(parsed.offset);
        const batch = pendingUpdates.filter((u) => parsed.offset === undefined || u.update_id >= parsed.offset);
        pendingUpdates = [];
        res.end(JSON.stringify({ ok: true, result: batch }));
        return;
      }
      res.end(JSON.stringify({ ok: true, result: {} }));
    });

    worldState.upsertAccount({
      name: "tg-main",
      platform: "telegram",
      botId: "tg-bot",
      botLabel: "TG Main",
      agentId: "agent-1",
      enabled: true,
      config: { liveTransport: true, apiBaseUrl, pollIntervalMs: 30 },
    });
    worldState.upsertBinding({
      name: "tg-grp",
      scopeKey: "telegram/tg-bot/group/-1001",
      sessionId: "sess-tg-1",
      botId: "tg-bot",
      platform: "telegram",
      chatKind: "group",
      chatLabel: "Offline Group",
      on: "all",
      back: "off",
      enabled: true,
    });

    const ctrl1 = new WorldLiveController({ worldState, messagingHistory, runner, channels });
    ctrl1.saveBotCredentials("telegram", "tg-bot", { botToken: "123456:TESTTOKEN" });
    await ctrl1.start();
    // Wait briefly for poll loop to consume update 100
    await new Promise((r) => setTimeout(r, 120));
    await ctrl1.stopAsync();

    const watermarks = worldState.listTransportWatermarks({ accountName: "tg-main" });
    expect(watermarks).toHaveLength(1);
    expect(watermarks[0]!.cursorType).toBe("telegram_update_id");
    expect(watermarks[0]!.cursorValue).toBe("100");

    // Restart with a fresh controller on the same SQLite DB -> hydrates nextOffset = 101!
    const ctrl2 = new WorldLiveController({ worldState, messagingHistory, runner, channels });
    ctrl2.saveBotCredentials("telegram", "tg-bot", { botToken: "123456:TESTTOKEN" });
    await ctrl2.start();
    await new Promise((r) => setTimeout(r, 80));
    await ctrl2.stopAsync();

    expect(requestedOffsets.some((o) => o === 101)).toBe(true);
  });

  it("2. Telegram 20-update cold-start drain: skip_to_now = 0 turns, digest_batch = 1 turn <= 4000 chars, replay_recent <= 5 & auto-downgrade", async () => {
    const nowMs = Date.now();
    const tenMinAgoIso = new Date(nowMs - 10 * 60_000).toISOString();

    // --- 2a. skip_to_now (20 group updates -> 0 turns, retained to local history) ---
    {
      const { worldState, messagingHistory } = createTempDb();
      const { channels, runner, startedTasks } = createFakeRuntime();
      const scopeKey = "telegram/tg-skip/group/-10020";
      messagingHistory.setPolicy(scopeKey, { retain: true });
      const offline20 = Array.from({ length: 20 }, (_, i) =>
        makeTelegramUpdate(201 + i, -10020, `离线消息 #${i + 1}`, { dateSec: Math.floor((nowMs - (20 - i) * 30_000) / 1000) }),
      );
      let drained = false;
      const apiBaseUrl = await startMockHttpServer((_req, res, url) => {
        res.setHeader("content-type", "application/json");
        if (url.pathname.endsWith("/getMe")) {
          res.end(JSON.stringify({ ok: true, result: { id: 777, username: "skipbot" } }));
          return;
        }
        if (url.pathname.endsWith("/getUpdates")) {
          const out = drained ? [] : offline20;
          drained = true;
          res.end(JSON.stringify({ ok: true, result: out }));
          return;
        }
        res.end(JSON.stringify({ ok: true, result: {} }));
      });

      worldState.upsertAccount({
        name: "tg-skip-acc",
        platform: "telegram",
        botId: "tg-skip",
        botLabel: "TG Skip",
        agentId: "agent-1",
        enabled: true,
        config: { liveTransport: true, apiBaseUrl, pollIntervalMs: 50, offlineCatchUp: "skip_to_now" },
      });
      worldState.upsertBinding({
        name: "tg-skip-grp",
        scopeKey,
        sessionId: "sess-skip",
        botId: "tg-skip",
        platform: "telegram",
        chatKind: "group",
        chatLabel: "Skip Group",
        on: "all",
        back: "reply",
        retainHistory: true,
        offlineCatchUp: "skip_to_now",
        enabled: true,
      });
      worldState.upsertTransportWatermark({
        accountName: "tg-skip-acc",
        platform: "telegram",
        scopeKey: "*",
        cursorType: "telegram_update_id",
        cursorValue: "200",
        lastOnlineAt: tenMinAgoIso,
      });

      const ctrl = new WorldLiveController({ worldState, messagingHistory, runner, channels, now: () => nowMs });
      ctrl.saveBotCredentials("telegram", "tg-skip", { botToken: "111:SKIP" });
      await ctrl.start();
      await new Promise((r) => setTimeout(r, 80));
      await ctrl.stopAsync();

      expect(startedTasks).toHaveLength(0);
      expect(ctrl.getOutbox()).toHaveLength(0);
      expect(messagingHistory.countScope(scopeKey)).toBe(20);
      expect(worldState.getTransportWatermark("tg-skip-acc", "*")?.cursorValue).toBe("220");
    }

    // --- 2b. digest_batch (20 long group updates -> strictly 1 turn, <= 4000 chars with head + tail + world_read_history) ---
    {
      const { worldState, messagingHistory } = createTempDb();
      const { channels, runner, startedTasks } = createFakeRuntime();
      const scopeKey = "telegram/tg-dig/group/-10030";
      const longMsg = "这是一段很长的讨论内容用于测试超过四千字截断逻辑。".repeat(12);
      const offline20 = Array.from({ length: 20 }, (_, i) =>
        makeTelegramUpdate(301 + i, -10030, `MSG_${i + 1}: ${longMsg}`, { dateSec: Math.floor((nowMs - (20 - i) * 10_000) / 1000) }),
      );
      let drained = false;
      const apiBaseUrl = await startMockHttpServer((_req, res, url) => {
        res.setHeader("content-type", "application/json");
        if (url.pathname.endsWith("/getMe")) {
          res.end(JSON.stringify({ ok: true, result: { id: 778, username: "digbot" } }));
          return;
        }
        if (url.pathname.endsWith("/getUpdates")) {
          const out = drained ? [] : offline20;
          drained = true;
          res.end(JSON.stringify({ ok: true, result: out }));
          return;
        }
        res.end(JSON.stringify({ ok: true, result: {} }));
      });

      worldState.upsertAccount({
        name: "tg-dig-acc",
        platform: "telegram",
        botId: "tg-dig",
        botLabel: "TG Digest",
        agentId: "agent-1",
        enabled: true,
        config: { liveTransport: true, apiBaseUrl, pollIntervalMs: 50, offlineCatchUp: "digest_batch" },
      });
      worldState.upsertBinding({
        name: "tg-dig-grp",
        scopeKey,
        sessionId: "sess-dig",
        botId: "tg-dig",
        platform: "telegram",
        chatKind: "group",
        chatLabel: "Digest Group",
        on: "mention",
        back: "off",
        offlineCatchUp: "digest_batch",
        enabled: true,
      });
      worldState.upsertTransportWatermark({
        accountName: "tg-dig-acc",
        platform: "telegram",
        scopeKey: "*",
        cursorType: "telegram_update_id",
        cursorValue: "300",
        lastOnlineAt: tenMinAgoIso,
      });

      const ctrl = new WorldLiveController({ worldState, messagingHistory, runner, channels, now: () => nowMs });
      ctrl.saveBotCredentials("telegram", "tg-dig", { botToken: "222:DIGEST" });
      await ctrl.start();
      await new Promise((r) => setTimeout(r, 80));
      await ctrl.stopAsync();

      expect(startedTasks).toHaveLength(1);
      const envelope = buildOfflineDigestEnvelope({
        scopeKey,
        chatLabel: "Digest Group",
        platform: "telegram",
        offlineDurationMs: 10 * 60_000,
        items: offline20.map((u, idx) => ({
          eventId: String(u.update_id),
          senderLabel: "Alice",
          text: `MSG_${idx + 1}: ${longMsg}`,
          timestampMs: nowMs - (20 - idx) * 10_000,
        })),
      });
      expect(envelope.length).toBeLessThanOrEqual(4_000);
      expect(envelope).toContain("MSG_1:");
      expect(envelope).toContain("MSG_20:");
      expect(envelope).toContain("world_read_history");
    }

    // --- 2b-ii. digest_batch with digestTarget: "owner_dm" notifies trusted owner DM cleanly (0 group replies) ---
    {
      const { worldState, messagingHistory } = createTempDb();
      const { channels, runner, startedTasks } = createFakeRuntime();
      const groupScope = "telegram/tg-odm/group/-10035";
      const ownerDmScope = "telegram/tg-odm/private/88801";
      const offline5 = Array.from({ length: 5 }, (_, i) =>
        makeTelegramUpdate(351 + i, -10035, `群内离线讨论 #${i + 1}`, { dateSec: Math.floor((nowMs - (5 - i) * 15_000) / 1000) }),
      );
      let drained = false;
      const apiBaseUrl = await startMockHttpServer((_req, res, url) => {
        res.setHeader("content-type", "application/json");
        if (url.pathname.endsWith("/getMe")) {
          res.end(JSON.stringify({ ok: true, result: { id: 780, username: "odmbot" } }));
          return;
        }
        if (url.pathname.endsWith("/getUpdates")) {
          const out = drained ? [] : offline5;
          drained = true;
          res.end(JSON.stringify({ ok: true, result: out }));
          return;
        }
        res.end(JSON.stringify({ ok: true, result: { message_id: 9999 } }));
      });

      worldState.upsertAccount({
        name: "tg-odm-acc",
        platform: "telegram",
        botId: "tg-odm",
        botLabel: "TG OwnerDM",
        agentId: "agent-1",
        enabled: true,
        config: {
          liveTransport: true,
          apiBaseUrl,
          pollIntervalMs: 50,
          offlineCatchUp: "digest_batch",
          digestTarget: "owner_dm",
          controllers: [{ senderId: "88801", label: "Owner", sourceScopeKey: ownerDmScope, grantedAt: tenMinAgoIso }],
        },
      });
      worldState.upsertBinding({
        name: "tg-odm-grp",
        scopeKey: groupScope,
        sessionId: "sess-odm-grp",
        botId: "tg-odm",
        platform: "telegram",
        chatKind: "group",
        chatLabel: "OwnerDM Target Group",
        on: "all",
        back: "off",
        offlineCatchUp: "digest_batch",
        enabled: true,
      });
      worldState.upsertBinding({
        name: "tg-odm-priv",
        scopeKey: ownerDmScope,
        sessionId: "sess-odm-priv",
        botId: "tg-odm",
        platform: "telegram",
        chatKind: "private",
        chatLabel: "Owner Private DM",
        on: "all",
        back: "send",
        enabled: true,
      });
      worldState.upsertTransportWatermark({
        accountName: "tg-odm-acc",
        platform: "telegram",
        scopeKey: "*",
        cursorType: "telegram_update_id",
        cursorValue: "350",
        lastOnlineAt: tenMinAgoIso,
      });

      const ctrl = new WorldLiveController({ worldState, messagingHistory, runner, channels, now: () => nowMs });
      ctrl.saveBotCredentials("telegram", "tg-odm", { botToken: "444:ODM" });
      await ctrl.start();
      await new Promise((r) => setTimeout(r, 80));
      await ctrl.stopAsync();

      expect(startedTasks).toHaveLength(0);
      const dmOutbox = ctrl.getOutbox({ scopeKey: ownerDmScope });
      expect(dmOutbox).toHaveLength(1);
      expect(dmOutbox[0]!.text).toContain("离线期间消息汇总");
      expect(ctrl.getOutbox({ scopeKey: groupScope })).toHaveLength(0);
    }

    // --- 2c. replay_recent (3 recent DM updates -> 3 turns; 7 DM updates -> auto-downgrade to 1 digest turn) ---
    for (const [count, expectedTurns] of [
      [3, 3],
      [7, 1],
    ] as const) {
      const { worldState, messagingHistory } = createTempDb();
      const { channels, runner, startedTasks } = createFakeRuntime();
      const scopeKey = "telegram/tg-dm/private/55501";
      const updates = Array.from({ length: count }, (_, i) =>
        makeTelegramUpdate(401 + i, 55501, `私聊消息 ${i + 1}`, {
          chatType: "private",
          fromId: 55501,
          dateSec: Math.floor((nowMs - (count - i) * 5_000) / 1000),
        }),
      );
      let drained = false;
      const apiBaseUrl = await startMockHttpServer((_req, res, url) => {
        res.setHeader("content-type", "application/json");
        if (url.pathname.endsWith("/getMe")) {
          res.end(JSON.stringify({ ok: true, result: { id: 779, username: "dmbot" } }));
          return;
        }
        if (url.pathname.endsWith("/getUpdates")) {
          const out = drained ? [] : updates;
          drained = true;
          res.end(JSON.stringify({ ok: true, result: out }));
          return;
        }
        res.end(JSON.stringify({ ok: true, result: {} }));
      });

      worldState.upsertAccount({
        name: "tg-dm-acc",
        platform: "telegram",
        botId: "tg-dm",
        botLabel: "TG DM",
        agentId: "agent-1",
        enabled: true,
        config: { liveTransport: true, apiBaseUrl, pollIntervalMs: 50 },
      });
      worldState.upsertBinding({
        name: "tg-dm-bind",
        scopeKey,
        sessionId: "sess-dm",
        botId: "tg-dm",
        platform: "telegram",
        chatKind: "private",
        chatLabel: "Alice DM",
        on: "all",
        back: "off",
        enabled: true,
      });
      worldState.upsertTransportWatermark({
        accountName: "tg-dm-acc",
        platform: "telegram",
        scopeKey: "*",
        cursorType: "telegram_update_id",
        cursorValue: "400",
        lastOnlineAt: tenMinAgoIso,
      });

      const ctrl = new WorldLiveController({ worldState, messagingHistory, runner, channels, now: () => nowMs });
      ctrl.saveBotCredentials("telegram", "tg-dm", { botToken: "333:DM" });
      await ctrl.start();
      await new Promise((r) => setTimeout(r, 80));
      await ctrl.stopAsync();

      expect(startedTasks).toHaveLength(expectedTurns);
    }
  });

  it("3. GitHub offline Issue + 3 PR/Issue comments recovered without baseline loss + 0 duplicates on 2nd restart", async () => {
    const nowMs = Date.now();
    const tenMinAgoIso = new Date(nowMs - 10 * 60_000).toISOString();
    const recentIso = new Date(nowMs - 2 * 60_000).toISOString();
    const { worldState, messagingHistory } = createTempDb();

    const apiBaseUrl = await startMockHttpServer((_req, res, url) => {
      res.setHeader("content-type", "application/json");
      if (url.pathname === "/repos/acme/app/issues") {
        res.end(
          JSON.stringify([
            {
              id: 8001,
              number: 42,
              title: "Offline Bug",
              body: "Crash on startup",
              user: { id: 10, login: "alice" },
              created_at: recentIso,
              html_url: "https://github.com/acme/app/issues/42",
            },
          ]),
        );
        return;
      }
      if (url.pathname === "/repos/acme/app/issues/42") {
        res.end(JSON.stringify({ number: 42, title: "Offline Bug", html_url: "https://github.com/acme/app/issues/42" }));
        return;
      }
      if (url.pathname === "/repos/acme/app/issues/99") {
        res.end(JSON.stringify({ number: 99, title: "Offline PR", pull_request: {}, html_url: "https://github.com/acme/app/pull/99" }));
        return;
      }
      if (url.pathname === "/repos/acme/app/issues/comments") {
        res.end(
          JSON.stringify([
            // Already seen before offline -> MUST be deduplicated!
            { id: 50, body: "old seen", issue_url: "https://api.github.com/repos/acme/app/issues/99", user: { id: 10, login: "alice" }, created_at: tenMinAgoIso },
            { id: 9001, body: "PR comment 1", issue_url: "https://api.github.com/repos/acme/app/issues/99", user: { id: 10, login: "alice" }, created_at: recentIso },
            { id: 9002, body: "PR comment 2", issue_url: "https://api.github.com/repos/acme/app/issues/99", user: { id: 11, login: "bob" }, created_at: recentIso },
          ]),
        );
        return;
      }
      if (url.pathname === "/repos/acme/app/pulls/comments") {
        res.end(
          JSON.stringify([
            {
              id: 9501,
              body: "Inline review comment 3",
              path: "src/index.ts",
              line: 12,
              pull_request_url: "https://api.github.com/repos/acme/app/pulls/99",
              user: { id: 12, login: "carol" },
              created_at: recentIso,
            },
          ]),
        );
        return;
      }
      res.end(JSON.stringify([]));
    });

    const tracker = new TransportWatermarkTracker(worldState, () => nowMs);
    worldState.upsertTransportWatermark({
      accountName: "gh-acc",
      platform: "github",
      scopeKey: "*",
      cursorType: "github_since_iso",
      cursorValue: tenMinAgoIso,
      seenIds: ["c:acme/app:50"],
      lastOnlineAt: tenMinAgoIso,
    });

    // Restart #1: hydrates watermark, recovers 1 Issue + 2 PR comments + 1 inline review comment (4 total, skipping old #50!)
    const initialWm1 = worldState.getTransportWatermark("gh-acc", "*");
    const gh1 = new GitHubWorldTransport({
      botId: "gh-bot",
      credentials: { token: "ghp_fake_test_token_1234567890", repos: ["acme/app"] },
      endpoints: { apiBaseUrl, pollIntervalMs: 5000 },
      initialWatermark: initialWm1,
      onWatermarkUpdate: (u) => tracker.enqueue({ accountName: "gh-acc", platform: "github", ...u }),
      callbacks: { onInbound: () => {} },
    });
    const batch1 = await gh1.fetchOfflineCatchUp({
      watermarks: initialWm1 ? [initialWm1] : [],
      boundScopes: [],
      offlineDurationMs: 10 * 60_000,
    });
    tracker.flushAll();

    expect(batch1).toHaveLength(4);
    expect(batch1.every((p) => p.isOfflineCatchUp === true)).toBe(true);
    expect(batch1.map((p) => p.frame.commentId)).toEqual(
      expect.arrayContaining(["issue_8001", "9001", "9002", "pr_review_comment:9501"]),
    );

    // Restart #2 with persisted watermark -> 0 duplicates!
    const initialWm2 = worldState.getTransportWatermark("gh-acc", "*");
    const gh2 = new GitHubWorldTransport({
      botId: "gh-bot",
      credentials: { token: "ghp_fake_test_token_1234567890", repos: ["acme/app"] },
      endpoints: { apiBaseUrl, pollIntervalMs: 5000 },
      initialWatermark: initialWm2,
      onWatermarkUpdate: (u) => tracker.enqueue({ accountName: "gh-acc", platform: "github", ...u }),
      callbacks: { onInbound: () => {} },
    });
    const batch2 = await gh2.fetchOfflineCatchUp({
      watermarks: initialWm2 ? [initialWm2] : [],
      boundScopes: [],
      offlineDurationMs: 10 * 60_000,
    });
    expect(batch2).toHaveLength(0);
    expect(messagingHistory.countScope("github/gh-bot/repo/acme/app/pr/99")).toBe(0);
  });

  it("4. Discord & Feishu REST cold-start catch-up (`?after=<lastId>` & generic `fetchHistory` fallback)", async () => {
    const nowMs = Date.now();
    const tenMinAgoIso = new Date(nowMs - 10 * 60_000).toISOString();
    const { worldState, messagingHistory } = createTempDb();

    // --- 4a. Discord REST catch-up ---
    const seenAfterParams: string[] = [];
    const discordApi = await startMockHttpServer((_req, res, url) => {
      res.setHeader("content-type", "application/json");
      if (url.pathname === "/users/@me") {
        res.end(JSON.stringify({ id: "999999", username: "discbot" }));
        return;
      }
      if (url.pathname === "/channels/ch-100/messages") {
        seenAfterParams.push(url.searchParams.get("after") ?? "");
        res.end(
          JSON.stringify([
            { id: "msg-102", content: "Offline Discord 2", author: { id: "u-2", username: "Bob" }, timestamp: new Date(nowMs - 60_000).toISOString() },
            { id: "msg-101", content: "Offline Discord 1", author: { id: "u-1", username: "Alice" }, timestamp: new Date(nowMs - 120_000).toISOString() },
          ]),
        );
        return;
      }
      res.end(JSON.stringify([]));
    });

    const dcWm = worldState.upsertTransportWatermark({
      accountName: "dc-acc",
      platform: "discord",
      scopeKey: "discord/dc-bot/group/ch-100",
      cursorType: "discord_msg_id",
      cursorValue: "msg-100",
      lastOnlineAt: tenMinAgoIso,
    });
    const dcUpdates: string[] = [];
    const discord = new DiscordWorldTransport({
      botId: "dc-bot",
      credentials: { botToken: "dc-fake-token" },
      endpoints: { apiBaseUrl: discordApi },
      initialWatermarks: [dcWm],
      onWatermarkUpdate: (u) => dcUpdates.push(u.cursorValue),
      callbacks: { onInbound: () => {} },
    });
    const dcBatch = await discord.fetchOfflineCatchUp({
      watermarks: [dcWm],
      boundScopes: [{ scopeKey: "discord/dc-bot/group/ch-100", chatKind: "group" }],
      offlineDurationMs: 10 * 60_000,
    });
    expect(seenAfterParams).toEqual(["msg-100"]);
    expect(dcBatch).toHaveLength(2);
    expect(dcBatch[0]!.frame.id).toBe("msg-101");
    expect(dcBatch[1]!.frame.id).toBe("msg-102");
    expect(dcUpdates).toContain("msg-102");

    // --- 4b. Feishu generic `fetchHistory` fallback ---
    const fsScope = "feishu/fs-bot/group/oc_group_1";
    worldState.upsertBinding({
      name: "fs-grp",
      scopeKey: fsScope,
      sessionId: "sess-fs",
      botId: "fs-bot",
      platform: "feishu",
      chatKind: "group",
      chatLabel: "Feishu Group",
      on: "mention",
      back: "off",
      offlineCatchUp: "digest_batch",
      enabled: true,
    });
    const fsWm = worldState.upsertTransportWatermark({
      accountName: "feishu:fs-bot",
      platform: "feishu",
      scopeKey: fsScope,
      cursorType: "feishu_msg_id",
      cursorValue: "om_100",
      lastOnlineAt: tenMinAgoIso,
    });

    const { channels, runner, startedTasks } = createFakeRuntime();
    const ctrl = new WorldLiveController({ worldState, messagingHistory, runner, channels, now: () => nowMs });
    const fakeFeishuTransport: WorldPlatformTransport = {
      platform: "feishu",
      botId: "fs-bot",
      getStatus: () => ({ platform: "feishu", botId: "fs-bot", mode: "live", state: "connected", stateLabel: "已连接", reconnectAttempts: 0 }),
      start: async () => {},
      stop: async () => {},
      probe: async () => ({ ok: true, stage: "connection.start", detail: "ok" }),
      sendMessage: async () => ({ ok: true }),
      fetchHistory: async () => ({
        ok: true,
        supported: true,
        source: "remote",
        messages: [
          { id: 1, scopeKey: fsScope, eventId: "om_100", platform: "feishu", senderId: "ou_1", direction: "inbound", body: "old before offline", createdAtMs: nowMs - 11 * 60_000 },
          { id: 2, scopeKey: fsScope, eventId: "om_101", platform: "feishu", senderId: "ou_2", direction: "inbound", body: "missed feishu 1", createdAtMs: nowMs - 5 * 60_000 },
          { id: 3, scopeKey: fsScope, eventId: "om_102", platform: "feishu", senderId: "ou_3", direction: "inbound", body: "missed feishu 2", createdAtMs: nowMs - 2 * 60_000 },
        ],
      }),
    };

    const summary = await runColdStartCatchUp({
      port: {
        worldState,
        messagingHistory,
        watermarkTracker: new TransportWatermarkTracker(worldState, () => nowMs),
        now: () => nowMs,
        log: () => {},
        recordActivity: () => ({ id: "a", kind: "inbound", status: "info", summary: "", at: new Date(nowMs).toISOString() }),
        rememberEvent: () => {},
        ingestFrame: (req) => ctrl.ingestFrame(req),
        sendProactiveMessage: (args) => ctrl.sendProactiveMessage(args),
      },
      platform: "feishu",
      botId: "fs-bot",
      transport: fakeFeishuTransport,
      watermarks: [fsWm],
    });
    expect(summary.reason).toBe("governed");
    expect(summary.totalItems).toBe(2);
    expect(summary.dispatchedTurns).toBe(1);
    expect(startedTasks).toHaveLength(1);
    expect(worldState.getTransportWatermark("feishu:fs-bot", fsScope)?.cursorValue).toBe("om_102");
  });

  it("5. `maxPassiveReplyAgeMs` hard-blocks stale offline passive group replies with `stale_offline_reply_blocked`", async () => {
    const nowMs = Date.now();
    const { worldState, messagingHistory } = createTempDb();
    const { channels, runner } = createFakeRuntime("这是迟到的群回复");

    const binding = worldState.upsertBinding({
      name: "tg-stale-grp",
      scopeKey: "telegram/tg-bot/group/-10088",
      sessionId: "sess-stale",
      botId: "tg-bot",
      platform: "telegram",
      chatKind: "group",
      chatLabel: "Stale Group",
      on: "all",
      back: "send",
      enabled: true,
    });

    // Direct unit check on verifySendChecked
    const blocked = verifySendChecked({
      fresh: binding,
      deliveryRecord: {
        id: "dlv_unit_1",
        scopeKey: binding.scopeKey,
        bindingName: binding.name,
        sessionId: binding.sessionId,
        platform: "telegram",
        botId: "tg-bot",
        accountFingerprint: "fp1",
        chatLabel: binding.chatLabel,
        state: "waiting",
        stateLabel: "等待中",
        reason: "",
        createdAt: new Date(nowMs).toISOString(),
        updatedAt: new Date(nowMs).toISOString(),
      },
      currentFingerprint: "fp1",
      nowMs,
      source: "inbound_reply",
      isOfflineCatchUp: true,
      offlineAgeMs: 30 * 60_000, // 30 minutes > 15m default!
    });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.state).toBe("reply_expired");
      expect(blocked.reason).toContain("stale_offline_reply_blocked");
    }

    // End-to-end WorldLiveController check: stale offline group turn produces ZERO outbox messages & records audit log!
    const ctrl = new WorldLiveController({ worldState, messagingHistory, runner, channels, now: () => nowMs });
    await ctrl.start();
    await ctrl.ingestFrame({
      platform: "telegram",
      botId: "tg-bot",
      scopeKey: binding.scopeKey,
      frame: makeTelegramUpdate(999, -10088, "30分钟前发的群消息"),
      waitForReplyMs: 500,
      metadata: {
        isOfflineCatchUp: true,
        offlineAgeMs: 30 * 60_000,
        maxPassiveReplyAgeMs: 15 * 60_000,
      },
    });
    await ctrl.stopAsync();

    expect(ctrl.getOutbox()).toHaveLength(0);
    const deliveries = ctrl.getDeliveries({ scopeKey: binding.scopeKey });
    expect(deliveries[0]?.state).toBe("reply_expired");
    expect(deliveries[0]?.reason).toContain("stale_offline_reply_blocked");
  });

  it("6. Passes `isOfflineCatchUp` and `offlineAgeMs` into external hook filter script stdin JSON", async () => {
    const nowMs = Date.now();
    const { worldState, messagingHistory } = createTempDb();
    const { channels, runner, startedTasks } = createFakeRuntime();
    const scriptDir = fs.mkdtempSync(path.join(os.tmpdir(), "world-offline-filter-"));
    cleanups.push(() => fs.rmSync(scriptDir, { recursive: true, force: true }));
    const scriptPath = path.join(scriptDir, "offline-guard.mjs");
    fs.writeFileSync(
      scriptPath,
      `
      import fs from "node:fs";
      const evt = JSON.parse(fs.readFileSync(0, "utf8"));
      if (evt.isOfflineCatchUp === true && Number(evt.offlineAgeMs) > 600000) {
        process.stdout.write(JSON.stringify({ action: "drop", reason: "offline_too_old_" + evt.offlineAgeMs }));
      } else {
        process.stdout.write(JSON.stringify({ action: "dispatch", reason: "fresh_ok" }));
      }
      `,
      "utf8",
    );

    const scopeKey = "telegram/tg-bot/group/-10077";
    worldState.upsertBinding({
      name: "tg-filter-grp",
      scopeKey,
      sessionId: "sess-flt",
      botId: "tg-bot",
      platform: "telegram",
      chatKind: "group",
      chatLabel: "Filter Group",
      on: "all",
      back: "off",
      enabled: true,
    });

    const ctrl = new WorldLiveController({ worldState, messagingHistory, runner, channels, now: () => nowMs });
    ctrl.upsertPersistedFilter({
      name: "drop-stale-offline",
      scopeKey: "telegram/*",
      direction: "inbound",
      kind: "command",
      config: { command: process.execPath, args: [scriptPath], timeoutMs: 3000 },
      enabled: true,
    });
    await ctrl.start();

    // Stale offline message -> filter sees isOfflineCatchUp=true & offlineAgeMs=900000 -> drops it!
    const dropped = await ctrl.ingestFrame({
      platform: "telegram",
      botId: "tg-bot",
      scopeKey,
      frame: makeTelegramUpdate(701, -10077, "offline msg"),
      metadata: { isOfflineCatchUp: true, offlineAgeMs: 900_000 },
    });
    expect(dropped.outcome).toBe("ignored");
    expect(dropped.reason).toBe("offline_too_old_900000");
    expect(startedTasks).toHaveLength(0);

    // Live message -> passes filter!
    const live = await ctrl.ingestFrame({
      platform: "telegram",
      botId: "tg-bot",
      scopeKey,
      frame: makeTelegramUpdate(702, -10077, "live msg"),
    });
    expect(live.outcome).toBe("dispatched");
    expect(startedTasks).toHaveLength(1);
    await ctrl.stopAsync();
  });
});
