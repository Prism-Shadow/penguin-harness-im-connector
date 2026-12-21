import { createCipheriv, createHash, createVerify, generateKeyPairSync, randomBytes } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BUILTIN_PLATFORM_MANIFESTS,
  PLATFORM_SETUP_GUIDES,
  WORLD_PLATFORMS,
  buildScopeCapabilityMatrix,
  checkBindingCompatibility,
  diagnoseBotSetupFallback,
} from "../src/capabilities/index.js";
import {
  dispatchNativeApprovalCard,
  updateDispatchedApprovalCards,
  type TrackedApprovalCard,
} from "../src/engine/approval-cards.js";
import { extractApprovalInteraction } from "../src/engine/approval-parsers.js";
import { normalizeFeishuFrame } from "../src/engine/normalizers/feishu.js";
import {
  answerQuestion,
  askUser,
  extractQuestionCallback,
} from "../src/engine/questions.js";
import type {
  WorldAccountRecord,
  WorldApprovalRecord,
  WorldQuestionRecord,
} from "../src/shared/vocabulary.js";
import {
  DiscordWorldTransport,
  FEISHU_FRAME_METHOD_CONTROL,
  FEISHU_FRAME_METHOD_DATA,
  FeishuChunkAssembler,
  FeishuWorldTransport,
  TelegramWorldTransport,
  WeChatWorldTransport,
  WorldTransportSupervisor,
  buildFeishuCardActionPayload,
  buildFeishuDataAckFrame,
  buildFeishuInteractiveCard,
  buildFeishuPingFrame,
  decodeFeishuFrame,
  encodeFeishuFrame,
  extractFeishuHistoryText,
  extractPostImageKeys,
  fitMergeForwardBudget,
  getFrameHeader,
  mapFeishuEmojiType,
  normalizeDiscordEmojiForUrl,
  normalizeGitHubReaction,
  normalizeQQNativeMarkdown,
  signGitHubAppJwt,
  splitDiscordMessage,
  splitQQMessageChunks,
  splitTelegramMessage,
  type FeishuProtoFrame,
  type WorldTransportInboundPayload,
} from "../src/transports/index.js";
import {
  DEFAULT_MOCK_CREDENTIALS,
  MockPlatformGateways,
} from "./helpers/mock-platform-gateways.js";

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 5_000,
  intervalMs = 25,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function makeAccount(
  platform: WorldAccountRecord["platform"],
  botId: string,
  config: Record<string, unknown>,
  enabled = true,
): WorldAccountRecord {
  const now = new Date().toISOString();
  return {
    name: `acc-${platform}-${botId}`,
    platform,
    botId,
    botLabel: `${platform} bot`,
    agentId: "agent-default",
    autoSession: false,
    defaultOn: "mention",
    defaultBack: "reply",
    retainHistory: false,
    enabled,
    config,
    createdAt: now,
    updatedAt: now,
  };
}

