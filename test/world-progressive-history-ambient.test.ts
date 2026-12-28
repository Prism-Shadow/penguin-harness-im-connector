/**
 * Progressive disclosure for `world_read_history` (default limit=8, self-reply folding,
 * long-body & long-eventId trimming, `detail: true` opt-in, `earliestSeq`/`hasMore`)
 * and bounded unread ambient context in inbound group envelopes.
 */
import { describe, expect, it } from "vitest";
import type { WorldBindingRecord, WorldHistoryMessage } from "../src/shared/vocabulary.js";
import { buildReadHistoryTool } from "../src/agent/tool-defs-read.js";
import type { WorldAgentToolsDeps } from "../src/agent/tool-guard.js";
import {
  buildExternalInboundRecords,
  formatUnreadAmbientGroupContext,
} from "../src/engine/inbound-envelope.js";

function makeBinding(overrides?: Partial<WorldBindingRecord>): WorldBindingRecord {
  return {
    name: "qq-prog-group",
    scopeKey: "qq/bot_demo/group/G_PROG",
    sessionId: "sess_prog_1",
    botId: "bot_demo",
    platform: "qq",
    chatKind: "group",
    chatLabel: "Demo Group",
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
    ...overrides,
  };
}

async function execReadHistory(
  deps: WorldAgentToolsDeps,
  sessionId: string,
  args: Record<string, unknown>,
) {
  const tool = buildReadHistoryTool(deps, { sessionId, agentId: "main", workspaceDir: "." });
  const execCtx = { toolCallId: "tc_hist", workspaceDir: ".", signal: new AbortController().signal };
  let raw = "";
  for await (const ev of tool.execute(args, execCtx)) {
    const p = ev.payload as { output?: unknown; text?: unknown } | undefined;
    if (typeof p?.output === "string") raw = p.output;
    else if (typeof p?.text === "string") raw = p.text;
  }
  return { raw, parsed: JSON.parse(raw) as Record<string, unknown> };
}

describe("Progressive disclosure for world_read_history", () => {
  it("defaults limit to 8, folds long outbound self-replies, strips 135-char eventIds & redundant senderIds, and exposes earliestSeq/hasMore", async () => {
    const binding = makeBinding();
    const longBotEssay = "看完了！这是一段完整的长篇分析报告。".repeat(120); // ~2160 chars
    const longUserMsg = "这是一段用户发来的长日志内容用于测试截断能力。".repeat(25); // ~550 chars
    const longQqEventId = `ROBOT1.0_${"A".repeat(130)}`;

    const allMsgs: WorldHistoryMessage[] = Array.from({ length: 12 }, (_, idx) => {
      const id = 101 + idx;
      const isBot = idx === 9 || idx === 11;
      return {
        id,
        scopeKey: binding.scopeKey,
        eventId: isBot ? longQqEventId : `ROBOT1.0_${String(id).padStart(120, "x")}`,
        platform: "qq",
        senderId: isBot ? "bot:qq:bot_demo" : `AABBCCDD0000000000000000000000${id}`,
        senderLabel: isBot ? "DemoBot" : `User${idx}`,
        direction: isBot ? "outbound" : "inbound",
        body: isBot ? longBotEssay : idx === 10 ? longUserMsg : `短消息 #${id}`,
        createdAtMs: 1_798_100_000_000 + idx * 1000,
      };
    });

    const receivedLimits: number[] = [];
    const deps = {
      worldState: {
        listBindings: () => [binding],
        listDiscoveredScopes: () => [],
      },
      messagingHistory: {},
      controller: {
        getActiveTriggerOrigin: () => undefined,
        getScopeHistory: async (_scopeKey: string, opts?: { limit?: number }) => {
          const lim = opts?.limit ?? 20;
          receivedLimits.push(lim);
          const slice = allMsgs.slice(-lim);
          return {
            source: "local_db" as const,
            sourceLabel: "本机局部记录",
            coverage: "partial" as const,
            complete: false,
            retained: true,
            count: allMsgs.length,
            latestSeq: allMsgs[allMsgs.length - 1]!.id,
            messages: slice,
          };
        },
      },
    } as unknown as WorldAgentToolsDeps;

    // 1. Default progressive call: limit=8, compact=true
    const compact = await execReadHistory(deps, binding.sessionId, {});
    expect(receivedLimits[0]).toBe(8);
    expect(compact.parsed.returned).toBe(8);
    expect(compact.parsed.detail).toBe(false);
    expect(compact.parsed.earliestSeq).toBe(105);
    expect(compact.parsed.hasMore).toBe(true);
    expect(String(compact.parsed.nextPageHint)).toContain("beforeSeq=105");

    const compactMsgs = compact.parsed.messages as Array<Record<string, unknown>>;
    const botRow = compactMsgs.find((m) => m.direction === "outbound")!;
    expect(String(botRow.body)).toContain("[self_reply,");
    expect(String(botRow.body)).toContain("detail=true");
    expect(botRow.eventId).toBeUndefined();
    expect(botRow.senderId).toBeUndefined();
    expect(botRow.senderLabel).toBe("DemoBot");

    const longUserRow = compactMsgs.find((m) => m.id === 111)!;
    expect(String(longUserRow.body)).toContain("[truncated,");
    expect(String(longUserRow.body).length).toBeLessThan(360);

    // 2. Opt-in detail=true restores full bodies, raw eventIds, and senderIds
    const detailed = await execReadHistory(deps, binding.sessionId, { limit: 8, detail: true });
    expect(detailed.parsed.detail).toBe(true);
    const detailMsgs = detailed.parsed.messages as Array<Record<string, unknown>>;
    const fullBotRow = detailMsgs.find((m) => m.direction === "outbound")!;
    expect(fullBotRow.body).toBe(longBotEssay);
    expect(fullBotRow.eventId).toBe(longQqEventId);
    expect(fullBotRow.senderId).toBe("bot:qq:bot_demo");

    // Verify dramatic payload savings (> 65% smaller on typical group history with bot essays)
    expect(compact.raw.length).toBeLessThan(detailed.raw.length * 0.35);
  });
});

