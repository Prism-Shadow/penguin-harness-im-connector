/**
 * Round 41 C46 (Part 1: L0/L2/L4 Normalizer):
 * QQ Quoted Message Extraction & Outbound Per-Media Real Platform Message IDs.
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { MessagingHistoryRepo, openWorldDb } from "../src/storage/index.js";
import { deliverOutbound } from "../src/engine/delivery-checked.js";
import { buildExternalInboundRecords } from "../src/engine/inbound-envelope.js";
import { enrichFrameQuotedMessage } from "../src/engine/message-quote-index.js";
import { normalizeQqFrame } from "../src/engine/normalizers/qq.js";
import { normalizeQuotedMessage } from "../src/engine/normalizers/shared.js";
import { QQWorldTransport } from "../src/transports/qq/qq-transport.js";
import type { WorldTransportInboundPayload } from "../src/transports/types.js";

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

describe("Round 41 C46: normalizeQuotedMessage ID-only & attachment preservation", () => {
  it("preserves ID-only, msgIdx-only, and attachment-carrying quotes", () => {
    expect(normalizeQuotedMessage({ id: "ROBOT_MSG_101", text: "" })).toEqual({
      id: "ROBOT_MSG_101",
      text: "",
    });

    expect(normalizeQuotedMessage({ msgIdx: "REFIDX_abc123==", text: "" })).toEqual({
      msgIdx: "REFIDX_abc123==",
      text: "",
    });

    expect(
      normalizeQuotedMessage({
        id: "ROBOT_MSG_102",
        msgIdx: "REFIDX_img_1",
        senderName: "PenguinBot",
        text: "",
        attachments: ["  pr186-siunitx-compare.png  ", "", "report.pdf"],
      }),
    ).toEqual({
      id: "ROBOT_MSG_102",
      msgIdx: "REFIDX_img_1",
      senderName: "PenguinBot",
      text: "",
      attachments: ["pr186-siunitx-compare.png", "report.pdf"],
    });
  });

  it("returns undefined when text, id, msgIdx, and attachments are all absent/empty", () => {
    expect(normalizeQuotedMessage(null)).toBeUndefined();
    expect(normalizeQuotedMessage({})).toBeUndefined();
    expect(normalizeQuotedMessage({ text: "   ", attachments: ["", "  "] })).toBeUndefined();
  });
});

describe("Round 41 C46: normalizeQqFrame quoted message & msg_idx extraction", () => {
  const nowMs = 1_760_000_000_000;

  it("extracts d.message_reference.message_id into ID-only quotedMessage", () => {
    const normalized = normalizeQqFrame(
      {
        platform: "qq",
        botId: "1906706705",
        frame: {
          t: "GROUP_AT_MESSAGE_CREATE",
          d: {
            id: "IN_MSG_1",
            group_openid: "GRP_ALPHA",
            content: " <@!1906706705> 这张图里的表格对吗？",
            author: { member_openid: "USER_1", username: "Alice" },
            message_reference: { message_id: "ROBOT_IMG_MSG_777" },
          },
        },
      },
      nowMs,
    );

    expect(normalized.text).toBe("这张图里的表格对吗？");
    expect(normalized.quotedMessage).toEqual({
      id: "ROBOT_IMG_MSG_777",
      text: "",
    });
    expect(normalized.metadata).toBeUndefined();
  });

  it("parses d.message_scene.ext ref_msg_idx & msg_idx (including '=' padding) and attaches metadata.msgIdx", () => {
    const normalized = normalizeQqFrame(
      {
        platform: "qq",
        botId: "1906706705",
        frame: {
          t: "GROUP_AT_MESSAGE_CREATE",
          d: {
            id: "IN_MSG_2",
            group_openid: "GRP_ALPHA",
            content: "帮我看下引用那条",
            author: { member_openid: "USER_2" },
            message_scene: {
              source: "default",
              ext: ["ref_msg_idx=REFIDX_prev_99==", "msg_idx=REFIDX_curr_100=="],
            },
          },
        },
      },
      nowMs,
    );

    expect(normalized.quotedMessage).toEqual({
      id: "REFIDX_prev_99==",
      msgIdx: "REFIDX_prev_99==",
      text: "",
    });
    expect(normalized.metadata).toEqual({ msgIdx: "REFIDX_curr_100==" });
  });

  it("combines d.message_reference.message_id with d.message_scene.ext ref_msg_idx & preserves req.metadata", () => {
    const normalized = normalizeQqFrame(
      {
        platform: "qq",
        botId: "1906706705",
        metadata: { isOfflineCatchUp: true },
        frame: {
          t: "C2C_MESSAGE_CREATE",
          d: {
            id: "IN_MSG_3",
            content: "这张图再改一版",
            author: { user_openid: "USER_C2C" },
            message_reference: { message_id: "ROBOT_REAL_ID_300" },
            message_scene: {
              ext: ["ref_msg_idx=REFIDX_300", "msg_idx=REFIDX_301"],
            },
          },
        },
      },
      nowMs,
    );

    expect(normalized.chatKind).toBe("private");
    expect(normalized.quotedMessage).toEqual({
      id: "ROBOT_REAL_ID_300",
      msgIdx: "REFIDX_300",
      text: "",
    });
    expect(normalized.metadata).toEqual({
      isOfflineCatchUp: true,
      msgIdx: "REFIDX_301",
    });
  });

  it("extracts compat/guild d.referenced_message and gives priority to explicit req.quotedMessage with attachments", () => {
    const fromReferenced = normalizeQqFrame(
      {
        platform: "qq",
        botId: "1906706705",
        frame: {
          t: "GROUP_AT_MESSAGE_CREATE",
          d: {
            id: "IN_MSG_4",
            group_openid: "GRP_ALPHA",
            content: "确认一下",
            author: { member_openid: "USER_4" },
            referenced_message: {
              id: "GUILD_REF_42",
              author: { username: "Bob" },
              content: "上一版渲染结果",
              attachments: [{ filename: "pr186-siunitx-compare.png" }],
            },
          },
        },
      },
      nowMs,
    );

    expect(fromReferenced.quotedMessage).toEqual({
      id: "GUILD_REF_42",
      senderName: "Bob",
      text: "上一版渲染结果",
      attachments: ["pr186-siunitx-compare.png"],
    });

    const explicitWin = normalizeQqFrame(
      {
        platform: "qq",
        botId: "1906706705",
        quotedMessage: {
          id: "EXPLICIT_ID_9",
          msgIdx: "REFIDX_EXPLICIT_9",
          senderName: "PenguinBot",
          text: "这是 PR 186 对比图",
          attachments: ["pr186-siunitx-compare.png"],
        },
        frame: {
          t: "GROUP_AT_MESSAGE_CREATE",
          d: {
            id: "IN_MSG_5",
            group_openid: "GRP_ALPHA",
            content: "看起来不错",
            author: { member_openid: "USER_5" },
            message_reference: { message_id: "IGNORED_ID" },
          },
        },
      },
      nowMs,
    );

    expect(explicitWin.quotedMessage).toEqual({
      id: "EXPLICIT_ID_9",
      msgIdx: "REFIDX_EXPLICIT_9",
      senderName: "PenguinBot",
      text: "这是 PR 186 对比图",
      attachments: ["pr186-siunitx-compare.png"],
    });
  });

  it("keeps metadata.msgIdx without creating quotedMessage when no reply reference exists", () => {
    const plain = normalizeQqFrame(
      {
        platform: "qq",
        botId: "1906706705",
        frame: {
          t: "GROUP_AT_MESSAGE_CREATE",
          d: {
            id: "IN_MSG_6",
            group_openid: "GRP_ALPHA",
            content: "你好",
            author: { member_openid: "USER_6" },
            message_scene: { ext: ["msg_idx=REFIDX_solo_6"] },
          },
        },
      },
      nowMs,
    );

    expect(plain.quotedMessage).toBeUndefined();
    expect(plain.metadata).toEqual({ msgIdx: "REFIDX_solo_6" });
  });
});

describe("Round 41 C46: QQWorldTransport outbound platformMessageIds & gateway retention", () => {
  it("collects per-attachment and text real QQ message IDs & msgIdx in platformMessageIds", async () => {
    const tmpDir = makeTempDir("qq-r41-send-");
    const img1Path = path.join(tmpDir, "pr186-siunitx-compare.png");
    const img2Path = path.join(tmpDir, "layout-diff.png");
    fs.writeFileSync(img1Path, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]));
    fs.writeFileSync(img2Path, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02]));

    let uploadCount = 0;
    let messageCount = 0;
    const responses = [
      { id: "QQ_IMG_MSG_1", msg_idx: "REFIDX_IMG_1" },
      { id: "QQ_IMG_MSG_2", ext_info: { ref_idx: "REFIDX_IMG_2" } },
      { id: "QQ_TXT_MSG_3", ext_info: { msg_idx: "REFIDX_TXT_3" } },
    ];

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        if (req.url === "/app/getAppAccessToken") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ access_token: "tok_r41", expires_in: 7200 }));
          return;
        }
        if (req.url === "/v2/groups/G_R41/files") {
          uploadCount += 1;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ file_info: `FILE_INFO_${uploadCount}` }));
          return;
        }
        if (req.url === "/v2/groups/G_R41/messages") {
          const payload = responses[messageCount] ?? { id: `QQ_EXTRA_${messageCount}` };
          messageCount += 1;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(payload));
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
      credentials: { appId: "1906706705", appSecret: "sec_r41" },
      endpoints: { apiBaseUrl: `http://127.0.0.1:${port}` },
      callbacks: { onInbound: async () => {} },
    });

    const result = await transport.sendMessage({
      scopeKey: "qq/1906706705/group/G_R41",
      chatKind: "group",
      chatId: "G_R41",
      mode: "reply",
      replyToMessageId: "IN_ORIGIN_1",
      text: "已生成两张对比图，请查看。",
      markdown: false,
      attachments: [
        { kind: "image", filePath: img1Path, fileName: "pr186-siunitx-compare.png" },
        { kind: "image", filePath: img2Path, fileName: "layout-diff.png" },
      ],
    });

    expect(result.ok).toBe(true);
    expect(result.remoteMessageId).toBe("QQ_TXT_MSG_3");
    expect(result.msgIdx).toBe("REFIDX_TXT_3");
    expect(result.attachments).toHaveLength(2);
    expect(result.platformMessageIds).toEqual([
      {
        messageId: "QQ_IMG_MSG_1",
        msgIdx: "REFIDX_IMG_1",
        fileName: "pr186-siunitx-compare.png",
        kind: "image",
      },
      {
        messageId: "QQ_IMG_MSG_2",
        msgIdx: "REFIDX_IMG_2",
        fileName: "layout-diff.png",
        kind: "image",
      },
      {
        messageId: "QQ_TXT_MSG_3",
        msgIdx: "REFIDX_TXT_3",
        kind: "text",
      },
    ]);
  });

  it("retains message_reference and message_scene through QQGatewayClient into normalizeQqFrame", async () => {
    const httpServer = http.createServer((req, res) => {
      if (req.url === "/app/getAppAccessToken") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ access_token: "tok_gw_r41", expires_in: 7200 }));
        return;
      }
      if (req.url?.endsWith("/info")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ group_name: "测试研发群" }));
        return;
      }
      if (req.url?.endsWith("/bot_state")) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: "not found" }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const wss = new WebSocketServer({ server: httpServer });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => {
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    });

    wss.on("connection", (ws) => {
      ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } }));
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw)) as { op?: number };
        if (msg.op === 2) {
          ws.send(
            JSON.stringify({
              op: 0,
              s: 1,
              t: "READY",
              d: { session_id: "sess_r41", user: { username: "PenguinQQ" } },
            }),
          );
          ws.send(
            JSON.stringify({
              op: 0,
              s: 2,
              t: "GROUP_AT_MESSAGE_CREATE",
              d: {
                id: "GW_IN_1",
                group_openid: "GRP_GW_1",
                content: "这张对比图不错",
                author: { member_openid: "MEM_1" },
                message_reference: { message_id: "QQ_IMG_MSG_1" },
                message_scene: {
                  source: "default",
                  ext: ["ref_msg_idx=REFIDX_IMG_1", "msg_idx=REFIDX_GW_IN_1"],
                },
              },
            }),
          );
        }
      });
    });

    const addr = httpServer.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    let receivedResolve: ((p: WorldTransportInboundPayload) => void) | null = null;
    const receivedPromise = new Promise<WorldTransportInboundPayload>((resolve) => {
      receivedResolve = resolve;
    });

    const transport = new QQWorldTransport({
      botId: "1906706705",
      credentials: { appId: "1906706705", appSecret: "sec_gw" },
      endpoints: {
        apiBaseUrl: `http://127.0.0.1:${port}`,
        gatewayUrl: `ws://127.0.0.1:${port}`,
      },
      callbacks: {
        onInbound: async (payload) => {
          receivedResolve?.(payload);
        },
      },
    });
    cleanups.push(() => transport.stop());

    await transport.start();
    const inbound = await receivedPromise;
    const normalized = normalizeQqFrame(
      {
        platform: inbound.platform,
        botId: inbound.botId,
        scopeKey: inbound.scopeKey,
        frame: inbound.frame,
      },
      Date.now(),
    );

    expect(normalized.chatLabel).toBe("测试研发群");
    expect(normalized.quotedMessage).toEqual({
      id: "QQ_IMG_MSG_1",
      msgIdx: "REFIDX_IMG_1",
      text: "",
    });
    expect(normalized.metadata).toEqual({ msgIdx: "REFIDX_GW_IN_1" });
  });

  it("records per-image outbound platformMessageIds and enriches QQ ref_msg_idx quote into Agent inbound envelope", async () => {
    const tmpDir = makeTempDir("world-r41-quote-e2e-");
    const handle = openWorldDb({ dataRoot: tmpDir, skipMigration: true });
    const history = new MessagingHistoryRepo(handle.db);
    cleanups.push(() => handle.close());

    const scopeKey = "qq/1906706705/group/G_PR";
    history.setPolicy(scopeKey, { retain: true });

    const binding = {
      name: "qq-pr",
      scopeKey,
      platform: "qq" as const,
      botId: "1906706705",
      chatKind: "group" as const,
      chatLabel: "Full Stack",
      sessionId: "sess-pr-1",
      enabled: true,
      observe: false,
      retainHistory: true,
      on: "mention" as const,
      back: "reply" as const,
      emit: "final" as const,
      split: false,
      markdown: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const fakePort = {
      messagingHistory: history,
      transportSupervisor: {
        getTransport: () => ({}),
        sendMessage: async () => ({
          ok: true,
          remoteMessageId: "qq_text_001",
          msgIdx: "REFIDX_TEXT_001",
          platformMessageIds: [
            { messageId: "qq_text_001", msgIdx: "REFIDX_TEXT_001", kind: "text" as const },
            { messageId: "qq_img_186", msgIdx: "REFIDX_IMG_186", fileName: "pr186-siunitx-compare.png", kind: "image" as const },
            { messageId: "qq_img_188", msgIdx: "REFIDX_IMG_188", fileName: "pr188-mhchem-compare.png", kind: "image" as const },
          ],
          attachments: [
            { kind: "image" as const, label: "pr186-siunitx-compare.png", fileName: "pr186-siunitx-compare.png" },
            { kind: "image" as const, label: "pr188-mhchem-compare.png", fileName: "pr188-mhchem-compare.png" },
          ],
        }),
      },
      mounted: new Map(),
      outbox: [],
      wechatContextTokens: new Map(),
      now: () => Date.now(),
      log: () => {},
      bumpOutbound: () => {},
      recordActivity: () => ({}),
    };

    await deliverOutbound(fakePort as never, {
      binding,
      chatId: "G_PR",
      text: "已发 #186 和 #188 两张对比图",
      markdown: false,
    });

    const rawQuoted = normalizeQqFrame(
      {
        platform: "qq",
        botId: "1906706705",
        scopeKey,
        frame: {
          t: "GROUP_AT_MESSAGE_CREATE",
          d: {
            id: "qq_in_merge",
            group_openid: "G_PR",
            content: "这个效果不错啊，直接合并吧",
            author: { member_openid: "owner_1", username: "Helian Nuits" },
            message_scene: { ext: ["ref_msg_idx=REFIDX_IMG_186", "msg_idx=REFIDX_IN_MERGE"] },
          },
        },
      },
      Date.now(),
    );
    const enriched = enrichFrameQuotedMessage(history, scopeKey, rawQuoted);
    expect(enriched.quotedMessage).toEqual({
      id: "REFIDX_IMG_186",
      msgIdx: "REFIDX_IMG_186",
      senderName: "机器人回复",
      text: "",
      attachments: ["pr186-siunitx-compare.png"],
    });

    const records = await buildExternalInboundRecords({
      binding,
      frame: enriched,
      isTrustedController: () => true,
    });
    const env = JSON.parse((records?.[0]?.payload as { text?: string })?.text ?? "{}") as {
      text?: string;
      quotedMessage?: { attachments?: string[] };
    };
    expect(env.text).toContain("[引用回复 机器人回复: [附件: pr186-siunitx-compare.png]]");
    expect(env.quotedMessage?.attachments).toEqual(["pr186-siunitx-compare.png"]);

    // Verify SQLite fallback across fresh MessagingHistoryRepo instance (simulating server restart)
    const restartedHistory = new MessagingHistoryRepo(handle.db);
    const rawRestartQuoted = normalizeQqFrame(
      {
        platform: "qq",
        botId: "1906706705",
        scopeKey,
        frame: {
          t: "GROUP_AT_MESSAGE_CREATE",
          d: {
            id: "qq_in_after_restart",
            group_openid: "G_PR",
            content: "再看下原话",
            author: { member_openid: "owner_1" },
            message_reference: { message_id: "qq_text_001" },
          },
        },
      },
      Date.now(),
    );
    const enrichedAfterRestart = enrichFrameQuotedMessage(restartedHistory, scopeKey, rawRestartQuoted);
    expect(enrichedAfterRestart.quotedMessage?.text).toContain("#186");
    expect(enrichedAfterRestart.quotedMessage?.attachments).toEqual([
      "pr186-siunitx-compare.png",
      "pr188-mhchem-compare.png",
    ]);
  });
});