describe("World 5-Platform Live Transports & Supervisor", () => {
  let mock: MockPlatformGateways;
  let tmpDir: string;
  let supervisor: WorldTransportSupervisor;
  let inboundEvents: WorldTransportInboundPayload[];

  beforeEach(async () => {
    mock = new MockPlatformGateways();
    await mock.start();
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "penguin-world-transports-"));
    inboundEvents = [];
    supervisor = new WorldTransportSupervisor({
      credentialStorePath: path.join(tmpDir, "vault.json"),
      mediaStagingDir: path.join(tmpDir, "media"),
      onInbound: (payload) => {
        inboundEvents.push(payload);
      },
    });
  });

  afterEach(async () => {
    await supervisor.stopAll();
    await mock.stop();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it("1. Live credential probe succeeds with sanitized bot identity AND rejects invalid secrets cleanly with ZERO secret leakage across all 5 platforms", async () => {
    // Valid probes
    const qqOk = await supervisor.probeAccount({
      platform: "qq",
      botId: mock.creds.qq.appId,
      credentials: { appId: mock.creds.qq.appId, appSecret: mock.creds.qq.appSecret },
      apiBaseUrl: mock.apiBaseUrl("qq"),
      liveProbe: true,
    });
    expect(qqOk.ok).toBe(true);
    expect(qqOk.identityLabel).toContain(mock.creds.qq.appId);
    expect(JSON.stringify(qqOk)).not.toContain(mock.creds.qq.appSecret);

    const fsOk = await supervisor.probeAccount({
      platform: "feishu",
      botId: mock.creds.feishu.appId,
      credentials: { appId: mock.creds.feishu.appId, appSecret: mock.creds.feishu.appSecret },
      apiBaseUrl: mock.apiBaseUrl("feishu"),
      liveProbe: true,
    });
    expect(fsOk.ok).toBe(true);
    expect(fsOk.identityLabel).toContain("Penguin 飞书助手");
    expect(fsOk.identityLabel).toContain("ou_bot_feishu_01");
    expect(JSON.stringify(fsOk)).not.toContain(mock.creds.feishu.appSecret);

    const tgOk = await supervisor.probeAccount({
      platform: "telegram",
      botId: "tg-bot",
      credentials: { botToken: mock.creds.telegram.botToken },
      apiBaseUrl: mock.apiBaseUrl("telegram"),
      liveProbe: true,
    });
    expect(tgOk.ok).toBe(true);
    expect(tgOk.identityLabel).toBe("@penguin_tg_bot");
    expect(JSON.stringify(tgOk)).not.toContain(mock.creds.telegram.botToken);

    const dcOk = await supervisor.probeAccount({
      platform: "discord",
      botId: "dc-bot",
      credentials: { botToken: mock.creds.discord.botToken },
      apiBaseUrl: mock.apiBaseUrl("discord"),
      liveProbe: true,
    });
    expect(dcOk.ok).toBe(true);
    expect(dcOk.identityLabel).toContain("PenguinDiscordBot");
    expect(JSON.stringify(dcOk)).not.toContain(mock.creds.discord.botToken);

    const wxOk = await supervisor.probeAccount({
      platform: "wechat",
      botId: "wx-bot",
      credentials: { botToken: mock.creds.wechat.botToken },
      apiBaseUrl: mock.apiBaseUrl("wechat"),
      liveProbe: true,
    });
    expect(wxOk.ok).toBe(true);
    expect(wxOk.identityLabel).toContain("wx-bot");
    expect(JSON.stringify(wxOk)).not.toContain(mock.creds.wechat.botToken);

    // Invalid credential probes — mock server deliberately echoes secret in error body to verify strict redaction!
    const badSecrets = {
      qq: "BAD_QQ_SECRET_SHOULD_NOT_LEAK_111",
      feishu: "BAD_FS_SECRET_SHOULD_NOT_LEAK_222",
      telegram: "99999:BAD_TG_SECRET_SHOULD_NOT_LEAK_333",
      discord: "BAD_DC_SECRET_SHOULD_NOT_LEAK_444",
      wechat: "BAD_WX_SECRET_SHOULD_NOT_LEAK_555",
    };

    const qqBad = await supervisor.probeAccount({
      platform: "qq",
      botId: mock.creds.qq.appId,
      credentials: { appId: mock.creds.qq.appId, appSecret: badSecrets.qq },
      apiBaseUrl: mock.apiBaseUrl("qq"),
      liveProbe: true,
    });
    expect(qqBad.ok).toBe(false);
    expect(qqBad.stage).toBe("credential.verify");
    expect(qqBad.detail).toMatch(/凭证|校验失败/);
    expect(JSON.stringify(qqBad)).not.toContain(badSecrets.qq);

    const fsBad = await supervisor.probeAccount({
      platform: "feishu",
      botId: mock.creds.feishu.appId,
      credentials: { appId: mock.creds.feishu.appId, appSecret: badSecrets.feishu },
      apiBaseUrl: mock.apiBaseUrl("feishu"),
      liveProbe: true,
    });
    expect(fsBad.ok).toBe(false);
    expect(fsBad.stage).toBe("credential.verify");
    expect(fsBad.detail).toMatch(/飞书|凭证/);
    expect(JSON.stringify(fsBad)).not.toContain(badSecrets.feishu);

    const tgBad = await supervisor.probeAccount({
      platform: "telegram",
      botId: "tg-bot",
      credentials: { botToken: badSecrets.telegram },
      apiBaseUrl: mock.apiBaseUrl("telegram"),
      liveProbe: true,
    });
    expect(tgBad.ok).toBe(false);
    expect(tgBad.stage).toBe("credential.verify");
    expect(tgBad.detail).toMatch(/Telegram|校验失败/);
    expect(JSON.stringify(tgBad)).not.toContain(badSecrets.telegram);

    const dcBad = await supervisor.probeAccount({
      platform: "discord",
      botId: "dc-bot",
      credentials: { botToken: badSecrets.discord },
      apiBaseUrl: mock.apiBaseUrl("discord"),
      liveProbe: true,
    });
    expect(dcBad.ok).toBe(false);
    expect(dcBad.stage).toBe("credential.verify");
    expect(dcBad.detail).toMatch(/Discord|校验失败/);
    expect(JSON.stringify(dcBad)).not.toContain(badSecrets.discord);

    const wxBad = await supervisor.probeAccount({
      platform: "wechat",
      botId: "wx-bot",
      credentials: { botToken: badSecrets.wechat },
      apiBaseUrl: mock.apiBaseUrl("wechat"),
      liveProbe: true,
    });
    expect(wxBad.ok).toBe(false);
    expect(wxBad.stage).toBe("credential.verify");
    expect(wxBad.detail).toMatch(/微信|过期|失败/);
    expect(JSON.stringify(wxBad)).not.toContain(badSecrets.wechat);
  });

  it("2. Real WS & Long-Polling inbound reception + automatic reconnect after sudden WS drop (QQ, Feishu, Discord) + offset/context_token preservation (Telegram, WeChat)", async () => {
    // Start all 5 live transports against real local HTTP+WS mock gateways
    await supervisor.startTransport("qq", mock.creds.qq.appId, {
      credentials: mock.creds.qq,
      endpoints: { apiBaseUrl: mock.apiBaseUrl("qq"), reconnectBaseMs: 40, heartbeatMs: 120 },
    });
    await supervisor.startTransport("feishu", mock.creds.feishu.appId, {
      credentials: mock.creds.feishu,
      endpoints: { apiBaseUrl: mock.apiBaseUrl("feishu"), reconnectBaseMs: 40, heartbeatMs: 120 },
    });
    await supervisor.startTransport("discord", "dc-bot", {
      credentials: mock.creds.discord,
      endpoints: { apiBaseUrl: mock.apiBaseUrl("discord"), reconnectBaseMs: 40, heartbeatMs: 120 },
    });
    await supervisor.startTransport("telegram", "tg-bot", {
      credentials: mock.creds.telegram,
      endpoints: { apiBaseUrl: mock.apiBaseUrl("telegram"), pollIntervalMs: 30 },
    });
    await supervisor.startTransport("wechat", "wx-bot", {
      credentials: mock.creds.wechat,
      endpoints: { apiBaseUrl: mock.apiBaseUrl("wechat"), pollIntervalMs: 30 },
    });

    await waitFor(
      () =>
        supervisor.getStatus("qq", mock.creds.qq.appId).state === "connected" &&
        supervisor.getStatus("feishu", mock.creds.feishu.appId).state === "connected" &&
        supervisor.getStatus("discord", "dc-bot").state === "connected",
    );

    // Push inbound frames over real WS & long-poll
    mock.pushQQEvent("GROUP_AT_MESSAGE_CREATE", {
      id: "qq_in_1",
      group_openid: "grp_alpha",
      content: "<@!102030405> 你好 QQ",
      author: { member_openid: "u_qq_1" },
    });
    mock.pushFeishuEvent({
      sender: { sender_type: "user", sender_id: { open_id: "ou_user_1" } },
      message: {
        message_id: "om_in_1",
        chat_id: "oc_chat_1",
        chat_type: "group",
        thread_id: "omt_thread_9",
        root_id: "om_root_1",
        message_type: "text",
        content: JSON.stringify({ text: "@_user_1 飞书话题测试" }),
        mentions: [{ key: "@_user_1", name: "Penguin", id: { open_id: "ou_bot_feishu_01" } }],
      },
    });
    mock.pushDiscordEvent("MESSAGE_CREATE", {
      id: "dc_in_1",
      guild_id: "5001",
      channel_id: "6001",
      content: "Hello Discord",
      author: { id: "7001", username: "Alice" },
    });

    const tgUpdateId1 = mock.enqueueTelegramUpdate({
      message_id: 201,
      chat: { id: -10012345, type: "supergroup", is_forum: true, title: "TG Forum" },
      message_thread_id: 42,
      is_topic_message: true,
      from: { id: 301, first_name: "Bob" },
      text: "Hello TG Topic",
    });

    mock.enqueueWeChatMessage({
      message_id: "wx_in_1",
      from_user_id: "wx_peer_alice",
      message_type: 1,
      context_token: "ctx_tok_alice_v1",
      item_list: [{ type: 1, text_item: { text: "你好微信" } }],
    });

    await waitFor(() => inboundEvents.length >= 5);

    const qqIn = inboundEvents.find((e) => e.platform === "qq" && e.scopeKey?.includes("grp_alpha"));
    expect(qqIn).toBeDefined();
    expect(qqIn?.chatLabel).toBe("QQ 核心测试群");
    expect((qqIn?.frame?.d as Record<string, unknown> | undefined)?.group_name).toBe("QQ 核心测试群");
    const qqInfoAction = await supervisor.callAction("qq", mock.creds.qq.appId, {
      scopeKey: `qq/${mock.creds.qq.appId}/group/grp_alpha`,
      chatId: "grp_alpha",
      chatKind: "group",
      action: "qq.group.info",
    });
    expect(qqInfoAction.ok).toBe(true);
    expect(qqInfoAction.result?.group_name).toBe("QQ 核心测试群");
    // 11253 whitelist restriction gracefully returns null without crashing inbound handling
    const qqNoPerm = await supervisor.callAction("qq", mock.creds.qq.appId, {
      scopeKey: `qq/${mock.creds.qq.appId}/group/grp_no_perm`,
      chatId: "grp_no_perm",
      chatKind: "group",
      action: "qq.group.info",
    });
    expect(qqNoPerm.ok).toBe(false);
    expect(qqNoPerm.errorMessage).toContain("11253");
    const fsIn = inboundEvents.find((e) => e.platform === "feishu");
    expect(fsIn?.scopeKey).toContain("omt_thread_9");
    expect(inboundEvents.some((e) => e.platform === "discord" && e.scopeKey?.includes("6001"))).toBe(true);

    const tgIn = inboundEvents.find((e) => e.platform === "telegram");
    expect(tgIn?.scopeKey).toContain("topic/42");
    await waitFor(() => mock.telegramPollOffsets.includes(tgUpdateId1 + 1));

    const wxIn = inboundEvents.find((e) => e.platform === "wechat");
    expect(wxIn?.contextToken).toBe("ctx_tok_alice_v1");
    const wxTransport = supervisor.getTransport("wechat", "wx-bot") as WeChatWorldTransport;
    expect(wxTransport.getContextToken("wx_peer_alice")).toBe("ctx_tok_alice_v1");

    // Deliberately drop all 3 WS connections (abrupt TCP destroy) and verify exponential auto-reconnect!
    const beforeQQ = mock.wsConnectionCounts.qq;
    const beforeFS = mock.wsConnectionCounts.feishu;
    const beforeDC = mock.wsConnectionCounts.discord;
    mock.dropAllWs("qq", "destroy");
    mock.dropAllWs("feishu", "destroy");
    mock.dropAllWs("discord", "destroy");

    await waitFor(
      () =>
        mock.wsConnectionCounts.qq > beforeQQ &&
        mock.wsConnectionCounts.feishu > beforeFS &&
        mock.wsConnectionCounts.discord > beforeDC &&
        supervisor.getStatus("qq", mock.creds.qq.appId).state === "connected" &&
        supervisor.getStatus("feishu", mock.creds.feishu.appId).state === "connected" &&
        supervisor.getStatus("discord", "dc-bot").state === "connected",
    );

    // Confirm post-reconnect message delivery still works
    mock.pushQQEvent("C2C_MESSAGE_CREATE", {
      id: "qq_in_after_reconnect",
      content: "重连后消息",
      author: { user_openid: "u_qq_reconnect" },
    });
    await waitFor(() =>
      inboundEvents.some(
        (e) =>
          e.platform === "qq" &&
          (e.frame.d as { id?: string } | undefined)?.id === "qq_in_after_reconnect",
      ),
    );
  });

  it("3. Discord automatic <3s immediate MESSAGE_COMPONENT Interaction ACK (type: 6) verified on mock gateway", async () => {
    await supervisor.startTransport("discord", "dc-bot", {
      credentials: mock.creds.discord,
      endpoints: { apiBaseUrl: mock.apiBaseUrl("discord"), reconnectBaseMs: 50 },
    });
    await waitFor(() => supervisor.getStatus("discord", "dc-bot").state === "connected");

    const pushedAt = Date.now();
    mock.pushDiscordEvent("INTERACTION_CREATE", {
      id: "9988776655",
      token: "interaction_ephemeral_tok_abc",
      type: 3,
      guild_id: "5001",
      channel_id: "6001",
      data: { custom_id: "approve_share" },
      member: { user: { id: "7001", username: "Alice" } },
    });

    await waitFor(() => mock.discordInteractionAcks.length === 1);
    const ack = mock.discordInteractionAcks[0]!;
    expect(ack.interactionId).toBe("9988776655");
    expect(ack.token).toBe("interaction_ephemeral_tok_abc");
    expect(ack.body).toEqual({ type: 6 });
    expect(ack.receivedAtMs - pushedAt).toBeLessThan(3_000);

    await waitFor(() =>
      inboundEvents.some((e) => e.platform === "discord" && e.interactionId === "9988776655"),
    );
  });

  it("4. Outbound reply/proactive send + binary image/file download & upload across platforms + ephemeral media cleanup when retain=false", async () => {
    // Configure scope media retention policy: scope ending with "/ephemeral" has retain=false!
    await supervisor.stopAll();
    supervisor = new WorldTransportSupervisor({
      credentialStorePath: path.join(tmpDir, "vault.json"),
      mediaStagingDir: path.join(tmpDir, "media"),
      shouldRetainScopeMedia: (scopeKey) => !scopeKey.includes("ephemeral"),
      onInbound: (payload) => {
        inboundEvents.push(payload);
      },
    });

    // Register binary fixtures on mock gateway
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const pdfBytes = Buffer.from("%PDF-1.7 mock report bytes");
    mock.registerMedia("qq_img_1", pngBytes, "image/png");
    mock.registerMedia("img_key_fs_1", pngBytes, "image/png");
    mock.registerMedia("tg_doc_1", pdfBytes, "application/pdf");
    mock.registerMedia("dc_att_1", pngBytes, "image/png");

    // Encrypt WeChat inbound media with AES-128-ECB to verify real decryption!
    const wxAesKey = randomBytes(16);
    const cipher = createCipheriv("aes-128-ecb", wxAesKey, null);
    const wxEncrypted = Buffer.concat([cipher.update(pngBytes), cipher.final()]);
    mock.registerMedia("wx_enc_img_1", wxEncrypted, "application/octet-stream");

    // Local test file for outbound uploads
    const uploadImgPath = path.join(tmpDir, "outbound.png");
    const uploadDocPath = path.join(tmpDir, "notes.txt");
    await fsp.writeFile(uploadImgPath, pngBytes);
    await fsp.writeFile(uploadDocPath, Buffer.from("hello attachment file"));

    // Start all 5 transports
    await supervisor.startTransport("qq", mock.creds.qq.appId, {
      credentials: mock.creds.qq,
      endpoints: { apiBaseUrl: mock.apiBaseUrl("qq") },
    });
    await supervisor.startTransport("feishu", mock.creds.feishu.appId, {
      credentials: mock.creds.feishu,
      endpoints: { apiBaseUrl: mock.apiBaseUrl("feishu") },
    });
    await supervisor.startTransport("telegram", "tg-bot", {
      credentials: mock.creds.telegram,
      endpoints: { apiBaseUrl: mock.apiBaseUrl("telegram"), pollIntervalMs: 25 },
    });
    await supervisor.startTransport("discord", "dc-bot", {
      credentials: mock.creds.discord,
      endpoints: { apiBaseUrl: mock.apiBaseUrl("discord") },
    });
    await supervisor.startTransport("wechat", "wx-bot", {
      credentials: mock.creds.wechat,
      endpoints: { apiBaseUrl: mock.apiBaseUrl("wechat"), pollIntervalMs: 25 },
    });

    await waitFor(
      () =>
        supervisor.getStatus("qq", mock.creds.qq.appId).state === "connected" &&
        supervisor.getStatus("feishu", mock.creds.feishu.appId).state === "connected" &&
        supervisor.getStatus("discord", "dc-bot").state === "connected",
    );

    // A) Inbound attachment download + ephemeral cleanup when retain=false (QQ ephemeral group)
    mock.pushQQEvent("GROUP_AT_MESSAGE_CREATE", {
      id: "qq_media_msg",
      group_openid: "ephemeral_grp",
      content: "看图",
      author: { member_openid: "u1" },
      attachments: [
        {
          url: mock.mediaUrl("qq", "qq_img_1"),
          filename: "pic.png",
          content_type: "image/png",
        },
      ],
    });
    // Feishu inbound image download
    mock.pushFeishuEvent({
      sender: { sender_type: "user", sender_id: { open_id: "ou_u1" } },
      message: {
        message_id: "om_img_1",
        chat_id: "oc_fs_1",
        chat_type: "group",
        message_type: "image",
        content: JSON.stringify({ image_key: "img_key_fs_1" }),
      },
    });
    // Telegram inbound document download
    mock.enqueueTelegramUpdate({
      message_id: 501,
      chat: { id: -100999, type: "supergroup" },
      from: { id: 888, first_name: "Carol" },
      document: { file_id: "tg_doc_1", file_name: "report.pdf" },
    });
    // Discord inbound image download
    mock.pushDiscordEvent("MESSAGE_CREATE", {
      id: "dc_img_1",
      guild_id: "5001",
      channel_id: "6001",
      content: "chart",
      author: { id: "7001", username: "Alice" },
      attachments: [
        {
          id: "dc_att_1",
          url: mock.mediaUrl("discord", "dc_att_1"),
          filename: "chart.png",
          content_type: "image/png",
        },
      ],
    });
    // WeChat inbound encrypted image download + context_token capture
    mock.enqueueWeChatMessage({
      message_id: "wx_img_1",
      from_user_id: "wx_peer_media",
      message_type: 1,
      context_token: "ctx_tok_media_1",
      item_list: [
        {
          type: 2,
          image_item: {
            aeskey: wxAesKey.toString("hex"),
            media: { full_url: mock.mediaUrl("wechat", "wx_enc_img_1") },
          },
        },
      ],
    });

    await waitFor(() => inboundEvents.length >= 5);

    const qqMediaEvt = inboundEvents.find((e) => e.platform === "qq");
    expect(qqMediaEvt?.attachments?.[0]?.localPath).toBeTruthy();
    const ephemeralPath = qqMediaEvt!.attachments![0]!.localPath!;
    expect(fs.existsSync(ephemeralPath)).toBe(true);
    expect(await fsp.readFile(ephemeralPath)).toEqual(pngBytes);

    // Ephemeral cleanup deletes the file when retainHistory === false!
    const deletedCount = await supervisor.cleanupEphemeralMedia(qqMediaEvt!.scopeKey!);
    expect(deletedCount).toBe(1);
    expect(fs.existsSync(ephemeralPath)).toBe(false);

    // Verify Feishu, Telegram, Discord, and AES-decrypted WeChat attachments
    const fsMediaEvt = inboundEvents.find((e) => e.platform === "feishu");
    expect(await fsp.readFile(fsMediaEvt!.attachments![0]!.localPath!)).toEqual(pngBytes);

    const tgMediaEvt = inboundEvents.find((e) => e.platform === "telegram");
    expect(await fsp.readFile(tgMediaEvt!.attachments![0]!.localPath!)).toEqual(pdfBytes);

    const dcMediaEvt = inboundEvents.find((e) => e.platform === "discord");
    expect(await fsp.readFile(dcMediaEvt!.attachments![0]!.localPath!)).toEqual(pngBytes);

    const wxMediaEvt = inboundEvents.find((e) => e.platform === "wechat");
    expect(await fsp.readFile(wxMediaEvt!.attachments![0]!.localPath!)).toEqual(pngBytes);

    // B) Outbound sends & media uploads across all 5 platforms
    const qqSend = await supervisor.sendMessage("qq", mock.creds.qq.appId, {
      scopeKey: "qq/bot/group/grp_1",
      chatKind: "group",
      chatId: "grp_1",
      replyToMessageId: "qq_in_1",
      text: "QQ 收到",
      mode: "reply",
      attachments: [{ kind: "image", filePath: uploadImgPath, fileName: "outbound.png" }],
    });
    expect(qqSend.ok).toBe(true);
    expect(mock.uploadedMedia.some((u) => u.platform === "qq" && u.bytes.equals(pngBytes))).toBe(true);

    const fsSend = await supervisor.sendMessage("feishu", mock.creds.feishu.appId, {
      scopeKey: "feishu/bot/group/oc_1/thread/omt_1",
      chatKind: "group",
      chatId: "oc_1",
      threadId: "omt_1",
      replyToMessageId: "om_in_1",
      text: "**飞书回复**",
      markdown: true,
      mode: "reply",
      attachments: [{ kind: "file", filePath: uploadDocPath, fileName: "notes.txt" }],
    });
    expect(fsSend.ok).toBe(true);
    expect(mock.uploadedMedia.some((u) => u.platform === "feishu" && u.fileName === "notes.txt")).toBe(true);

    const tgSend = await supervisor.sendMessage("telegram", "tg-bot", {
      scopeKey: "telegram/tg-bot/group/-10012345/topic/42",
      chatKind: "group",
      chatId: "-10012345",
      threadId: "42",
      replyToMessageId: "201",
      text: "TG 回复",
      mode: "reply",
      attachments: [{ kind: "image", filePath: uploadImgPath, fileName: "outbound.png" }],
    });
    expect(tgSend.ok).toBe(true);
    const tgTextRecord = mock.outboundSends.find(
      (s) => s.platform === "telegram" && s.path.endsWith("/sendMessage"),
    );
    expect(tgTextRecord?.body?.message_thread_id).toBe(42);
    expect(tgTextRecord?.body?.reply_to_message_id).toBe(201);
    expect(mock.uploadedMedia.some((u) => u.platform === "telegram" && u.bytes.equals(pngBytes))).toBe(true);

    const dcSend = await supervisor.sendMessage("discord", "dc-bot", {
      scopeKey: "discord/dc-bot/group/6001",
      chatKind: "group",
      chatId: "6001",
      text: "Discord 主动发送",
      mode: "send",
      attachments: [{ kind: "image", filePath: uploadImgPath, fileName: "outbound.png" }],
    });
    expect(dcSend.ok).toBe(true);
    expect(mock.uploadedMedia.some((u) => u.platform === "discord" && u.bytes.equals(pngBytes))).toBe(true);

    // WeChat graceful refusal when context_token is missing for an unknown peer
    const wxNoCtx = await supervisor.sendMessage("wechat", "wx-bot", {
      scopeKey: "wechat/wx-bot/private/wx_unknown_peer",
      chatKind: "private",
      chatId: "wx_unknown_peer",
      text: "不应发出",
      mode: "send",
    });
    expect(wxNoCtx.ok).toBe(false);
    expect(wxNoCtx.errorCode).toBe("wechat_context_token_missing");

    // WeChat send succeeds using automatically tracked context_token + uploads AES-encrypted media!
    const wxOkSend = await supervisor.sendMessage("wechat", "wx-bot", {
      scopeKey: "wechat/wx-bot/private/wx_peer_media",
      chatKind: "private",
      chatId: "wx_peer_media",
      text: "微信自动携带 context_token 回复",
      mode: "reply",
      attachments: [{ kind: "image", filePath: uploadImgPath, fileName: "outbound.png" }],
    });
    expect(wxOkSend.ok).toBe(true);
    expect(mock.uploadedMedia.some((u) => u.platform === "wechat" && u.sizeBytes >= pngBytes.length)).toBe(true);
    const wxSentRecord = mock.outboundSends.find((s) => s.platform === "wechat");
    expect((wxSentRecord?.body?.msg as { context_token?: string } | undefined)?.context_token).toBe(
      "ctx_tok_media_1",
    );
  });

  it("5. Remote history fetch for Feishu & Discord returns source='remote'; QQ/Telegram/WeChat return supported=false", async () => {
    mock.seedFeishuHistory("oc_hist_chat", [
      {
        message_id: "om_h2",
        create_time: String(Date.now() - 1000),
        sender: { id: "ou_u2", sender_type: "user" },
        body: { content: JSON.stringify({ text: "第二条飞书历史" }) },
      },
      {
        message_id: "om_h1",
        create_time: String(Date.now() - 5000),
        sender: { id: "ou_u1", sender_type: "user" },
        body: { content: JSON.stringify({ text: "第一条飞书历史" }) },
      },
    ]);
    mock.seedDiscordHistory("6009", [
      {
        id: "dc_h2",
        channel_id: "6009",
        content: "Second Discord msg",
        timestamp: new Date(Date.now() - 1000).toISOString(),
        author: { id: "7002", username: "Bob" },
      },
      {
        id: "dc_h1",
        channel_id: "6009",
        content: "First Discord msg",
        timestamp: new Date(Date.now() - 5000).toISOString(),
        author: { id: "7001", username: "Alice" },
      },
    ]);

    await supervisor.startTransport("feishu", mock.creds.feishu.appId, {
      credentials: mock.creds.feishu,
      endpoints: { apiBaseUrl: mock.apiBaseUrl("feishu") },
    });
    await supervisor.startTransport("discord", "dc-bot", {
      credentials: mock.creds.discord,
      endpoints: { apiBaseUrl: mock.apiBaseUrl("discord") },
    });
    await supervisor.startTransport("qq", mock.creds.qq.appId, {
      credentials: mock.creds.qq,
      endpoints: { apiBaseUrl: mock.apiBaseUrl("qq") },
    });
    await supervisor.startTransport("telegram", "tg-bot", {
      credentials: mock.creds.telegram,
      endpoints: { apiBaseUrl: mock.apiBaseUrl("telegram"), pollIntervalMs: 50 },
    });
    await supervisor.startTransport("wechat", "wx-bot", {
      credentials: mock.creds.wechat,
      endpoints: { apiBaseUrl: mock.apiBaseUrl("wechat"), pollIntervalMs: 50 },
    });

    const fsHist = await supervisor.fetchRemoteHistory("feishu", mock.creds.feishu.appId, {
      scopeKey: "feishu/bot/group/oc_hist_chat",
      chatId: "oc_hist_chat",
      chatKind: "group",
      limit: 10,
    });
    expect(fsHist.ok).toBe(true);
    expect(fsHist.supported).toBe(true);
    expect(fsHist.source).toBe("remote");
    expect(fsHist.messages.map((m) => m.body)).toEqual(["第一条飞书历史", "第二条飞书历史"]);

    const dcHist = await supervisor.fetchRemoteHistory("discord", "dc-bot", {
      scopeKey: "discord/dc-bot/group/6009",
      chatId: "6009",
      chatKind: "group",
      limit: 10,
    });
    expect(dcHist.ok).toBe(true);
    expect(dcHist.supported).toBe(true);
    expect(dcHist.source).toBe("remote");
    expect(dcHist.messages.map((m) => m.body)).toEqual(["First Discord msg", "Second Discord msg"]);

    for (const [platform, botId] of [
      ["qq", mock.creds.qq.appId],
      ["telegram", "tg-bot"],
      ["wechat", "wx-bot"],
    ] as const) {
      const h = await supervisor.fetchRemoteHistory(platform, botId, {
        scopeKey: `${platform}/${botId}/group/c1`,
        chatId: "c1",
        chatKind: "group",
        limit: 10,
      });
      expect(h.ok).toBe(true);
      expect(h.supported).toBe(false);
      expect(h.source).toBe("none");
    }
  });

  it("6. Platform-specific callAction executes real endpoints (qq.group.state, feishu.card.update, telegram.topic.create, reaction.add)", async () => {
    await supervisor.startTransport("qq", mock.creds.qq.appId, {
      credentials: mock.creds.qq,
      endpoints: { apiBaseUrl: mock.apiBaseUrl("qq") },
    });
    await supervisor.startTransport("feishu", mock.creds.feishu.appId, {
      credentials: mock.creds.feishu,
      endpoints: { apiBaseUrl: mock.apiBaseUrl("feishu") },
    });
    await supervisor.startTransport("telegram", "tg-bot", {
      credentials: mock.creds.telegram,
      endpoints: { apiBaseUrl: mock.apiBaseUrl("telegram"), pollIntervalMs: 50 },
    });
    await supervisor.startTransport("discord", "dc-bot", {
      credentials: mock.creds.discord,
      endpoints: { apiBaseUrl: mock.apiBaseUrl("discord") },
    });

    const qqState = await supervisor.callAction("qq", mock.creds.qq.appId, {
      scopeKey: "qq/bot/group/grp_state_1",
      chatId: "grp_state_1",
      chatKind: "group",
      action: "qq.group.state",
    });
    expect(qqState.ok).toBe(true);
    expect(qqState.result?.push_enabled).toBe(true);

    const fsCard = await supervisor.callAction("feishu", mock.creds.feishu.appId, {
      scopeKey: "feishu/bot/group/oc_1",
      chatId: "oc_1",
      chatKind: "group",
      action: "feishu.card.update",
      eventId: "om_card_99",
      args: { markdown: "## 更新后的卡片" },
    });
    expect(fsCard.ok).toBe(true);
    expect(fsCard.result?.updated).toBe(true);

    const fsReact = await supervisor.callAction("feishu", mock.creds.feishu.appId, {
      scopeKey: "feishu/bot/group/oc_1",
      chatId: "oc_1",
      chatKind: "group",
      action: "reaction.add",
      eventId: "om_card_99",
      args: { emojiType: "DONE" },
    });
    expect(fsReact.ok).toBe(true);

    const tgTopic = await supervisor.callAction("telegram", "tg-bot", {
      scopeKey: "telegram/tg-bot/group/-10012345",
      chatId: "-10012345",
      chatKind: "group",
      action: "telegram.topic.create",
      args: { name: "发布评审" },
    });
    expect(tgTopic.ok).toBe(true);
    expect(tgTopic.result?.message_thread_id).toBe(777);

    const tgReact = await supervisor.callAction("telegram", "tg-bot", {
      scopeKey: "telegram/tg-bot/group/-10012345",
      chatId: "-10012345",
      chatKind: "group",
      action: "reaction.add",
      eventId: "201",
      args: { emoji: "🔥" },
    });
    expect(tgReact.ok).toBe(true);

    const dcReact = await supervisor.callAction("discord", "dc-bot", {
      scopeKey: "discord/dc-bot/group/6001",
      chatId: "6001",
      chatKind: "group",
      action: "reaction.add",
      eventId: "dc_msg_42",
      args: { emoji: "✅" },
    });
    expect(dcReact.ok).toBe(true);
    expect(mock.actions.map((a) => `${a.platform}:${a.action}`)).toEqual(
      expect.arrayContaining([
        "qq:qq.group.state",
        "feishu:feishu.card.update",
        "feishu:reaction.add",
        "telegram:telegram.topic.create",
        "telegram:reaction.add",
        "discord:reaction.add",
      ]),
    );
  });

  it("7. Supervisor credential vault persists across supervisor restart and NEVER leaks secrets in status or probe", async () => {
    const vaultPath = path.join(tmpDir, "persisted-vault.json");
    const sup1 = new WorldTransportSupervisor({ credentialStorePath: vaultPath });
    sup1.setCredentials("qq", DEFAULT_MOCK_CREDENTIALS.qq.appId, DEFAULT_MOCK_CREDENTIALS.qq);
    sup1.setCredentials("telegram", "tg-bot", DEFAULT_MOCK_CREDENTIALS.telegram);
    await sup1.stopAll();

    // New supervisor instance reloads persisted vault from disk
    const sup2 = new WorldTransportSupervisor({ credentialStorePath: vaultPath });
    try {
      expect(sup2.hasCredentials("qq", DEFAULT_MOCK_CREDENTIALS.qq.appId)).toBe(true);
      expect(sup2.hasCredentials("telegram", "tg-bot")).toBe(true);

      // Sync account with config.liveTransport=true without passing credentials again!
      await sup2.syncAccounts([
        makeAccount("qq", DEFAULT_MOCK_CREDENTIALS.qq.appId, {
          liveTransport: true,
          apiBaseUrl: mock.apiBaseUrl("qq"),
        }),
        makeAccount("telegram", "tg-bot", {
          liveTransport: true,
          apiBaseUrl: mock.apiBaseUrl("telegram"),
          pollIntervalMs: 40,
        }),
      ]);

      await waitFor(
        () => sup2.getStatus("qq", DEFAULT_MOCK_CREDENTIALS.qq.appId).state === "connected",
      );

      // Probe using vaulted credentials (omitting credentials from request!)
      const probeRes = await sup2.probeAccount({
        platform: "telegram",
        botId: "tg-bot",
        apiBaseUrl: mock.apiBaseUrl("telegram"),
        liveProbe: true,
      });
      expect(probeRes.ok).toBe(true);
      expect(probeRes.identityLabel).toBe("@penguin_tg_bot");

      // Inspect every status snapshot — ZERO secrets may appear anywhere!
      const serialized = JSON.stringify({
        statuses: sup2.listStatuses(),
        probeRes,
      });
      expect(serialized).not.toContain(DEFAULT_MOCK_CREDENTIALS.qq.appSecret);
      expect(serialized).not.toContain(DEFAULT_MOCK_CREDENTIALS.telegram.botToken);
    } finally {
      await sup2.stopAll();
    }
  });

  it("8. Half-open drop detection (missed HEARTBEAT_ACK / pong) automatically closes stalled socket and reconnects", async () => {
    await supervisor.startTransport("qq", mock.creds.qq.appId, {
      credentials: mock.creds.qq,
      endpoints: {
        apiBaseUrl: mock.apiBaseUrl("qq"),
        heartbeatMs: 60,
        reconnectBaseMs: 30,
      },
    });
    await waitFor(() => supervisor.getStatus("qq", mock.creds.qq.appId).state === "connected");

    const beforeCount = mock.wsConnectionCounts.qq;
    // Silence HEARTBEAT_ACK without closing the TCP socket (half-open drop)
    mock.setSuppressHeartbeatAck("qq", true);
    await waitFor(() => mock.wsConnectionCounts.qq > beforeCount, 3_000);

    // Restore HEARTBEAT_ACK and confirm transport stabilizes back to connected
    mock.setSuppressHeartbeatAck("qq", false);
    await waitFor(() => supervisor.getStatus("qq", mock.creds.qq.appId).state === "connected", 3_000);
  });

  it("9. QQ business 400 (proactive disabled on group A) NEVER poisons global Markdown msg_type=2 for group B/replies, while true markdown 403 falls back to plain text cleanly", async () => {
    await supervisor.startTransport("qq", mock.creds.qq.appId, {
      credentials: mock.creds.qq,
      endpoints: { apiBaseUrl: mock.apiBaseUrl("qq") },
    });
    await waitFor(() => supervisor.getStatus("qq", mock.creds.qq.appId).state === "connected");

    // 1. Group A proactive send fails with Tencent's real HTTP 400 proactive-disabled error
    const failProactive = await supervisor.sendMessage("qq", mock.creds.qq.appId, {
      scopeKey: `qq/${mock.creds.qq.appId}/group/grp_proactive_disabled`,
      chatId: "grp_proactive_disabled",
      chatKind: "group",
      text: "**跨群通知**",
      markdown: true,
      mode: "send",
    });
    expect(failProactive.ok).toBe(false);
    expect(failProactive.errorCode).toBe("qq_send_400");

    // 2. Group B reply MUST STILL use native Markdown (msg_type: 2) — NOT poisoned!
    const okMarkdown = await supervisor.sendMessage("qq", mock.creds.qq.appId, {
      scopeKey: `qq/${mock.creds.qq.appId}/group/grp_alpha`,
      chatId: "grp_alpha",
      chatKind: "group",
      text: "**应该正常渲染加粗**",
      markdown: true,
      mode: "reply",
      replyToMessageId: "qq_msg_reply_1",
    });
    expect(okMarkdown.ok).toBe(true);
    const groupBSend = mock.outboundSends.find(
      (s) => s.platform === "qq" && s.path.includes("grp_alpha"),
    );
    expect(groupBSend?.body?.msg_type).toBe(2);
    expect((groupBSend?.body?.markdown as { content?: string } | undefined)?.content).toBe(
      "**应该正常渲染加粗**",
    );

    // 3. True markdown permission denial (403 on msg_type=2, 200 on msg_type=0) falls back seamlessly and caches!
    const fallbackOk = await supervisor.sendMessage("qq", mock.creds.qq.appId, {
      scopeKey: `qq/${mock.creds.qq.appId}/group/grp_no_markdown`,
      chatId: "grp_no_markdown",
      chatKind: "group",
      text: "**降级纯文本测试**",
      markdown: true,
      mode: "reply",
      replyToMessageId: "qq_msg_reply_2",
    });
    expect(fallbackOk.ok).toBe(true);
    const noMdSends = mock.outboundSends.filter(
      (s) => s.platform === "qq" && s.path.includes("grp_no_markdown"),
    );
    expect(noMdSends.map((s) => s.body?.msg_type)).toEqual([2, 0]);

    // Subsequent send uses cached plain text directly without wasting a msg_type=2 roundtrip
    const cachedPlain = await supervisor.sendMessage("qq", mock.creds.qq.appId, {
      scopeKey: `qq/${mock.creds.qq.appId}/group/grp_no_markdown`,
      chatId: "grp_no_markdown",
      chatKind: "group",
      text: "第二次直接纯文本",
      markdown: true,
      mode: "reply",
      replyToMessageId: "qq_msg_reply_3",
    });
    expect(cachedPlain.ok).toBe(true);
    const noMdSendsAfter = mock.outboundSends.filter(
      (s) => s.platform === "qq" && s.path.includes("grp_no_markdown"),
    );
    expect(noMdSendsAfter.map((s) => s.body?.msg_type)).toEqual([2, 0, 0]);
  });

  it("10. QQ native Markdown normalizes pipe tables & unclosed code fences and chunks long replies with strictly incrementing msg_seq", async () => {
    const mdSample = [
      "## 每日汇总",
      "| 群聊 | 状态 |",
      "| --- | --- |",
      "| 5人 | 正常 |",
      "| 4人 | 未开主动发言 |",
      "---",
      "```ts",
      "const ok = true;",
    ].join("\n");
    const norm = normalizeQQNativeMarkdown(mdSample);
    expect(norm).toContain("## 每日汇总");
    expect(norm).toContain("- **群聊**：5人 · **状态**：正常");
    expect(norm).toContain("- **群聊**：4人 · **状态**：未开主动发言");
    expect(norm).toContain("***");
    expect(norm.trimEnd().endsWith("```")).toBe(true);

    // Chunking preserves balanced fences
    const longCode = ["```ts", ...Array.from({ length: 80 }, (_, idx) => `const line_${idx} = "${"x".repeat(40)}";`), "```"].join("\n");
    const chunks = splitQQMessageChunks(longCode, 1600);
    expect(chunks.length).toBeGreaterThanOrEqual(3);
    for (const ch of chunks) {
      expect(ch.length).toBeLessThanOrEqual(1620);
      expect((ch.match(/```/g) ?? []).length % 2).toBe(0);
    }

    // End-to-end send through QQPlatformTransport -> MockPlatformGateways increments msg_seq per chunk!
    await supervisor.startTransport("qq", mock.creds.qq.appId, {
      credentials: mock.creds.qq,
      endpoints: { apiBaseUrl: mock.apiBaseUrl("qq") },
    });
    await waitFor(() => supervisor.getStatus("qq", mock.creds.qq.appId).state === "connected");

    const longReply = `${mdSample}\n\n${"这是一段很长的总结内容，用于验证自动分段不会截断或报错。".repeat(90)}`;
    const sendRes = await supervisor.sendMessage("qq", mock.creds.qq.appId, {
      scopeKey: `qq/${mock.creds.qq.appId}/group/grp_alpha`,
      chatId: "grp_alpha",
      chatKind: "group",
      text: longReply,
      markdown: true,
      mode: "reply",
      replyToMessageId: "qq_long_reply_msg_1",
    });
    expect(sendRes.ok).toBe(true);

    const sentChunks = mock.outboundSends.filter(
      (s) => s.platform === "qq" && s.path.includes("grp_alpha") && s.body?.msg_id === "qq_long_reply_msg_1",
    );
    expect(sentChunks.length).toBeGreaterThanOrEqual(2);
    expect(sentChunks.map((s) => s.body?.msg_seq)).toEqual(
      sentChunks.map((_, idx) => idx + 1),
    );
    expect(sentChunks.every((s) => s.body?.msg_type === 2)).toBe(true);
    expect(
      (sentChunks[0]?.body?.markdown as { content?: string } | undefined)?.content,
    ).toContain("- **群聊**：5人 · **状态**：正常");
  });

  it("11. Round 11: Discord Gateway v10 resolves 3-layer threads & readable channel names, filters bot self-echo, chunks >2000 chars, and normalizes custom emoji", async () => {
    // A) Unit checks for 2000-char smart chunking (preserving code fences) and emoji normalization
    const longDiscordCode = [
      "## Discord 长回复测试",
      "```ts",
      ...Array.from({ length: 90 }, (_, idx) => `const entry_${idx} = "${"z".repeat(36)}";`),
      "```",
    ].join("\n");
    const chunks = splitDiscordMessage(longDiscordCode, 1950);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    for (const ch of chunks) {
      expect(ch.length).toBeLessThanOrEqual(2000);
      expect((ch.match(/```/g) ?? []).length % 2).toBe(0);
    }
    expect(normalizeDiscordEmojiForUrl("🎉")).toBe(encodeURIComponent("🎉"));
    expect(normalizeDiscordEmojiForUrl("<:shipit:9988776655>")).toBe(
      encodeURIComponent("shipit:9988776655"),
    );
    expect(normalizeDiscordEmojiForUrl("<a:party:1122334455>")).toBe(
      encodeURIComponent("party:1122334455"),
    );

    // B) Gateway v10 GUILD_CREATE + THREAD_CREATE cache -> real thread MESSAGE_CREATE (no thread_id field!)
    await supervisor.startTransport("discord", "dc-bot", {
      credentials: mock.creds.discord,
      endpoints: { apiBaseUrl: mock.apiBaseUrl("discord") },
    });
    await waitFor(() => supervisor.getStatus("discord", "dc-bot").state === "connected");

    mock.pushDiscordEvent("GUILD_CREATE", {
      id: "1380578081592442992",
      name: "测试服务器",
      channels: [
        { id: "1380578082913521758", name: "常规", type: 0 },
      ],
      threads: [],
    });
    mock.pushDiscordEvent("THREAD_CREATE", {
      id: "1380579999000000001",
      name: "发布评审子帖",
      type: 11,
      parent_id: "1380578082913521758",
      guild_id: "1380578081592442992",
    });

    // Self / bot messages must be dropped cleanly before hitting onInbound
    mock.pushDiscordEvent("MESSAGE_CREATE", {
      id: "dc_self_echo_1",
      guild_id: "1380578081592442992",
      channel_id: "1380578082913521758",
      content: "bot own echo",
      author: { id: "dc_bot_user_1", username: "MockDiscordBot", bot: true },
    });

    // Human message inside real Discord thread (channel_id IS the thread ID, NO thread_id property!)
    mock.pushDiscordEvent("MESSAGE_CREATE", {
      id: "dc_thread_human_1",
      guild_id: "1380578081592442992",
      channel_id: "1380579999000000001",
      content: "子帖里讨论发布方案",
      author: { id: "7001", username: "Helian Nuits" },
    });

    await waitFor(() =>
      inboundEvents.some(
        (e) =>
          e.platform === "discord" &&
          e.scopeKey === "discord/dc-bot/group/1380578082913521758/thread/1380579999000000001",
      ),
    );
    // Ensure bot echo was never emitted
    expect(
      inboundEvents.some(
        (e) =>
          e.platform === "discord" &&
          ((e.frame as { d?: { id?: string } }).d?.id === "dc_self_echo_1"),
      ),
    ).toBe(false);

    const threadEvt = inboundEvents.find(
      (e) =>
        e.platform === "discord" &&
        e.scopeKey === "discord/dc-bot/group/1380578082913521758/thread/1380579999000000001",
    );
    const enrichedD = (threadEvt?.frame as { d?: Record<string, unknown> } | undefined)?.d;
    expect(enrichedD?.channel_id).toBe("1380578082913521758");
    expect(enrichedD?.thread_id).toBe("1380579999000000001");
    expect(enrichedD?.channel_name).toBe("常规");
    expect(enrichedD?.thread_name).toBe("发布评审子帖");

    // C) Outbound send > 2000 chars splits into multiple chunks; only chunk 0 carries message_reference
    const sendLong = await supervisor.sendMessage("discord", "dc-bot", {
      scopeKey: "discord/dc-bot/group/1380578082913521758/thread/1380579999000000001",
      chatId: "1380578082913521758",
      threadId: "1380579999000000001",
      chatKind: "group",
      text: longDiscordCode,
      mode: "reply",
      replyToMessageId: "dc_thread_human_1",
    });
    expect(sendLong.ok).toBe(true);
    const dcThreadSends = mock.outboundSends.filter(
      (s) => s.platform === "discord" && s.path.includes("1380579999000000001"),
    );
    expect(dcThreadSends.length).toBeGreaterThanOrEqual(2);
    expect(dcThreadSends.every((s) => String(s.body?.content ?? "").length <= 2000)).toBe(true);
    expect(
      (dcThreadSends[0]?.body?.message_reference as { message_id?: string } | undefined)?.message_id,
    ).toBe("dc_thread_human_1");
    expect(dcThreadSends[1]?.body?.message_reference).toBeUndefined();

    // D) Custom emoji reaction.add strips `<:...:...>` wrapper properly
    const customReact = await supervisor.callAction("discord", "dc-bot", {
      scopeKey: "discord/dc-bot/group/1380578082913521758/thread/1380579999000000001",
      chatId: "1380578082913521758",
      threadId: "1380579999000000001",
      chatKind: "group",
      action: "reaction.add",
      eventId: "dc_thread_human_1",
      args: { emoji: "<:shipit:9988776655>" },
    });
    expect(customReact.ok).toBe(true);
  });

  it("12. Round 12: Discord channel.info/thread.create/message.edit/delete + typing AND Telegram HTML+4096 chunking, Forum topic name cache, chat.info/topic.create/callback.answer/edit/delete", async () => {
    // A) Telegram 4096-char smart chunking preserves balanced code fences
    const longTgText = [
      "## Telegram 长回复测试",
      "包含下划线标识符 `chat_only` 和 `world_live_controller`。",
      "```ts",
      ...Array.from({ length: 120 }, (_, i) => `const tg_item_${i} = "${"a".repeat(38)}";`),
      "```",
    ].join("\n");
    const tgChunks = splitTelegramMessage(longTgText, 3800);
    expect(tgChunks.length).toBeGreaterThanOrEqual(2);
    for (const ch of tgChunks) {
      expect(ch.length).toBeLessThanOrEqual(4096);
      expect((ch.match(/```/g) ?? []).length % 2).toBe(0);
    }

    // Start both Discord & Telegram live transports against mock gateways
    await supervisor.startTransport("discord", "dc-bot", {
      credentials: mock.creds.discord,
      endpoints: { apiBaseUrl: mock.apiBaseUrl("discord") },
    });
    await supervisor.startTransport("telegram", "tg-bot", {
      credentials: mock.creds.telegram,
      endpoints: { apiBaseUrl: mock.apiBaseUrl("telegram"), pollIntervalMs: 40 },
    });
    await waitFor(() => supervisor.getStatus("discord", "dc-bot").state === "connected");
    await waitFor(() => supervisor.getStatus("telegram", "tg-bot").state === "connected");

    // B) Discord typing + channel.info + thread.create + message.edit + message.delete
    await supervisor.sendTyping("discord", "dc-bot", {
      scopeKey: "discord/dc-bot/group/1380578082913521758",
      chatId: "1380578082913521758",
      chatKind: "group",
    });
    const dcInfo = await supervisor.callAction("discord", "dc-bot", {
      scopeKey: "discord/dc-bot/group/1380578082913521758",
      chatId: "1380578082913521758",
      chatKind: "group",
      action: "discord.channel.info",
    });
    expect(dcInfo.ok).toBe(true);
    expect(dcInfo.result?.name).toBe("常规");

    const dcThread = await supervisor.callAction("discord", "dc-bot", {
      scopeKey: "discord/dc-bot/group/1380578082913521758",
      chatId: "1380578082913521758",
      chatKind: "group",
      action: "discord.thread.create",
      args: { name: "Round12主动建帖" },
    });
    expect(dcThread.ok).toBe(true);
    expect(String(dcThread.result?.scopeKey ?? "")).toContain("discord/dc-bot/group/1380578082913521758/thread/");

    const dcEdit = await supervisor.callAction("discord", "dc-bot", {
      scopeKey: "discord/dc-bot/group/1380578082913521758",
      chatId: "1380578082913521758",
      chatKind: "group",
      action: "discord.message.edit",
      eventId: "8000099",
      args: { text: "更新后的 Discord 进度" },
    });
    expect(dcEdit.ok).toBe(true);
    expect(dcEdit.result?.edited).toBe(true);

    const dcDel = await supervisor.callAction("discord", "dc-bot", {
      scopeKey: "discord/dc-bot/group/1380578082913521758",
      chatId: "1380578082913521758",
      chatKind: "group",
      action: "discord.message.delete",
      eventId: "8000099",
    });
    expect(dcDel.ok).toBe(true);
    expect(dcDel.result?.deleted).toBe(true);

    // C) Telegram HTML rendering (NOT legacy Markdown!) + 4096 chunking + typing
    await supervisor.sendTyping("telegram", "tg-bot", {
      scopeKey: "telegram/tg-bot/group/-1005758544220",
      chatId: "-1005758544220",
      chatKind: "group",
    });
    const tgSend = await supervisor.sendMessage("telegram", "tg-bot", {
      scopeKey: "telegram/tg-bot/group/-1005758544220",
      chatId: "-1005758544220",
      chatKind: "group",
      text: "你好 **世界**，标识符 `chat_only` & `a < b`！",
      markdown: true,
      mode: "send",
    });
    expect(tgSend.ok).toBe(true);
    const tgSentHtml = mock.outboundSends.find(
      (s) => s.platform === "telegram" && s.path.endsWith("/sendMessage") && String(s.body?.text ?? "").includes("<b>世界</b>"),
    );
    expect(tgSentHtml?.body?.parse_mode).toBe("HTML");
    expect(String(tgSentHtml?.body?.text ?? "")).toContain("<code>chat_only</code>");
    expect(String(tgSentHtml?.body?.text ?? "")).toContain("a &lt; b");

    // D) Telegram Forum topic title caching via forum_topic_created
    mock.enqueueTelegramUpdate({
      message_id: 901,
      message_thread_id: 777,
      chat: { id: -1005758544220, type: "supergroup", title: "Penguin World 测试群", is_forum: true },
      from: { id: 444, username: "helian_nuits", is_bot: false },
      reply_to_message: { forum_topic_created: { name: "Round12话题验证" } },
      text: "@heliannuits_bot 你好话题",
    });
    await waitFor(() =>
      inboundEvents.some(
        (e) =>
          e.platform === "telegram" &&
          e.scopeKey === "telegram/tg-bot/group/-1005758544220/topic/777",
      ),
    );
    const tgTopicEvt = inboundEvents.find(
      (e) =>
        e.platform === "telegram" &&
        e.scopeKey === "telegram/tg-bot/group/-1005758544220/topic/777",
    );
    expect(
      ((tgTopicEvt?.frame as { message?: { _world_topic_name?: string } })?.message?._world_topic_name),
    ).toBe("Round12话题验证");

    // E) Telegram chat.info + topic.create (with scopeKey!) + callback.answer + message.edit + message.delete
    const tgInfo = await supervisor.callAction("telegram", "tg-bot", {
      scopeKey: "telegram/tg-bot/group/-1005758544220",
      chatId: "-1005758544220",
      chatKind: "group",
      action: "telegram.chat.info",
    });
    expect(tgInfo.ok).toBe(true);
    expect(tgInfo.result?.isForum).toBe(true);
    expect(tgInfo.result?.canManageTopics).toBe(true);

    const tgTopic = await supervisor.callAction("telegram", "tg-bot", {
      scopeKey: "telegram/tg-bot/group/-1005758544220",
      chatId: "-1005758544220",
      chatKind: "group",
      action: "telegram.topic.create",
      args: { name: "Round12话题验证" },
    });
    expect(tgTopic.ok).toBe(true);
    expect(tgTopic.result?.scopeKey).toBe("telegram/tg-bot/group/-1005758544220/topic/777");

    const tgCb = await supervisor.callAction("telegram", "tg-bot", {
      scopeKey: "telegram/tg-bot/group/-1005758544220",
      chatId: "-1005758544220",
      chatKind: "group",
      action: "telegram.callback.answer",
      eventId: "cbq_12345",
      args: { text: "已确认" },
    });
    expect(tgCb.ok).toBe(true);

    const tgEdit = await supervisor.callAction("telegram", "tg-bot", {
      scopeKey: "telegram/tg-bot/group/-1005758544220",
      chatId: "-1005758544220",
      chatKind: "group",
      action: "telegram.message.edit",
      eventId: "901",
      args: { text: "编辑后的 **Telegram** 消息" },
    });
    expect(tgEdit.ok).toBe(true);

    const tgDel = await supervisor.callAction("telegram", "tg-bot", {
      scopeKey: "telegram/tg-bot/group/-1005758544220",
      chatId: "-1005758544220",
      chatKind: "group",
      action: "telegram.message.delete",
      eventId: "901",
    });
    expect(tgDel.ok).toBe(true);
  });

  it("13. Round 13: GitHub App RS256 JWT, live probe, ETag 304 polling, bot self-echo filter, sendMessage, fetchHistory, issue.info/label.add/reaction.add, vault persistence, and ZERO secret/PEM leakage", async () => {
    // Generate a real ephemeral RSA-2048 keypair in memory for authentic RS256 JWT verification
    const { privateKey: privateKeyPem, publicKey: publicKeyPem } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const pemFilePath = path.join(tmpDir, "github-app-test.private-key.pem");
    await fsp.writeFile(pemFilePath, privateKeyPem, { encoding: "utf8", mode: 0o600 });

    mock.setGitHubAppPublicKey(publicKeyPem);

    // A) Unit verify signGitHubAppJwt RS256 claims & real cryptographic signature
    const fixedNow = 1_750_000_000;
    const jwt = signGitHubAppJwt(mock.creds.github.appId, privateKeyPem, fixedNow);
    const jwtParts = jwt.split(".");
    expect(jwtParts).toHaveLength(3);
    const decodedHeader = JSON.parse(Buffer.from(jwtParts[0]!, "base64url").toString("utf8")) as {
      alg: string;
      typ: string;
    };
    const decodedPayload = JSON.parse(Buffer.from(jwtParts[1]!, "base64url").toString("utf8")) as {
      iat: number;
      exp: number;
      iss: string;
    };
    expect(decodedHeader).toEqual({ alg: "RS256", typ: "JWT" });
    expect(decodedPayload).toEqual({
      iat: fixedNow - 60,
      exp: fixedNow + 540,
      iss: mock.creds.github.appId,
    });
    const verifier = createVerify("RSA-SHA256");
    verifier.update(`${jwtParts[0]}.${jwtParts[1]}`);
    verifier.end();
    expect(verifier.verify(publicKeyPem, Buffer.from(jwtParts[2]!, "base64url"))).toBe(true);
    expect(normalizeGitHubReaction("👍")).toBe("+1");
    expect(normalizeGitHubReaction("👀")).toBe("eyes");
    expect(normalizeGitHubReaction("🚀")).toBe("rocket");
    expect(normalizeGitHubReaction("❤️")).toBe("heart");

    // Seed an existing issue + historical comment BEFORE transport starts (must NOT replay on startup!)
    const owner = "simon-org";
    const repo = "penguin-repo";
    const oldTime = new Date(Date.now() - 60_000).toISOString();
    mock.seedGitHubIssue(owner, repo, {
      number: 42,
      title: "Fix ETag polling loop",
      body: "Original issue description for #42.",
      labels: ["bug"],
      assignees: ["simon"],
      authorLogin: "simon",
      createdAt: oldTime,
    });
    const historicalCommentId = mock.enqueueGitHubComment(owner, repo, 42, {
      body: "Historical comment before startup — must never replay",
      authorLogin: "simon",
      authorId: 1001,
      authorType: "User",
      createdAt: oldTime,
    });

    // B) Live probe with valid credentials (via privateKeyPath) + invalid credentials with ZERO PEM/token leak!
    const ghProbeOk = await supervisor.probeAccount({
      platform: "github",
      botId: "gh-bot",
      credentials: {
        appId: mock.creds.github.appId,
        installationId: mock.creds.github.installationId,
        privateKeyPath: pemFilePath,
        repos: [`${owner}/${repo}`],
      },
      apiBaseUrl: mock.apiBaseUrl("github"),
      liveProbe: true,
    });
    expect(ghProbeOk.ok).toBe(true);
    expect(ghProbeOk.identityLabel).toBe(
      `${mock.creds.github.appSlug}[bot] (${mock.creds.github.appId})`,
    );
    const probeOkJson = JSON.stringify(ghProbeOk);
    expect(probeOkJson).not.toContain("BEGIN PRIVATE KEY");
    expect(probeOkJson).not.toContain(privateKeyPem.slice(28, 60));
    expect(probeOkJson).not.toContain(mock.creds.github.installationToken);

    // Invalid probe (wrong App ID -> mock rejects JWT with 401 echoing Authorization header)
    const ghProbeBad = await supervisor.probeAccount({
      platform: "github",
      botId: "gh-bot",
      credentials: {
        appId: "999999",
        installationId: mock.creds.github.installationId,
        privateKeyPem,
        repos: [`${owner}/${repo}`],
      },
      apiBaseUrl: mock.apiBaseUrl("github"),
      liveProbe: true,
    });
    expect(ghProbeBad.ok).toBe(false);
    expect(ghProbeBad.stage).toBe("credential.verify");
    const probeBadJson = JSON.stringify(ghProbeBad);
    expect(probeBadJson).not.toContain("BEGIN PRIVATE KEY");
    expect(probeBadJson).not.toContain(privateKeyPem.slice(28, 60));
    expect(probeBadJson).not.toContain(jwtParts[2]!);

    // C) Start live GitHub polling transport -> verify ETag 304 + baseline seed (no historical replay)
    await supervisor.startTransport("github", "gh-bot", {
      credentials: {
        appId: mock.creds.github.appId,
        installationId: mock.creds.github.installationId,
        privateKeyPath: pemFilePath,
        repos: [`${owner}/${repo}`],
      },
      endpoints: { apiBaseUrl: mock.apiBaseUrl("github"), pollIntervalMs: 30 },
    });
    await waitFor(() => supervisor.getStatus("github", "gh-bot").state === "connected");
    // Wait for at least one ETag 304 Not Modified response during idle polling
    await waitFor(() => mock.githubEtag304Count >= 1);

    // Verify historical comment was NEVER emitted as inbound
    expect(
      inboundEvents.some(
        (e) => e.platform === "github" && e.frame.commentId === String(historicalCommentId),
      ),
    ).toBe(false);

    // D) Enqueue a Bot comment (must be filtered out) AND a human comment mentioning @penguin
    const botEchoCommentId = mock.enqueueGitHubComment(owner, repo, 42, {
      body: "Automated bot noise that must be ignored",
      authorLogin: `${mock.creds.github.appSlug}[bot]`,
      authorId: 99001,
      authorType: "Bot",
    });
    const humanCommentId = mock.enqueueGitHubComment(owner, repo, 42, {
      body: `@${mock.creds.github.appSlug} 请帮我排查一下 #42 的 ETag 问题`,
      authorLogin: "alice",
      authorId: 2002,
      authorType: "User",
    });

    await waitFor(() =>
      inboundEvents.some(
        (e) => e.platform === "github" && e.frame.commentId === String(humanCommentId),
      ),
    );
    expect(
      inboundEvents.some(
        (e) => e.platform === "github" && e.frame.commentId === String(botEchoCommentId),
      ),
    ).toBe(false);

    const ghInbound = inboundEvents.find(
      (e) => e.platform === "github" && e.frame.commentId === String(humanCommentId),
    )!;
    expect(ghInbound.scopeKey).toBe(`github/gh-bot/repo/${owner}/${repo}/issue/42`);
    expect(ghInbound.chatLabel).toBe(`${owner}/${repo}`);
    expect(ghInbound.frame.owner).toBe(owner);
    expect(ghInbound.frame.repo).toBe(repo);
    expect(ghInbound.frame.number).toBe(42);
    expect(ghInbound.frame.isPullRequest).toBe(false);
    expect(ghInbound.frame.issueTitle).toBe("Fix ETag polling loop");
    expect(ghInbound.frame.authorLogin).toBe("alice");
    expect(ghInbound.frame.mentioned).toBe(true);

    // E) Outbound sendMessage posts comment & records returned ID so poller NEVER self-echoes it
    const ghScopeKey = `github/gh-bot/repo/${owner}/${repo}/issue/42`;
    const ghSend = await supervisor.sendMessage("github", "gh-bot", {
      scopeKey: ghScopeKey,
      chatKind: "group",
      chatId: `${owner}/${repo}`,
      threadId: "42",
      text: "已完成排查：ETag 304 增量轮询已正常工作！",
      markdown: true,
      mode: "reply",
    });
    expect(ghSend.ok).toBe(true);
    expect(ghSend.remoteMessageId).toBeTruthy();
    const ghOutboundRecord = mock.outboundSends.find(
      (s) => s.platform === "github" && s.path === `/repos/${owner}/${repo}/issues/42/comments`,
    );
    expect(ghOutboundRecord?.body?.body).toBe("已完成排查：ETag 304 增量轮询已正常工作！");

    // Let several poll ticks run after outbound send and verify ZERO self-echo
    const before304 = mock.githubEtag304Count;
    await waitFor(() => mock.githubEtag304Count > before304);
    expect(
      inboundEvents.some(
        (e) => e.platform === "github" && e.frame.commentId === ghSend.remoteMessageId,
      ),
    ).toBe(false);

    // F) Remote history fetch returns source="remote" chronologically with OP + inbound/outbound directions
    const ghHistory = await supervisor.fetchRemoteHistory("github", "gh-bot", {
      scopeKey: ghScopeKey,
      chatId: `${owner}/${repo}`,
      chatKind: "group",
      threadId: "42",
      limit: 20,
    });
    expect(ghHistory.ok).toBe(true);
    expect(ghHistory.supported).toBe(true);
    expect(ghHistory.source).toBe("remote");
    expect(ghHistory.messages.length).toBeGreaterThanOrEqual(4);
    expect(ghHistory.messages[0]?.eventId).toBe("issue_42");
    expect(ghHistory.messages[0]?.body).toContain("Original issue description for #42.");
    expect(
      ghHistory.messages.some(
        (m) => m.eventId === String(humanCommentId) && m.direction === "inbound",
      ),
    ).toBe(true);
    expect(
      ghHistory.messages.some(
        (m) => m.eventId === ghSend.remoteMessageId && m.direction === "outbound",
      ),
    ).toBe(true);

    // G) Platform-specific callAction: github.issue.info, github.label.add, reaction.add (👍 -> +1)
    const issueInfo = await supervisor.callAction("github", "gh-bot", {
      scopeKey: ghScopeKey,
      chatId: `${owner}/${repo}`,
      chatKind: "group",
      threadId: "42",
      action: "github.issue.info",
    });
    expect(issueInfo.ok).toBe(true);
    expect(issueInfo.result?.title).toBe("Fix ETag polling loop");
    expect(issueInfo.result?.state).toBe("open");
    expect(issueInfo.result?.isPullRequest).toBe(false);
    expect(issueInfo.result?.labels).toEqual(["bug"]);
    expect(issueInfo.result?.assignees).toEqual(["simon"]);
    expect(issueInfo.result?.author).toBe("simon");

    const labelAdd = await supervisor.callAction("github", "gh-bot", {
      scopeKey: ghScopeKey,
      chatId: `${owner}/${repo}`,
      chatKind: "group",
      threadId: "42",
      action: "github.label.add",
      args: { labels: ["world-triaged", "round-13"] },
    });
    expect(labelAdd.ok).toBe(true);
    expect(labelAdd.result?.labels).toEqual(expect.arrayContaining(["bug", "world-triaged", "round-13"]));

    const reactComment = await supervisor.callAction("github", "gh-bot", {
      scopeKey: ghScopeKey,
      chatId: `${owner}/${repo}`,
      chatKind: "group",
      threadId: "42",
      action: "reaction.add",
      eventId: String(humanCommentId),
      args: { emoji: "👍" },
    });
    expect(reactComment.ok).toBe(true);
    expect(reactComment.result?.content).toBe("+1");
    expect(
      mock.actions.some(
        (a) =>
          a.platform === "github" &&
          a.action === "reaction.add" &&
          a.path === `/repos/${owner}/${repo}/issues/comments/${humanCommentId}/reactions` &&
          a.body?.content === "+1",
      ),
    ).toBe(true);

    // H) Credential vault persists GitHub fields across supervisor restart & NEVER leaks PEM/tokens
    const ghVaultPath = path.join(tmpDir, "gh-vault.json");
    const ghSup1 = new WorldTransportSupervisor({ credentialStorePath: ghVaultPath });
    ghSup1.setCredentials("github", "gh-vault-bot", {
      appId: mock.creds.github.appId,
      installationId: mock.creds.github.installationId,
      privateKeyPem,
      repos: [`${owner}/${repo}`],
    });
    await ghSup1.stopAll();

    const ghSup2 = new WorldTransportSupervisor({ credentialStorePath: ghVaultPath });
    try {
      expect(ghSup2.hasCredentials("github", "gh-vault-bot")).toBe(true);
      const vaultedProbe = await ghSup2.probeAccount({
        platform: "github",
        botId: "gh-vault-bot",
        apiBaseUrl: mock.apiBaseUrl("github"),
        liveProbe: true,
      });
      expect(vaultedProbe.ok).toBe(true);
      expect(vaultedProbe.identityLabel).toBe(
        `${mock.creds.github.appSlug}[bot] (${mock.creds.github.appId})`,
      );
      const serialized = JSON.stringify({
        statuses: ghSup2.listStatuses(),
        vaultedProbe,
      });
      expect(serialized).not.toContain("BEGIN PRIVATE KEY");
      expect(serialized).not.toContain(privateKeyPem.slice(28, 60));
      expect(serialized).not.toContain(mock.creds.github.installationToken);
    } finally {
      await ghSup2.stopAll();
    }

    // I) Capabilities, setup guide, compatibility, and diagnostics for GitHub
    expect(WORLD_PLATFORMS).toContain("github");
    expect(PLATFORM_SETUP_GUIDES.github.displayName).toBe("GitHub 机器人");
    expect(PLATFORM_SETUP_GUIDES.github.capabilityCatalog?.length).toBeGreaterThanOrEqual(6);
    expect(PLATFORM_SETUP_GUIDES.github.promptExamples?.length).toBeGreaterThanOrEqual(4);
    expect(BUILTIN_PLATFORM_MANIFESTS.github?.supportedResources).toEqual([
      { kind: "repo", maxDepth: 2, segmentKinds: ["issue", "pr", "discussion"] },
    ]);
    expect(BUILTIN_PLATFORM_MANIFESTS.github?.platformSpecificActions).toEqual(
      expect.arrayContaining(["github.issue.info", "github.label.add", "reaction.add"]),
    );

    const compat = checkBindingCompatibility({
      platform: "github",
      scopeKey: ghScopeKey,
      chatKind: "group",
      on: "mention",
      back: "reply",
    });
    expect(compat.status).toBe("compatible");

    const matrix = buildScopeCapabilityMatrix({
      platform: "github",
      chatKind: "group",
      capabilities: {
        mentionOnly: true,
        observeAll: false,
        proactiveSend: true,
        localHistoryEnabled: false,
        localHistoryCount: 0,
      },
    });
    expect(matrix.map((m) => m.key)).toEqual(
      expect.arrayContaining(["github.issue.info", "github.label.add", "reaction.add"]),
    );

    const diagMissing = diagnoseBotSetupFallback({
      platform: "github",
      botId: "gh-bot",
      credentials: { appId: mock.creds.github.appId },
    });
    expect(diagMissing.ok).toBe(false);
    expect(diagMissing.stage).toBe("credential.verify");

    const diagOk = diagnoseBotSetupFallback({
      platform: "github",
      botId: "gh-bot",
      credentials: {
        appId: mock.creds.github.appId,
        installationId: mock.creds.github.installationId,
        privateKeyPem,
      },
    });
    expect(diagOk.ok).toBe(true);
    expect(JSON.stringify(diagOk)).not.toContain("BEGIN PRIVATE KEY");
    expect(JSON.stringify(diagOk)).not.toContain(privateKeyPem.slice(28, 60));
  });

  it("14. Round 14: Telegram reply-quote & media_group_id album aggregation + Discord reply-quote, channel.info permissions, commands.sync & APPLICATION_COMMAND <3s ACK", async () => {
    // A) Telegram reply-quote pass-through + media_group_id album aggregation
    const tgEvents: WorldTransportInboundPayload[] = [];
    const tgTransport = new TelegramWorldTransport({
      botId: "tg-r14",
      credentials: { botToken: mock.creds.telegram.botToken },
      endpoints: {
        apiBaseUrl: mock.apiBaseUrl("telegram"),
        pollIntervalMs: 30,
        // Configurable album debounce override for deterministic fast tests
        ...({ mediaGroupDebounceMs: 80 } as Record<string, unknown>),
      },
      callbacks: {
        onInbound: (payload) => {
          tgEvents.push(payload);
        },
      },
    });

    await tgTransport.start();
    try {
      // 1. Reply-quote message with >400 chars gets capped and attached to both payload & frame
      const longOrig = "原始需求说明：".repeat(80);
      mock.enqueueTelegramUpdate({
        message_id: 5001,
        chat: { id: -100555, type: "supergroup", title: "测试群" },
        from: { id: 42001, is_bot: false, first_name: "Alice" },
        text: "我同意这个方案",
        reply_to_message: {
          message_id: 4999,
          from: { id: 42002, is_bot: false, first_name: "Bob" },
          text: longOrig,
        },
      });
      await waitFor(() => tgEvents.length >= 1);
      expect(tgEvents[0]?.quotedMessage?.id).toBe("4999");
      expect(tgEvents[0]?.quotedMessage?.senderName).toBe("Bob");
      expect(tgEvents[0]?.quotedMessage?.text.length).toBeLessThanOrEqual(401);
      expect(tgEvents[0]?.frame.quotedMessage).toEqual(tgEvents[0]?.quotedMessage);

      // 2. Non-text reply falls back to "[附件]"
      mock.enqueueTelegramUpdate({
        message_id: 5002,
        chat: { id: -100555, type: "supergroup", title: "测试群" },
        from: { id: 42001, is_bot: false, first_name: "Alice" },
        text: "看这张图",
        reply_to_message: {
          message_id: 4998,
          from: { id: 42002, is_bot: false, username: "bob_dev" },
          photo: [{ file_id: "img_orig_1", width: 800, height: 600 }],
        },
      });
      await waitFor(() => tgEvents.length >= 2);
      expect(tgEvents[1]?.quotedMessage).toEqual({
        id: "4998",
        senderName: "bob_dev",
        text: "[附件]",
      });

      // 3. Multi-photo album sharing media_group_id aggregates into ONE inbound payload with all 3 attachments
      const photoBytes1 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01]);
      const photoBytes2 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x02]);
      const photoBytes3 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x03]);
      mock.registerMedia("tg_album_1", photoBytes1, "image/jpeg");
      mock.registerMedia("tg_album_2", photoBytes2, "image/jpeg");
      mock.registerMedia("tg_album_3", photoBytes3, "image/jpeg");

      const beforeAlbumCount = tgEvents.length;
      mock.enqueueTelegramUpdate({
        message_id: 6001,
        media_group_id: "album_xyz_99",
        chat: { id: -100555, type: "supergroup", title: "测试群" },
        from: { id: 42001, is_bot: false, first_name: "Alice" },
        caption: "这三张截图请一起帮我分析",
        photo: [{ file_id: "tg_album_1", file_size: 1200, width: 640, height: 480 }],
      });
      mock.enqueueTelegramUpdate({
        message_id: 6002,
        media_group_id: "album_xyz_99",
        chat: { id: -100555, type: "supergroup", title: "测试群" },
        from: { id: 42001, is_bot: false, first_name: "Alice" },
        photo: [{ file_id: "tg_album_2", file_size: 1300, width: 640, height: 480 }],
      });
      mock.enqueueTelegramUpdate({
        message_id: 6003,
        media_group_id: "album_xyz_99",
        chat: { id: -100555, type: "supergroup", title: "测试群" },
        from: { id: 42001, is_bot: false, first_name: "Alice" },
        photo: [{ file_id: "tg_album_3", file_size: 1400, width: 640, height: 480 }],
      });

      await waitFor(() => tgEvents.length >= beforeAlbumCount + 1);
      // Wait briefly to confirm no duplicate extra frames fire
      await new Promise((r) => setTimeout(r, 120));
      expect(tgEvents.length).toBe(beforeAlbumCount + 1);
      const albumPayload = tgEvents[beforeAlbumCount]!;
      expect(albumPayload.attachments?.length).toBe(3);
      expect((albumPayload.frame.message as Record<string, unknown>).caption).toBe(
        "这三张截图请一起帮我分析",
      );
    } finally {
      await tgTransport.stop();
    }

    // B) Discord reply-quote pass-through + APPLICATION_COMMAND <3s ACK via MockPlatformGateways
    const dcEvents: WorldTransportInboundPayload[] = [];
    const dcLive = new DiscordWorldTransport({
      botId: "990011223344556677",
      credentials: { botToken: mock.creds.discord.botToken },
      endpoints: {
        apiBaseUrl: mock.apiBaseUrl("discord"),
        gatewayUrl: mock.gatewayUrl("discord"),
        heartbeatMs: 5_000,
      },
      callbacks: {
        onInbound: (payload) => {
          dcEvents.push(payload);
        },
      },
    });
    await dcLive.start();
    try {
      await waitFor(() => dcLive.getStatus().state === "connected");
      mock.pushDiscordEvent("MESSAGE_CREATE", {
        id: "dc_msg_reply_1",
        guild_id: "700001",
        channel_id: "800001",
        author: { id: "u_dc_1", username: "carol", bot: false },
        content: "按这个配置来",
        mentions: [],
        referenced_message: {
          id: "dc_msg_orig_1",
          author: { id: "u_dc_2", global_name: "Dave", username: "dave" },
          content: "上次我们讨论的缓存策略",
        },
      });
      await waitFor(() => dcEvents.some((e) => (e.frame.d as Record<string, unknown>)?.id === "dc_msg_reply_1"));
      const replyEv = dcEvents.find((e) => (e.frame.d as Record<string, unknown>)?.id === "dc_msg_reply_1")!;
      expect(replyEv.quotedMessage).toEqual({
        id: "dc_msg_orig_1",
        senderName: "Dave",
        text: "上次我们讨论的缓存策略",
      });
      expect(replyEv.frame.quotedMessage).toEqual(replyEv.quotedMessage);

      // Push APPLICATION_COMMAND (`type: 2`) -> must ACK <3s with type:5 AND emit commandName/options
      const ackCountBefore = mock.discordInteractionAcks.length;
      mock.pushDiscordEvent("INTERACTION_CREATE", {
        id: "int_slash_101",
        type: 2,
        application_id: "990011223344556677",
        token: "tok_slash_101",
        guild_id: "700001",
        channel_id: "800001",
        member: { user: { id: "u_dc_owner", username: "owner" } },
        data: {
          name: "share",
          options: [{ name: "target", type: 3, value: "研发群" }],
        },
      });
      await waitFor(() => mock.discordInteractionAcks.length > ackCountBefore);
      const ack = mock.discordInteractionAcks[mock.discordInteractionAcks.length - 1]!;
      expect(ack.interactionId).toBe("int_slash_101");
      expect(ack.body.type).toBe(5);
      await waitFor(() => dcEvents.some((e) => e.interactionId === "int_slash_101"));
      const slashEv = dcEvents.find((e) => e.interactionId === "int_slash_101")!;
      expect(slashEv.frame.commandName).toBe("share");
      expect(slashEv.frame.options).toEqual({ target: "研发群" });
      expect(slashEv.frame.interactionToken).toBe("tok_slash_101");
      expect(slashEv.frame.applicationId).toBe("990011223344556677");
      expect(slashEv.frame.senderId).toBe("u_dc_owner");
      expect(slashEv.frame.guildId).toBe("700001");
    } finally {
      await dcLive.stop();
    }

    // C) Discord channel.info permissions computation + discord.commands.sync + interaction followup against real local HTTP server
    const recordedRest: Array<{ method: string; path: string; body: unknown }> = [];
    const customServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const raw = Buffer.concat(chunks).toString("utf8");
      let parsed: unknown = null;
      try {
        parsed = raw ? JSON.parse(raw) : null;
      } catch {
        parsed = raw;
      }
      const reqPath = (req.url ?? "/").split("?")[0]!;
      recordedRest.push({ method: req.method ?? "GET", path: reqPath, body: parsed });

      if (req.method === "GET" && reqPath === "/users/@me") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "990011223344556677", username: "PenguinBot" }));
        return;
      }
      if (req.method === "GET" && reqPath === "/channels/800099") {
        // Deny SEND_MESSAGES (1<<11 = 2048) and CREATE_PUBLIC_THREADS (1<<35 = 34359738368) for bot member overwrite
        const denyBits = String((1n << 11n) | (1n << 35n));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "800099",
            name: "readonly-announcements",
            type: 0,
            guild_id: "700099",
            permission_overwrites: [
              { id: "990011223344556677", type: 1, allow: "0", deny: denyBits },
            ],
          }),
        );
        return;
      }
      if (req.method === "PUT" && reqPath === "/applications/990011223344556677/guilds/700099/commands") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(parsed));
        return;
      }
      if (req.method === "PUT" && reqPath === "/applications/990011223344556677/commands") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(parsed));
        return;
      }
      if (req.method === "PATCH" && reqPath === "/webhooks/990011223344556677/tok_followup/messages/@original") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "msg_followup_1", content: (parsed as Record<string, unknown>)?.content }));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "Not found" }));
    });
    await new Promise<void>((resolve) => customServer.listen(0, "127.0.0.1", () => resolve()));
    const port = (customServer.address() as AddressInfo).port;
    const customBase = `http://127.0.0.1:${port}`;
    try {
      const dcRest = new DiscordWorldTransport({
        botId: "990011223344556677",
        credentials: { botToken: mock.creds.discord.botToken },
        endpoints: { apiBaseUrl: customBase },
        callbacks: { onInbound: () => {} },
      });

      // 1. channel.info computes permissions accurately from permission_overwrites even when guild cache is partial
      const chInfo = await dcRest.callAction({
        scopeKey: "discord/990011223344556677/group/800099",
        chatId: "800099",
        chatKind: "group",
        action: "discord.channel.info",
      });
      expect(chInfo.ok).toBe(true);
      const perms = chInfo.result?.permissions as Record<string, unknown>;
      expect(perms.sendMessages).toBe(false);
      expect(perms.createPublicThreads).toBe(false);
      expect(perms.addReactions).toBe(true);
      expect(perms.readMessageHistory).toBe(true);
      expect(perms.embedLinks).toBe(true);
      expect(perms.attachFiles).toBe(true);
      expect(perms.source).toBe("channel_overwrites_partial");

      // 2. discord.commands.sync registers /new, /status, /share to the resolved guild endpoint
      const syncGuild = await dcRest.callAction({
        scopeKey: "discord/990011223344556677/group/800099",
        chatId: "800099",
        chatKind: "group",
        action: "discord.commands.sync",
      });
      expect(syncGuild.ok).toBe(true);
      expect(syncGuild.result?.scope).toBe("guild");
      expect(syncGuild.result?.guildId).toBe("700099");
      expect(syncGuild.result?.commands).toEqual(["new", "status", "share"]);
      expect(syncGuild.result?.count).toBe(3);

      // 3. discord.commands.sync with global:true hits global endpoint
      const syncGlobal = await dcRest.callAction({
        scopeKey: "discord/990011223344556677/group/800099",
        chatId: "800099",
        chatKind: "group",
        action: "discord.commands.sync",
        args: { global: true },
      });
      expect(syncGlobal.ok).toBe(true);
      expect(syncGlobal.result?.scope).toBe("global");

      // 4. discord.interaction.followup edits @original response cleanly
      const followup = await dcRest.callAction({
        scopeKey: "discord/990011223344556677/group/800099",
        chatId: "800099",
        chatKind: "group",
        action: "discord.interaction.followup",
        args: {
          applicationId: "990011223344556677",
          interactionToken: "tok_followup",
          content: "频道状态正常",
        },
      });
      expect(followup.ok).toBe(true);
      expect(
        recordedRest.some(
          (r) =>
            r.method === "PATCH" &&
            r.path === "/webhooks/990011223344556677/tok_followup/messages/@original",
        ),
      ).toBe(true);
    } finally {
      await new Promise<void>((resolve) => customServer.close(() => resolve()));
    }
  });

  it("15. Feishu pbbp2.Frame binary protobuf codec round-trip, unknown field skipping, ACK builder & chunk reassembly", () => {
    const bigSeq = 9_007_199_254_740_995n;
    const bigLog = 18_446_744_073_709_551_001n;
    const payloadBytes = Buffer.from(JSON.stringify({ hello: "飞书二进制协议" }), "utf8");

    const encoded = encodeFeishuFrame({
      seqId: bigSeq,
      logId: bigLog,
      service: 42001,
      method: FEISHU_FRAME_METHOD_DATA,
      headers: [
        { key: "type", value: "event" },
        { key: "message_id", value: "msg_proto_01" },
        { key: "sum", value: "1" },
        { key: "seq", value: "0" },
      ],
      payloadEncoding: "utf8",
      payloadType: "application/json",
      payload: payloadBytes,
      logIdNew: "20261221_log_new_1",
    });

    // Append unknown wire fields:
    // field 10 varint=1, field 11 fixed64, field 12 length-delimited, field 13 fixed32,
    // plus a 2-byte varint tag (field 16, wireType 0 -> 0x80, 0x01, val=42)
    const unknownFields = Buffer.concat([
      Buffer.from([(10 << 3) | 0, 1]),
      Buffer.from([(11 << 3) | 1, 1, 2, 3, 4, 5, 6, 7, 8]),
      Buffer.from([(12 << 3) | 2, 3, 0x61, 0x62, 0x63]),
      Buffer.from([(13 << 3) | 5, 9, 10, 11, 12]),
      Buffer.from([0x80, 0x01, 42]),
    ]);
    const decoded = decodeFeishuFrame(Buffer.concat([Buffer.from(encoded), unknownFields]));

    expect(decoded.seqId).toBe(bigSeq);
    expect(decoded.logId).toBe(bigLog);
    expect(decoded.service).toBe(42001);
    expect(decoded.method).toBe(FEISHU_FRAME_METHOD_DATA);
    expect(getFrameHeader(decoded.headers, "type")).toBe("event");
    expect(getFrameHeader(decoded.headers, "MESSAGE_ID")).toBe("msg_proto_01");
    expect(decoded.payloadEncoding).toBe("utf8");
    expect(decoded.payloadType).toBe("application/json");
    expect(Buffer.from(decoded.payload ?? []).toString("utf8")).toBe(payloadBytes.toString("utf8"));
    expect(decoded.logIdNew).toBe("20261221_log_new_1");

    // Ping & Data ACK builders preserve proto2 required fields even when 0
    const pingDecoded = decodeFeishuFrame(buildFeishuPingFrame(42001, 7n));
    expect(pingDecoded.method).toBe(FEISHU_FRAME_METHOD_CONTROL);
    expect(pingDecoded.service).toBe(42001);
    expect(pingDecoded.seqId).toBe(7n);
    expect(getFrameHeader(pingDecoded.headers, "type")).toBe("ping");

    const ackDecoded = decodeFeishuFrame(buildFeishuDataAckFrame(decoded, { code: 200 }, 18));
    expect(ackDecoded.method).toBe(FEISHU_FRAME_METHOD_DATA);
    expect(ackDecoded.seqId).toBe(bigSeq);
    expect(ackDecoded.logId).toBe(bigLog);
    expect(getFrameHeader(ackDecoded.headers, "biz_rt")).toBe("18");
    expect(JSON.parse(Buffer.from(ackDecoded.payload ?? []).toString("utf8"))).toEqual({ code: 200 });

    // Out-of-order 3-chunk reassembly + 10s TTL expiry
    const assembler = new FeishuChunkAssembler(10_000);
    const makeChunk = (messageId: string, seq: number, sum: number, text: string): FeishuProtoFrame => ({
      seqId: BigInt(seq + 1),
      logId: 1n,
      service: 42001,
      method: FEISHU_FRAME_METHOD_DATA,
      headers: [
        { key: "type", value: "event" },
        { key: "message_id", value: messageId },
        { key: "sum", value: String(sum) },
        { key: "seq", value: String(seq) },
      ],
      payload: Buffer.from(text, "utf8"),
    });
    expect(assembler.push(makeChunk("m_multi", 2, 3, "CCC"), 1_000)).toBeNull();
    expect(assembler.push(makeChunk("m_multi", 0, 3, "AAA"), 1_100)).toBeNull();
    const joined = assembler.push(makeChunk("m_multi", 1, 3, "BBB"), 1_200);
    expect(joined).not.toBeNull();
    expect(Buffer.from(joined!).toString("utf8")).toBe("AAABBBCCC");

    // Stale chunk evicted after TTL (>10s)
    expect(assembler.push(makeChunk("m_stale", 0, 2, "OLD"), 1_000)).toBeNull();
    expect(assembler.push(makeChunk("m_stale", 1, 2, "NEW"), 12_000)).toBeNull();

    // Emoji mapping helper
    expect(mapFeishuEmojiType("👀")).toBe("OnIt");
    expect(mapFeishuEmojiType("✅")).toBe("DONE");
    expect(mapFeishuEmojiType("👍")).toBe("THUMBSUP");
    expect(mapFeishuEmojiType("EYES")).toBe("EYES");
    expect(mapFeishuEmojiType("OK")).toBe("OK");
  });

  it("16. Feishu official binary WS (Ping/Pong, chunked event, <3s ACK, group name cache, topic scope, card.action.trigger, history cursor, native approval & question cards)", async () => {
    const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
    const encodeServerBinaryWs = (payload: Uint8Array): Buffer => {
      const buf = Buffer.from(payload);
      if (buf.length < 126) {
        return Buffer.concat([Buffer.from([0x82, buf.length]), buf]);
      }
      const hdr = Buffer.alloc(4);
      hdr[0] = 0x82;
      hdr[1] = 126;
      hdr.writeUInt16BE(buf.length, 2);
      return Buffer.concat([hdr, buf]);
    };

    const receivedProtoFrames: FeishuProtoFrame[] = [];
    const restCalls: Array<{ method: string; path: string; body: Record<string, unknown> | null }> = [];
    let chatInfoFetches = 0;
    let activeSocket: Socket | null = null;
    let wsPort = 0;

    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const raw = Buffer.concat(chunks).toString("utf8");
      let body: Record<string, unknown> | null = null;
      try {
        body = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
      } catch {
        body = null;
      }
      const parsedUrl = new URL(req.url ?? "/", `http://127.0.0.1:${wsPort}`);
      const reqPath = parsedUrl.pathname;
      restCalls.push({ method: req.method ?? "GET", path: reqPath, body });

      const replyJson = (status: number, data: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(data));
      };

      if (req.method === "POST" && reqPath === "/open-apis/auth/v3/tenant_access_token/internal") {
        replyJson(200, { code: 0, msg: "ok", tenant_access_token: "t-bin-token", expire: 7200 });
        return;
      }
      if (req.method === "GET" && reqPath === "/open-apis/bot/v3/info") {
        replyJson(200, { code: 0, msg: "ok", bot: { app_name: "Penguin 飞书测试", open_id: "ou_bot_real_01" } });
        return;
      }
      if (req.method === "POST" && reqPath === "/callback/ws/endpoint") {
        replyJson(200, {
          code: 0,
          data: {
            URL: `ws://127.0.0.1:${wsPort}/ws/v2?service_id=42001`,
            ClientConfig: { PingInterval: 0.1 },
          },
        });
        return;
      }
      if (req.method === "GET" && reqPath === "/open-apis/im/v1/chats/oc_real_group_cn") {
        chatInfoFetches += 1;
        replyJson(200, { code: 0, msg: "ok", data: { name: "Penguin World 飞书普通测试群" } });
        return;
      }
      if (req.method === "GET" && reqPath === "/open-apis/im/v1/messages") {
        replyJson(200, {
          code: 0,
          msg: "ok",
          data: {
            items: [
              {
                message_id: "om_hist_3",
                msg_type: "interactive",
                create_time: "1700000003000",
                sender: { id: "ou_bot_real_01", sender_type: "app" },
                body: { content: JSON.stringify(buildFeishuInteractiveCard("卡片进度更新", [])) },
              },
              {
                message_id: "om_hist_2",
                msg_type: "post",
                create_time: "1700000002000",
                sender: { id: "ou_u2", sender_type: "user" },
                body: {
                  content: JSON.stringify({
                    title: "富文本标题",
                    content: [[{ tag: "text", text: "正文内容" }]],
                  }),
                },
              },
              {
                message_id: "om_hist_1",
                msg_type: "text",
                create_time: "1700000001000",
                sender: { id: "ou_u1", sender_type: "user" },
                body: { content: JSON.stringify({ text: "最早一条消息" }) },
              },
            ],
          },
        });
        return;
      }
      if (req.method === "POST" && (reqPath === "/open-apis/im/v1/messages" || /^\/open-apis\/im\/v1\/messages\/[^/]+\/reply$/.test(reqPath))) {
        replyJson(200, { code: 0, data: { message_id: `om_card_${restCalls.length}` } });
        return;
      }
      if (req.method === "PATCH" && /^\/open-apis\/im\/v1\/messages\/[^/]+$/.test(reqPath)) {
        replyJson(200, { code: 0, data: { updated: true } });
        return;
      }
      if (req.method === "POST" && /^\/open-apis\/im\/v1\/messages\/[^/]+\/reactions$/.test(reqPath)) {
        replyJson(200, { code: 0, data: { reaction_id: `rx_${restCalls.length}` } });
        return;
      }
      replyJson(404, { code: 404, msg: "not_found" });
    });

    server.on("upgrade", (req, rawSock) => {
      const sock = rawSock as Socket;
      const key = String(req.headers["sec-websocket-key"] ?? "");
      const accept = createHash("sha1").update(key + WS_GUID).digest("base64");
      sock.write(
        [
          "HTTP/1.1 101 Switching Protocols",
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Accept: ${accept}`,
          "",
          "",
        ].join("\r\n"),
      );
      activeSocket = sock;
      let buf = Buffer.alloc(0);
      sock.on("data", (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 2) {
          const opcode = buf[0]! & 0x0f;
          const masked = (buf[1]! & 0x80) !== 0;
          let len = buf[1]! & 0x7f;
          let off = 2;
          if (len === 126) {
            if (buf.length < 4) return;
            len = buf.readUInt16BE(2);
            off = 4;
          }
          const maskLen = masked ? 4 : 0;
          if (buf.length < off + maskLen + len) return;
          const mask = masked ? buf.subarray(off, off + 4) : null;
          const rawPayload = buf.subarray(off + maskLen, off + maskLen + len);
          buf = buf.subarray(off + maskLen + len);
          const payload = Buffer.alloc(len);
          for (let i = 0; i < len; i++) {
            payload[i] = mask ? rawPayload[i]! ^ mask[i % 4]! : rawPayload[i]!;
          }
          if (opcode === 0x02) {
            const frame = decodeFeishuFrame(payload);
            receivedProtoFrames.push(frame);
            if (
              frame.method === FEISHU_FRAME_METHOD_CONTROL &&
              getFrameHeader(frame.headers, "type") === "ping"
            ) {
              const pong = encodeFeishuFrame({
                seqId: frame.seqId,
                logId: frame.logId,
                service: frame.service,
                method: FEISHU_FRAME_METHOD_CONTROL,
                headers: [{ key: "type", value: "pong" }],
                payload: Buffer.from(JSON.stringify({ PingInterval: 0.25 }), "utf8"),
              });
              sock.write(encodeServerBinaryWs(pong));
            }
          }
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    wsPort = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${wsPort}`;

    const binInbound: WorldTransportInboundPayload[] = [];
    const fsTransport = new FeishuWorldTransport({
      botId: "cli_bin_bot",
      credentials: { appId: "cli_bin_bot", appSecret: "fs_bin_secret_999" },
      endpoints: { apiBaseUrl: baseUrl, reconnectBaseMs: 50 },
      callbacks: {
        onInbound: (payload) => {
          binInbound.push(payload);
        },
      },
    });

    await fsTransport.start();
    try {
      await waitFor(() => fsTransport.getStatus().state === "connected" && activeSocket !== null);

      // 1. Verify binary Ping sent with service_id=42001 & Pong accepted
      await waitFor(() =>
        receivedProtoFrames.some(
          (f) =>
            f.method === FEISHU_FRAME_METHOD_CONTROL &&
            f.service === 42001 &&
            getFrameHeader(f.headers, "type") === "ping",
        ),
      );

      // 2. Push 2-chunk binary im.message.receive_v1 event (topic group) -> verify immediate <3s ACK + real group name + 3-layer topic scope
      const topicEventBytes = Buffer.from(
        JSON.stringify({
          schema: "2.0",
          header: {
            event_id: "ev_bin_topic_1",
            event_type: "im.message.receive_v1",
            app_id: "cli_bin_bot",
            tenant_key: "t_real",
          },
          event: {
            sender: { sender_type: "user", sender_id: { open_id: "ou_owner_cn" } },
            message: {
              message_id: "om_topic_1",
              chat_id: "oc_real_group_cn",
              chat_type: "group",
              thread_id: "omt_topic_77",
              message_type: "text",
              content: JSON.stringify({ text: "@_user_1 请总结一下" }),
              mentions: [{ key: "@_user_1", name: "Penguin 飞书测试", id: { open_id: "ou_bot_real_01" } }],
            },
          },
        }),
        "utf8",
      );
      const splitAt = Math.floor(topicEventBytes.length / 2);
      const sentAt = Date.now();
      activeSocket!.write(
        encodeServerBinaryWs(
          encodeFeishuFrame({
            seqId: 101n,
            logId: 202n,
            service: 42001,
            method: FEISHU_FRAME_METHOD_DATA,
            headers: [
              { key: "type", value: "event" },
              { key: "message_id", value: "msg_chunk_topic_1" },
              { key: "sum", value: "2" },
              { key: "seq", value: "0" },
            ],
            payload: topicEventBytes.subarray(0, splitAt),
          }),
        ),
      );
      activeSocket!.write(
        encodeServerBinaryWs(
          encodeFeishuFrame({
            seqId: 102n,
            logId: 202n,
            service: 42001,
            method: FEISHU_FRAME_METHOD_DATA,
            headers: [
              { key: "type", value: "event" },
              { key: "message_id", value: "msg_chunk_topic_1" },
              { key: "sum", value: "2" },
              { key: "seq", value: "1" },
            ],
            payload: topicEventBytes.subarray(splitAt),
          }),
        ),
      );

      await waitFor(() =>
        receivedProtoFrames.some(
          (f) => f.method === FEISHU_FRAME_METHOD_DATA && f.seqId === 102n && f.logId === 202n,
        ),
      );
      expect(Date.now() - sentAt).toBeLessThan(3_000);
      const topicAck = receivedProtoFrames.find(
        (f) => f.method === FEISHU_FRAME_METHOD_DATA && f.seqId === 102n,
      )!;
      expect(JSON.parse(Buffer.from(topicAck.payload ?? []).toString("utf8"))).toEqual({ code: 200 });
      expect(getFrameHeader(topicAck.headers, "biz_rt")).toBeDefined();

      await waitFor(() => binInbound.length >= 1);
      const topicInbound = binInbound[0]!;
      expect(topicInbound.scopeKey).toBe("feishu/cli_bin_bot/group/oc_real_group_cn/topic/omt_topic_77");
      expect(topicInbound.chatLabel).toBe("Penguin World 飞书普通测试群");

      const normTopic = normalizeFeishuFrame(
        {
          platform: "feishu",
          botId: "cli_bin_bot",
          chatLabel: topicInbound.chatLabel,
          frame: topicInbound.frame,
        },
        Date.now(),
        { selfOpenId: "ou_bot_real_01" },
      )!;
      expect(normTopic.chatLabel).toBe("Penguin World 飞书普通测试群");
      expect(normTopic.threadId).toBe("omt_topic_77");
      expect(normTopic.mentioned).toBe(true);
      expect(normTopic.text).toBe("请总结一下");

      // 3. Second standard group message (no thread_id/root_id) uses CACHED group name (chatInfoFetches stays 1!)
      const stdGroupBytes = Buffer.from(
        JSON.stringify({
          header: { event_id: "ev_bin_std_2", event_type: "im.message.receive_v1", app_id: "cli_bin_bot" },
          event: {
            sender: { sender_type: "user", sender_id: { open_id: "ou_owner_cn" } },
            message: {
              message_id: "om_std_2",
              chat_id: "oc_real_group_cn",
              chat_type: "group",
              message_type: "text",
              content: JSON.stringify({ text: "普通群消息" }),
            },
          },
        }),
        "utf8",
      );
      activeSocket!.write(
        encodeServerBinaryWs(
          encodeFeishuFrame({
            seqId: 103n,
            logId: 203n,
            service: 42001,
            method: FEISHU_FRAME_METHOD_DATA,
            headers: [
              { key: "type", value: "event" },
              { key: "message_id", value: "msg_std_2" },
              { key: "sum", value: "1" },
              { key: "seq", value: "0" },
            ],
            payload: stdGroupBytes,
          }),
        ),
      );
      await waitFor(() => binInbound.length >= 2);
      expect(binInbound[1]!.scopeKey).toBe("feishu/cli_bin_bot/group/oc_real_group_cn");
      expect(binInbound[1]!.chatLabel).toBe("Penguin World 飞书普通测试群");
      expect(chatInfoFetches).toBe(1);

      // 4. Push binary card.action.trigger for approval + question -> verify <3s ACK & parser recognition
      const apprCardBytes = Buffer.from(
        JSON.stringify({
          schema: "2.0",
          header: { event_id: "ev_card_appr_1", event_type: "card.action.trigger", app_id: "cli_bin_bot" },
          event: {
            operator: { open_id: "ou_owner_cn" },
            token: "c-tok-appr-1",
            context: { open_chat_id: "oc_real_group_cn", open_message_id: "om_appr_card_1" },
            action: {
              tag: "button",
              value: {
                callbackData: "world_appr:approve:appr_fs_99:v2",
                scopeKey: "feishu/cli_bin_bot/group/oc_real_group_cn",
              },
            },
          },
        }),
        "utf8",
      );
      activeSocket!.write(
        encodeServerBinaryWs(
          encodeFeishuFrame({
            seqId: 104n,
            logId: 204n,
            service: 42001,
            method: FEISHU_FRAME_METHOD_DATA,
            headers: [
              { key: "type", value: "card" },
              { key: "message_id", value: "msg_card_appr_1" },
            ],
            payload: apprCardBytes,
          }),
        ),
      );
      const qCardBytes = Buffer.from(
        JSON.stringify({
          schema: "2.0",
          header: { event_id: "ev_card_q_1", event_type: "card.action.trigger", app_id: "cli_bin_bot" },
          event: {
            operator: { open_id: "ou_owner_cn" },
            token: "c-tok-q-1",
            context: { open_chat_id: "oc_real_group_cn", open_message_id: "om_q_card_1" },
            action: {
              tag: "button",
              value: {
                callbackData: "wask:q_fs_42:opt2",
                scopeKey: "feishu/cli_bin_bot/group/oc_real_group_cn",
              },
            },
          },
        }),
        "utf8",
      );
      activeSocket!.write(
        encodeServerBinaryWs(
          encodeFeishuFrame({
            seqId: 105n,
            logId: 205n,
            service: 42001,
            method: FEISHU_FRAME_METHOD_DATA,
            headers: [
              { key: "type", value: "card" },
              { key: "message_id", value: "msg_card_q_1" },
            ],
            payload: qCardBytes,
          }),
        ),
      );

      await waitFor(
        () =>
          binInbound.length >= 4 &&
          receivedProtoFrames.some((f) => f.method === FEISHU_FRAME_METHOD_DATA && f.seqId === 104n) &&
          receivedProtoFrames.some((f) => f.method === FEISHU_FRAME_METHOD_DATA && f.seqId === 105n),
      );

      const parsedAppr = extractApprovalInteraction({
        platform: "feishu",
        botId: "cli_bin_bot",
        scopeKey: binInbound[2]!.scopeKey,
        frame: binInbound[2]!.frame,
        interactionId: binInbound[2]!.interactionId,
      });
      expect(parsedAppr).not.toBeNull();
      expect(parsedAppr!.approvalId).toBe("appr_fs_99");
      expect(parsedAppr!.decision).toBe("approved");
      expect(parsedAppr!.viewVersion).toBe(2);
      expect(parsedAppr!.resolvedBy).toBe("ou_owner_cn");

      const parsedQ = extractQuestionCallback({
        platform: "feishu",
        botId: "cli_bin_bot",
        scopeKey: binInbound[3]!.scopeKey,
        frame: binInbound[3]!.frame,
        interactionId: binInbound[3]!.interactionId,
      });
      expect(parsedQ).not.toBeNull();
      expect(parsedQ!.questionId).toBe("q_fs_42");
      expect(parsedQ!.optionId).toBe("opt2");
      expect(parsedQ!.senderId).toBe("ou_owner_cn");
      expect(parsedQ!.messageId).toBe("om_q_card_1");

      // 5. Remote history parses text/post/interactive card + filters strictly after afterMessageId
      const histAll = await fsTransport.fetchHistory({
        scopeKey: "feishu/cli_bin_bot/group/oc_real_group_cn",
        chatId: "oc_real_group_cn",
        chatKind: "group",
        limit: 10,
      });
      expect(histAll.ok).toBe(true);
      expect(histAll.source).toBe("remote");
      expect(histAll.messages.map((m) => m.body)).toEqual([
        "最早一条消息",
        "富文本标题\n正文内容",
        "卡片进度更新",
      ]);

      const histAfter = await fsTransport.fetchHistory({
        scopeKey: "feishu/cli_bin_bot/group/oc_real_group_cn",
        chatId: "oc_real_group_cn",
        chatKind: "group",
        limit: 10,
        afterMessageId: "om_hist_1",
      });
      expect(histAfter.messages.map((m) => m.eventId)).toEqual(["om_hist_2", "om_hist_3"]);

      // 6. reaction.add maps Unicode 👀 / ✅ / 👍 to Feishu official emoji_type enums
      const rxEyes = await fsTransport.callAction({
        scopeKey: "feishu/cli_bin_bot/group/oc_real_group_cn",
        chatId: "oc_real_group_cn",
        chatKind: "group",
        action: "reaction.add",
        eventId: "om_topic_1",
        args: { emoji: "👀" },
      });
      expect(rxEyes.ok).toBe(true);
      expect(rxEyes.result?.emojiType).toBe("OnIt");

      const rxDone = await fsTransport.callAction({
        scopeKey: "feishu/cli_bin_bot/group/oc_real_group_cn",
        chatId: "oc_real_group_cn",
        chatKind: "group",
        action: "reaction.add",
        eventId: "om_topic_1",
        args: { emoji: "✅" },
      });
      expect(rxDone.ok).toBe(true);
      expect(rxDone.result?.emojiType).toBe("DONE");

      // 7. Native Feishu approval card dispatch & in-place feishu.card.update freeze
      const trackedCards = new Map<string, TrackedApprovalCard[]>();
      const fakeSupervisor = {
        getTransport: (p: string, b: string) =>
          p === "feishu" && b === "cli_bin_bot" ? fsTransport : undefined,
        callAction: (_p: string, _b: string, req: Parameters<FeishuWorldTransport["callAction"]>[0]) =>
          fsTransport.callAction(req),
      } as unknown as WorldTransportSupervisor;
      const fakeWorldState = {
        listBindings: () => [],
        listAccounts: () => [],
        listDiscoveredScopes: () => [],
        findQuestion: (id: string) => savedQuestions.get(id) ?? null,
        upsertQuestion: (q: WorldQuestionRecord) => {
          savedQuestions.set(q.id, q);
          return q;
        },
      };
      const savedQuestions = new Map<string, WorldQuestionRecord>();
      const fakeHistory = { getPolicy: () => ({ retain: false }) };
      const sampleApproval: WorldApprovalRecord = {
        id: "appr_fs_live_1",
        kind: "file_send",
        kindLabel: "外部文件发送确认",
        status: "pending",
        title: "发送测试报告",
        summary: "向测试群发送报告",
        impact: "发送一份附件",
        sourceScopeKey: "feishu/cli_bin_bot/group/oc_real_group_cn",
        requestedBy: "ou_owner_cn",
        payload: { platform: "feishu", botId: "cli_bin_bot" },
        viewVersion: 1,
        createdAt: new Date().toISOString(),
      };
      const apprCardRes = await dispatchNativeApprovalCard(
        {
          worldState: fakeWorldState as never,
          messagingHistory: fakeHistory as never,
          transportSupervisor: fakeSupervisor,
          approvalCardMessages: trackedCards,
          now: () => Date.now(),
          deliverOutbound: async (args) => {
            const sent = await fsTransport.sendMessage({
              scopeKey: args.binding.scopeKey,
              chatKind: args.binding.chatKind,
              chatId: args.chatId,
              text: args.text,
              markdown: args.markdown,
              mode: "send",
              buttons: args.buttons,
            });
            return {
              id: "rcpt_appr_1",
              scopeKey: args.binding.scopeKey,
              platform: "feishu",
              botId: "cli_bin_bot",
              chatId: args.chatId,
              sessionId: "s1",
              text: args.text,
              markdown: true,
              deliveredAt: new Date().toISOString(),
              transportDelivered: sent.ok,
              remoteMessageId: sent.remoteMessageId,
            };
          },
        },
        sampleApproval,
        { targetScopeKey: "feishu/cli_bin_bot/group/oc_real_group_cn" },
      );
      expect(apprCardRes.ok).toBe(true);
      expect(apprCardRes.dispatched).toBe(true);
      expect(apprCardRes.platform).toBe("feishu");
      expect(apprCardRes.messageId).toBeTruthy();

      // Verify interactive card sent to Feishu contains action buttons with structured value
      const sentApprReq = restCalls.find(
        (r) =>
          r.method === "POST" &&
          r.path === "/open-apis/im/v1/messages" &&
          r.body?.msg_type === "interactive" &&
          String(r.body?.content ?? "").includes("appr_fs_live_1"),
      );
      expect(sentApprReq).toBeDefined();
      const parsedApprCard = JSON.parse(String(sentApprReq!.body!.content)) as {
        elements: Array<{ tag: string; actions?: Array<{ value: Record<string, unknown> }> }>;
      };
      const actionRow = parsedApprCard.elements.find((e) => e.tag === "action");
      expect(actionRow?.actions?.[0]?.value).toMatchObject({
        kind: "approval",
        approvalId: "appr_fs_live_1",
        decision: "approve",
        viewVersion: 1,
      });

      await updateDispatchedApprovalCards(
        {
          transportSupervisor: fakeSupervisor,
          approvalCardMessages: trackedCards,
          log: () => {},
        },
        { ...sampleApproval, status: "approved", resolvedBy: "ou_owner_cn" },
        { applied: true, kind: "file_send", summary: "已投递" },
      );
      expect(
        restCalls.some(
          (r) =>
            r.method === "PATCH" &&
            r.path === `/open-apis/im/v1/messages/${apprCardRes.messageId}` &&
            String(r.body?.content ?? "").includes("已批准"),
        ),
      ).toBe(true);

      // 8. Native Feishu interactive question card (askUser -> renderMode: "buttons") & freeze via feishu.card.update
      const askRes = await askUser(
        {
          worldState: fakeWorldState as never,
          messagingHistory: fakeHistory as never,
          now: () => Date.now(),
          deliverOutbound: async (args) => {
            const sent = await fsTransport.sendMessage({
              scopeKey: args.binding.scopeKey,
              chatKind: args.binding.chatKind,
              chatId: args.chatId,
              text: args.text,
              markdown: args.markdown,
              mode: "send",
              buttons: args.buttons,
            });
            return {
              id: "rcpt_q_1",
              scopeKey: args.binding.scopeKey,
              platform: "feishu",
              botId: "cli_bin_bot",
              chatId: args.chatId,
              sessionId: "s1",
              text: args.text,
              markdown: true,
              deliveredAt: new Date().toISOString(),
              transportDelivered: sent.ok,
              remoteMessageId: sent.remoteMessageId,
            };
          },
        },
        {
          scopeKey: "feishu/cli_bin_bot/group/oc_real_group_cn",
          question: "请选择发布环境",
          options: [
            { id: "staging", label: "预发环境" },
            { id: "prod", label: "正式环境" },
          ],
        },
      );
      expect(askRes.question.renderMode).toBe("buttons");
      expect(askRes.delivery.renderMode).toBe("buttons");
      expect(askRes.delivery.messageId).toBeTruthy();

      const ansRes = await answerQuestion(
        {
          worldState: fakeWorldState as never,
          messagingHistory: fakeHistory as never,
          runner: {} as never,
          transportSupervisor: fakeSupervisor,
          now: () => Date.now(),
          log: () => {},
          recordActivity: () => ({ id: "a1", kind: "action", status: "ok", summary: "", at: "" }),
          isTrustedController: () => true,
          deliverOutbound: async () => ({} as never),
          createDeliveryRecord: () => ({} as never),
          dispatchToSession: async () => [],
          bumpInbound: () => {},
        },
        askRes.question.id,
        { optionId: "prod", answeredBy: "ou_owner_cn", senderId: "ou_owner_cn" },
      );
      expect(ansRes.ok).toBe(true);
      expect(
        restCalls.some(
          (r) =>
            r.method === "PATCH" &&
            r.path === `/open-apis/im/v1/messages/${askRes.delivery.messageId}` &&
            String(r.body?.content ?? "").includes("正式环境"),
        ),
      ).toBe(true);
    } finally {
      await fsTransport.stop();
      (activeSocket as Socket | null)?.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("17. Feishu Round 25: delete/members actions, open_id proactive DM, live_edit buttons, wstop: card preservation, and inbound enrichment (quote/cache/403, member names, topic title, post multi-image, audio, merge_forward)", async () => {
    const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
    const encodeServerTextWs = (jsonText: string): Buffer => {
      const buf = Buffer.from(jsonText, "utf8");
      if (buf.length < 126) {
        return Buffer.concat([Buffer.from([0x81, buf.length]), buf]);
      }
      const hdr = Buffer.alloc(4);
      hdr[0] = 0x81;
      hdr[1] = 126;
      hdr.writeUInt16BE(buf.length, 2);
      return Buffer.concat([hdr, buf]);
    };

    const imgBytesA = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02, 0x03, 0x04]);
    const imgBytesB = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x05, 0x06, 0x07, 0x08]);
    const audioBytes = Buffer.from("OggS-mock-opus-voice-bytes");

    const restCalls: Array<{
      method: string;
      path: string;
      query: string;
      body: Record<string, unknown> | null;
    }> = [];
    const msgFetchCounts = new Map<string, number>();
    const memberFetchCounts = new Map<string, number>();
    let activeSocket: Socket | null = null;
    let wsPort = 0;

    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const raw = Buffer.concat(chunks).toString("utf8");
      let body: Record<string, unknown> | null = null;
      try {
        body = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
      } catch {
        body = null;
      }
      const parsedUrl = new URL(req.url ?? "/", `http://127.0.0.1:${wsPort}`);
      const reqPath = parsedUrl.pathname;
      const reqQuery = parsedUrl.search;
      restCalls.push({ method: req.method ?? "GET", path: reqPath, query: reqQuery, body });

      const replyJson = (status: number, data: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(data));
      };

      if (req.method === "POST" && reqPath === "/open-apis/auth/v3/tenant_access_token/internal") {
        replyJson(200, { code: 0, msg: "ok", tenant_access_token: "t-r25-tok", expire: 7200 });
        return;
      }
      if (req.method === "GET" && reqPath === "/open-apis/bot/v3/info") {
        replyJson(200, { code: 0, msg: "ok", bot: { app_name: "Penguin R25", open_id: "ou_bot_r25" } });
        return;
      }
      if (req.method === "POST" && reqPath === "/callback/ws/endpoint") {
        replyJson(200, { code: 0, data: { URL: `ws://127.0.0.1:${wsPort}/ws/json` } });
        return;
      }
      if (req.method === "GET" && reqPath === "/open-apis/im/v1/chats/oc_r25_grp") {
        replyJson(200, { code: 0, data: { name: "R25 飞书增强测试群" } });
        return;
      }
      const membersMatch = /^\/open-apis\/im\/v1\/chats\/([^/]+)\/members$/.exec(reqPath);
      if (req.method === "GET" && membersMatch) {
        const cid = decodeURIComponent(membersMatch[1]!);
        memberFetchCounts.set(cid, (memberFetchCounts.get(cid) ?? 0) + 1);
        if (cid === "oc_r25_forbidden") {
          replyJson(403, { code: 99991672, msg: "no im:chat:readonly permission" });
          return;
        }
        replyJson(200, {
          code: 0,
          data: {
            items: [
              { member_id: "ou_alice", name: "张爱丽" },
              { member_id: "ou_bob", name: "李明" },
            ],
            has_more: false,
          },
        });
        return;
      }
      const resMatch = /^\/open-apis\/im\/v1\/messages\/([^/]+)\/resources\/([^/]+)$/.exec(reqPath);
      if (req.method === "GET" && resMatch) {
        const key = decodeURIComponent(resMatch[2]!);
        const type = parsedUrl.searchParams.get("type");
        if (key === "img_post_1" && type === "image") {
          res.writeHead(200, { "content-type": "image/png" });
          res.end(imgBytesA);
          return;
        }
        if (key === "img_post_2" && type === "image") {
          res.writeHead(200, { "content-type": "image/png" });
          res.end(imgBytesB);
          return;
        }
        if (key === "file_audio_1" && type === "file") {
          res.writeHead(200, { "content-type": "audio/ogg" });
          res.end(audioBytes);
          return;
        }
        replyJson(404, { code: 234001, msg: "resource not found" });
        return;
      }
      const singleMsgMatch = /^\/open-apis\/im\/v1\/messages\/([^/]+)$/.exec(reqPath);
      if (req.method === "GET" && singleMsgMatch) {
        const mid = decodeURIComponent(singleMsgMatch[1]!);
        msgFetchCounts.set(mid, (msgFetchCounts.get(mid) ?? 0) + 1);
        if (mid === "om_parent_403") {
          replyJson(403, { code: 230027, msg: "lack permission to read parent message" });
          return;
        }
        if (mid === "om_parent_1") {
          replyJson(200, {
            code: 0,
            data: {
              items: [
                {
                  message_id: "om_parent_1",
                  msg_type: "text",
                  create_time: "1700000010000",
                  sender: { id: "ou_alice", sender_type: "user" },
                  body: { content: JSON.stringify({ text: "昨天讨论的数据库索引方案在这里" }) },
                },
              ],
            },
          });
          return;
        }
        if (mid === "om_root_topic_1") {
          replyJson(200, {
            code: 0,
            data: {
              items: [
                {
                  message_id: "om_root_topic_1",
                  msg_type: "text",
                  create_time: "1700000005000",
                  sender: { id: "ou_bob", sender_type: "user" },
                  body: {
                    content: JSON.stringify({
                      text: "@_user_1 关于飞书长连接与多模态富文本支持以及合并转发解析方案评审讨论\n第二行内容忽略",
                    }),
                  },
                },
              ],
            },
          });
          return;
        }
        if (mid === "om_mf_1") {
          replyJson(200, {
            code: 0,
            data: {
              items: [
                {
                  message_id: "om_mf_1",
                  msg_type: "merge_forward",
                  create_time: "1700000050000",
                  sender: { id: "ou_alice", sender_type: "user" },
                  body: { content: "Merged and Forwarded Message" },
                },
                {
                  message_id: "om_mf_child_2",
                  msg_type: "text",
                  create_time: "1700000020000",
                  sender: { id: "ou_bob", sender_type: "user" },
                  body: { content: JSON.stringify({ text: "收到，下午三点压测" }) },
                },
                {
                  message_id: "om_mf_child_1",
                  msg_type: "text",
                  create_time: "1700000010000",
                  sender: { id: "ou_alice", sender_type: "user" },
                  body: { content: JSON.stringify({ text: "请看新的接口延迟监控图" }) },
                },
              ],
            },
          });
          return;
        }
        replyJson(404, { code: 230011, msg: "message not found" });
        return;
      }
      if (req.method === "DELETE" && singleMsgMatch) {
        const mid = decodeURIComponent(singleMsgMatch[1]!);
        if (mid === "om_del_fail") {
          replyJson(403, { code: 230018, msg: "no recall permission" });
          return;
        }
        replyJson(200, { code: 0, data: {} });
        return;
      }
      if (req.method === "PATCH" && singleMsgMatch) {
        replyJson(200, { code: 0, data: { updated: true } });
        return;
      }
      if (req.method === "POST" && reqPath === "/open-apis/im/v1/messages") {
        replyJson(200, { code: 0, data: { message_id: `om_sent_${restCalls.length}` } });
        return;
      }
      replyJson(404, { code: 404, msg: "not_found" });
    });

    server.on("upgrade", (req, rawSock) => {
      const sock = rawSock as Socket;
      const key = String(req.headers["sec-websocket-key"] ?? "");
      const accept = createHash("sha1").update(key + WS_GUID).digest("base64");
      sock.write(
        [
          "HTTP/1.1 101 Switching Protocols",
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Accept: ${accept}`,
          "",
          "",
        ].join("\r\n"),
      );
      activeSocket = sock;
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    wsPort = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${wsPort}`;

    const r25Inbound: WorldTransportInboundPayload[] = [];
    const stagedDir = path.join(tmpDir, "r25-media");
    await fsp.mkdir(stagedDir, { recursive: true });
    let stageSeq = 0;

    const fsTransport = new FeishuWorldTransport({
      botId: "cli_r25_bot",
      credentials: { appId: "cli_r25_bot", appSecret: "fs_r25_secret_xyz" },
      endpoints: { apiBaseUrl: baseUrl, reconnectBaseMs: 50 },
      mediaStager: {
        shouldRetainScopeMedia: () => true,
        stageInboundMedia: async (input) => {
          const outPath = path.join(stagedDir, `${++stageSeq}_${input.fileName ?? "bin"}`);
          await fsp.writeFile(outPath, input.data);
          return {
            kind: input.kind,
            label: input.fileName ?? "file",
            fileName: input.fileName,
            mimeType: input.mimeType,
            sizeBytes: input.data.length,
            localPath: outPath,
            mediaId: input.mediaId,
          };
        },
      },
      callbacks: {
        onInbound: (payload) => {
          r25Inbound.push(payload);
        },
      },
    });

    await fsTransport.start();
    try {
      await waitFor(() => fsTransport.getStatus().state === "connected" && activeSocket !== null);

      // 1) open_id proactive DM vs chat_id group send
      const dmOpenIdRes = await fsTransport.sendMessage({
        scopeKey: "feishu/cli_r25_bot/private/ou_alice",
        chatKind: "private",
        chatId: "ou_alice",
        text: "你好，主动私聊",
        mode: "send",
      });
      expect(dmOpenIdRes.ok).toBe(true);
      const dmCall = restCalls.find(
        (c) => c.method === "POST" && c.path === "/open-apis/im/v1/messages" && c.body?.receive_id === "ou_alice",
      );
      expect(dmCall?.query).toBe("?receive_id_type=open_id");

      const grpSendRes = await fsTransport.sendMessage({
        scopeKey: "feishu/cli_r25_bot/group/oc_r25_grp",
        chatKind: "group",
        chatId: "oc_r25_grp",
        text: "群聊主动消息",
        mode: "send",
      });
      expect(grpSendRes.ok).toBe(true);
      const grpCall = restCalls.find(
        (c) => c.method === "POST" && c.path === "/open-apis/im/v1/messages" && c.body?.receive_id === "oc_r25_grp",
      );
      expect(grpCall?.query).toBe("?receive_id_type=chat_id");

      // 2) feishu.message.delete success & error
      const delOk = await fsTransport.callAction({
        scopeKey: "feishu/cli_r25_bot/group/oc_r25_grp",
        chatId: "oc_r25_grp",
        chatKind: "group",
        action: "feishu.message.delete",
        args: { messageId: "om_del_1" },
      });
      expect(delOk.ok).toBe(true);
      expect(delOk.result).toMatchObject({ messageId: "om_del_1", deleted: true });
      expect(restCalls.some((c) => c.method === "DELETE" && c.path === "/open-apis/im/v1/messages/om_del_1")).toBe(true);

      const delFail = await fsTransport.callAction({
        scopeKey: "feishu/cli_r25_bot/group/oc_r25_grp",
        chatId: "oc_r25_grp",
        chatKind: "group",
        action: "feishu.message.delete",
        args: { messageId: "om_del_fail" },
      });
      expect(delFail.ok).toBe(false);
      expect(delFail.errorCode).toBe("feishu_delete_230018");

      // 3) feishu.chat.members action (including pageSize clamping to 100)
      const memAction = await fsTransport.callAction({
        scopeKey: "feishu/cli_r25_bot/group/oc_r25_grp",
        chatId: "oc_r25_grp",
        chatKind: "group",
        action: "feishu.chat.members",
        args: { pageSize: 500 },
      });
      expect(memAction.ok).toBe(true);
      expect(memAction.result).toEqual({
        chatId: "oc_r25_grp",
        members: [
          { openId: "ou_alice", name: "张爱丽" },
          { openId: "ou_bob", name: "李明" },
        ],
        hasMore: false,
      });
      expect(
        restCalls.some(
          (c) =>
            c.method === "GET" &&
            c.path === "/open-apis/im/v1/chats/oc_r25_grp/members" &&
            c.query === "?member_id_type=open_id&page_size=100",
        ),
      ).toBe(true);

      // 4) feishu.card.update preserves Stop button during live_edit & strips it on clearButtons: true
      const liveKeep = await fsTransport.callAction({
        scopeKey: "feishu/cli_r25_bot/group/oc_r25_grp",
        chatId: "oc_r25_grp",
        chatKind: "group",
        action: "feishu.card.update",
        args: {
          messageId: "om_live_1",
          text: "正在思考中…",
          buttons: [[{ label: "⏹ 停止", callbackData: "wstop:sess_r25", style: "danger" }]],
        },
      });
      expect(liveKeep.ok).toBe(true);
      const keepPatch = restCalls.find((c) => c.method === "PATCH" && c.path === "/open-apis/im/v1/messages/om_live_1");
      const keepCard = JSON.parse(String(keepPatch?.body?.content ?? "{}")) as {
        elements?: Array<{ tag: string; actions?: Array<{ value: Record<string, unknown> }> }>;
      };
      expect(keepCard.elements?.some((e) => e.tag === "action")).toBe(true);
      expect(keepCard.elements?.find((e) => e.tag === "action")?.actions?.[0]?.value).toMatchObject({
        callbackData: "wstop:sess_r25",
        kind: "stop",
        scopeKey: "feishu/cli_r25_bot/group/oc_r25_grp",
        chatKind: "group",
      });

      const liveClear = await fsTransport.callAction({
        scopeKey: "feishu/cli_r25_bot/group/oc_r25_grp",
        chatId: "oc_r25_grp",
        chatKind: "group",
        action: "feishu.card.update",
        args: {
          messageId: "om_live_2",
          text: "最终完成回复",
          clearButtons: true,
          buttons: [[{ label: "⏹ 停止", callbackData: "wstop:sess_r25", style: "danger" }]],
        },
      });
      expect(liveClear.ok).toBe(true);
      const clearPatch = restCalls.find((c) => c.method === "PATCH" && c.path === "/open-apis/im/v1/messages/om_live_2");
      const clearCard = JSON.parse(String(clearPatch?.body?.content ?? "{}")) as {
        schema?: string;
        elements?: unknown[];
      };
      expect(clearCard.schema).toBe("2.0");
      expect(clearCard.elements).toBeUndefined();

      // 5) buildFeishuCardActionPayload preserves wstop: callback metadata
      const stopBuilt = buildFeishuCardActionPayload({
        botId: "cli_r25_bot",
        appId: "cli_r25_bot",
        header: { event_id: "ev_stop_1" },
        event: {
          operator: { open_id: "ou_alice" },
          context: { open_chat_id: "oc_r25_grp", open_message_id: "om_live_1" },
          action: {
            tag: "button",
            value: {
              callbackData: "wstop:sess_r25",
              scopeKey: "feishu/cli_r25_bot/group/oc_r25_grp",
              chatKind: "group",
            },
          },
        },
      });
      expect(stopBuilt.scopeKey).toBe("feishu/cli_r25_bot/group/oc_r25_grp");
      expect(stopBuilt.openChatId).toBe("oc_r25_grp");
      expect(stopBuilt.openMessageId).toBe("om_live_1");
      expect(stopBuilt.callbackData).toBe("wstop:sess_r25");
      expect(stopBuilt.chatKind).toBe("group");
      const stopVal = ((stopBuilt.frame.event as Record<string, unknown>).action as Record<string, unknown>)
        .value as Record<string, unknown>;
      expect(stopVal).toMatchObject({
        callbackData: "wstop:sess_r25",
        kind: "stop",
        stopToken: "sess_r25",
        scopeKey: "feishu/cli_r25_bot/group/oc_r25_grp",
        openMessageId: "om_live_1",
        openChatId: "oc_r25_grp",
      });

      // 6) Inbound enrichment: quoted message + member name + topic title
      const pushJsonEvent = (evId: string, event: Record<string, unknown>) => {
        activeSocket!.write(
          encodeServerTextWs(
            JSON.stringify({
              header: { event_id: evId, event_type: "im.message.receive_v1", app_id: "cli_r25_bot" },
              event,
            }),
          ),
        );
      };

      pushJsonEvent("ev_r25_1", {
        sender: { sender_type: "user", sender_id: { open_id: "ou_bob" } },
        message: {
          message_id: "om_in_q1",
          parent_id: "om_parent_1",
          root_id: "om_root_topic_1",
          thread_id: "omt_r25_1",
          chat_id: "oc_r25_grp",
          chat_type: "group",
          message_type: "text",
          content: JSON.stringify({ text: "追问一下这个索引方案" }),
        },
      });
      await waitFor(() => r25Inbound.length >= 1);
      const evt1 = r25Inbound[0]!.frame.event as Record<string, unknown>;
      const msg1 = evt1.message as Record<string, unknown>;
      expect((evt1.sender as Record<string, unknown>).name).toBe("李明");
      expect(msg1._world_quoted_message).toEqual({
        id: "om_parent_1",
        senderName: "张爱丽",
        text: "昨天讨论的数据库索引方案在这里",
      });
      expect(msg1._world_topic_label).toBe("关于飞书长连接与多模态富文本支持以及合并转发解析方案评…");
      expect(String(msg1._world_topic_label).length).toBeLessThanOrEqual(28);
      expect(msgFetchCounts.get("om_parent_1")).toBe(1);

      // Second event quoting same parent_id hits LRU cache (0 extra GETs!) + 403 fallback test
      pushJsonEvent("ev_r25_2", {
        sender: { sender_type: "user", sender_id: { open_id: "ou_alice" } },
        message: {
          message_id: "om_in_q2",
          parent_id: "om_parent_1",
          chat_id: "oc_r25_grp",
          chat_type: "group",
          message_type: "text",
          content: JSON.stringify({ text: "再次引用同一条消息" }),
        },
      });
      pushJsonEvent("ev_r25_3", {
        sender: { sender_type: "user", sender_id: { open_id: "ou_alice" } },
        message: {
          message_id: "om_in_q403",
          parent_id: "om_parent_403",
          chat_id: "oc_r25_forbidden",
          chat_type: "group",
          message_type: "text",
          content: JSON.stringify({ text: "权限不足时不阻断收消息" }),
        },
      });
      const findByMsgId = (id: string) =>
        r25Inbound.find(
          (p) =>
            ((p.frame.event as Record<string, unknown> | undefined)?.message as Record<string, unknown> | undefined)
              ?.message_id === id,
        );

      await waitFor(() => Boolean(findByMsgId("om_in_q2")) && Boolean(findByMsgId("om_in_q403")));
      expect(msgFetchCounts.get("om_parent_1")).toBe(1);
      const evt3 = findByMsgId("om_in_q403")!.frame.event as Record<string, unknown>;
      const msg3 = evt3.message as Record<string, unknown>;
      expect(msg3._world_quoted_message).toBeUndefined();
      expect((evt3.sender as Record<string, unknown>).name).toBeUndefined();

      // 7) post multi-image download (2 images staged) & audio download
      pushJsonEvent("ev_r25_4", {
        sender: { sender_type: "user", sender_id: { open_id: "ou_alice" } },
        message: {
          message_id: "om_post_multi",
          chat_id: "oc_r25_grp",
          chat_type: "group",
          message_type: "post",
          content: JSON.stringify({
            zh_cn: {
              title: "截图对比",
              content: [
                [{ tag: "text", text: "前：" }, { tag: "img", image_key: "img_post_1" }],
                [{ tag: "text", text: "后：" }, { tag: "img", image_key: "img_post_2" }],
              ],
            },
          }),
        },
      });
      pushJsonEvent("ev_r25_5", {
        sender: { sender_type: "user", sender_id: { open_id: "ou_bob" } },
        message: {
          message_id: "om_audio_1",
          chat_id: "oc_r25_grp",
          chat_type: "group",
          message_type: "audio",
          content: JSON.stringify({ file_key: "file_audio_1", duration: 3500 }),
        },
      });
      await waitFor(() => Boolean(findByMsgId("om_post_multi")) && Boolean(findByMsgId("om_audio_1")));

      const postPayload = findByMsgId("om_post_multi")!;
      expect(postPayload.attachments?.length).toBe(2);
      expect(postPayload.attachments?.[0]?.kind).toBe("image");
      expect(postPayload.attachments?.[1]?.kind).toBe("image");
      expect(await fsp.readFile(postPayload.attachments![0]!.localPath!)).toEqual(imgBytesA);
      expect(await fsp.readFile(postPayload.attachments![1]!.localPath!)).toEqual(imgBytesB);

      const audioPayload = findByMsgId("om_audio_1")!;
      expect(audioPayload.attachments?.length).toBe(1);
      expect(audioPayload.attachments?.[0]?.kind).toBe("voice");
      expect(await fsp.readFile(audioPayload.attachments![0]!.localPath!)).toEqual(audioBytes);

      // 8) merge_forward child message expansion (wrapper skipped, chronologically sorted, member names resolved)
      pushJsonEvent("ev_r25_6", {
        sender: { sender_type: "user", sender_id: { open_id: "ou_alice" } },
        message: {
          message_id: "om_mf_1",
          chat_id: "oc_r25_grp",
          chat_type: "group",
          message_type: "merge_forward",
          content: "Merged and Forwarded Message",
        },
      });
      await waitFor(() => Boolean(findByMsgId("om_mf_1")));
      const mfMsg = (findByMsgId("om_mf_1")!.frame.event as Record<string, unknown>).message as Record<string, unknown>;
      expect(mfMsg._world_merge_forward_text).toBe(
        "[张爱丽] 请看新的接口延迟监控图\n[李明] 收到，下午三点压测",
      );

      // 9) Pure helper edge cases: extractFeishuHistoryText (incl. 2D GET-API card rows), extractPostImageKeys cap at 6, fitMergeForwardBudget
      expect(extractFeishuHistoryText("Merged and Forwarded Message", "merge_forward")).toBe("[合并转发消息]");
      expect(extractFeishuHistoryText(JSON.stringify({ file_key: "f1" }), "audio")).toBe("[语音]");
      expect(
        extractFeishuHistoryText(
          JSON.stringify({
            title: null,
            elements: [[{ tag: "text", text: "核心代号：星河25号" }]],
          }),
          "interactive",
        ),
      ).toBe("核心代号：星河25号");

      // 9b) New Feishu topic root post (`omt_` thread_id with no root_id) derives topicLabel inline
      pushJsonEvent("ev_r25_7", {
        sender: { sender_type: "user", sender_id: { open_id: "ou_alice" } },
        message: {
          message_id: "om_new_topic_root_1",
          chat_id: "oc_r25_grp",
          chat_type: "group",
          thread_id: "omt_new_topic_999",
          message_type: "text",
          content: JSON.stringify({ text: "R25飞书话题标题实测\n@_user_1 请回复收到" }),
        },
      });
      await waitFor(() => Boolean(findByMsgId("om_new_topic_root_1")));
      const newTopicRootMsg = (findByMsgId("om_new_topic_root_1")!.frame.event as Record<string, unknown>)
        .message as Record<string, unknown>;
      expect(newTopicRootMsg._world_topic_label).toBe("R25飞书话题标题实测");
      const manyImgs = extractPostImageKeys(
        JSON.stringify({
          content: [
            Array.from({ length: 8 }, (_, idx) => ({ tag: "img", image_key: `img_k_${idx}` })),
          ],
        }),
      );
      expect(manyImgs).toHaveLength(6);

      const longLines = Array.from({ length: 80 }, (_, idx) => `[成员${idx}] ${"内容".repeat(35)}`);
      const budgeted = fitMergeForwardBudget(longLines, 3000);
      expect(budgeted.length).toBeLessThanOrEqual(3000);
      expect(budgeted).toContain("...已省略 ");
      expect(budgeted).toContain("[成员0]");
      expect(budgeted).toContain("[成员79]");

      // 10) Manifest includes new Feishu platform actions
      const feishuManifest = BUILTIN_PLATFORM_MANIFESTS.feishu!;
      expect(feishuManifest).toBeDefined();
      expect(feishuManifest.platformSpecificActions).toContain("feishu.message.delete");
      expect(feishuManifest.platformSpecificActions).toContain("feishu.chat.members");
      expect(
        feishuManifest.setupGuide?.capabilityCatalog?.some((c) => c.key === "feishu.message.delete"),
      ).toBe(true);
      expect(
        feishuManifest.setupGuide?.capabilityCatalog?.some((c) => c.key === "feishu.chat.members"),
      ).toBe(true);
    } finally {
      await fsTransport.stop();
      (activeSocket as Socket | null)?.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
