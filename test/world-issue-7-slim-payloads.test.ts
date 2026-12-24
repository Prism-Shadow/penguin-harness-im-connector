/**
 * Issue #7: Slim `world_send_message` and `world_read_history` LLM response payloads,
 * while strictly preserving `transportDelivered` / `transportError` on live transport failures.
 */
import { describe, expect, it } from "vitest";
import { buildSendMessageTool } from "../src/agent/tool-defs-messaging.js";
import { buildReadHistoryTool } from "../src/agent/tool-defs-read.js";
import type { WorldAgentToolsDeps } from "../src/agent/tool-guard.js";
import type { WorldBindingRecord } from "../src/shared/vocabulary.js";

function makeBinding(): WorldBindingRecord {
  return {
    name: "qq-b-slim",
    scopeKey: "qq/bot_qq_demo/group/G_SLIM",
    sessionId: "sess-slim-1",
    botId: "bot_qq_demo",
    platform: "qq",
    chatKind: "group",
    chatLabel: "测试群",
    enabled: true,
    observe: false,
    retainHistory: true,
    on: "mention",
    back: "reply",
    emit: "final",
    split: false,
    markdown: false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

describe("Issue #7: Slim world_send_message & world_read_history LLM payloads", () => {
  it("omits echoed outbound text & verbose delivery audit fields on send, and strips redundant per-message scopeKey/platform on both history paths", async () => {
    const binding = makeBinding();
    const longBody = "这是一段很长的回复内容".repeat(200);
    const deps = {
      worldState: {
        listBindings: () => [binding],
        listDiscoveredScopes: () => [],
      },
      messagingHistory: {
        query: () => ({
          retained: true,
          count: 1,
          latestSeq: 7,
          messages: [
            {
              id: 7,
              scopeKey: binding.scopeKey,
              eventId: "ev_fallback_7",
              platform: "qq" as const,
              senderId: "u_fallback",
              senderLabel: "Bob",
              direction: "inbound" as const,
              body: "fallback message",
              createdAtMs: 1798000000000,
            },
          ],
        }),
      },
      controller: {
        getActiveTriggerOrigin: () => ({
          tier: "trusted_controller" as const,
          platform: "qq" as const,
          botId: "bot_qq_demo",
          scopeKey: binding.scopeKey,
          chatKind: "group" as const,
          chatLabel: binding.chatLabel,
          senderId: "owner_1",
          eventId: "evt_1",
          startedAtMs: Date.now(),
        }),
        sendProactiveMessage: async () => ({
          ok: true,
          reason: "sent",
          receipt: {
            id: "out_abc123",
            scopeKey: binding.scopeKey,
            platform: "qq" as const,
            botId: "bot_qq_demo",
            chatId: "G_SLIM",
            sessionId: binding.sessionId,
            text: longBody,
            markdown: false,
            deliveredAt: "2026-12-24T06:00:00.000Z",
            remoteMessageId: "qq_remote_99",
            transportDelivered: true,
          },
          delivery: { id: "del_huge", state: "delivered", reason: "verbose audit text", history: ["a", "b"] },
        }),
        getScopeHistory: async () => ({
          source: "local_db" as const,
          coverage: "partial" as const,
          complete: false,
          scopeKey: binding.scopeKey,
          retained: true,
          count: 1,
          latestSeq: 42,
          messages: [
            {
              id: 42,
              scopeKey: binding.scopeKey,
              eventId: "ev_42",
              platform: "qq" as const,
              senderId: "u_1",
              senderLabel: "Alice",
              direction: "inbound" as const,
              body: "hello",
              createdAtMs: 1798000000000,
            },
          ],
        }),
      },
    } as unknown as WorldAgentToolsDeps;

    const ctx = { sessionId: binding.sessionId, agentId: "main", workspaceDir: process.cwd() };
    const execCtx = { toolCallId: "tc_1", workspaceDir: process.cwd(), signal: new AbortController().signal };

    const sendTool = buildSendMessageTool(deps, ctx);
    let sendJson = "";
    for await (const ev of sendTool.execute({ text: longBody }, execCtx)) {
      const p = ev.payload as { output?: unknown; text?: unknown } | undefined;
      if (typeof p?.output === "string") sendJson = p.output;
      else if (typeof p?.text === "string") sendJson = p.text;
    }
    const sendParsed = JSON.parse(sendJson) as {
      ok: boolean;
      hint?: string;
      receipt?: Record<string, unknown>;
      delivery?: Record<string, unknown>;
    };
    expect(sendParsed.ok).toBe(true);
    expect(sendParsed.hint).toContain("NO_REPLY");
    expect(sendParsed.receipt?.id).toBe("out_abc123");
    expect(sendParsed.receipt?.remoteMessageId).toBe("qq_remote_99");
    expect(sendParsed.receipt?.transportDelivered).toBe(true);
    expect(sendParsed.receipt?.text).toBeUndefined();
    expect(sendParsed.delivery?.id).toBe("del_huge");
    expect(sendParsed.delivery?.state).toBe("delivered");
    expect(sendParsed.delivery?.history).toBeUndefined();
    expect(sendJson.length).toBeLessThan(480);

    // Controller history path
    const readTool = buildReadHistoryTool(deps, ctx);
    let histJson = "";
    for await (const ev of readTool.execute({ limit: 10 }, execCtx)) {
      const p = ev.payload as { output?: unknown; text?: unknown } | undefined;
      if (typeof p?.output === "string") histJson = p.output;
      else if (typeof p?.text === "string") histJson = p.text;
    }
    const histParsed = JSON.parse(histJson) as { platform?: string; messages: Array<Record<string, unknown>> };
    expect(histParsed.platform).toBe("qq");
    expect(histParsed.messages).toHaveLength(1);
    expect(histParsed.messages[0]?.scopeKey).toBeUndefined();
    expect(histParsed.messages[0]?.platform).toBeUndefined();
    expect(histParsed.messages[0]?.senderLabel).toBe("Alice");

    // Fallback messagingHistory.query path (without controller.getScopeHistory)
    const fallbackDeps = {
      ...deps,
      controller: { getActiveTriggerOrigin: deps.controller.getActiveTriggerOrigin },
    } as unknown as WorldAgentToolsDeps;
    const fallbackReadTool = buildReadHistoryTool(fallbackDeps, ctx);
    let fbJson = "";
    for await (const ev of fallbackReadTool.execute({ limit: 10 }, execCtx)) {
      const p = ev.payload as { output?: unknown; text?: unknown } | undefined;
      if (typeof p?.output === "string") fbJson = p.output;
      else if (typeof p?.text === "string") fbJson = p.text;
    }
    const fbParsed = JSON.parse(fbJson) as { platform?: string; messages: Array<Record<string, unknown>> };
    expect(fbParsed.platform).toBe("qq");
    expect(fbParsed.messages[0]?.scopeKey).toBeUndefined();
    expect(fbParsed.messages[0]?.platform).toBeUndefined();
    expect(fbParsed.messages[0]?.senderLabel).toBe("Bob");
  });

  it("preserves transportDelivered=false & transportError and suppresses NO_REPLY hint / replied=true on live transport failure", async () => {
    const binding = makeBinding();
    const replyMarks: Array<boolean | undefined> = [];
    const deps = {
      worldState: {
        listBindings: () => [binding],
        listDiscoveredScopes: () => [],
      },
      messagingHistory: {},
      controller: {
        getActiveTriggerOrigin: () => ({
          tier: "trusted_controller" as const,
          platform: "qq" as const,
          botId: "bot_qq_demo",
          scopeKey: binding.scopeKey,
          chatKind: "group" as const,
          chatLabel: binding.chatLabel,
          senderId: "owner_1",
          eventId: "evt_fail",
          startedAtMs: Date.now(),
        }),
        markTurnUserVisibleReply: (_sid?: string, _sk?: string, opts?: { replied?: boolean }) => {
          replyMarks.push(opts?.replied);
        },
        sendProactiveMessage: async () => ({
          ok: true,
          reason: "HTTP 403 Resource not accessible by integration",
          receipt: {
            id: "out_fail_403",
            scopeKey: binding.scopeKey,
            platform: "qq" as const,
            botId: "bot_qq_demo",
            chatId: "G_SLIM",
            sessionId: binding.sessionId,
            text: "failed text",
            markdown: false,
            deliveredAt: "2026-12-24T06:00:00.000Z",
            transportDelivered: false,
            transportError: "HTTP 403 Resource not accessible by integration",
          },
        }),
      },
    } as unknown as WorldAgentToolsDeps;

    const sendTool = buildSendMessageTool(deps, {
      sessionId: binding.sessionId,
      agentId: "main",
      workspaceDir: process.cwd(),
    });
    let outJson = "";
    for await (const ev of sendTool.execute(
      { text: "comment" },
      { toolCallId: "tc_fail", workspaceDir: process.cwd(), signal: new AbortController().signal },
    )) {
      const p = ev.payload as { output?: unknown; text?: unknown } | undefined;
      if (typeof p?.output === "string") outJson = p.output;
      else if (typeof p?.text === "string") outJson = p.text;
    }
    const parsed = JSON.parse(outJson) as {
      ok: boolean;
      hint?: string;
      reason?: string;
      receipt?: { transportDelivered?: boolean; transportError?: string };
    };
    expect(parsed.receipt?.transportDelivered).toBe(false);
    expect(parsed.receipt?.transportError).toContain("403");
    expect(parsed.hint).toBeUndefined();
    expect(parsed.reason).toContain("403");
    expect(replyMarks).toEqual([false]); // pre-send reset only; never marked replied=true
  });
});
