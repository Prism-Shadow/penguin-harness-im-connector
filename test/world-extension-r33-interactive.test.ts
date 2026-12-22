/**
 * Round 33 C19 — IM Native Interactive Depth & Multimodal Tests:
 * 1. `wext:` automatic immediate platform ACK (Telegram + Discord) & `updateOrigin: true`
 *    in-place message/card updates + graceful fallback when unsupported / missing ID / edit fails.
 * 2. Coexistence verification: `wstop:`, `wapp:`, `wask:` remain 100% untouched.
 * 3. Lazy on-demand multimodal download (`ctx.downloadAttachment`): 0 cost on plain text,
 *    local file confinement under `.attachments/<extName>/`, remote transport download, and `dryRun` `mockAttachment`.
 * 4. Structured isolated reasoning (`ctx.session.run({ json: true })`): clean JSON, fenced ```` ```json ````
 *    extraction, 1-time automatic corrective retry on the SAME session, and persistent `sessionRuns` stats.
 * 5. Long-running `ctx.session.run` `👀` -> `✅` progress reactions + `/stop` and `world_stop_turn` cancellation.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AmspRecord } from "@prismshadow/penguin-core";
import { extractExtensionButtonInteraction } from "../src/engine/extension-button-router.js";
import { extractJsonFromText } from "../src/engine/extension-interactive-helpers.js";
import { callTelegramAction } from "../src/transports/telegram/telegram-actions.js";
import {
  hasActiveExtensionRuns,
  WorldLiveController,
  type WorldChannelEvent,
  type WorldChannelsPort,
  type WorldCreateSessionArgs,
  type WorldSessionRecord,
  type WorldTaskRunnerPort,
} from "../src/engine/index.js";
import type { WorldHistoryAttachment, WorldPlatform } from "../src/shared/vocabulary.js";
import { MessagingHistoryRepo, openWorldDb, WorldStateRepo } from "../src/storage/index.js";
import type { WorldTransportOutboundRequest } from "../src/transports/types.js";

interface CapturedAction {
  platform: WorldPlatform;
  botId: string;
  action: string;
  args?: Record<string, unknown>;
}

interface CapturedOutbound {
  platform: WorldPlatform;
  botId: string;
  req: WorldTransportOutboundRequest;
}

const activeCleanups: Array<() => Promise<void>> = [];

async function createInteractiveHarness(opts?: { nowMs?: number }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "world-ext-r33-c19-"));
  const handle = openWorldDb({ dataRoot: dir, skipMigration: true });
  const worldState = new WorldStateRepo(handle.db);
  const history = new MessagingHistoryRepo(handle.db);
  const nowMs = opts?.nowMs ?? Date.parse("2026-12-22T10:30:00.000Z");

  const listeners = new Map<string, Set<(evt: WorldChannelEvent) => void>>();
  const emit = (sessionId: string, evt: WorldChannelEvent) => {
    for (const fn of [...(listeners.get(sessionId) ?? [])]) fn(evt);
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

  let runnerBehavior: (sessionId: string, prompt: string, callIndex: number) => string | null = () => "OK";
  const runnerCalls: Array<{ sessionId: string; prompt: string }> = [];
  const abortedSessions: string[] = [];

  const runner: WorldTaskRunnerPort = {
    statusOf: () => "idle",
    keepLoaded: () => {},
    abortTask(sessionId: string) {
      abortedSessions.push(sessionId);
      return true;
    },
    async startTask(sessionId: string, input: AmspRecord[]) {
      const prompt = input
        .map((r) => ((r.payload as { text?: string } | undefined)?.text ?? ""))
        .filter(Boolean)
        .join("\n");
      const callIdx = runnerCalls.length;
      runnerCalls.push({ sessionId, prompt });
      const replyText = runnerBehavior(sessionId, prompt, callIdx);
      if (replyText !== null) {
        setTimeout(() => {
          emit(sessionId, { event: "server_event", data: JSON.stringify({ type: "task_state", state: "running" }) });
          emit(sessionId, {
            event: "message",
            data: JSON.stringify({ type: "model_msg", payload: { type: "text", role: "assistant", text: replyText } }),
          });
          emit(sessionId, { event: "server_event", data: JSON.stringify({ type: "task_state", state: "idle" }) });
        }, 10);
      } else {
        setTimeout(() => {
          emit(sessionId, { event: "server_event", data: JSON.stringify({ type: "task_state", state: "running" }) });
        }, 5);
      }
      return { sessionId, queued: false };
    },
  };

  let seq = 0;
  const createSession = async (args: WorldCreateSessionArgs): Promise<WorldSessionRecord> => ({
    sessionId: `iso_c19_${++seq}`,
    projectId: args.projectId,
    agentId: args.agentId,
    ...(args.title ? { title: args.title } : {}),
  });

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
  const calledActions: CapturedAction[] = [];
  const remoteDownloads: Array<{ platform: WorldPlatform; botId: string; req: Record<string, unknown> }> = [];
  let actionOverride: ((platform: WorldPlatform, action: string) => { ok: boolean; errorCode?: string } | null) | null = null;
  let remoteDownloadImpl: ((platform: WorldPlatform, botId: string, req: Record<string, unknown>) => Promise<WorldHistoryAttachment | null>) | null = null;

  const supervisor = (
    controller as unknown as {
      transportSupervisor: {
        getTransport: (p: WorldPlatform, b: string) => unknown;
        sendMessage: (p: WorldPlatform, b: string, req: WorldTransportOutboundRequest) => Promise<Record<string, unknown>>;
        callAction: (
          p: WorldPlatform,
          b: string,
          req: { action: string; args?: Record<string, unknown> },
        ) => Promise<{ ok: boolean; errorCode?: string; errorMessage?: string }>;
        downloadAttachment: (
          p: WorldPlatform,
          b: string,
          req: Record<string, unknown>,
        ) => Promise<WorldHistoryAttachment | null>;
      };
    }
  ).transportSupervisor;

  supervisor.getTransport = () => ({ mocked: true });
  supervisor.sendMessage = async (platform, botId, req) => {
    sentOutbound.push({ platform, botId, req });
    return { ok: true, remoteMessageId: `out_msg_${sentOutbound.length}` };
  };
  supervisor.callAction = async (platform, botId, req) => {
    calledActions.push({ platform, botId, action: req.action, ...(req.args ? { args: req.args } : {}) });
    const override = actionOverride?.(platform, req.action);
    if (override) return override;
    return { ok: true };
  };
  supervisor.downloadAttachment = async (platform, botId, req) => {
    remoteDownloads.push({ platform, botId, req });
    if (remoteDownloadImpl) return await remoteDownloadImpl(platform, botId, req);
    return null;
  };

  await controller.start();

  activeCleanups.push(async () => {
    await controller.stopAsync();
    handle.close();
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore Windows cleanup lock
    }
  });

  return {
    dir,
    worldState,
    history,
    controller,
    sentOutbound,
    calledActions,
    remoteDownloads,
    runnerCalls,
    abortedSessions,
    setRunnerBehavior: (fn: (sessionId: string, prompt: string, callIndex: number) => string | null) => {
      runnerBehavior = fn;
    },
    setActionOverride: (fn: ((platform: WorldPlatform, action: string) => { ok: boolean; errorCode?: string } | null) | null) => {
      actionOverride = fn;
    },
    setRemoteDownloadImpl: (
      fn: ((platform: WorldPlatform, botId: string, req: Record<string, unknown>) => Promise<WorldHistoryAttachment | null>) | null,
    ) => {
      remoteDownloadImpl = fn;
    },
  };
}

afterEach(async () => {
  while (activeCleanups.length > 0) {
    const fn = activeCleanups.pop();
    if (fn) await fn();
  }
});

describe("C19.1 wext: Automatic Platform ACK, updateOrigin: true In-Place Edit & Fallback", () => {
  it("extracts interactionToken / callbackQueryId, sends immediate ACK, updates in-place on TG/Discord/Feishu, and falls back smoothly", async () => {
    const h = await createInteractiveHarness();
    const mgr = h.controller.getExtensionManager();

    await mgr.saveExtensionSource({
      name: "card-ext",
      title: "交互卡片更新扩展",
      sourceCode: `export default {
  async onEvent(event, ctx) {
    if (event.kind !== "interaction" || event.subType !== "button") return { action: "next" };
    const bid = event.rawMeta?.buttonId || "";
    return ctx.reply("UPDATED:" + bid, {
      updateOrigin: true,
      buttons: [{ id: "next_step", label: "下一步" }],
    });
  },
};`,
    });

    // 1. Telegram: immediate answerCallbackQuery + telegram.message.edit (no new sendMessage)
    const tgRes = await h.controller.ingestFrame({
      platform: "telegram",
      botId: "tg1",
      frame: {
        callback_query: {
          id: "cq_9001",
          data: "wext:card-ext:page_2",
          from: { id: 101, first_name: "Alice" },
          message: { message_id: 777, chat: { id: -1001, type: "supergroup" } },
        },
      },
    });
    expect(tgRes).toMatchObject({ outcome: "observed", reason: "extension_button_updated" });
    expect(tgRes.receipts?.[0]?.text).toBe("UPDATED:page_2");
    expect(h.sentOutbound).toHaveLength(0);
    expect(h.calledActions.some((a) => a.platform === "telegram" && a.action === "telegram.callback.answer" && a.args?.callbackQueryId === "cq_9001")).toBe(true);
    expect(h.calledActions.some((a) => a.platform === "telegram" && a.action === "telegram.message.edit" && a.args?.messageId === "777" && a.args?.text === "UPDATED:page_2")).toBe(true);

    // 2. Discord: extracts interactionToken, sends discord.interaction.ack + discord.message.edit with components
    const dcParsed = extractExtensionButtonInteraction({
      platform: "discord",
      botId: "dc1",
      frame: {
        t: "INTERACTION_CREATE",
        d: {
          id: "dc_int_55",
          token: "dc_tok_secret_55",
          application_id: "app_55",
          guild_id: "g_1",
          channel_id: "ch_1",
          data: { custom_id: "wext:card-ext:approve_card" },
          member: { user: { id: "u_dc", username: "Bob" } },
          message: { id: "dc_msg_55" },
        },
      },
    });
    expect(dcParsed?.interactionToken).toBe("dc_tok_secret_55");

    const dcRes = await h.controller.ingestFrame({
      platform: "discord",
      botId: "dc1",
      frame: {
        t: "INTERACTION_CREATE",
        d: {
          id: "dc_int_55",
          token: "dc_tok_secret_55",
          application_id: "app_55",
          guild_id: "g_1",
          channel_id: "ch_1",
          data: { custom_id: "wext:card-ext:approve_card" },
          member: { user: { id: "u_dc", username: "Bob" } },
          message: { id: "dc_msg_55" },
        },
      },
    });
    expect(dcRes).toMatchObject({ outcome: "observed", reason: "extension_button_updated" });
    expect(h.sentOutbound).toHaveLength(0);
    expect(h.calledActions.some((a) => a.platform === "discord" && a.action === "discord.interaction.ack" && a.args?.interactionToken === "dc_tok_secret_55")).toBe(true);
    const dcEdit = h.calledActions.find((a) => a.platform === "discord" && a.action === "discord.message.edit");
    expect(dcEdit?.args?.messageId).toBe("dc_msg_55");
    expect(dcEdit?.args?.content).toBe("UPDATED:approve_card");
    expect(Array.isArray(dcEdit?.args?.components)).toBe(true);

    // 3. Feishu: calls feishu.card.update in-place
    const fsRes = await h.controller.ingestFrame({
      platform: "feishu",
      botId: "fs1",
      frame: {
        header: { event_id: "fs_evt_88", event_type: "card.action.trigger" },
        event: {
          operator: { open_id: "ou_1", name: "Carol" },
          context: { open_chat_id: "oc_88", open_message_id: "om_card_88" },
          action: { value: { callbackData: "wext:card-ext:refresh_card" } },
        },
      },
    });
    expect(fsRes).toMatchObject({ outcome: "observed", reason: "extension_button_updated" });
    expect(h.sentOutbound).toHaveLength(0);
    expect(h.calledActions.some((a) => a.platform === "feishu" && a.action === "feishu.card.update" && a.args?.messageId === "om_card_88")).toBe(true);

    // 4. Fallback A: unsupported platform (QQ) -> smoothly falls back to deliverOutbound
    const qqRes = await h.controller.ingestFrame({
      platform: "qq",
      botId: "qq1",
      scopeKey: "qq/qq1/group/g_qq",
      frame: {
        type: "interaction.created",
        interactionId: "qq_btn_1",
        callbackData: "wext:card-ext:qq_fallback",
        targetMessageId: "qq_msg_1",
      },
    });
    expect(qqRes).toMatchObject({ outcome: "observed", reason: "extension_button_reply" });
    expect(h.sentOutbound.at(-1)?.req.text).toBe("UPDATED:qq_fallback");

    // 5. Fallback B: missing targetMessageId -> falls back to deliverOutbound
    const noIdRes = await h.controller.ingestFrame({
      platform: "telegram",
      botId: "tg1",
      frame: {
        callback_query: {
          id: "cq_no_mid",
          data: "wext:card-ext:no_target_id",
          from: { id: 101, first_name: "Alice" },
          message: { chat: { id: -1001, type: "supergroup" } },
        },
      },
    });
    expect(noIdRes).toMatchObject({ outcome: "observed", reason: "extension_button_reply" });
    expect(h.sentOutbound.at(-1)?.req.text).toBe("UPDATED:no_target_id");

    // 6. Fallback C: edit fails -> gracefully falls back to deliverOutbound so user still sees reply
    h.setActionOverride((platform, action) =>
      platform === "telegram" && action === "telegram.message.edit" ? { ok: false, errorCode: "telegram_edit_400" } : null,
    );
    const failEditRes = await h.controller.ingestFrame({
      platform: "telegram",
      botId: "tg1",
      frame: {
        callback_query: {
          id: "cq_fail_edit",
          data: "wext:card-ext:edit_failed",
          from: { id: 101, first_name: "Alice" },
          message: { message_id: 778, chat: { id: -1001, type: "supergroup" } },
        },
      },
    });
    expect(failEditRes).toMatchObject({ outcome: "observed", reason: "extension_button_reply" });
    expect(h.sentOutbound.at(-1)?.req.text).toBe("UPDATED:edit_failed");
  }, 20_000);

  it("updates original card in-place AND sends companion attachment when updateOrigin: true is combined with files", async () => {
    const h = await createInteractiveHarness();
    const mgr = h.controller.getExtensionManager();

    await mgr.saveExtensionSource({
      name: "board-ext",
      title: "看板带附件原地更新测试",
      sourceCode: `export default {
  async onEvent(event, ctx) {
    if (event.kind !== "interaction" || event.subType !== "button") return { action: "next" };
    await ctx.files.write("board.html", "<html><body>Board OK</body></html>");
    return ctx.reply("✅ 看板已原地更新", {
      updateOrigin: true,
      files: [{ dataFile: "board.html", name: "board.html", mimeType: "text/html" }],
      buttons: [{ id: "refresh", label: "🔄 刷新" }],
    });
  },
};`,
    });

    const fsRes = await h.controller.ingestFrame({
      platform: "feishu",
      botId: "fs1",
      frame: {
        header: { event_id: "fs_evt_board_1", event_type: "card.action.trigger" },
        event: {
          operator: { open_id: "ou_1", name: "Carol" },
          context: { open_chat_id: "oc_88", open_message_id: "om_board_1" },
          action: { value: { callbackData: "wext:board-ext:render" } },
        },
      },
    });
    expect(fsRes).toMatchObject({ outcome: "observed", reason: "extension_button_updated" });
    expect(fsRes.receipts).toHaveLength(2);
    expect(h.calledActions.some((a) => a.platform === "feishu" && a.action === "feishu.card.update" && a.args?.messageId === "om_board_1" && a.args?.text === "✅ 看板已原地更新")).toBe(true);
    expect(h.sentOutbound).toHaveLength(1);
    expect(h.sentOutbound[0]?.req.text).toContain("board.html");
    expect(h.sentOutbound[0]?.req.attachments?.length).toBe(1);
    expect(h.sentOutbound[0]?.req.buttons).toBeUndefined();
  }, 20_000);

  it("serializes updated inline_keyboard buttons in telegram.message.edit reply_markup (live TG Web K regression)", async () => {
    const calls: Array<{ method: string; payload?: Record<string, unknown> }> = [];
    const res = await callTelegramAction(
      {
        botId: "tg1",
        botToken: "fake_token",
        secrets: [],
        topicNameCache: new Map(),
        getSelfId: () => "12345",
        setSelfIdentity: () => {},
        methodUrl: (m) => `https://example.invalid/${m}`,
        callMethod: async <T>(method: string, payload?: Record<string, unknown>) => {
          calls.push({ method, payload });
          return { ok: true, status: 200, result: { message_id: 901 } as T };
        },
      },
      {
        scopeKey: "telegram/tg1/group/-1001",
        chatId: "-1001",
        chatKind: "group",
        action: "telegram.message.edit",
        eventId: "901",
        args: {
          messageId: "901",
          text: "✅ 网页看板已生成",
          buttons: [[{ id: "refresh", label: "🔄 刷新网页看板", callbackData: "wext:group-digest:render_html" }]],
        },
      },
    );
    expect(res.ok).toBe(true);
    expect(calls[0]?.method).toBe("editMessageText");
    expect(calls[0]?.payload?.reply_markup).toEqual({
      inline_keyboard: [[{ text: "🔄 刷新网页看板", callback_data: "wext:group-digest:render_html" }]],
    });
  });

  it("keeps built-in wstop:, wapp:, and wask: prefixes 100% untouched", async () => {
    const h = await createInteractiveHarness();
    const tgScope = "telegram/tg1/group/-1002";
    h.worldState.upsertBinding({
      name: "b-tg",
      scopeKey: tgScope,
      sessionId: "sess_tg_main",
      botId: "tg1",
      platform: "telegram",
      chatKind: "group",
      chatLabel: "测试群",
      on: "mention",
      back: "reply",
      enabled: true,
    });
    h.worldState.upsertAccount({
      name: "acc-tg",
      platform: "telegram",
      botId: "tg1",
      botLabel: "TG",
      agentId: "agent-default",
      autoSession: false,
      defaultOn: "mention",
      defaultBack: "reply",
      retainHistory: false,
      enabled: true,
      config: {},
    });
    h.controller.grantAccountController("acc-tg", { senderId: "42", label: "Owner" });

    // wstop: -> routes to stop handler
    const stopRes = await h.controller.ingestFrame({
      platform: "telegram",
      botId: "tg1",
      frame: {
        callback_query: {
          id: "cq_stop_1",
          data: "wstop:sess_tg_main",
          from: { id: 42, first_name: "Owner" },
          message: { message_id: 201, chat: { id: -1002, type: "supergroup" } },
        },
      },
    });
    expect(stopRes.outcome).toBe("observed");
    expect(["turn_aborted", "turn_not_running"]).toContain(stopRes.reason);

    // wask: -> routes to question handler
    const q = await h.controller.askUser({
      scopeKey: tgScope,
      sessionId: "sess_tg_main",
      question: "选择环境？",
      options: [{ id: "dev", label: "开发" }, { id: "prod", label: "生产" }],
    });
    const askRes = await h.controller.ingestFrame({
      platform: "telegram",
      botId: "tg1",
      frame: {
        callback_query: {
          id: "cq_ask_1",
          data: `wask:${q.question.id}:dev`,
          from: { id: 42, first_name: "Owner" },
          message: { message_id: 202, chat: { id: -1002, type: "supergroup" } },
        },
      },
    });
    expect(askRes).toMatchObject({ outcome: "observed", reason: "question_answered" });

    // wapp: -> routes to approval handler
    const { approval } = h.controller.requestGroupReopenApproval(tgScope, { requestedBy: "u1" });
    const appRes = await h.controller.ingestFrame({
      platform: "telegram",
      botId: "tg1",
      frame: {
        callback_query: {
          id: "cq_app_1",
          data: `world_appr:reject:${approval.id}:v${approval.viewVersion ?? 1}`,
          from: { id: 42, first_name: "Owner" },
          message: { message_id: 203, chat: { id: -1002, type: "supergroup" } },
        },
      },
    });
    expect(appRes.outcome).toBe("approval_resolved");
  }, 20_000);
});

describe("C19.2 Lazy On-Demand Multimodal Download (ctx.downloadAttachment)", () => {
  it("incurs 0 download calls on plain text, confines live local/remote downloads, and supports dryRun mockAttachment", async () => {
    const h = await createInteractiveHarness();
    const mgr = h.controller.getExtensionManager();

    await mgr.saveExtensionSource({
      name: "media-ext",
      title: "多模态按需下载扩展",
      sourceCode: `export default {
  async onEvent(event, ctx) {
    if (!event.attachments || event.attachments.length === 0) {
      return ctx.reply("PLAIN_TEXT_ONLY:" + (event.text || ""));
    }
    const dl = await ctx.downloadAttachment(event.attachments[0]);
    if (!dl.ok) return ctx.reply("DL_ERR:" + (dl.error || "unknown"));
    return ctx.reply("DL_OK:" + dl.fileName + "|" + dl.mimeType + "|" + dl.size + "|" + dl.localPath);
  },
};`,
    });

    // 1. Plain text -> 0 downloads
    const plainRes = await mgr.dispatchPreGateEvent({
      kind: "message",
      subType: "text",
      eventId: "ev_plain_1",
      platform: "telegram",
      botId: "tg1",
      scopeKey: "telegram/tg1/group/-1009",
      chatId: "-1009",
      chatKind: "group",
      senderId: "u1",
      senderTrustTier: "trusted_controller",
      text: "just hello",
      timestamp: new Date().toISOString(),
    });
    expect(plainRes.decision).toMatchObject({ action: "reply", text: "PLAIN_TEXT_ONLY:just hello" });
    expect(h.remoteDownloads).toHaveLength(0);

    // 2. Live mode with existing local file -> confined copy inside <extensionsDir>/.attachments/media-ext/
    const srcFile = path.join(h.dir, "source-receipt.png");
    fs.writeFileSync(srcFile, Buffer.from("PNG_BINARY_CONTENT_12345"));
    const liveLocalRes = await mgr.dispatchPreGateEvent({
      kind: "message",
      subType: "text",
      eventId: "ev_local_att",
      platform: "telegram",
      botId: "tg1",
      scopeKey: "telegram/tg1/group/-1009",
      chatId: "-1009",
      chatKind: "group",
      senderId: "u1",
      senderTrustTier: "trusted_controller",
      text: "check receipt",
      attachments: [{ kind: "image", label: "receipt.png", fileName: "../receipt.png", mimeType: "image/png", localPath: srcFile }],
      timestamp: new Date().toISOString(),
    });
    expect(liveLocalRes.decision.action).toBe("reply");
    const replyText = liveLocalRes.decision.action === "reply" ? liveLocalRes.decision.text : "";
    expect(replyText).toContain("DL_OK:receipt.png|image/png|24|");
    const confinedPath = replyText.split("|")[3]!;
    const expectedDir = path.join(mgr.getExtensionsDir(), ".attachments", "media-ext");
    expect(path.resolve(confinedPath).startsWith(path.resolve(expectedDir))).toBe(true);
    expect(fs.readFileSync(confinedPath, "utf8")).toBe("PNG_BINARY_CONTENT_12345");

    // 3. Live mode with remote mediaId -> delegates to transportSupervisor.downloadAttachment & confines
    const remoteTempFile = path.join(h.dir, "remote-voice.ogg");
    fs.writeFileSync(remoteTempFile, Buffer.from("OGG_AUDIO_DATA"));
    h.setRemoteDownloadImpl(async () => ({
      kind: "voice",
      label: "voice.ogg",
      fileName: "voice.ogg",
      mimeType: "audio/ogg",
      localPath: remoteTempFile,
    }));
    const liveRemoteRes = await mgr.dispatchPreGateEvent({
      kind: "message",
      subType: "text",
      eventId: "ev_remote_att",
      platform: "feishu",
      botId: "fs1",
      scopeKey: "feishu/fs1/group/oc_9",
      chatId: "oc_9",
      chatKind: "group",
      senderId: "ou_1",
      senderTrustTier: "trusted_controller",
      attachments: [{ kind: "voice", label: "voice", mediaId: "om_1:file_key_1" }],
      timestamp: new Date().toISOString(),
    });
    expect(h.remoteDownloads).toHaveLength(1);
    expect(liveRemoteRes.decision.action === "reply" ? liveRemoteRes.decision.text : "").toContain("DL_OK:voice.ogg|audio/ogg|14|");

    // 4. dryRun mode with mockAttachment -> zero transport calls, logs [dryRun:downloadAttachment]
    const dryRes = await mgr.dryRunExtension("media-ext", {
      text: "inspect pdf",
      mockAttachment: {
        fileName: "report.pdf",
        mimeType: "application/pdf",
        content: "PDF_MOCK_CONTENT",
        localPath: "/tmp/mock-report.pdf",
      },
    });
    expect(dryRes.ok).toBe(true);
    expect(dryRes.repliedText).toBe("DL_OK:report.pdf|application/pdf|16|/tmp/mock-report.pdf");
    expect(dryRes.logs.some((l) => l.includes("[dryRun:downloadAttachment]"))).toBe(true);
    expect(h.remoteDownloads).toHaveLength(1);
  }, 20_000);
});

describe("C19.3 Structured Isolated Reasoning (ctx.session.run({ json: true }))", () => {
  it("extracts clean JSON, fenced ```json``` blocks, performs 1 automatic corrective retry on malformed output, and handles persistent failure", async () => {
    expect(extractJsonFromText('{"a":1}')).toEqual({ ok: true, data: { a: 1 } });
    expect(extractJsonFromText('Here you go:\n```json\n{"items":[1,2,3]}\n```\nDone!')).toEqual({
      ok: true,
      data: { items: [1, 2, 3] },
    });
    expect(extractJsonFromText("not json at all")).toEqual({ ok: false, error: "invalid_json_output" });

    const h = await createInteractiveHarness();
    const mgr = h.controller.getExtensionManager();

    await mgr.saveExtensionSource({
      name: "json-ext",
      title: "结构化推理扩展",
      sourceCode: `export default {
  commands: [{ name: "analyze", description: "Structured JSON analysis" }],
  async onCommand(cmd, ctx) {
    const res = await ctx.session.run({ prompt: "extract:" + cmd.rawArgs, json: true });
    if (!res.ok) return ctx.reply("JSON_FAIL:" + res.error);
    return ctx.reply("JSON_OK:" + JSON.stringify(res.data));
  },
};`,
    });

    const scope = "telegram/tg1/group/-1005";
    const sendCmd = (id: string, raw: string) =>
      mgr.dispatchPreGateEvent({
        kind: "message",
        subType: "text",
        eventId: id,
        platform: "telegram",
        botId: "tg1",
        scopeKey: scope,
        chatId: "-1005",
        chatKind: "group",
        senderId: "u1",
        senderTrustTier: "trusted_controller",
        text: raw,
        timestamp: new Date().toISOString(),
      });

    // 1. Fenced ```json``` output -> succeeds on first attempt
    h.setRunnerBehavior(() => '分析结果如下：\n```json\n{"sentiment":"positive","score":95}\n```');
    const fencedRes = await sendCmd("j1", "/analyze fenced");
    expect(fencedRes.decision).toMatchObject({ action: "reply", text: 'JSON_OK:{"sentiment":"positive","score":95}' });

    // 2. Malformed first output -> automatic 1-time corrective retry on SAME isolated session
    const callsBeforeRetry = h.runnerCalls.length;
    h.setRunnerBehavior((_sid, _prompt, idx) => {
      if (idx === callsBeforeRetry) return "抱歉，我认为评分很高，大概90分左右。";
      return '{"sentiment":"positive","score":90}';
    });
    const retryRes = await sendCmd("j2", "/analyze retry");
    expect(retryRes.decision).toMatchObject({ action: "reply", text: 'JSON_OK:{"sentiment":"positive","score":90}' });
    const attempt1 = h.runnerCalls[callsBeforeRetry]!;
    const attempt2 = h.runnerCalls[callsBeforeRetry + 1]!;
    expect(attempt2.sessionId).toBe(attempt1.sessionId);
    expect(attempt2.prompt).toContain("不是合法 JSON");

    // 3. Still invalid after retry -> ok: false, error: "invalid_json_output"
    h.setRunnerBehavior(() => "still totally invalid output");
    const badRes = await sendCmd("j3", "/analyze bad");
    expect(badRes.decision).toMatchObject({ action: "reply", text: "JSON_FAIL:invalid_json_output" });

    // 4. dryRun with mockSessionText & json: true
    const dryValid = await mgr.dryRunExtension("json-ext", {
      text: "/analyze dry",
      mockSessionText: '```json\n{"dry":true}\n```',
    });
    expect(dryValid.repliedText).toBe('JSON_OK:{"dry":true}');
    const dryBad = await mgr.dryRunExtension("json-ext", {
      text: "/analyze dry",
      mockSessionText: "not valid json",
    });
    expect(dryBad.repliedText).toBe("JSON_FAIL:invalid_json_output");

    // 5. Verify sessionRuns recorded accurately in persistent SQLite extension logs
    const stats = mgr.getExtensionLogStats("json-ext");
    expect(stats.totalRuns).toBe(3);
    expect(stats.totalSessionRuns).toBe(3);
  }, 20_000);
});

describe("C19.4 Long-Running Progress Reaction (👀 -> ✅) & /stop Cancellation", () => {
  it("adds 👀 -> ✅ progress reactions during ctx.session.run and cleanly aborts active isolated runs via /stop and abortScopeTurn", async () => {
    const h = await createInteractiveHarness();
    const mgr = h.controller.getExtensionManager();
    const tgScope = "telegram/tg1/group/-1007";

    h.worldState.upsertBinding({
      name: "b-stop",
      scopeKey: tgScope,
      sessionId: "main_sess_7",
      botId: "tg1",
      platform: "telegram",
      chatKind: "group",
      chatLabel: "研发群",
      on: "mention",
      back: "reply",
      enabled: true,
    });
    h.worldState.upsertAccount({
      name: "acc-tg-stop",
      platform: "telegram",
      botId: "tg1",
      botLabel: "TG",
      agentId: "agent-default",
      autoSession: false,
      defaultOn: "mention",
      defaultBack: "reply",
      retainHistory: false,
      enabled: true,
      config: {},
    });
    h.controller.grantAccountController("acc-tg-stop", { senderId: "99", label: "Owner" });

    await mgr.saveExtensionSource({
      name: "long-ext",
      title: "长任务扩展",
      sourceCode: `export default {
  commands: [{ name: "deep", description: "Run deep analysis" }],
  async onCommand(cmd, ctx) {
    const res = await ctx.session.run({ prompt: "deep:" + cmd.rawArgs });
    if (!res.ok) return ctx.reply("ABORTED:" + res.error);
    return ctx.reply("DONE:" + res.text);
  },
};`,
    });

    // 1. Normal completion -> adds 👀 then ✅ reaction on originating message
    h.setRunnerBehavior(() => "analysis-complete");
    const okRes = await h.controller.ingestFrame({
      platform: "telegram",
      botId: "tg1",
      scopeKey: tgScope,
      frame: {
        message: {
          message_id: 5001,
          chat: { id: -1007, type: "supergroup" },
          from: { id: 99, first_name: "Owner" },
          text: "/deep fast",
        },
      },
    });
    expect(okRes.receipts?.[0]?.text).toBe("DONE:analysis-complete");
    const reactions = h.calledActions
      .filter((a) => a.platform === "telegram" && a.action === "reaction.add" && a.args?.messageId === "5001")
      .map((a) => a.args?.emoji);
    expect(reactions).toEqual(["👀", "✅"]);

    // 2. Hanging run aborted via IM `/stop` command
    h.setRunnerBehavior(() => null);
    const hangingPromise = h.controller.ingestFrame({
      platform: "telegram",
      botId: "tg1",
      scopeKey: tgScope,
      frame: {
        message: {
          message_id: 5002,
          chat: { id: -1007, type: "supergroup" },
          from: { id: 99, first_name: "Owner" },
          text: "/deep slow1",
        },
      },
    });

    // Wait until isolated extension run is registered active
    const deadline = Date.now() + 5_000;
    while (!hasActiveExtensionRuns(tgScope) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(hasActiveExtensionRuns(tgScope)).toBe(true);

    const stopCmdRes = await h.controller.ingestFrame({
      platform: "telegram",
      botId: "tg1",
      scopeKey: tgScope,
      frame: {
        message: {
          message_id: 5003,
          chat: { id: -1007, type: "supergroup" },
          from: { id: 99, first_name: "Owner" },
          text: "/stop",
        },
      },
    });
    expect(stopCmdRes).toMatchObject({ outcome: "observed", reason: "turn_aborted" });
    const abortedRunRes = await hangingPromise;
    expect(abortedRunRes.receipts?.[0]?.text).toBe("ABORTED:extension_session_aborted");
    expect(hasActiveExtensionRuns(tgScope)).toBe(false);
    expect(h.abortedSessions.length).toBeGreaterThanOrEqual(1);

    // 3. Hanging run aborted via `controller.abortScopeTurn` (`world_stop_turn`)
    const hangingPromise2 = h.controller.ingestFrame({
      platform: "telegram",
      botId: "tg1",
      scopeKey: tgScope,
      frame: {
        message: {
          message_id: 5004,
          chat: { id: -1007, type: "supergroup" },
          from: { id: 99, first_name: "Owner" },
          text: "/deep slow2",
        },
      },
    });
    const deadline2 = Date.now() + 5_000;
    while (!hasActiveExtensionRuns(tgScope) && Date.now() < deadline2) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(hasActiveExtensionRuns(tgScope)).toBe(true);

    const toolStopRes = await h.controller.abortScopeTurn(tgScope, { actor: "world_stop_turn" });
    expect(toolStopRes.aborted).toBe(true);
    const abortedRunRes2 = await hangingPromise2;
    expect(abortedRunRes2.receipts?.[0]?.text).toBe("ABORTED:extension_session_aborted");
    expect(hasActiveExtensionRuns(tgScope)).toBe(false);
  }, 20_000);
});
