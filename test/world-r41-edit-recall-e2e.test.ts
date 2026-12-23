/**
 * Round 41 C47 (Part 2: L1/L4 E2E):
 * - Silent privacy-safe history sync on `message_recall` (erases body & attachments) and `message_edit`
 * - Zero zombie Agent wakeups on historical message edits/recalls
 * - Active running turn `steerIfBusy` linkage & pending queued turn cancel/edit linkage
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MessagingHistoryRepo, openWorldDb } from "../src/storage/index.js";
import type { WorldBindingRecord, WorldDeliveryRecord, WorldEvent } from "../src/shared/vocabulary.js";
import type { ActiveSessionTurn, NormalizedFrame } from "../src/engine/runtime-bridge.js";
import type { TurnDispatcherPort } from "../src/engine/turn-progress.js";
import { enqueueCoalescedSessionTurn } from "../src/engine/turn-queue.js";
import { applyMessageEditOrRecallMutation } from "../src/engine/message-mutation.js";
import { lookupMessageQuoteRef, recordMessageQuoteRef } from "../src/engine/message-quote-index.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("Round 41 C47 Part 2: silent history sync & active/pending turn linkage", () => {
  it("silently erases recalled messages and updates edited messages in SQLite + quote index without waking Agents for old messages", async () => {
    const tmpDir = makeTempDir("world-r41-mut-hist-");
    const handle = openWorldDb({ dataRoot: tmpDir, skipMigration: true });
    const history = new MessagingHistoryRepo(handle.db);
    cleanups.push(() => handle.close());

    const scopeKey = "discord/bot1/group/chan1";
    history.setPolicy(scopeKey, { retain: true });
    history.append({
      scopeKey,
      eventId: "dc_old_1",
      platform: "discord",
      senderId: "u1",
      senderLabel: "Alice",
      direction: "inbound",
      body: "私密密码123456",
      attachments: [{ kind: "image", label: "secret.png", fileName: "secret.png" }],
    });
    history.append({
      scopeKey,
      eventId: "dc_old_2",
      platform: "discord",
      senderId: "u2",
      senderLabel: "Bob",
      direction: "inbound",
      body: "原来的错别字需求",
    });
    recordMessageQuoteRef(history, scopeKey, ["dc_old_1"], {
      id: "dc_old_1",
      senderName: "Alice",
      text: "私密密码123456",
      attachments: ["secret.png"],
    });
    recordMessageQuoteRef(history, scopeKey, ["dc_old_2"], {
      id: "dc_old_2",
      senderName: "Bob",
      text: "原来的错别字需求",
    });

    const runnerCalls: unknown[] = [];
    const chains = new Map<string, Promise<void>>();
    const host = {
      messagingHistory: history,
      activeTurnsBySession: new Map<string, ActiveSessionTurn>(),
      recordActivity: () => ({}),
      getTurnDispatcherPort: () =>
        ({
          sessionDispatchChains: chains,
          runner: {
            statusOf: () => "idle",
            keepLoaded: () => {},
            startTask: async (...args: unknown[]) => {
              runnerCalls.push(args);
              return { sessionId: "s1", queued: false, steered: false };
            },
          },
        }) as unknown as TurnDispatcherPort,
    };

    // 1. Recall dc_old_1 -> body erased, attachments cleared, quote index wiped, ZERO runner calls
    const recallEvt: WorldEvent = {
      kind: "notice",
      subType: "message_recall",
      eventId: "dc_del_dc_old_1",
      platform: "discord",
      botId: "bot1",
      scopeKey,
      chatId: "chan1",
      chatKind: "group",
      targetMessageId: "dc_old_1",
      senderTrustTier: "untrusted_member",
      timestamp: new Date().toISOString(),
    };
    const r1 = await applyMessageEditOrRecallMutation(host, recallEvt);
    expect(r1).toEqual({ handled: true, historyUpdated: true, pendingAffected: false, activeSteered: false });
    const row1 = history.findByEventId(scopeKey, "dc_old_1");
    expect(row1?.body).toBe("[该消息已撤回]");
    expect(row1?.attachments).toBeUndefined();
    expect(lookupMessageQuoteRef(history, scopeKey, ["dc_old_1"])?.text).toBe("[该消息已撤回]");
    expect(lookupMessageQuoteRef(history, scopeKey, ["dc_old_1"])?.attachments).toBeUndefined();

    // 2. Edit dc_old_2 -> body updated silently, quote index updated, ZERO runner calls
    const editEvt: WorldEvent = {
      kind: "notice",
      subType: "message_edit",
      eventId: "dc_edit_dc_old_2",
      platform: "discord",
      botId: "bot1",
      scopeKey,
      chatId: "chan1",
      chatKind: "group",
      targetMessageId: "dc_old_2",
      text: "修正后的准确需求",
      senderTrustTier: "untrusted_member",
      timestamp: new Date().toISOString(),
    };
    const r2 = await applyMessageEditOrRecallMutation(host, editEvt);
    expect(r2).toEqual({ handled: true, historyUpdated: true, pendingAffected: false, activeSteered: false });
    expect(history.findByEventId(scopeKey, "dc_old_2")?.body).toBe("修正后的准确需求");
    expect(lookupMessageQuoteRef(history, scopeKey, ["dc_old_2"])?.text).toBe("修正后的准确需求");
    expect(runnerCalls).toHaveLength(0);
  });

  it("cancels/edits matching pending turns and steers matching active running turns via steerIfBusy", async () => {
    const tmpDir = makeTempDir("world-r41-mut-live-");
    const handle = openWorldDb({ dataRoot: tmpDir, skipMigration: true });
    const history = new MessagingHistoryRepo(handle.db);
    cleanups.push(() => handle.close());

    const scopeKey = "feishu/bot1/group/oc_1";
    const binding: WorldBindingRecord = {
      name: "fs-mut",
      scopeKey,
      platform: "feishu",
      botId: "bot1",
      chatKind: "group",
      chatLabel: "测试群",
      sessionId: "sess-mut-1",
      enabled: true,
      observe: false,
      retainHistory: false,
      on: "mention",
      back: "reply",
      emit: "final",
      split: false,
      markdown: true,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const makeDelivery = (eid: string): WorldDeliveryRecord => ({
      id: `d_${eid}`,
      bindingName: binding.name,
      scopeKey,
      platform: "feishu",
      botId: "bot1",
      chatLabel: "测试群",
      sessionId: binding.sessionId,
      eventId: eid,
      accountFingerprint: "fp",
      state: "waiting",
      stateLabel: "等待中",
      reason: "init",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const makeFrame = (eid: string, sid: string, text: string): NormalizedFrame => ({
      platform: "feishu",
      botId: "bot1",
      chatKind: "group",
      chatId: "oc_1",
      chatLabel: "测试群",
      eventId: eid,
      replyToMessageId: eid,
      senderId: sid,
      senderLabel: sid,
      text,
      mentioned: true,
      timestampMs: Date.now(),
      attachments: [],
      historyAttachments: [],
      parts: [],
      rawFrame: {},
    });

    const chains = new Map<string, Promise<void>>();
    const steeredTexts: string[] = [];
    const executed: Array<{ eventId: string; text: string }> = [];
    let releaseFirst!: () => void;
    const gate = new Promise<void>((r) => {
      releaseFirst = r;
    });

    const turnPort = {
      sessionDispatchChains: chains,
      adjustQueuedDispatchCount: () => {},
      isTrustedController: () => false,
      transitionDelivery: () => {},
      buildExternalInboundRecords: async (_b: WorldBindingRecord, f: { text: string }) => [
        { type: "model_msg", payload: { role: "user", type: "text", text: f.text } },
      ],
      runner: {
        statusOf: () => "running",
        keepLoaded: () => {},
        startTask: async (sid: string, input: unknown[], opts: Record<string, unknown>) => {
          const rec = input[0] as { payload?: { text?: string } } | undefined;
          steeredTexts.push(String(rec?.payload?.text ?? ""));
          return { sessionId: sid, queued: false, steered: opts.steerIfBusy === true };
        },
      },
    } as unknown as TurnDispatcherPort;

    const activeTurn: ActiveSessionTurn = {
      scopeKey,
      sessionId: binding.sessionId,
      eventId: "om_active_1",
      replyToMessageId: "om_active_1",
      aborted: false,
      forceFinish: () => {},
      startedAtMs: Date.now(),
      stepCount: 1,
    };
    const host = {
      messagingHistory: history,
      activeTurnsBySession: new Map([[binding.sessionId, activeTurn]]),
      recordActivity: () => ({}),
      getTurnDispatcherPort: () => turnPort,
    };

    const executeTurn = async (p: { frame: NormalizedFrame }) => {
      executed.push({ eventId: p.frame.eventId, text: p.frame.text });
      if (executed.length === 1) await gate;
      return [];
    };

    const p1 = enqueueCoalescedSessionTurn(turnPort, {
      binding,
      frame: makeFrame("om_active_1", "u1", "帮我改一下 A"),
      inputRecords: [],
      deliveryRecord: makeDelivery("om_active_1"),
      req: { platform: "feishu", botId: "bot1", frame: {} },
      executeTurn,
    });
    const p2 = enqueueCoalescedSessionTurn(turnPort, {
      binding,
      frame: makeFrame("om_pending_recall", "u2", "待会撤回这条"),
      inputRecords: [],
      deliveryRecord: makeDelivery("om_pending_recall"),
      req: { platform: "feishu", botId: "bot1", frame: {} },
      executeTurn,
    });
    const p3 = enqueueCoalescedSessionTurn(turnPort, {
      binding,
      frame: makeFrame("om_pending_edit", "u3", "原排队文本"),
      inputRecords: [],
      deliveryRecord: makeDelivery("om_pending_edit"),
      req: { platform: "feishu", botId: "bot1", frame: {} },
      executeTurn,
    });

    // 1. Active running turn edited -> steers immediately via steerIfBusy!
    const editActive = await applyMessageEditOrRecallMutation(host, {
      kind: "notice",
      subType: "message_edit",
      eventId: "fs_edit_1",
      platform: "feishu",
      botId: "bot1",
      scopeKey,
      chatId: "oc_1",
      chatKind: "group",
      targetMessageId: "om_active_1",
      text: "帮我改成 B 而不是 A",
      senderTrustTier: "untrusted_member",
      timestamp: new Date().toISOString(),
    });
    expect(editActive.activeSteered).toBe(true);
    expect(steeredTexts[0]).toContain("帮我改成 B 而不是 A");

    // 2. Pending turn recalled -> removed cleanly
    const recallPending = await applyMessageEditOrRecallMutation(host, {
      kind: "notice",
      subType: "message_recall",
      eventId: "fs_recall_2",
      platform: "feishu",
      botId: "bot1",
      scopeKey,
      chatId: "oc_1",
      chatKind: "group",
      targetMessageId: "om_pending_recall",
      senderTrustTier: "untrusted_member",
      timestamp: new Date().toISOString(),
    });
    expect(recallPending.pendingAffected).toBe(true);

    // 3. Pending turn edited -> updated in place before execution
    const editPending = await applyMessageEditOrRecallMutation(host, {
      kind: "notice",
      subType: "message_edit",
      eventId: "fs_edit_3",
      platform: "feishu",
      botId: "bot1",
      scopeKey,
      chatId: "oc_1",
      chatKind: "group",
      targetMessageId: "om_pending_edit",
      text: "新排队文本",
      senderTrustTier: "untrusted_member",
      timestamp: new Date().toISOString(),
    });
    expect(editPending.pendingAffected).toBe(true);

    releaseFirst();
    await Promise.all([p1, p2, p3]);
    expect(executed).toEqual([
      { eventId: "om_active_1", text: "帮我改一下 A" },
      { eventId: "om_pending_edit", text: "新排队文本" },
    ]);
  });
});
