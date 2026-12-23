/**
 * Round 38 Real-World IM/QQ Resilience & UX Regression Suite:
 * - C41: QQ `40054005` disallowed-URL auto-defang retry & `feed-catcher` `@mention` passthrough
 * - C42: L3 capability queries, pre-tool opening text flush, reactionless immediate ack,
 *        and short passive-reply window expiry guard
 * - C43: Level 2 directory package `write_file` / `save_package` `extension_write` approval execution
 *        (including backward compatibility for legacy `note: "write_file:<relPath>"` records)
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  getPlatformInterimReplyBudget,
  getPlatformPassiveReplyWindowMs,
  platformSupportsLiveEdit,
  platformSupportsTurnReactions,
} from "../src/capabilities/index.js";
import { createWorldAgentTools } from "../src/agent/index.js";
import { WorldExtensionManager } from "../src/engine/extension-manager.js";
import { buildExtWriteApprovalInput } from "../src/engine/extension-pipeline.js";
import { IM_COLLAB_GUIDANCE, SessionExtensionHintTracker } from "../src/engine/extension-runner.js";
import type { NormalizedFrame } from "../src/engine/runtime-bridge.js";
import { createTurnFeedbackGuard } from "../src/engine/turn-ack.js";
import { executeSerializedSessionTurn } from "../src/engine/turn-dispatcher.js";
import type { TurnDispatcherPort } from "../src/engine/turn-progress.js";
import {
  enqueueCoalescedSessionTurn,
  getSilentTurnNudge,
  markTurnUserVisibleReply,
  SILENT_TURN_NUDGE_TEXT,
} from "../src/engine/turn-queue.js";
import { handoverScope } from "../src/engine/worktree-workers.js";
import { worldRoutes } from "../src/server/routes/index.js";
import { MessagingHistoryRepo, openWorldDb, WorldStateRepo } from "../src/storage/index.js";
import { defangQQUrlsForSend, QQWorldTransport } from "../src/transports/qq/qq-transport.js";
import type { WorldBindingRecord, WorldDeliveryRecord, WorldOutboxReceipt } from "../src/shared/vocabulary.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

describe("Round 38 C41: QQ 40054005 URL defang & feed-catcher @mention yield", () => {
  it("defangQQUrlsForSend neutralizes protocol URLs and bare domains while preserving text", () => {
    const raw = "参考仓库 https://github.com/Leonxlnx/taste-skill 以及 docs.example.org/guide，数字 3.14 保持不变";
    const defanged = defangQQUrlsForSend(raw);
    expect(defanged).toContain("github[.]com/Leonxlnx/taste-skill");
    expect(defanged).toContain("docs[.]example[.]org/guide");
    expect(defanged).toContain("3.14");
    expect(defanged).not.toContain("https://");
  });

  it("QQWorldTransport retries msg_type:0 with defanged URLs on error 40054005", async () => {
    const receivedBodies: Array<Record<string, unknown>> = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = chunks.length > 0 ? (JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>) : {};
        if (req.url === "/app/getAppAccessToken") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ access_token: "tok_test_123", expires_in: 7200 }));
          return;
        }
        if (req.url?.includes("/messages")) {
          receivedBodies.push(body);
          if (receivedBodies.length === 1) {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ code: 40054005, message: "不允许发送 URL" }));
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ id: "qq_msg_ok_2" }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    const transport = new QQWorldTransport({
      botId: "1906706705",
      credentials: { appId: "1906706705", appSecret: "sec_test" },
      endpoints: { apiBaseUrl: `http://127.0.0.1:${port}` },
      callbacks: { onInbound: async () => {} },
    });

    const result = await transport.sendMessage({
      scopeKey: "qq/1906706705/group/G1",
      chatKind: "group",
      chatId: "G1",
      mode: "reply",
      replyToMessageId: "in_msg_1",
      text: "请看 https://github.com/Leonxlnx/taste-skill 的设计规范",
      markdown: false,
    });

    expect(result.ok).toBe(true);
    expect(result.remoteMessageId).toBe("qq_msg_ok_2");
    expect(receivedBodies).toHaveLength(2);
    expect(receivedBodies[0]?.content).toContain("https://github.com");
    expect(receivedBodies[1]?.content).toContain("github[.]com/Leonxlnx/taste-skill");
    expect(receivedBodies[1]?.msg_seq).toBe(2);
  });

  it("feed-catcher yields immediately (0ms, no fetch) on @mention questions and captures casual URLs", async () => {
    const extPath = path.resolve(process.cwd(), "examples/extensions/feed-catcher/index.mjs");
    const extMod = (await import(pathToFileURL(extPath).href)) as {
      default: { onEvent: (payload: unknown, ctx: unknown) => Promise<unknown> };
    };
    const onEvent = extMod.default.onEvent;

    const kvStore = new Map<string, unknown>();
    const filesStore = new Map<string, string>();
    let fetchCalls = 0;
    const fakeCtx = {
      config: { get: async () => ({ autoCatchUrls: true, maxBodyChars: 2000 }) },
      kv: {
        get: async (k: string) => kvStore.get(k) ?? null,
        set: async (k: string, v: unknown) => {
          kvStore.set(k, v);
        },
      },
      files: {
        read: async (rel: string) => filesStore.get(rel) ?? null,
        write: async (rel: string, data: string) => {
          filesStore.set(rel, data);
          return { relPath: rel };
        },
        url: (rel: string) => `/api/world/extensions/feed-catcher/files/${rel}`,
      },
      fetch: async () => {
        fetchCalls += 1;
        return {
          ok: true,
          status: 200,
          text: async () => "<html><head><title>Taste Skill Repo</title></head><body><p>High taste UI guide.</p></body></html>",
        };
      },
      session: {
        run: async () => ({ ok: true, text: "核心主题：Taste Skill\n关键结论：提升前端美学\n适合谁看：前端开发者" }),
      },
      reply: (payload: unknown) => ({ action: "reply", ...(typeof payload === "string" ? { text: payload } : (payload as object)) }),
      log: () => {},
    };

    // 1. @mention + question + URL -> yields immediately without blocking on network fetch
    const mentionRes = (await onEvent(
      {
        kind: "message",
        chatKind: "group",
        scopeKey: "qq/1906706705/group/G1",
        mentioned: true,
        senderLabel: "Helian Nuits",
        text: "请帮我参考 https://github.com/Leonxlnx/taste-skill 重构群分析插件",
      },
      fakeCtx,
    )) as { action: string };
    expect(mentionRes.action).toBe("next");
    expect(fetchCalls).toBe(0);

    // 2. Casual non-@mention URL share -> short-circuit with 0-Token reply
    const casualRes = (await onEvent(
      {
        kind: "message",
        chatKind: "group",
        scopeKey: "qq/1906706705/group/G1",
        mentioned: false,
        senderLabel: "Alice",
        text: "分享一个项目 https://github.com/vercel/next.js",
      },
      fakeCtx,
    )) as { action: string; text?: string };
    expect(casualRes.action).toBe("reply");
    expect(fetchCalls).toBe(1);
    expect(filesStore.has("clips/index.jsonl")).toBe(true);
    expect(casualRes.text).toContain("Taste Skill");
  });
});

describe("Round 38 C42: L3 capability queries, pre-tool opening flush & feedback guards", () => {
  it("L3 capability helpers accurately classify reaction, live_edit, and short passive-reply windows", () => {
    expect(platformSupportsTurnReactions("feishu")).toBe(true);
    expect(platformSupportsTurnReactions("discord")).toBe(true);
    expect(platformSupportsTurnReactions("telegram")).toBe(true);
    expect(platformSupportsTurnReactions("github")).toBe(true);
    expect(platformSupportsTurnReactions("qq")).toBe(false);
    expect(platformSupportsTurnReactions("wechat")).toBe(false);

    expect(platformSupportsLiveEdit("feishu")).toBe(true);
    expect(platformSupportsLiveEdit("discord")).toBe(true);
    expect(platformSupportsLiveEdit("telegram")).toBe(true);
    expect(platformSupportsLiveEdit("qq")).toBe(false);
    expect(platformSupportsLiveEdit("wechat")).toBe(false);
    expect(platformSupportsLiveEdit("github")).toBe(false);

    expect(getPlatformPassiveReplyWindowMs("qq")).toBe(5 * 60_000);
    expect(getPlatformPassiveReplyWindowMs("feishu")).toBeNull();
    expect(getPlatformPassiveReplyWindowMs("discord")).toBeNull();
    expect(getPlatformPassiveReplyWindowMs("telegram")).toBeNull();

    expect(getPlatformInterimReplyBudget("qq")).toBe(3);
    expect(getPlatformInterimReplyBudget("wechat")).toBe(3);
    expect(getPlatformInterimReplyBudget("feishu")).toBe(6);
    expect(getPlatformInterimReplyBudget("discord")).toBe(6);
    expect(getPlatformInterimReplyBudget("telegram")).toBe(6);
  });

  function buildMinimalTurnHarness(platform: "qq" | "feishu", hasLiveTransport: boolean) {
    const listeners = new Set<(evt: { event?: unknown; data?: unknown }) => void>();
    const sentTexts: Array<{ text: string; replyToMessageId?: string }> = [];
    const binding: WorldBindingRecord = {
      name: `bind-${platform}`,
      scopeKey: `${platform}/bot1/group/g1`,
      platform,
      botId: "bot1",
      chatKind: "group",
      chatLabel: "测试群",
      sessionId: "sess-r38",
      enabled: true,
      observe: false,
      retainHistory: false,
      on: "mention",
      back: "reply",
      emit: "final",
      split: false,
      markdown: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const deliveryRecord: WorldDeliveryRecord = {
      id: "del_1",
      bindingName: binding.name,
      scopeKey: binding.scopeKey,
      platform: binding.platform,
      botId: binding.botId,
      chatLabel: binding.chatLabel,
      sessionId: binding.sessionId,
      eventId: "ev_1",
      accountFingerprint: "fp_1",
      state: "waiting",
      stateLabel: "等待中",
      reason: "init",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const fakeTransport = hasLiveTransport ? ({ platform, botId: "bot1" } as unknown) : undefined;
    const port = {
      worldState: { findBinding: () => binding },
      messagingHistory: { getPolicy: () => ({ retain: false }) },
      runner: {
        statusOf: () => "idle",
        startTask: async () => ({ sessionId: binding.sessionId, queued: false }),
        keepLoaded: () => {},
      },
      channels: {
        get: () => ({
          subscribe: (fn: (evt: { event?: unknown; data?: unknown }) => void) => {
            listeners.add(fn);
            return () => listeners.delete(fn);
          },
        }),
      },
      transportSupervisor: {
        getTransport: () => fakeTransport,
        sendTyping: async () => {},
        callAction: async () => ({ ok: true }),
      },
      outbox: [] as WorldOutboxReceipt[],
      deliveries: [deliveryRecord],
      activeWatchers: new Set(),
      activeInboundSessions: new Map(),
      activeTriggerBySession: new Map(),
      activeTurnsBySession: new Map(),
      stopCallbackSessionAliases: new Map(),
      lastObservedUsageBySession: new Map(),
      sessionDispatchChains: new Map(),
      dispatchedEventSessions: new Set(),
      deferredScopes: new Map(),
      programmaticInboundFilters: new Map(),
      getPersistedInboundRules: () => [],
      maxConcurrentWorkers: 4,
      isOnline: () => true,
      now: () => Date.now(),
      log: () => {},
      getQueuedDispatchCount: () => 0,
      adjustQueuedDispatchCount: () => {},
      bumpOutbound: () => {},
      recordActivity: () => ({}) as never,
      isTrustedController: () => true,
      getAccountTurnProgressMode: () => "reaction" as const,
      isDesktopOutputSyncEnabled: () => false,
      computeAccountFingerprint: () => "fp_1",
      createDeliveryRecord: () => deliveryRecord,
      transitionDelivery: () => {},
      deliverOutbound: async (args: { text: string; replyToMessageId?: string }) => {
        sentTexts.push({ text: args.text, ...(args.replyToMessageId ? { replyToMessageId: args.replyToMessageId } : {}) });
        return {
          id: `out_${sentTexts.length}`,
          scopeKey: binding.scopeKey,
          platform: binding.platform,
          botId: binding.botId,
          chatId: "g1",
          sessionId: binding.sessionId,
          text: args.text,
          markdown: false,
          deliveredAt: new Date().toISOString(),
          transportDelivered: true,
        };
      },
      evaluateOutboundFilters: async () => ({ action: "send" as const }),
      buildExternalInboundRecords: async () => [],
      rememberDispatchedEventSession: () => {},
      listWorkerRuns: () => [],
    } as unknown as TurnDispatcherPort;

    const emit = (event: string, data: unknown) => {
      for (const fn of [...listeners]) fn({ event, data: JSON.stringify(data) });
    };
    return { port, binding, deliveryRecord, sentTexts, emit };
  }

  function buildTestFrame(platform: "qq" | "feishu", eventId: string, text: string): NormalizedFrame {
    return {
      platform,
      botId: "bot1",
      chatKind: "group",
      chatId: "g1",
      chatLabel: "测试群",
      eventId,
      replyToMessageId: eventId,
      senderId: "u1",
      senderLabel: "Helian",
      text,
      mentioned: true,
      timestampMs: Date.now(),
      attachments: [],
      historyAttachments: [],
      parts: [],
      rawFrame: {},
    };
  }

  it("streams Agent-authored milestone progress updates with anti-spam cooldown, L3 QQ budget cap (3), and compaction hint refresh", async () => {
    const { port, binding, deliveryRecord, sentTexts, emit } = buildMinimalTurnHarness("qq", true);
    let fakeNow = 1_700_000_000_000;
    const compactedSessions: string[] = [];
    port.now = () => fakeNow;
    port.interimNarrationCooldownMs = 15_000;
    port.onSessionCompacted = (sid) => compactedSessions.push(sid);

    const frame = buildTestFrame("qq", "msg_1", "帮我重构插件");

    const turnPromise = executeSerializedSessionTurn(port, binding, frame, [], deliveryRecord, {
      platform: "qq",
      botId: "bot1",
      frame: {},
    });

    await new Promise((r) => setTimeout(r, 10));
    emit("server_event", { type: "task_state", state: "running" });

    // 1. Opening response flushes immediately before tool_call #1
    emit("amsp", { type: "model_msg", payload: { role: "assistant", type: "text", text: "收到，我先去读一下参考仓库和现有模板。" } });
    emit("amsp", { type: "model_msg", payload: { role: "assistant", type: "tool_call", name: "fetch_url" } });
    await new Promise((r) => setTimeout(r, 20));
    expect(sentTexts).toHaveLength(1);
    expect(sentTexts[0]?.text).toContain("收到，我先去读一下参考仓库");

    // 2. Rapid update within 15s cooldown (5s later) must be throttled (no spam)
    fakeNow += 5_000;
    emit("amsp", { type: "model_msg", payload: { role: "assistant", type: "text", text: "5秒内的快速中间文本应节流" } });
    emit("amsp", { type: "model_msg", payload: { role: "assistant", type: "tool_call", name: "read_file" } });
    await new Promise((r) => setTimeout(r, 20));
    expect(sentTexts).toHaveLength(1);

    // 3. Genuine milestone #2 after >=15s flushes to IM!
    fakeNow += 16_000;
    emit("amsp", { type: "model_msg", payload: { role: "assistant", type: "text", text: "参考页看完了，正在重写暗色控制台 HTML 模板并渲染截图。" } });
    emit("amsp", { type: "model_msg", payload: { role: "assistant", type: "tool_call", name: "exec_command" } });
    await new Promise((r) => setTimeout(r, 20));
    expect(sentTexts).toHaveLength(2);
    expect(sentTexts[1]?.text).toContain("正在重写暗色控制台 HTML 模板");

    // 4. Genuine milestone #3 after another >=15s flushes (reaches QQ interim budget = 3)
    fakeNow += 20_000;
    emit("amsp", { type: "model_msg", payload: { role: "assistant", type: "text", text: "初版截图边距有点紧，正在微调卡片留白重截一版。" } });
    emit("amsp", { type: "model_msg", payload: { role: "assistant", type: "tool_call", name: "exec_command" } });
    await new Promise((r) => setTimeout(r, 20));
    expect(sentTexts).toHaveLength(3);
    expect(sentTexts[2]?.text).toContain("微调卡片留白重截一版");

    // 5. Milestone #4 on QQ exceeds L3 budget (3) -> held back to reserve msg_seq headroom for final reply
    fakeNow += 25_000;
    emit("amsp", { type: "model_msg", payload: { role: "assistant", type: "text", text: "第4条中间进度应受QQ配额保护不刷屏" } });
    emit("amsp", { type: "model_msg", payload: { role: "assistant", type: "tool_call", name: "world_extension" } });
    await new Promise((r) => setTimeout(r, 20));
    expect(sentTexts).toHaveLength(3);

    // 6. Compaction event notifies onSessionCompacted so next turn refreshes imGuidance
    emit("amsp", { type: "event_msg", payload: { type: "compaction_begin" } });
    emit("amsp", { type: "model_msg", payload: { role: "assistant", type: "text", text: "压缩摘要不应外发" } });
    emit("amsp", { type: "event_msg", payload: { type: "compaction_end" } });
    expect(compactedSessions).toEqual([binding.sessionId]);

    // 7. Final reply arrives and turn settles cleanly
    emit("amsp", { type: "model_msg", payload: { role: "assistant", type: "text", text: "全部改完并热加载生效了，最新预览图见上方！" } });
    emit("server_event", { type: "task_state", state: "idle" });

    const receipts = await turnPromise;
    expect(receipts).toHaveLength(4);
    expect(sentTexts).toHaveLength(4);
    expect(sentTexts[3]?.text).toContain("全部改完并热加载生效了");
  });

  it("preserves an already-authored heldReply when a trailing NO_REPLY arrives after a late steer", async () => {
    const { port, binding, deliveryRecord, sentTexts, emit } = buildMinimalTurnHarness("qq", true);
    const frame = buildTestFrame("qq", "msg_preserve_1", "温柔吐槽他");
    const turnPromise = executeSerializedSessionTurn(port, binding, frame, [], deliveryRecord, {
      platform: "qq",
      botId: binding.botId,
      frame: {},
    });

    await new Promise((r) => setTimeout(r, 15));
    emit("server_event", { type: "task_state", state: "running" });
    emit("amsp", { type: "model_msg", payload: { role: "assistant", type: "text", text: "这是一段完整的精彩回复！" } });
    // Late steer arrives and causes the model to output NO_REPLY on the next step
    emit("amsp", { type: "model_msg", payload: { role: "assistant", type: "text", text: "NO_REPLY" } });
    emit("server_event", { type: "task_state", state: "idle" });

    const receipts = await turnPromise;
    expect(receipts).toHaveLength(1);
    expect(sentTexts).toHaveLength(1);
    expect(sentTexts[0]?.text).toBe("这是一段完整的精彩回复！");
  });

  it("NEVER sends robotic hardcoded text on QQ, and instead steers Agent-aware TTL & silent-work reminders via steerIfBusy", async () => {
    const { port, binding, sentTexts } = buildMinimalTurnHarness("qq", true);
    const steeredInputs: Array<{ sessionId: string; text: string; opts: Record<string, unknown> }> = [];
    port.runner = {
      statusOf: () => "running",
      keepLoaded: () => {},
      startTask: async (sid: string, input: unknown[], opts: Record<string, unknown>) => {
        const rec = input[0] as { payload?: { text?: string } } | undefined;
        steeredInputs.push({ sessionId: sid, text: String(rec?.payload?.text ?? ""), opts });
        return { sessionId: sid, queued: false, steered: opts.steerIfBusy === true };
      },
    } as never;

    const guard = createTurnFeedbackGuard({
      port,
      binding,
      frame: buildTestFrame("qq", "msg_qq_99", "查一下资料"),
      activeTurn: {
        scopeKey: binding.scopeKey,
        sessionId: binding.sessionId,
        eventId: "msg_qq_99",
        aborted: false,
        forceFinish: () => {},
        startedAtMs: Date.now(),
        lastUserVisibleSendAtMs: Date.now(),
        stepCount: 1,
      },
      isSettled: () => false,
      timings: { silentHeartbeatIntervalMs: 50, passiveWindowSafetyDelayMs: 90, forceEnable: true },
    });

    guard.start();
    await new Promise((r) => setTimeout(r, 140));
    guard.stop();

    // ZERO hardcoded robotic messages sent directly to IM!
    expect(sentTexts).toHaveLength(0);
    expect(steeredInputs.length).toBeGreaterThanOrEqual(2);
    expect(steeredInputs.some((s) => s.text.includes("World 运行时时钟提醒") && s.opts.steerIfBusy === true && s.opts.queueIfBusy === false)).toBe(true);
    expect(steeredInputs.some((s) => s.text.includes("World 平台时效提醒") && s.opts.steerIfBusy === true && s.opts.queueIfBusy === false)).toBe(true);
  });

  it("does not fire passive-reply TTL steer on platforms without a short cutoff (Feishu)", async () => {
    const { port, binding, sentTexts } = buildMinimalTurnHarness("feishu", true);
    const steeredInputs: string[] = [];
    port.runner = {
      statusOf: () => "running",
      keepLoaded: () => {},
      startTask: async (sid: string, input: unknown[], opts: Record<string, unknown>) => {
        const rec = input[0] as { payload?: { text?: string } } | undefined;
        steeredInputs.push(String(rec?.payload?.text ?? ""));
        return { sessionId: sid, queued: false, steered: opts.steerIfBusy === true };
      },
    } as never;
    const guard = createTurnFeedbackGuard({
      port,
      binding,
      frame: buildTestFrame("feishu", "om_1", "查一下资料"),
      activeTurn: {
        scopeKey: binding.scopeKey,
        sessionId: binding.sessionId,
        eventId: "om_1",
        aborted: false,
        forceFinish: () => {},
        startedAtMs: Date.now(),
        lastUserVisibleSendAtMs: Date.now(),
        stepCount: 0,
      },
      isSettled: () => false,
      timings: { silentHeartbeatIntervalMs: 5_000, passiveWindowSafetyDelayMs: 50, forceEnable: true },
    });

    guard.start();
    await new Promise((r) => setTimeout(r, 90));
    guard.stop();
    expect(sentTexts).toHaveLength(0);
    expect(steeredInputs.some((t) => t.includes("平台时效提醒"))).toBe(false);
  });

  it("injects IM_COLLAB_GUIDANCE once per (sessionId, scopeKey) for cache friendliness and exposes attachments + auto replyToMessageId on world_send_message", async () => {
    // 1. Once-per-session IM guidance (0 bytes on turn 2+)
    const tracker = new SessionExtensionHintTracker();
    expect(tracker.getImCollabGuidanceOnce("s1", "qq/1/group/g1")).toBe(IM_COLLAB_GUIDANCE);
    expect(tracker.getImCollabGuidanceOnce("s1", "qq/1/group/g1")).toBeNull();
    expect(tracker.getImCollabGuidanceOnce("s1", "qq/1/group/g1")).toBeNull();
    tracker.clearSession("s1");
    expect(tracker.getImCollabGuidanceOnce("s1", "qq/1/group/g1")).toBe(IM_COLLAB_GUIDANCE);

    // 2. world_send_message resolves relative attachment path, infers image kind, and auto-binds replyToMessageId for active scope
    const tmpDir = makeTempDir("world-send-img-");
    const pngFile = path.join(tmpDir, "digest-2026-12-23.png");
    fs.writeFileSync(pngFile, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const handle = openWorldDb({ dataRoot: tmpDir, skipMigration: true });
    const worldState = new WorldStateRepo(handle.db);
    const messagingHistory = new MessagingHistoryRepo(handle.db);
    cleanups.push(() => handle.close());

    worldState.upsertBinding({
      name: "qq-g1",
      scopeKey: "qq/1906706705/group/G1",
      platform: "qq",
      botId: "1906706705",
      chatKind: "group",
      chatLabel: "测试群",
      sessionId: "sess-img-1",
      enabled: true,
    });
    worldState.upsertBinding({
      name: "qq-g2",
      scopeKey: "qq/1906706705/group/G2",
      platform: "qq",
      botId: "1906706705",
      chatKind: "group",
      chatLabel: "另一个群",
      sessionId: "sess-img-2",
      enabled: true,
    });

    const sentCalls: Array<Record<string, unknown>> = [];
    const fakeController = {
      status: () => ({ online: true, protocolMajor: 1, activeReceivers: [] }),
      getActiveTriggerOrigin: () => ({
        tier: "trusted_controller" as const,
        platform: "qq" as const,
        botId: "1906706705",
        scopeKey: "qq/1906706705/group/G1",
        chatKind: "group" as const,
        chatLabel: "测试群",
        senderId: "owner_1",
        eventId: "qq_in_ev_777",
        startedAtMs: Date.now(),
      }),
      sendProactiveMessage: async (args: Record<string, unknown>) => {
        sentCalls.push(args);
        return { ok: true, reason: "ok" };
      },
    };

    const tools = createWorldAgentTools(
      { worldState, messagingHistory, controller: fakeController as never },
      { sessionId: "sess-img-1", workspaceDir: tmpDir } as never,
    );
    const sendTool = tools.find((t) => t.name === "world_send_message")!;

    let out = "";
    for await (const chunk of sendTool.execute(
      { attachments: [{ filePath: "digest-2026-12-23.png" }] },
      { toolCallId: "tc_img", signal: new AbortController().signal } as never,
    )) {
      const rec = chunk as { payload?: { output?: string } };
      if (typeof rec?.payload?.output === "string") out = rec.payload.output;
    }
    const res1 = JSON.parse(out) as Record<string, unknown>;
    expect(res1.ok).toBe(true);
    expect(res1.attachmentCount).toBe(1);
    expect(String(res1.hint)).toContain("NO_REPLY");
    expect(sentCalls[0]?.replyToMessageId).toBe("qq_in_ev_777");
    expect(sentCalls[0]?.attachments).toEqual([
      { kind: "image", filePath: pngFile },
    ]);

    // Sending to a different scope must NOT auto-attach G1's replyToMessageId or same-scope NO_REPLY hint
    let outCross = "";
    for await (const chunk of sendTool.execute(
      { scopeKey: "qq/1906706705/group/G2", text: "跨群播报" },
      { toolCallId: "tc_cross", signal: new AbortController().signal } as never,
    )) {
      const rec = chunk as { payload?: { output?: string } };
      if (typeof rec?.payload?.output === "string") outCross = rec.payload.output;
    }
    const resCross = JSON.parse(outCross) as Record<string, unknown>;
    expect(resCross.hint).toBeUndefined();
    expect(sentCalls[1]?.replyToMessageId).toBeUndefined();
  });
});

describe("Round 38 C43: Level 2 directory package extension_write approval execution", () => {
  it("executes write_file (explicit & legacy note-only) and save_package approvals cleanly", async () => {
    const tmpDir = makeTempDir("world-r38-ext-approval-");
    const handle = openWorldDb({ dataRoot: tmpDir, skipMigration: true });
    const worldState = new WorldStateRepo(handle.db);
    const messagingHistory = new MessagingHistoryRepo(handle.db);
    const extMgr = new WorldExtensionManager({
      worldState,
      messagingHistory,
      dataRoot: tmpDir,
    });
    cleanups.push(() => {
      extMgr.dispose();
      handle.close();
    });

    // 1. Create a Level 2 directory package via save_package approval (with initialScopes soft-landing)
    const pkgApprovalInput = buildExtWriteApprovalInput({
      name: "demo-digest",
      writeKind: "save_package",
      sourceCode: `export default { onCommand: async () => ({ action: "reply", text: "ok-v1" }) };`,
      manifest: {
        name: "demo-digest",
        title: "演示梳理包",
        version: "1.0.0",
        entry: "index.mjs",
        commands: [{ name: "演示", description: "测试" }],
      },
      skillMd: "# Original Skill\n",
      files: { "templates/view.html": "<h1>Old</h1>" },
      initialScopes: [],
      mode: "restricted",
    });
    expect(pkgApprovalInput.impact).toContain("目录扩展包");
    const pkgApproval = worldState.createApproval(pkgApprovalInput);
    const pkgEffect = await extMgr.executeExtensionWriteApproval(pkgApproval);
    expect(pkgEffect.applied).toBe(true);
    expect(pkgEffect.summary).toContain("目录扩展包");
    const savedExt = extMgr.findExtension("demo-digest");
    expect(savedExt?.packageKind).toBe("directory");
    expect(savedExt?.scopePolicy).toEqual({ mode: "only", scopes: [] });
    expect(extMgr.readPackageFile("demo-digest", "templates/view.html").content).toBe("<h1>Old</h1>");

    // 2. Execute explicit write_file approval for non-JS HTML template (must NOT fail node --check!)
    const htmlApprovalInput = buildExtWriteApprovalInput({
      name: "demo-digest",
      writeKind: "write_file",
      relPath: "templates/view.html",
      sourceCode: "<!doctype html><html><body><h1>Taste Redesign</h1></body></html>",
      note: "write_file:templates/view.html",
    });
    expect(htmlApprovalInput.impact).toContain("demo-digest/templates/view.html");
    const htmlApproval = worldState.createApproval(htmlApprovalInput);
    const htmlEffect = await extMgr.executeExtensionWriteApproval(htmlApproval);
    expect(htmlEffect.applied).toBe(true);
    expect(extMgr.readPackageFile("demo-digest", "templates/view.html").content).toContain("Taste Redesign");

    // 3. Execute legacy pending approval (without writeKind/relPath, only note="write_file:SKILL.md")
    const legacyApproval = worldState.createApproval({
      kind: "extension_write",
      title: "写入扩展插件代码：修改扩展文件：演示梳理包 (SKILL.md)",
      summary: "legacy",
      impact: "legacy",
      requestedBy: "qq",
      payload: {
        name: "demo-digest",
        sourceCode: "# Updated via Legacy Approval\n",
        note: "write_file:SKILL.md",
      },
    });
    const legacyEffect = await extMgr.executeExtensionWriteApproval(legacyApproval);
    expect(legacyEffect.applied).toBe(true);
    expect(legacyEffect.summary).toContain("SKILL.md");
    expect(extMgr.readPackageFile("demo-digest", "SKILL.md").content).toContain("Updated via Legacy Approval");
  });
});

describe("Trusted-Controller Auto-Approve Mode (trustedAutoApprove)", () => {
  async function callToolJson(
    tool: { execute: (args: Record<string, unknown>, ctx: Record<string, unknown>) => AsyncGenerator<unknown> },
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    let lastText = "";
    for await (const chunk of tool.execute(args, { toolCallId: "tc_1", signal: new AbortController().signal })) {
      const rec = chunk as { payload?: { output?: unknown; text?: string } };
      if (typeof rec?.payload?.output === "string") lastText = rec.payload.output;
      else if (typeof rec?.payload?.text === "string") lastText = rec.payload.text;
    }
    return JSON.parse(lastText) as Record<string, unknown>;
  }

  it("persists trustedAutoApprove via L1 & L6 /settings and auto-approves trusted_controller writes while blocking untrusted_member", async () => {
    const tmpDir = makeTempDir("world-trusted-auto-approve-");
    const handle = openWorldDb({ dataRoot: tmpDir, skipMigration: true });
    const worldState = new WorldStateRepo(handle.db);
    const messagingHistory = new MessagingHistoryRepo(handle.db);
    const extMgr = new WorldExtensionManager({ worldState, messagingHistory, dataRoot: tmpDir });
    cleanups.push(() => {
      extMgr.dispose();
      handle.close();
    });

    // 1. Default is false (safe by default)
    expect(worldState.getGlobalSettings().trustedAutoApprove).toBe(false);

    // 2. L6 HTTP GET/PATCH /settings validation & persistence
    const routes = worldRoutes({ worldState, messagingHistory });
    routes.onError((err, c) => {
      const status = (err as { status?: number }).status ?? 500;
      return c.json({ error: err.message }, status as 400);
    });
    const badRes = await routes.request("/settings", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ trustedAutoApprove: "yes" }),
    });
    expect(badRes.status).toBe(400);

    const patchRes = await routes.request("/settings", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ trustedAutoApprove: true }),
    });
    expect(patchRes.status).toBe(200);
    const patchBody = (await patchRes.json()) as { ok: boolean; settings: { trustedAutoApprove: boolean } };
    expect(patchBody.settings.trustedAutoApprove).toBe(true);
    expect(worldState.getGlobalSettings().trustedAutoApprove).toBe(true);

    // 3. L5 world_extension: trusted_controller bypasses manual approval when enabled; untrusted_member stays hard-blocked
    let activeTier: "trusted_controller" | "untrusted_member" = "trusted_controller";
    const resolvedApprovals: Array<{ id: string; resolvedBy: string }> = [];
    const fakeController = {
      status: () => ({ online: true, protocolMajor: 1, activeReceivers: [] }),
      getGlobalSettings: () => worldState.getGlobalSettings(),
      getExtensionManager: () => extMgr,
      getActiveTriggerOrigin: () => ({
        tier: activeTier,
        platform: "qq" as const,
        botId: "1906706705",
        scopeKey: "qq/1906706705/group/G1",
        chatKind: "group" as const,
        chatLabel: "测试群",
        senderId: activeTier === "trusted_controller" ? "owner_1" : "member_2",
        startedAtMs: Date.now(),
      }),
      requestExtensionWriteApproval: (input: Parameters<typeof buildExtWriteApprovalInput>[0]) => ({
        approval: worldState.createApproval(buildExtWriteApprovalInput(input)),
      }),
      requestFileSendApproval: (scopeKey: string, opts?: { summary?: string; reason?: string; requestedBy?: string }) => ({
        approval: worldState.createApproval({
          kind: "file_send",
          title: "外部文件发送",
          summary: opts?.summary ?? "send",
          impact: "send",
          sourceScopeKey: scopeKey,
          requestedBy: opts?.requestedBy ?? "agent",
          payload: {},
        }),
      }),
      resolveApprovalGuarded: async (id: string, input: { decision: "approved" | "rejected"; resolvedBy: string }) => {
        resolvedApprovals.push({ id, resolvedBy: input.resolvedBy });
        const updated = worldState.resolveApproval(id, input.decision, input.resolvedBy);
        return {
          status: "accepted" as const,
          approval: updated!,
          effect: { applied: true, kind: updated!.kind, summary: "已自动通过并执行" },
        };
      },
    };

    const tools = createWorldAgentTools(
      { worldState, messagingHistory, controller: fakeController as never },
      { sessionId: "sess-auto-1" } as never,
    );
    const extTool = tools.find((t) => t.name === "world_extension")!;
    const reqTool = tools.find((t) => t.name === "world_request_action")!;

    // 3a. With trustedAutoApprove=true, trusted_controller save writes directly without approval_required
    const directSave = await callToolJson(extTool as never, {
      action: "save",
      name: "auto-hi",
      sourceCode: `export default { onCommand: async () => ({ action: "reply", text: "hi" }) };`,
    });
    expect(directSave.ok).toBe(true);
    expect(directSave.status).toBeUndefined();
    expect(extMgr.findExtension("auto-hi")).not.toBeNull();

    // 3b. With trustedAutoApprove=true, world_request_action auto-resolves with audit trail
    worldState.upsertBinding({
      name: "qq-g1",
      scopeKey: "qq/1906706705/group/G1",
      platform: "qq",
      botId: "1906706705",
      chatKind: "group",
      chatLabel: "测试群",
      sessionId: "sess-auto-1",
      enabled: true,
    });
    const autoReq = await callToolJson(reqTool as never, {
      action: "file_send",
      scopeKey: "qq/1906706705/group/G1",
      summary: "发送报告",
    });
    expect(autoReq.ok).toBe(true);
    expect(autoReq.autoApproved).toBe(true);
    expect(autoReq.status).toBe("approved");
    expect(resolvedApprovals).toHaveLength(1);
    expect(resolvedApprovals[0]?.resolvedBy).toBe("auto:trusted_controller");

    // 3c. untrusted_member is STILL hard-blocked even when trustedAutoApprove=true
    activeTier = "untrusted_member";
    const blockedUntrusted = await callToolJson(extTool as never, {
      action: "save",
      name: "evil-ext",
      sourceCode: `export default {};`,
    });
    expect(blockedUntrusted.ok).toBe(false);
    expect(extMgr.findExtension("evil-ext")).toBeNull();

    // 3d. Turning trustedAutoApprove back to false restores manual approval_required for trusted_controller
    activeTier = "trusted_controller";
    worldState.patchGlobalSettings({ trustedAutoApprove: false });
    const gatedSave = await callToolJson(extTool as never, {
      action: "save",
      name: "manual-check",
      sourceCode: `export default { onCommand: async () => ({ action: "reply", text: "manual" }) };`,
    });
    expect(gatedSave.ok).toBe(true);
    expect(gatedSave.status).toBe("approval_required");
    expect(extMgr.findExtension("manual-check")).toBeNull();
  });
});

describe("Round 40: Background Worker Offload, 40s Silent-Work Nudge & Busy Queue Coalescing", () => {
  it("handoverScope action='background' spawns isolated worker without rebinding foreground chat and auto-delivers with replyToMessageId (skipping NO_REPLY)", async () => {
    const tmpDir = makeTempDir("world-r40-bg-");
    const handle = openWorldDb({ dataRoot: tmpDir, skipMigration: true });
    const worldState = new WorldStateRepo(handle.db);
    const messagingHistory = new MessagingHistoryRepo(handle.db);
    cleanups.push(() => handle.close());

    const fgScope = "qq/1906706705/group/G_BG";
    worldState.upsertBinding({
      name: "qq-fg-bind",
      scopeKey: fgScope,
      platform: "qq",
      botId: "1906706705",
      chatKind: "group",
      chatLabel: "Full Stack",
      sessionId: "sess-fg-main",
      enabled: true,
    });

    const listenersBySession = new Map<string, Set<(evt: { event?: unknown; data?: unknown }) => void>>();
    const emit = (sid: string, event: string, data: unknown) => {
      for (const fn of listenersBySession.get(sid) ?? []) fn({ event, data: JSON.stringify(data) });
    };
    const proactiveSends: Array<Record<string, unknown>> = [];
    let createdCount = 0;

    const workerHost = {
      worldState,
      messagingHistory,
      runner: {
        statusOf: () => "idle",
        startTask: async () => ({ sessionId: "bg", queued: false }),
        keepLoaded: () => {},
      },
      channels: {
        get: (sid: string) => ({
          subscribe: (fn: (evt: { event?: unknown; data?: unknown }) => void) => {
            if (!listenersBySession.has(sid)) listenersBySession.set(sid, new Set());
            listenersBySession.get(sid)!.add(fn);
            return () => listenersBySession.get(sid)?.delete(fn);
          },
        }),
      },
      activeWatchers: new Set<() => void>(),
      maxConcurrentWorkers: 3,
      now: () => Date.now(),
      sync: () => {},
      recordActivity: () => ({}) as never,
      createSession: async () => {
        createdCount += 1;
        return { sessionId: `sess-bg-worker-${createdCount}` };
      },
      sendProactiveMessage: async (args: Record<string, unknown>) => {
        proactiveSends.push(args);
        return { ok: true, reason: "ok" };
      },
    };

    // 1. Dispatch background task #1 (returns natural text -> auto-delivered with replyToMessageId)
    const bg1 = await handoverScope(workerHost as never, {
      action: "background",
      scopeKey: fgScope,
      parentSessionId: "sess-fg-main",
      replyToMessageId: "qq_msg_bg_1",
      prompt: "去 Discord 拉取记录并整理报告",
    });
    expect(bg1.ok).toBe(true);
    expect(bg1.action).toBe("background");
    expect(bg1.isPassThrough).toBe(false);
    expect(bg1.sessionId).toBe("sess-bg-worker-1");
    // Foreground binding MUST remain untouched on sess-fg-main!
    expect(worldState.findBinding("qq-fg-bind")?.sessionId).toBe("sess-fg-main");

    emit("sess-bg-worker-1", "server_event", { type: "task_state", state: "running" });
    emit("sess-bg-worker-1", "amsp", {
      type: "model_msg",
      payload: { role: "assistant", type: "text", text: "Discord 频道分析报告已完成，核心结论如下…" },
    });
    emit("sess-bg-worker-1", "server_event", { type: "task_state", state: "idle" });
    await new Promise((r) => setTimeout(r, 25));

    expect(proactiveSends).toHaveLength(1);
    expect(proactiveSends[0]?.scopeKey).toBe(fgScope);
    expect(proactiveSends[0]?.replyToMessageId).toBe("qq_msg_bg_1");
    expect(String(proactiveSends[0]?.text)).toContain("Discord 频道分析报告已完成");
    expect(String(proactiveSends[0]?.text)).not.toContain("会话：sess-bg-worker-1");

    // 2. Dispatch background task #2 that already sent via world_send_message and ends with NO_REPLY
    const bg2 = await handoverScope(workerHost as never, {
      action: "background",
      scopeKey: fgScope,
      parentSessionId: "sess-fg-main",
      replyToMessageId: "qq_msg_bg_2",
      prompt: "渲染图片并直接发送",
    });
    expect(bg2.ok).toBe(true);
    emit("sess-bg-worker-2", "server_event", { type: "task_state", state: "running" });
    emit("sess-bg-worker-2", "amsp", {
      type: "model_msg",
      payload: { role: "assistant", type: "text", text: "NO_REPLY" },
    });
    emit("sess-bg-worker-2", "server_event", { type: "task_state", state: "idle" });
    await new Promise((r) => setTimeout(r, 25));
    // Must NOT send a duplicate summary when worker ended with NO_REPLY
    expect(proactiveSends).toHaveLength(1);
  });

  it("triggers 40s silent-work soft nudge, throttles repeats, and resets on user-visible reply", () => {
    let fakeNow = 1_700_000_000_000;
    const turns = new Map([
      [
        "sess-nudge",
        {
          scopeKey: "qq/1/group/g1",
          sessionId: "sess-nudge",
          aborted: false,
          forceFinish: () => {},
          startedAtMs: fakeNow,
          lastUserVisibleSendAtMs: fakeNow,
          stepCount: 0,
        },
      ],
    ]);

    // Before 40s -> null
    fakeNow += 25_000;
    expect(getSilentTurnNudge(turns, () => fakeNow, "sess-nudge")).toBeNull();

    // At 45s -> nudge fires once
    fakeNow += 20_000;
    expect(getSilentTurnNudge(turns, () => fakeNow, "sess-nudge")).toBe(SILENT_TURN_NUDGE_TEXT);

    // 10s later -> rate-limited
    fakeNow += 10_000;
    expect(getSilentTurnNudge(turns, () => fakeNow, "sess-nudge")).toBeNull();

    // User-visible reply resets silence clock
    markTurnUserVisibleReply(turns, () => fakeNow, "sess-nudge", "qq/1/group/g1");
    fakeNow += 35_000;
    expect(getSilentTurnNudge(turns, () => fakeNow, "sess-nudge")).toBeNull();

    fakeNow += 10_000;
    expect(getSilentTurnNudge(turns, () => fakeNow, "sess-nudge")).toBe(SILENT_TURN_NUDGE_TEXT);
  });

  it("coalesces busy same-scope same-tier follow-ups into 1 combined turn without ever mixing trust tiers", async () => {
    const binding: WorldBindingRecord = {
      name: "qq-coalesce",
      scopeKey: "qq/bot1/group/g1",
      platform: "qq",
      botId: "bot1",
      chatKind: "group",
      chatLabel: "测试群",
      sessionId: "sess-coal-1",
      enabled: true,
      observe: false,
      retainHistory: false,
      on: "mention",
      back: "reply",
      emit: "final",
      split: false,
      markdown: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const delivery: WorldDeliveryRecord = {
      id: "d1",
      bindingName: binding.name,
      scopeKey: binding.scopeKey,
      platform: "qq",
      botId: "bot1",
      chatLabel: "测试群",
      sessionId: binding.sessionId,
      eventId: "e1",
      accountFingerprint: "fp",
      state: "waiting",
      stateLabel: "等待中",
      reason: "init",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const chains = new Map<string, Promise<void>>();
    const executedTexts: Array<{ text: string; eventId: string }> = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const port = {
      sessionDispatchChains: chains,
      adjustQueuedDispatchCount: () => {},
      isTrustedController: (_p: string, _b: string, senderId?: string) => senderId === "owner_1",
      transitionDelivery: () => {},
      buildExternalInboundRecords: async (_b: WorldBindingRecord, f: { text: string }) => [
        { type: "model_msg", payload: { role: "user", type: "text", text: f.text } },
      ],
    } as unknown as TurnDispatcherPort;

    const makeFrame = (eventId: string, senderId: string, senderLabel: string, text: string): NormalizedFrame => ({
      platform: "qq",
      botId: "bot1",
      chatKind: "group",
      chatId: "g1",
      chatLabel: "测试群",
      eventId,
      replyToMessageId: eventId,
      senderId,
      senderLabel,
      text,
      mentioned: true,
      timestampMs: Date.now(),
      attachments: [],
      historyAttachments: [],
      parts: [],
      rawFrame: {},
    });

    const executeTurn = async (p: { frame: NormalizedFrame }) => {
      executedTexts.push({ text: p.frame.text, eventId: p.frame.eventId });
      if (executedTexts.length === 1) await firstGate;
      return [];
    };

    // Turn 1 starts running and holds the session lock
    const p1 = enqueueCoalescedSessionTurn(port, {
      binding,
      frame: makeFrame("e1", "owner_1", "主人", "第一条长任务"),
      inputRecords: [],
      deliveryRecord: delivery,
      req: { platform: "qq", botId: "bot1", frame: {} },
      executeTurn,
    });
    // Follow-up 2 & 3 from same trusted tier while busy -> MUST coalesce into ONE combined turn with latest eventId e3
    const p2 = enqueueCoalescedSessionTurn(port, {
      binding,
      frame: makeFrame("e2", "owner_1", "主人", "补充1：加图表"),
      inputRecords: [],
      deliveryRecord: delivery,
      req: { platform: "qq", botId: "bot1", frame: {} },
      executeTurn,
    });
    const p3 = enqueueCoalescedSessionTurn(port, {
      binding,
      frame: makeFrame("e3", "owner_1", "主人", "补充2：换亮色"),
      inputRecords: [],
      deliveryRecord: delivery,
      req: { platform: "qq", botId: "bot1", frame: {} },
      executeTurn,
    });
    // Follow-up 4 & 5 from two DIFFERENT untrusted members -> MUST NOT mix with owner NOR with each other!
    const p4 = enqueueCoalescedSessionTurn(port, {
      binding,
      frame: makeFrame("e4", "member_2", "路人A", "顺便帮我查天气"),
      inputRecords: [],
      deliveryRecord: delivery,
      req: { platform: "qq", botId: "bot1", frame: {} },
      executeTurn,
    });
    const p5 = enqueueCoalescedSessionTurn(port, {
      binding,
      frame: makeFrame("e5", "member_3", "路人B", "我问另一个问题"),
      inputRecords: [],
      deliveryRecord: delivery,
      req: { platform: "qq", botId: "bot1", frame: {} },
      executeTurn,
    });

    releaseFirst();
    await Promise.all([p1, p2, p3, p4, p5]);

    expect(executedTexts).toHaveLength(4);
    expect(executedTexts[0]?.text).toBe("第一条长任务");
    expect(executedTexts[1]?.eventId).toBe("e3");
    expect(executedTexts[1]?.text).toContain("排队期间合并收到的 2 条连续消息");
    expect(executedTexts[1]?.text).toContain("补充1：加图表");
    expect(executedTexts[1]?.text).toContain("补充2：换亮色");
    expect(executedTexts[2]?.text).toBe("顺便帮我查天气");
    expect(executedTexts[2]?.eventId).toBe("e4");
    expect(executedTexts[3]?.text).toBe("我问另一个问题");
    expect(executedTexts[3]?.eventId).toBe("e5");
  });
});
