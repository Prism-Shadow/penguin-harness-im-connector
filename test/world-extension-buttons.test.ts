/**
 * C14 Verification Suite — Native `wext:` Interaction Button Callback Router,
 * Coexistence Guards (`wstop:` / `wapp:` / `wask:` / `wown:`), Explain Pipeline,
 * and `group-digest` Interactive Button E2E across Telegram, Discord, Feishu & QQ.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { AmspRecord } from "@prismshadow/penguin-core";
import { evaluateExplain } from "../src/capabilities/explain.js";
import {
  encodeWorldExtensionCallbackData,
  extractExtensionButtonInteraction,
  parseWextCallbackData,
  parseWorldExtensionButtonId,
} from "../src/engine/extension-button-router.js";
import { mapReplyButtons } from "../src/engine/extension-pipeline.js";
import {
  WorldLiveController,
  type WorldChannelEvent,
  type WorldChannelsPort,
  type WorldCreateSessionArgs,
  type WorldSessionRecord,
  type WorldTaskRunnerPort,
} from "../src/engine/index.js";
import type {
  WorldAccountRecord,
  WorldBindingRecord,
  WorldExtensionRecord,
  WorldPlatform,
} from "../src/shared/vocabulary.js";
import { MessagingHistoryRepo, openWorldDb, WorldStateRepo } from "../src/storage/index.js";
import {
  attachNormalizedButtonMeta,
  normalizePlatformButtonFrame,
  type WorldTransportOutboundRequest,
} from "../src/transports/index.js";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_EXT_DIR = path.resolve(THIS_DIR, "..", "examples", "extensions");
const activeCleanups: Array<() => Promise<void>> = [];

function copyDirRecursive(srcDir: string, dstDir: string): void {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    if (entry.isDirectory()) copyDirRecursive(src, dst);
    else if (entry.isFile()) fs.copyFileSync(src, dst);
  }
}

interface CapturedOutbound {
  platform: WorldPlatform;
  botId: string;
  req: WorldTransportOutboundRequest;
}

async function createButtonHarness(opts: { installGroupDigest?: boolean; nowMs?: number } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "world-ext-c14-btn-"));
  const handle = openWorldDb({ dataRoot: dir, skipMigration: true });
  const worldState = new WorldStateRepo(handle.db);
  const history = new MessagingHistoryRepo(handle.db);
  const nowMs = opts.nowMs ?? Date.now();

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

  let autoReplyFn: (sessionId: string, prompt: string) => string = () => "NO_REPLY";
  const dispatchedInputs: Array<{ sessionId: string; texts: string[] }> = [];
  const runner: WorldTaskRunnerPort = {
    statusOf: () => "idle",
    keepLoaded: () => {},
    async startTask(sessionId: string, input: AmspRecord[]) {
      const texts = input
        .map((r) => ((r.payload as { text?: string } | undefined)?.text ?? ""))
        .filter(Boolean);
      dispatchedInputs.push({ sessionId, texts });
      const replyText = autoReplyFn(sessionId, texts.join("\n"));
      setTimeout(() => {
        const subs = [...(listeners.get(sessionId) ?? [])];
        for (const evt of [
          { event: "server_event", data: JSON.stringify({ type: "task_state", state: "running" }) },
          { event: "message", data: JSON.stringify({ type: "model_msg", payload: { type: "text", role: "assistant", text: replyText } }) },
          { event: "server_event", data: JSON.stringify({ type: "task_state", state: "idle" }) },
        ]) {
          for (const fn of subs) fn(evt);
        }
      }, 5);
      return { sessionId, queued: false };
    },
  };

  let sessionSeq = 0;
  const createSession = async (args: WorldCreateSessionArgs): Promise<WorldSessionRecord> => {
    sessionSeq += 1;
    return { sessionId: `btn_iso_${sessionSeq}`, projectId: args.projectId, agentId: args.agentId, ...(args.title ? { title: args.title } : {}) };
  };

  const controller = new WorldLiveController({
    worldState,
    messagingHistory: history,
    runner,
    channels,
    createSession,
    dataRoot: dir,
    now: () => nowMs,
  });

  const sentOutbound: CapturedOutbound[] = [];
  const tgCallbackAcks: Array<Record<string, unknown>> = [];
  const supervisor = (
    controller as unknown as {
      transportSupervisor: {
        getTransport: (p: WorldPlatform, b: string) => unknown;
        sendMessage: (p: WorldPlatform, b: string, req: WorldTransportOutboundRequest) => Promise<Record<string, unknown>>;
        callAction: (p: WorldPlatform, b: string, req: { action: string; args?: Record<string, unknown> }) => Promise<{ ok: boolean }>;
      };
    }
  ).transportSupervisor;

  supervisor.getTransport = () => ({ mocked: true });
  supervisor.sendMessage = async (platform, botId, req) => {
    sentOutbound.push({ platform, botId, req });
    return {
      ok: true,
      remoteMessageId: `mock_msg_${sentOutbound.length}`,
      ...(req.attachments?.length
        ? {
            attachments: req.attachments.map((a) => ({
              kind: a.kind,
              name: a.fileName ?? path.basename(a.filePath),
              mimeType: a.mimeType,
              localPath: a.filePath,
            })),
          }
        : {}),
    };
  };
  supervisor.callAction = async (platform, _botId, req) => {
    if (platform === "telegram" && (req.action === "interaction.ack" || req.action === "telegram.callback.answer")) {
      tgCallbackAcks.push(req.args ?? {});
    }
    return { ok: true };
  };

  if (opts.installGroupDigest) {
    const extDir = controller.getExtensionManager().getExtensionsDir();
    copyDirRecursive(path.join(EXAMPLES_EXT_DIR, "group-digest"), path.join(extDir, "group-digest"));
  }

  await controller.start();

  activeCleanups.push(async () => {
    await controller.stopAsync();
    handle.close();
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore transient Windows lock
    }
  });

  return {
    worldState,
    history,
    controller,
    dispatchedInputs,
    sentOutbound,
    tgCallbackAcks,
    setAutoReply: (fn: (sessionId: string, prompt: string) => string) => {
      autoReplyFn = fn;
    },
  };
}

afterEach(async () => {
  while (activeCleanups.length > 0) {
    const fn = activeCleanups.pop();
    if (fn) await fn();
  }
});

describe("C14 wext: Callback Parser & Coexistence Guards", () => {
  it("parses valid wext:<extName>:<buttonId> (preserving colons in buttonId) and rejects malformed/reserved prefixes", () => {
    expect(parseWextCallbackData("wext:btn-ext:confirm_item")).toEqual({
      extName: "btn-ext",
      buttonId: "confirm_item",
      callbackData: "wext:btn-ext:confirm_item",
    });
    expect(parseWextCallbackData("wext:btn-ext:archive:42:extra")).toEqual({
      extName: "btn-ext",
      buttonId: "archive:42:extra",
      callbackData: "wext:btn-ext:archive:42:extra",
    });

    for (const bad of ["wext:", "wext::foo", "wext:btn-ext:", "wext:btn-ext", "wext:  :bar", "wext:foo:   ", ""]) {
      expect(parseWextCallbackData(bad)).toBeNull();
    }
    for (const reserved of ["wstop:sess_123", "wapp:appr_1:approve", "world_appr:approve:appr_1:v1", "wask:q_12345678:opt1", "wown:claim_abc", "button.confirm"]) {
      expect(parseWextCallbackData(reserved)).toBeNull();
    }
  });

  it("extracts wext: across Telegram, Discord, Feishu (string & object action.value), and direct interaction.created", () => {
    const nowMs = 1_770_000_000_000;

    const tg = extractExtensionButtonInteraction(
      {
        platform: "telegram",
        botId: "tg_bot",
        frame: {
          update_id: 901,
          callback_query: {
            id: "cq_tg_1",
            data: "wext:btn-ext:confirm_item",
            from: { id: 1001, first_name: "Alice" },
            message: { message_id: 555, message_thread_id: 77, chat: { id: -100999, type: "supergroup" } },
          },
        },
      },
      nowMs,
    );
    expect(tg).toMatchObject({
      interactionId: "cq_tg_1",
      extName: "btn-ext",
      buttonId: "confirm_item",
      callbackData: "wext:btn-ext:confirm_item",
      scopeKey: "telegram/tg_bot/group/-100999/topic/77",
      chatId: "-100999",
      threadId: "77",
      senderId: "1001",
      senderLabel: "Alice",
      targetMessageId: "555",
      timestampMs: nowMs,
    });

    const dc = extractExtensionButtonInteraction(
      {
        platform: "discord",
        botId: "dc_bot",
        frame: {
          t: "INTERACTION_CREATE",
          d: {
            id: "dc_int_2",
            guild_id: "g_1",
            channel_id: "ch_2",
            data: { custom_id: "wext:btn-ext:archive:42" },
            member: { user: { id: "u_dc_9", username: "bob", global_name: "Bob" } },
            message: { id: "dc_msg_88" },
          },
        },
      },
      nowMs,
    );
    expect(dc).toMatchObject({
      interactionId: "dc_int_2",
      extName: "btn-ext",
      buttonId: "archive:42",
      scopeKey: "discord/dc_bot/group/ch_2",
      senderId: "u_dc_9",
      senderLabel: "Bob",
      targetMessageId: "dc_msg_88",
    });

    const fsObj = extractExtensionButtonInteraction(
      {
        platform: "feishu",
        botId: "fs_bot",
        frame: {
          header: { event_id: "fs_ev_3", event_type: "card.action.trigger" },
          event: {
            operator: { open_id: "ou_carol", name: "Carol" },
            context: { open_chat_id: "oc_group_3", open_message_id: "om_card_3" },
            action: { value: { callbackData: "wext:btn-ext:pin_now" } },
          },
        },
      },
      nowMs,
    );
    expect(fsObj).toMatchObject({
      interactionId: "fs_ev_3",
      extName: "btn-ext",
      buttonId: "pin_now",
      scopeKey: "feishu/fs_bot/group/oc_group_3",
      senderId: "ou_carol",
      targetMessageId: "om_card_3",
    });

    const fsStr = extractExtensionButtonInteraction(
      {
        platform: "feishu",
        botId: "fs_bot",
        scopeKey: "feishu/fs_bot/group/oc_group_3",
        frame: {
          header: { event_id: "fs_ev_4", event_type: "card.action.trigger" },
          event: { operator: { open_id: "ou_dave" }, action: { value: "wext:btn-ext:pin_str:v2" } },
        },
      },
      nowMs,
    );
    expect(fsStr).toMatchObject({ interactionId: "fs_ev_4", extName: "btn-ext", buttonId: "pin_str:v2", chatId: "oc_group_3" });

    const direct = extractExtensionButtonInteraction(
      {
        platform: "feishu",
        botId: "fs_bot",
        scopeKey: "feishu/fs_bot/group/oc_direct",
        frame: {
          type: "interaction.created",
          interactionId: "int_direct_5",
          actionValue: "wext:btn-ext:quick_ok",
          senderId: "u_direct",
          targetMessageId: "msg_direct_5",
        },
      },
      nowMs,
    );
    expect(direct).toMatchObject({
      interactionId: "int_direct_5",
      extName: "btn-ext",
      buttonId: "quick_ok",
      scopeKey: "feishu/fs_bot/group/oc_direct",
      targetMessageId: "msg_direct_5",
    });
  });

  it("NEVER intercepts wstop:, wapp:, wask:, wown:, or approval interactions", () => {
    const nonWextPayloads = [
      { platform: "telegram" as const, botId: "tg", frame: { callback_query: { id: "1", data: "wstop:sess_abc", from: { id: 1 }, message: { chat: { id: 1, type: "group" } } } } },
      { platform: "telegram" as const, botId: "tg", frame: { callback_query: { id: "2", data: "wask:q_123:opt1", from: { id: 1 }, message: { chat: { id: 1, type: "group" } } } } },
      { platform: "discord" as const, botId: "dc", frame: { t: "INTERACTION_CREATE", d: { id: "3", channel_id: "c1", data: { custom_id: "wapp:appr_1:approve" } } } },
      { platform: "discord" as const, botId: "dc", frame: { t: "INTERACTION_CREATE", d: { id: "4", channel_id: "c1", data: { custom_id: "world_appr:approve:appr_1" } } } },
      { platform: "feishu" as const, botId: "fs", frame: { header: { event_type: "card.action.trigger" }, event: { action: { value: { callbackData: "wown:claim_9" } } } } },
      { platform: "feishu" as const, botId: "fs", frame: { type: "interaction.created", callbackData: "wask:q_99:yes", approvalId: "appr_1", decision: "approve" } },
    ];
    for (const req of nonWextPayloads) {
      expect(extractExtensionButtonInteraction(req)).toBeNull();
    }
  });

  it("enforces Telegram 64-byte UTF-8 guard for wext: callbackData and transparently resolves short tokens", () => {
    const shortEncoded = encodeWorldExtensionCallbackData("btn-ext", "confirm_item");
    expect(shortEncoded).toBe("wext:btn-ext:confirm_item");
    expect(Buffer.byteLength(shortEncoded, "utf8")).toBeLessThanOrEqual(64);
    expect(parseWorldExtensionButtonId(shortEncoded)).toEqual({
      extName: "btn-ext",
      buttonId: "confirm_item",
      callbackData: "wext:btn-ext:confirm_item",
    });

    const longChineseId = "切换主题:深度科技暗夜模式:2026年12月22日群聊完整归档视图";
    const longExt = "group-digest-ultra-extended";
    expect(Buffer.byteLength(`wext:${longExt}:${longChineseId}`, "utf8")).toBeGreaterThan(64);

    const encodedLong = encodeWorldExtensionCallbackData(longExt, longChineseId);
    expect(encodedLong.startsWith("wext:~")).toBe(true);
    expect(Buffer.byteLength(encodedLong, "utf8")).toBeLessThanOrEqual(64);
    // Deterministic across re-renders
    expect(encodeWorldExtensionCallbackData(longExt, longChineseId)).toBe(encodedLong);
    // Transparently decodes back to exact extName + buttonId
    expect(parseWorldExtensionButtonId(encodedLong)).toEqual({
      extName: longExt,
      buttonId: longChineseId,
      callbackData: encodedLong,
    });
    expect(parseWextCallbackData(encodedLong)).toEqual({
      extName: longExt,
      buttonId: longChineseId,
      callbackData: encodedLong,
    });

    // Long ASCII payload (> 64 bytes)
    const longAsciiId = "action:" + "a".repeat(80);
    const encodedAscii = encodeWorldExtensionCallbackData("my-ext", longAsciiId);
    expect(encodedAscii.startsWith("wext:~")).toBe(true);
    expect(Buffer.byteLength(encodedAscii, "utf8")).toBeLessThanOrEqual(64);
    expect(parseWorldExtensionButtonId(encodedAscii)).toEqual({
      extName: "my-ext",
      buttonId: longAsciiId,
      callbackData: encodedAscii,
    });

    // Unknown short token returns null
    expect(parseWorldExtensionButtonId("wext:~deadbeef00000000")).toBeNull();

    // Expired short token returns null
    const expiredToken = encodeWorldExtensionCallbackData("exp-ext", "very-long-button-id-" + "x".repeat(60), 1_000);
    expect(parseWorldExtensionButtonId(expiredToken, 1_000 + 8 * 24 * 60 * 60 * 1_000)).toBeNull();
  });
});

describe("C14 Live Controller E2E Button Routing & Coexistence", () => {
  it("routes wext: across Telegram, Discord, Feishu & direct frames directly to target extension at 0 Token", async () => {
    const h = await createButtonHarness();
    const mgr = h.controller.getExtensionManager();

    await mgr.saveExtensionSource({
      name: "btn-ext",
      title: "按钮交互测试扩展",
      sourceCode: `export default {
  async onEvent(event, ctx) {
    if (event.kind !== "interaction" || event.subType !== "button") return { action: "next" };
    const bid = event.rawMeta?.buttonId || "";
    if (bid === "silent_drop") return { action: "drop", reason: "button_silently_acked" };
    return ctx.reply("BTN_OK:" + bid + "|CB=" + (event.rawMeta?.callbackData || "") + "|MSG=" + (event.targetMessageId || ""), {
      reason: "btn_replied",
      buttons: [{ id: "follow_up", label: "继续" }],
    });
  },
};`,
    });

    await mgr.saveExtensionSource({
      name: "other-ext",
      title: "无关扩展",
      sourceCode: `export default {
  async onEvent(_event, ctx) {
    await ctx.kv.incr("called_count", 1);
    return ctx.reply("OTHER_EXT_SHOULD_NOT_RUN");
  },
};`,
    });

    const tgScope = "telegram/tg_bot/group/-100500";
    const dcScope = "discord/dc_bot/group/ch_500";
    const fsScope = "feishu/fs_bot/group/oc_500";
    for (const [name, scopeKey, sessionId, botId, platform] of [
      ["b-tg", tgScope, "sess_tg", "tg_bot", "telegram"],
      ["b-dc", dcScope, "sess_dc", "dc_bot", "discord"],
      ["b-fs", fsScope, "sess_fs", "fs_bot", "feishu"],
    ] as const) {
      h.worldState.upsertBinding({ name, scopeKey, sessionId, botId, platform, chatKind: "group", chatLabel: name, on: "mention", back: "reply", enabled: true });
    }

    const tgRes = await h.controller.ingestFrame({
      platform: "telegram",
      botId: "tg_bot",
      frame: {
        callback_query: {
          id: "tg_cb_101",
          data: "wext:btn-ext:confirm_item",
          from: { id: 42, first_name: "Alice" },
          message: { message_id: 9001, chat: { id: -100500, type: "supergroup" } },
        },
      },
    });
    expect(tgRes).toMatchObject({ outcome: "observed", reason: "extension_button_reply" });
    expect(tgRes.receipts?.[0]?.text).toBe("BTN_OK:confirm_item|CB=wext:btn-ext:confirm_item|MSG=9001");
    expect(h.sentOutbound.at(-1)?.req.buttons).toEqual([[{ label: "继续", callbackData: "wext:btn-ext:follow_up" }]]);
    expect(h.tgCallbackAcks.some((a) => a.callbackQueryId === "tg_cb_101")).toBe(true);

    const dcRes = await h.controller.ingestFrame({
      platform: "discord",
      botId: "dc_bot",
      frame: {
        t: "INTERACTION_CREATE",
        d: {
          id: "dc_int_202",
          guild_id: "g_500",
          channel_id: "ch_500",
          data: { custom_id: "wext:btn-ext:archive:42" },
          member: { user: { id: "dc_u1", username: "Bob" } },
          message: { id: "dc_m_77" },
        },
      },
    });
    expect(dcRes.receipts?.[0]?.text).toBe("BTN_OK:archive:42|CB=wext:btn-ext:archive:42|MSG=dc_m_77");

    const fsRes = await h.controller.ingestFrame({
      platform: "feishu",
      botId: "fs_bot",
      frame: {
        header: { event_id: "fs_ev_303", event_type: "card.action.trigger" },
        event: {
          operator: { open_id: "ou_1", name: "Carol" },
          context: { open_chat_id: "oc_500", open_message_id: "om_card_88" },
          action: { value: { callbackData: "wext:btn-ext:pin_now" } },
        },
      },
    });
    expect(fsRes.receipts?.[0]?.text).toBe("BTN_OK:pin_now|CB=wext:btn-ext:pin_now|MSG=om_card_88");

    const directRes = await h.controller.ingestFrame({
      platform: "feishu",
      botId: "fs_bot",
      scopeKey: fsScope,
      frame: { type: "interaction.created", interactionId: "dir_int_404", callbackData: "wext:btn-ext:direct_hit", senderId: "ou_2", targetMessageId: "om_dir_99" },
    });
    expect(directRes.receipts?.[0]?.text).toBe("BTN_OK:direct_hit|CB=wext:btn-ext:direct_hit|MSG=om_dir_99");

    const dropRes = await h.controller.ingestFrame({
      platform: "feishu",
      botId: "fs_bot",
      scopeKey: fsScope,
      frame: { type: "interaction.created", interactionId: "dir_int_405", callbackData: "wext:btn-ext:silent_drop" },
    });
    expect(dropRes).toMatchObject({ outcome: "observed", reason: "extension_button_handled" });

    const missingRes = await h.controller.ingestFrame({
      platform: "feishu",
      botId: "fs_bot",
      scopeKey: fsScope,
      frame: { type: "interaction.created", interactionId: "dir_int_406", callbackData: "wext:no-such-ext:click" },
    });
    expect(missingRes).toMatchObject({ outcome: "ignored", reason: "extension_button_target_unavailable" });

    expect(h.dispatchedInputs).toHaveLength(0);
    expect(mgr.listExtensionKv("other-ext")).toHaveLength(0);
    const activities = h.controller.getRecentActivity({ limit: 30 });
    expect(activities.some((a) => a.kind === "extension" && a.summary.includes("响应按钮点击（零 Token）"))).toBe(true);
    expect(activities.some((a) => a.kind === "extension" && a.status === "warning")).toBe(true);

    // Coexistence check: `wask:` routes to questions engine untouched
    const qRes = await h.controller.askUser({
      scopeKey: tgScope,
      sessionId: "sess_tg",
      question: "确认部署环境？",
      options: [{ id: "staging", label: "预发" }, { id: "prod", label: "生产" }],
    });
    const waskRes = await h.controller.ingestFrame({
      platform: "telegram",
      botId: "tg_bot",
      frame: {
        callback_query: {
          id: "tg_wask_1",
          data: `wask:${qRes.question.id}:staging`,
          from: { id: 42, first_name: "Alice" },
          message: { message_id: 9002, chat: { id: -100500, type: "supergroup" } },
        },
      },
    });
    expect(waskRes).toMatchObject({ outcome: "observed", reason: "question_answered" });
  }, 20_000);

  it("transparently encodes >64-byte wext: buttons on reply and routes the short token click back to onEvent", async () => {
    const h = await createButtonHarness();
    const mgr = h.controller.getExtensionManager();
    const longButtonId = "导出完整周报视图:包含中文与长标识符:" + "z".repeat(40);
    const tgScope = "telegram/tg_bot/group/-100600";

    h.worldState.upsertBinding({
      name: "b-tg-long",
      scopeKey: tgScope,
      sessionId: "sess_tg_long",
      botId: "tg_bot",
      platform: "telegram",
      chatKind: "group",
      chatLabel: "TG Long Btn",
      on: "mention",
      back: "reply",
      enabled: true,
    });

    await mgr.saveExtensionSource({
      name: "long-btn-ext",
      title: "长按钮编码测试",
      sourceCode: `export default {
  commands: [{ name: "longbtn", description: "Emit >64-byte button" }],
  async onCommand(_cmd, ctx) {
    return ctx.reply("请选择操作", {
      buttons: [{ id: ${JSON.stringify(longButtonId)}, label: "📊 导出完整周报" }],
    });
  },
  async onEvent(event, ctx) {
    if (event.kind !== "interaction" || event.subType !== "button") return { action: "next" };
    return ctx.reply("RESOLVED_LONG_BTN:" + event.rawMeta?.buttonId);
  },
};`,
    });

    await h.controller.ingestFrame({
      platform: "telegram",
      botId: "tg_bot",
      scopeKey: tgScope,
      frame: {
        message: {
          message_id: 801,
          chat: { id: -100600, type: "supergroup" },
          from: { id: 77, first_name: "Alice" },
          text: "/longbtn",
        },
      },
    });

    const emittedCb = h.sentOutbound.at(-1)?.req.buttons?.[0]?.[0]?.callbackData ?? "";
    expect(emittedCb.startsWith("wext:~")).toBe(true);
    expect(Buffer.byteLength(emittedCb, "utf8")).toBeLessThanOrEqual(64);

    const clickRes = await h.controller.ingestFrame({
      platform: "telegram",
      botId: "tg_bot",
      frame: {
        callback_query: {
          id: "tg_long_click_1",
          data: emittedCb,
          from: { id: 77, first_name: "Alice" },
          message: { message_id: 802, chat: { id: -100600, type: "supergroup" } },
        },
      },
    });
    expect(clickRes).toMatchObject({ outcome: "observed", reason: "extension_button_reply" });
    expect(clickRes.receipts?.[0]?.text).toBe(`RESOLVED_LONG_BTN:${longButtonId}`);
  }, 20_000);
});

describe("C14 group-digest Interactive Button E2E (Telegram / Feishu / Discord vs QQ / GitHub)", () => {
  it("strips unsupported native buttons at L4 delivery boundary via L3 capability check with 0 platform hardcoding in group-digest", () => {
    const sampleButtons = [{ id: "render_html", label: "🌐 生成网页看板" }];
    for (const p of ["feishu", "discord", "telegram"] as const) {
      expect(mapReplyButtons("group-digest", sampleButtons, p)).toEqual([
        [{ label: "🌐 生成网页看板", callbackData: "wext:group-digest:render_html" }],
      ]);
    }
    for (const p of ["qq", "wechat", "github"] as const) {
      expect(mapReplyButtons("group-digest", sampleButtons, p)).toBeUndefined();
    }

    const digestSource = fs.readFileSync(path.join(EXAMPLES_EXT_DIR, "group-digest", "index.mjs"), "utf8");
    expect(digestSource).not.toContain("NATIVE_BUTTON_PLATFORMS");
    expect(digestSource).not.toMatch(/["'](?:feishu|discord|telegram)["']/);
  });

  it("attaches [🌐 生成网页看板] on Telegram/Feishu/Discord, omits on QQ/GitHub via L4 stripping, and renders HTML board at 0 Token on click", async () => {
    const nowMs = Date.now();
    const h = await createButtonHarness({ installGroupDigest: true, nowMs });
    const mgr = h.controller.getExtensionManager();
    await mgr.hydrateExtensions();

    expect(mgr.findExtension("group-digest")?.manifest.hooks).toContain("onEvent");

    h.setAutoReply((_sid, prompt) =>
      prompt.includes("SKILL: 群聊梳理与分析")
        ? JSON.stringify({
            oneLineSummary: "团队完成了原生交互按钮回调路由的设计与联调。",
            topics: [{ title: "wext 按钮路由协议", summary: "统一按钮点击事件为 interaction/button。", participants: ["Alice", "Bob"] }],
            decisions: ["按钮点击直达目标扩展 onEvent（零 Token）"],
            actionItems: ["为 group-digest 增加一键生成网页看板按钮"],
            highlights: ["QQ 与 GitHub 自动降级保留纯文本提示"],
          })
        : "NO_REPLY",
    );

    const scopes: Array<{ platform: WorldPlatform; botId: string; chatId: string; scopeKey: string }> = [
      { platform: "telegram", botId: "tg_bot", chatId: "-100801", scopeKey: "telegram/tg_bot/group/-100801" },
      { platform: "feishu", botId: "fs_bot", chatId: "oc_802", scopeKey: "feishu/fs_bot/group/oc_802" },
      { platform: "discord", botId: "dc_bot", chatId: "ch_803", scopeKey: "discord/dc_bot/group/ch_803" },
      { platform: "qq", botId: "qq_bot", chatId: "grp_804", scopeKey: "qq/qq_bot/group/grp_804" },
      { platform: "github", botId: "gh_bot", chatId: "acme/world", scopeKey: "github/gh_bot/repo/acme/world/issue/42" },
    ];

    for (const s of scopes) {
      h.worldState.upsertBinding({
        name: `b-${s.platform}`,
        scopeKey: s.scopeKey,
        sessionId: `primary_${s.platform}`,
        botId: s.botId,
        platform: s.platform,
        chatKind: "group",
        chatLabel: `${s.platform} 研发群`,
        on: "mention",
        back: "reply",
        retainHistory: true,
        enabled: true,
      });
      h.history.setPolicy(s.scopeKey, { retain: true });
      for (let i = 1; i <= 4; i += 1) {
        h.history.append({
          scopeKey: s.scopeKey,
          eventId: `${s.platform}_h_${i}`,
          platform: s.platform,
          senderId: `u_${i}`,
          senderLabel: `成员${i}`,
          direction: "inbound",
          body: `讨论第 ${i} 条进展：wext 按钮路由支持零 Token 网页看板渲染`,
          createdAtMs: nowMs - (5 - i) * 60_000,
        });
      }
    }

    const expectedBtn = [[{ label: "🌐 生成网页看板", callbackData: "wext:group-digest:render_html" }]];

    await h.controller.ingestFrame({
      platform: "telegram",
      botId: "tg_bot",
      scopeKey: scopes[0]!.scopeKey,
      frame: { message: { message_id: 101, chat: { id: -100801, type: "supergroup" }, from: { id: 701, first_name: "Alice" }, text: "/群梳理" } },
    });
    expect(h.sentOutbound.at(-1)?.req.buttons).toEqual(expectedBtn);

    await h.controller.ingestFrame({
      platform: "feishu",
      botId: "fs_bot",
      scopeKey: scopes[1]!.scopeKey,
      frame: {
        header: { event_type: "im.message.receive_v1" },
        event: {
          sender: { sender_type: "user", name: "Bob", sender_id: { open_id: "ou_bob" } },
          message: { message_id: "om_fs_102", chat_id: "oc_802", chat_type: "group", message_type: "text", content: JSON.stringify({ text: "/群梳理" }) },
        },
      },
    });
    expect(h.sentOutbound.at(-1)?.req.buttons).toEqual(expectedBtn);

    await h.controller.ingestFrame({
      platform: "discord",
      botId: "dc_bot",
      scopeKey: scopes[2]!.scopeKey,
      frame: { t: "MESSAGE_CREATE", d: { id: "dc_m_103", guild_id: "g_803", channel_id: "ch_803", author: { id: "u_dc_1", username: "Carol" }, content: "/群梳理" } },
    });
    expect(h.sentOutbound.at(-1)?.req.buttons).toEqual(expectedBtn);

    await h.controller.ingestFrame({
      platform: "qq",
      botId: "qq_bot",
      scopeKey: scopes[3]!.scopeKey,
      frame: { t: "GROUP_AT_MESSAGE_CREATE", d: { id: "qq_m_104", group_openid: "grp_804", author: { member_openid: "qq_u1" }, content: "/群梳理" } },
    });
    expect(h.sentOutbound.at(-1)?.req.buttons).toBeUndefined();
    expect(h.sentOutbound.at(-1)?.req.text).toContain("/群梳理 视图");

    const ghRes = await h.controller.ingestFrame({
      platform: "github",
      botId: "gh_bot",
      scopeKey: scopes[4]!.scopeKey,
      frame: {
        commentId: "gh_c_105",
        chatId: "acme/world",
        threadId: "42",
        resourceKind: "issue",
        senderId: "gh_u1",
        senderLabel: "Dave",
        body: "/群梳理",
        mentioned: true,
      },
    });
    expect(ghRes).toMatchObject({ outcome: "observed", reason: "extension_reply" });
    expect(h.sentOutbound.at(-1)?.req.buttons).toBeUndefined();
    expect(h.sentOutbound.at(-1)?.req.text).toContain("/群梳理 视图");

    // dryRun still preserves the raw extension decision buttons even on QQ (L4 strips only on delivery)
    const dryQq = await mgr.dryRunExtension("group-digest", {
      scopeKey: scopes[3]!.scopeKey,
      platform: "qq",
      text: "/群梳理",
      mockSessionText: JSON.stringify({
        oneLineSummary: "QQ dry-run test",
        topics: [],
        decisions: [],
        actionItems: [],
        highlights: [],
      }),
    });
    expect(dryQq.ok).toBe(true);
    expect(dryQq.decision.action).toBe("reply");
    if (dryQq.decision.action === "reply") {
      expect(dryQq.decision.buttons).toEqual([{ id: "render_html", label: "🌐 生成网页看板" }]);
    }

    const llmCallsBeforeClick = h.dispatchedInputs.length;
    const clickRes = await h.controller.ingestFrame({
      platform: "telegram",
      botId: "tg_bot",
      frame: {
        callback_query: {
          id: "tg_click_render_1",
          data: "wext:group-digest:render_html",
          from: { id: 701, first_name: "Alice" },
          message: { message_id: 101, chat: { id: -100801, type: "supergroup" } },
        },
      },
    });
    expect(clickRes).toMatchObject({ outcome: "observed", reason: "extension_button_updated" });
    expect(h.dispatchedInputs.length).toBe(llmCallsBeforeClick);
    expect(clickRes.receipts?.[0]?.text).toContain("已零 Token 重新渲染 HTML 视图");

    const htmlOutbound = h.sentOutbound.at(-1)?.req;
    expect(htmlOutbound?.attachments).toHaveLength(1);
    expect(htmlOutbound?.attachments?.[0]?.fileName).toMatch(/^group-digest-\d{4}-\d{2}-\d{2}\.html$/);
    expect(htmlOutbound?.attachments?.[0]?.mimeType).toBe("text/html");

    const dateStr = new Date(nowMs).toISOString().slice(0, 10);
    expect(mgr.readDataFile("group-digest", `digests/${dateStr}.html`)).toContain("wext 按钮路由协议");
  }, 30_000);
});

describe("C14 Explain Pipeline Support for interaction/button & wext:", () => {
  const nowIso = "2026-12-22T08:00:00.000Z";
  const scopeKey = "feishu/fs_bot/group/oc_demo";
  const binding: WorldBindingRecord = {
    name: "b-fs", scopeKey, sessionId: "sess-1", botId: "fs_bot", platform: "feishu", chatKind: "group",
    chatLabel: "飞书研发群", on: "mention", observe: false, back: "reply", emit: "final", split: false,
    markdown: true, retainHistory: false, enabled: true, createdAt: nowIso, updatedAt: nowIso,
  };
  const account: WorldAccountRecord = {
    name: "acc-fs", platform: "feishu", botId: "fs_bot", botLabel: "飞书机器人", agentId: "agent-default",
    autoSession: false, defaultOn: "mention", defaultBack: "reply", retainHistory: false, enabled: true,
    config: {}, createdAt: nowIso, updatedAt: nowIso,
  };
  const digestExt: WorldExtensionRecord = {
    name: "group-digest", title: "群聊梳理与分析", description: "群聊梳理与网页看板",
    filePath: "/tmp/group-digest/index.mjs", scopeKey: "*", enabled: true, mode: "standard", status: "active",
    consecutiveFailures: 0, activeRevision: 1,
    manifest: { name: "group-digest", title: "群聊梳理与分析", version: "1.0.0", description: "群聊梳理与网页看板", hooks: ["onCommand", "onEvent", "onSchedule"] },
    createdAt: nowIso, updatedAt: nowIso,
  };

  it("explains wext: button click as 0-Token short-circuit at Step 3 and Step 8 delivery", () => {
    const res = evaluateExplain(
      { scopeKey, platform: "feishu", eventKind: "interaction", eventSubType: "button", action: "wext:group-digest:render_html" },
      { bindings: [binding], accounts: [account], isHistoryRetained: () => false, extensions: [digestExt] },
    );
    expect(res.eventSummary.type).toBe("interaction/button");
    expect(res.pipelineSteps).toHaveLength(8);
    expect(res.pipelineSteps![2]!.state).toBe("done");
    expect(res.pipelineSteps![2]!.extensionName).toBe("group-digest");
    expect(res.pipelineSteps![2]!.fact).toContain("0 Token");
    expect(res.pipelineSteps![2]!.fact).toContain("render_html");
    expect(res.pipelineSteps![3]!.state).toBe("pending");
    expect(res.pipelineSteps![7]!.state).toBe("done");

    const missing = evaluateExplain(
      { scopeKey, platform: "feishu", eventKind: "interaction", eventSubType: "button", action: "wext:unknown-ext:click" },
      { bindings: [binding], accounts: [account], isHistoryRetained: () => false, extensions: [digestExt] },
    );
    expect(missing.pipelineSteps![2]!.state).toBe("stopped");
    expect(missing.pipelineSteps![7]!.state).toBe("pending");
  });
});

describe("C35 L2 Button Interaction Normalizer (normalizePlatformButtonFrame / attachNormalizedButtonMeta)", () => {
  const nowMs = 1_770_000_123_000;

  it("normalizes Telegram callback_query, Discord INTERACTION_CREATE, Feishu string/object action.value, and direct frames (prefix-agnostic)", () => {
    const tg = normalizePlatformButtonFrame({
      platform: "telegram",
      botId: "tg_bot",
      nowMs,
      frame: {
        update_id: 10,
        callback_query: {
          id: "cq_10",
          data: "wstop:sess_99",
          from: { id: 501, username: "alice_tg" },
          message: { message_id: 700, message_thread_id: 12, chat: { id: -100123, type: "supergroup" } },
        },
      },
    });
    expect(tg).toEqual({
      interactionId: "cq_10",
      callbackData: "wstop:sess_99",
      platform: "telegram",
      botId: "tg_bot",
      scopeKey: "telegram/tg_bot/group/-100123/topic/12",
      chatId: "-100123",
      chatKind: "group",
      threadId: "12",
      senderId: "501",
      senderLabel: "alice_tg",
      targetMessageId: "700",
      callbackQueryId: "cq_10",
      timestampMs: nowMs,
    });

    const dc = normalizePlatformButtonFrame({
      platform: "discord",
      botId: "dc_bot",
      nowMs,
      frame: {
        t: "INTERACTION_CREATE",
        d: {
          id: "dc_i_1",
          type: 3,
          guild_id: "g_1",
          channel_id: "ch_1",
          thread_id: "th_9",
          token: "tok_dc_1",
          application_id: "app_dc_1",
          data: { custom_id: "wapp:appr_1:approve" },
          member: { user: { id: "u_1", global_name: "Bob" } },
          message: { id: "m_1" },
        },
      },
    });
    expect(dc).toEqual({
      interactionId: "dc_i_1",
      callbackData: "wapp:appr_1:approve",
      platform: "discord",
      botId: "dc_bot",
      scopeKey: "discord/dc_bot/group/ch_1/thread/th_9",
      chatId: "ch_1",
      chatKind: "group",
      threadId: "th_9",
      senderId: "u_1",
      senderLabel: "Bob",
      targetMessageId: "m_1",
      interactionToken: "tok_dc_1",
      applicationId: "app_dc_1",
      timestampMs: nowMs,
    });

    // Discord slash command (type=2) must NOT be treated as a button
    expect(
      normalizePlatformButtonFrame({
        platform: "discord",
        botId: "dc_bot",
        frame: { t: "INTERACTION_CREATE", d: { id: "dc_slash_1", type: 2, data: { name: "status" } } },
      }),
    ).toBeNull();

    const fsObj = normalizePlatformButtonFrame({
      platform: "feishu",
      botId: "fs_bot",
      nowMs,
      frame: {
        header: { event_id: "ev_fs_1", event_type: "card.action.trigger" },
        event: {
          token: "fs_tok_1",
          operator: { open_id: "ou_1", name: "Carol" },
          context: { open_chat_id: "oc_1", open_message_id: "om_1" },
          action: { value: { callbackData: "wask:q_1:yes" } },
        },
      },
    });
    expect(fsObj).toEqual({
      interactionId: "ev_fs_1",
      callbackData: "wask:q_1:yes",
      platform: "feishu",
      botId: "fs_bot",
      scopeKey: "feishu/fs_bot/group/oc_1",
      chatId: "oc_1",
      chatKind: "group",
      senderId: "ou_1",
      senderLabel: "Carol",
      targetMessageId: "om_1",
      interactionToken: "fs_tok_1",
      timestampMs: nowMs,
    });

    const fsStr = normalizePlatformButtonFrame({
      platform: "feishu",
      botId: "fs_bot",
      scopeKey: "feishu/fs_bot/private/oc_dm",
      nowMs,
      frame: {
        header: { event_id: "ev_fs_2" },
        event: { operator: { open_id: "ou_2" }, action: { value: "wext:demo:click_str" } },
      },
    });
    expect(fsStr).toMatchObject({
      interactionId: "ev_fs_2",
      callbackData: "wext:demo:click_str",
      scopeKey: "feishu/fs_bot/private/oc_dm",
      chatId: "oc_dm",
      chatKind: "private",
      senderId: "ou_2",
    });

    const direct = normalizePlatformButtonFrame({
      platform: "telegram",
      botId: "tg_bot",
      scopeKey: "telegram/tg_bot/group/-10077",
      nowMs,
      frame: {
        type: "interaction.created",
        interactionId: "dir_1",
        callbackData: "wext:demo:direct_btn",
        senderId: "u_dir",
        targetMessageId: "msg_dir",
      },
    });
    expect(direct).toMatchObject({
      interactionId: "dir_1",
      callbackData: "wext:demo:direct_btn",
      scopeKey: "telegram/tg_bot/group/-10077",
      chatId: "-10077",
      senderId: "u_dir",
      targetMessageId: "msg_dir",
      timestampMs: nowMs,
    });
  });

  it("attaches _worldButton while preserving raw platform fields and supports _worldButton fast-path passthrough", () => {
    const rawTgFrame = {
      update_id: 42,
      callback_query: {
        id: "cq_preserve_1",
        data: "wext:demo:fast_path",
        from: { id: 88, first_name: "Eve" },
        message: { message_id: 999, chat: { id: -10088, type: "supergroup" } },
      },
    };
    const enriched = attachNormalizedButtonMeta("telegram", "tg_bot", rawTgFrame, {
      scopeKey: "telegram/tg_bot/group/-10088",
      interactionId: "cq_preserve_1",
      nowMs,
    });

    // All raw fields remain 100% intact for legacy approval/ask/stop parsers
    expect(enriched.update_id).toBe(42);
    expect(enriched.callback_query).toEqual(rawTgFrame.callback_query);
    expect(enriched._worldButton).toMatchObject({
      interactionId: "cq_preserve_1",
      callbackData: "wext:demo:fast_path",
      platform: "telegram",
      botId: "tg_bot",
      scopeKey: "telegram/tg_bot/group/-10088",
      chatId: "-10088",
      senderId: "88",
      senderLabel: "Eve",
      targetMessageId: "999",
      callbackQueryId: "cq_preserve_1",
    });

    // Fast path: frame with ONLY _worldButton (no platform-private fields) works end-to-end
    const fastOnlyFrame = { _worldButton: enriched._worldButton };
    const passthrough = normalizePlatformButtonFrame({
      platform: "telegram",
      botId: "tg_bot",
      frame: fastOnlyFrame,
      nowMs,
    });
    expect(passthrough).toEqual(enriched._worldButton);

    const extracted = extractExtensionButtonInteraction(
      { platform: "telegram", botId: "tg_bot", frame: fastOnlyFrame },
      nowMs,
    );
    expect(extracted).toMatchObject({
      interactionId: "cq_preserve_1",
      extName: "demo",
      buttonId: "fast_path",
      callbackData: "wext:demo:fast_path",
      scopeKey: "telegram/tg_bot/group/-10088",
      targetMessageId: "999",
    });

    // Non-button frames return the original object reference untouched
    const plainMsg = { update_id: 43, message: { text: "hello" } };
    expect(attachNormalizedButtonMeta("telegram", "tg_bot", plainMsg)).toBe(plainMsg);
  });
});
