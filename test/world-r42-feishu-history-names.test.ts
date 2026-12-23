import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FeishuWorldTransport } from "../src/transports/feishu/feishu-transport.js";

interface MockFeishuServer {
  baseUrl: string;
  botInfoCalls: number;
  memberCallsByChat: Map<string, number>;
  forbiddenChats: Set<string>;
  close(): Promise<void>;
}

async function startMockFeishuServer(): Promise<MockFeishuServer> {
  const memberCallsByChat = new Map<string, number>();
  const forbiddenChats = new Set<string>(["oc_forbidden_403"]);
  const state = { botInfoCalls: 0 };

  const server = http.createServer((req, res) => {
    const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const reqPath = parsedUrl.pathname;
    const replyJson = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };

    if (req.method === "POST" && reqPath === "/open-apis/auth/v3/tenant_access_token/internal") {
      replyJson(200, { code: 0, msg: "ok", tenant_access_token: "t-r42-token", expire: 7200 });
      return;
    }

    if (req.method === "GET" && reqPath === "/open-apis/bot/v3/info") {
      state.botInfoCalls += 1;
      replyJson(200, {
        code: 0,
        msg: "ok",
        bot: {
          app_name: "Penguin World Bot",
          open_id: "ou_bot_self_r42",
        },
      });
      return;
    }

    if (req.method === "GET" && reqPath === "/open-apis/im/v1/messages") {
      const containerId = parsedUrl.searchParams.get("container_id") ?? "";
      replyJson(200, {
        code: 0,
        msg: "ok",
        data: {
          items: [
            {
              message_id: `om_${containerId}_3`,
              msg_type: "text",
              create_time: "1710000003000",
              sender: { id: "ou_unknown_guest", id_type: "open_id", sender_type: "user" },
              body: { content: JSON.stringify({ text: "访客发言" }) },
            },
            {
              message_id: `om_${containerId}_2`,
              msg_type: "interactive",
              create_time: "1710000002000",
              sender: { id: "cli_r42_app", id_type: "app_id", sender_type: "app" },
              body: { content: JSON.stringify({ elements: [{ tag: "markdown", content: "收到，正在处理" }] }) },
            },
            {
              message_id: `om_${containerId}_1`,
              msg_type: "text",
              create_time: "1710000001000",
              sender: { id: "ou_shixp", id_type: "open_id", sender_type: "user" },
              body: { content: JSON.stringify({ text: "请帮我查一下部署状态" }) },
            },
          ],
        },
      });
      return;
    }

    const membersMatch = /^\/open-apis\/im\/v1\/chats\/([^/]+)\/members$/.exec(reqPath);
    if (req.method === "GET" && membersMatch) {
      const chatId = decodeURIComponent(membersMatch[1]!);
      memberCallsByChat.set(chatId, (memberCallsByChat.get(chatId) ?? 0) + 1);
      if (forbiddenChats.has(chatId)) {
        replyJson(403, { code: 99991672, msg: "no im:chat:readonly permission" });
        return;
      }
      replyJson(200, {
        code: 0,
        msg: "ok",
        data: {
          items: [
            { member_id: "ou_shixp", name: "石祥鹏" },
            { member_id: "ou_liming", open_id: "ou_liming_alt", name: "李明" },
          ],
          has_more: false,
        },
      });
      return;
    }

    replyJson(404, { code: 404, msg: `unhandled route ${req.method} ${reqPath}` });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    get botInfoCalls() {
      return state.botInfoCalls;
    },
    memberCallsByChat,
    forbiddenChats,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function createTransport(apiBaseUrl: string): FeishuWorldTransport {
  return new FeishuWorldTransport({
    botId: "cli_r42_app",
    credentials: { appId: "cli_r42_app", appSecret: "sec_r42_test" },
    endpoints: { apiBaseUrl },
    callbacks: { onInbound: () => undefined },
  });
}

describe("Round 42 C50: Feishu Remote History Speaker Real Names & Member TTL Cache", () => {
  let mock: MockFeishuServer;

  beforeEach(async () => {
    mock = await startMockFeishuServer();
  });

  afterEach(async () => {
    await mock.close();
  });

  it("populates bot display name for app messages and real member names for user messages", async () => {
    const transport = createTransport(mock.baseUrl);
    const probeRes = await transport.probe();
    expect(probeRes.ok).toBe(true);
    expect(mock.botInfoCalls).toBe(1);

    const hist = await transport.fetchHistory({
      scopeKey: "feishu/cli_r42_app/group/oc_r42_group",
      chatId: "oc_r42_group",
      chatKind: "group",
      limit: 10,
    });

    expect(hist.ok).toBe(true);
    expect(hist.source).toBe("remote");
    expect(hist.messages).toHaveLength(3);

    const [userMsg, botMsg, unknownMsg] = hist.messages;
    expect(userMsg).toMatchObject({
      eventId: "om_oc_r42_group_1",
      senderId: "ou_shixp",
      senderLabel: "石祥鹏",
      direction: "inbound",
      body: "请帮我查一下部署状态",
    });
    expect(botMsg).toMatchObject({
      eventId: "om_oc_r42_group_2",
      senderId: "cli_r42_app",
      senderLabel: "Penguin World Bot",
      direction: "outbound",
      body: "收到，正在处理",
    });
    expect(unknownMsg).toMatchObject({
      eventId: "om_oc_r42_group_3",
      senderId: "ou_unknown_guest",
      direction: "inbound",
      body: "访客发言",
    });
    expect(unknownMsg!.senderLabel).toBeUndefined();
    expect(mock.botInfoCalls).toBe(1);
    expect(mock.memberCallsByChat.get("oc_r42_group")).toBe(1);
  });

  it("caches chat member names across repeated fetchHistory calls within 5 minutes (only 1 /members HTTP call)", async () => {
    const transport = createTransport(mock.baseUrl);

    const first = await transport.fetchHistory({
      scopeKey: "feishu/cli_r42_app/group/oc_r42_cached",
      chatId: "oc_r42_cached",
      chatKind: "group",
      limit: 10,
    });
    const second = await transport.fetchHistory({
      scopeKey: "feishu/cli_r42_app/group/oc_r42_cached",
      chatId: "oc_r42_cached",
      chatKind: "group",
      limit: 10,
    });

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(first.messages[0]?.senderLabel).toBe("石祥鹏");
    expect(first.messages[1]?.senderLabel).toBe("Penguin World Bot");
    expect(second.messages[0]?.senderLabel).toBe("石祥鹏");
    expect(second.messages[1]?.senderLabel).toBe("Penguin World Bot");
    expect(mock.memberCallsByChat.get("oc_r42_cached")).toBe(1);
    expect(mock.botInfoCalls).toBe(1);
  });

  it("gracefully degrades on HTTP 403 from /chats/:id/members and applies error cooldown without failing history fetch", async () => {
    const transport = createTransport(mock.baseUrl);

    const first = await transport.fetchHistory({
      scopeKey: "feishu/cli_r42_app/group/oc_forbidden_403",
      chatId: "oc_forbidden_403",
      chatKind: "group",
      limit: 10,
    });
    const second = await transport.fetchHistory({
      scopeKey: "feishu/cli_r42_app/group/oc_forbidden_403",
      chatId: "oc_forbidden_403",
      chatKind: "group",
      limit: 10,
    });

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(first.messages[0]?.senderId).toBe("ou_shixp");
    expect(first.messages[0]?.senderLabel).toBeUndefined();
    expect(first.messages[1]?.senderId).toBe("cli_r42_app");
    expect(first.messages[1]?.senderLabel).toBe("Penguin World Bot");
    expect(first.messages[1]?.direction).toBe("outbound");
    expect(mock.memberCallsByChat.get("oc_forbidden_403")).toBe(1);
  });

  it("skips /chats/:id/members for private chats while still enriching bot display name", async () => {
    const transport = createTransport(mock.baseUrl);

    const hist = await transport.fetchHistory({
      scopeKey: "feishu/cli_r42_app/private/oc_private_dm",
      chatId: "oc_private_dm",
      chatKind: "private",
      limit: 10,
    });

    expect(hist.ok).toBe(true);
    expect(hist.messages[0]?.senderId).toBe("ou_shixp");
    expect(hist.messages[0]?.senderLabel).toBeUndefined();
    expect(hist.messages[1]?.senderLabel).toBe("Penguin World Bot");
    expect(mock.memberCallsByChat.get("oc_private_dm")).toBeUndefined();
  });
});