describe("Bounded unread ambient group context in inbound envelopes", () => {
  it("formats at most 4 recent unread inbound messages after last bot reply, excluding current event & stale messages", () => {
    const nowMs = 1_798_200_000_000;
    const msgs = [
      { eventId: "e0", direction: "inbound", senderId: "u0", senderLabel: "OldUser", body: "早安", createdAtMs: nowMs - 20 * 60_000 },
      { eventId: "e1", direction: "outbound", senderId: "bot:qq:1", senderLabel: "DemoBot", body: "上一次机器人回复", createdAtMs: nowMs - 10 * 60_000 },
      { eventId: "e2", direction: "inbound", senderId: "u2", senderLabel: "Alice", body: "大家看下这个仓库", createdAtMs: nowMs - 5 * 60_000 },
      { eventId: "e3", direction: "inbound", senderId: "u3", senderLabel: "Bob", body: "感觉性能很强".repeat(25), createdAtMs: nowMs - 3 * 60_000 },
      { eventId: "e4", direction: "inbound", senderId: "u4", senderLabel: "Carol", body: "同意", createdAtMs: nowMs - 2 * 60_000 },
      { eventId: "e5", direction: "inbound", senderId: "u5", senderLabel: "Dave", body: "我也看看", createdAtMs: nowMs - 60_000 },
      { eventId: "e6", direction: "inbound", senderId: "u6", senderLabel: "Eve", body: "太强了", createdAtMs: nowMs - 30_000 },
      { eventId: "e_cur", direction: "inbound", senderId: "u2", senderLabel: "Alice", body: "你觉得呢", createdAtMs: nowMs },
    ];

    const formatted = formatUnreadAmbientGroupContext(msgs, "e_cur", nowMs);
    expect(formatted).not.toBeNull();
    // Should exclude e0 (before outbound), e1 (outbound), e2 (5th unread -> dropped by max 4), e_cur (current)
    expect(formatted).not.toContain("上一次机器人回复");
    expect(formatted).not.toContain("大家看下这个仓库");
    expect(formatted).not.toContain("你觉得呢");
    expect(formatted).toContain("Bob:");
    expect(formatted).toContain("Carol: 同意");
    expect(formatted).toContain("Dave: 我也看看");
    expect(formatted).toContain("Eve: 太强了");
    expect(formatted!.length).toBeLessThanOrEqual(520);

    // Returns null when no unread inbound messages exist after last outbound reply
    expect(formatUnreadAmbientGroupContext(msgs.slice(0, 2), "e_cur", nowMs)).toBeNull();
  });

  it("appends ambient snippet to envelope.text without disturbing prefix fields", async () => {
    const binding = makeBinding();
    const records = await buildExternalInboundRecords({
      binding,
      frame: {
        platform: "qq",
        botId: "bot_demo",
        chatKind: "group",
        chatId: "G_PROG",
        chatLabel: "Demo Group",
        eventId: "e_cur",
        senderId: "u_owner",
        senderLabel: "Owner",
        mentioned: true,
        text: "总结一下前面说的",
        attachments: [],
        historyAttachments: [],
        timestampMs: 1_798_200_000_000,
        rawFrame: {},
      },
      isTrustedController: () => true,
      getAmbientContext: () => "[近期旁听参考（最新 1 条未回复群聊，若仍缺上下文再调 world_read_history）:\n- Bob: 刚发了个新版本]",
    });
    expect(records).not.toBeNull();
    const env = JSON.parse(String((records![0]!.payload as { text?: string }).text)) as {
      world: number;
      text: string;
    };
    expect(env.world).toBe(1);
    expect(env.text).toContain("总结一下前面说的");
    expect(env.text).toContain("- Bob: 刚发了个新版本");
  });
});
