/**
 * Progressive disclosure for `world_read_history` (default limit=8, self-reply folding,
 * long-body & long-eventId trimming, `detail: true` opt-in, `earliestSeq`/`hasMore`)
 * and bounded unread ambient context in inbound group envelopes.
 */
import { describe, expect, it } from "vitest";
import type { WorldBindingRecord, WorldHistoryMessage } from "../src/shared/vocabulary.js";
import { buildReadHistoryTool } from "../src/agent/tool-defs-read.js";
import type { WorldAgentToolsDeps } from "../src/agent/tool-guard.js";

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
