/**
 * Issue #9: QQ inbound `<faceType=...>` Base64 emoji tag decoding and `<@OPENID>` inline mention resolution.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AmspRecord } from "@prismshadow/penguin-core";
import { MessagingHistoryRepo, openWorldDb, WorldStateRepo } from "../src/storage/index.js";
import { normalizeQqFrame, sanitizeQqProtocolTags } from "../src/engine/normalizers/qq.js";
import { resolveQqInlineMentions } from "../src/engine/speaker-labels.js";
import {
  WorldLiveController,
  type WorldChannelEvent,
  type WorldChannelsPort,
  type WorldTaskRunnerPort,
} from "../src/engine/index.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "world-issue9-qq-"));
  cleanups.push(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors on Windows
    }
  });
  return dir;
}

describe("Issue #9: QQ inbound protocol tag sanitization", () => {
  it("decodes <faceType=...,ext=base64> tags (case-insensitive, sanitized, and in quoted messages)", () => {
    const emptyTextB64 = Buffer.from(JSON.stringify({ text: "" }), "utf8").toString("base64");
    const smileTextB64 = Buffer.from(JSON.stringify({ text: "/微笑" }), "utf8").toString("base64");
    const noisyTextB64 = Buffer.from(JSON.stringify({ text: "/开心]\n换行" }), "utf8").toString("base64");

    expect(sanitizeQqProtocolTags(`<faceType=6,faceId="0",ext="${emptyTextB64}">`)).toBe("[表情]");
    expect(sanitizeQqProtocolTags(`哈哈<FACETYPE=1,faceId="14",ext="${smileTextB64}">不错`)).toBe("哈哈[微笑]不错");
    expect(sanitizeQqProtocolTags(`<faceType=1,faceId="9",ext="${noisyTextB64}">`)).toBe("[开心 换行]");
    expect(sanitizeQqProtocolTags(`<faceType=6,faceId="0",ext="not-valid-json">`)).toBe("[表情]");

    const frame = normalizeQqFrame(
      {
        platform: "qq",
        botId: "bot_qq_demo",
        frame: {
          t: "GROUP_AT_MESSAGE_CREATE",
          d: {
            id: "m_face_1",
            group_openid: "G_DEMO_1",
            content: `<@!BOT_SELF> <faceType=6,faceId="0",ext="${emptyTextB64}"> 看这个`,
            author: { member_openid: "U_ALICE_001", username: "Alice" },
            referenced_message: {
              id: "m_prev_1",
              content: `早安<faceType=1,faceId="14",ext="${smileTextB64}">`,
              author: { username: "Bob" },
            },
          },
        },
      },
      Date.now(),
    );
    expect(frame.text).toBe("[表情] 看这个");
    expect(frame.quotedMessage?.text).toBe("早安[微笑]");
  });

  it("resolves <@OPENID> via world_recent_speakers, prioritizes same scopeKey, and preserves unknown IDs", () => {
    const dir = createTempDir();
    const handle = openWorldDb({ dataRoot: dir, skipMigration: true });
    const worldState = new WorldStateRepo(handle.db);
    cleanups.push(() => handle.close());

    const openId = "AABBCCDD11223344556677889900FFEE";
    const otherScopeOpenId = "11223344556677889900AABBCCDDEEFF";

    worldState.upsertRecentSpeaker({
      platform: "qq",
      botId: "bot_qq_demo",
      senderId: openId,
      senderLabel: "GroupA_Nick",
      scopeKey: "qq/bot_qq_demo/group/G_A",
      chatLabel: "Group A",
    });
    worldState.upsertRecentSpeaker({
      platform: "qq",
      botId: "bot_qq_demo",
      senderId: otherScopeOpenId,
      senderLabel: "Charlie",
      scopeKey: "qq/bot_qq_demo/group/G_B",
      chatLabel: "Group B",
    });

    expect(
      resolveQqInlineMentions(
        worldState,
        "qq/bot_qq_demo/group/G_A",
        "bot_qq_demo",
        `<@${openId}> 和 <@${otherScopeOpenId}> 还有 <@UNKNOWN_OPENID_999>`,
      ),
    ).toBe("@GroupA_Nick 和 @Charlie 还有 <@UNKNOWN_OPENID_999>");

    // Same-scope preference even if a different-scope entry appears earlier in speaker list
    const fakeState = {
      listRecentSpeakers: () => [
        {
          platform: "qq",
          botId: "bot_qq_demo",
          senderId: openId,
          senderLabel: "GroupB_Nick",
          scopeKey: "qq/bot_qq_demo/group/G_B",
          chatLabel: "Group B",
          messageCount: 5,
          lastSeenAt: "2026-12-24T00:00:00Z",
        },
        {
          platform: "qq",
          botId: "bot_qq_demo",
          senderId: openId,
          senderLabel: "GroupA_Nick",
          scopeKey: "qq/bot_qq_demo/group/G_A",
          chatLabel: "Group A",
          messageCount: 1,
          lastSeenAt: "2026-12-23T00:00:00Z",
        },
      ],
    } as unknown as WorldStateRepo;
    expect(
      resolveQqInlineMentions(fakeState, "qq/bot_qq_demo/group/G_A", "bot_qq_demo", `<@${openId}>`),
    ).toBe("@GroupA_Nick");
  });

  it("end-to-end WorldLiveController.ingestFrame resolves QQ inline mentions (including same-turn self-mention)", async () => {
    const dir = createTempDir();
    const handle = openWorldDb({ dataRoot: dir, skipMigration: true });
    const worldState = new WorldStateRepo(handle.db);
    const history = new MessagingHistoryRepo(handle.db);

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

    const capturedTexts: string[] = [];
    const runner: WorldTaskRunnerPort = {
      statusOf: () => "idle",
      keepLoaded: () => {},
      async startTask(sessionId: string, input: AmspRecord[]) {
        const text = input
          .map((r) => ((r.payload as { text?: string } | undefined)?.text ?? ""))
          .filter(Boolean)
          .join("\n");
        capturedTexts.push(text);
        setTimeout(() => {
          const subs = [...(listeners.get(sessionId) ?? [])];
          for (const evt of [
            { event: "server_event", data: JSON.stringify({ type: "task_state", state: "running" }) },
            { event: "message", data: JSON.stringify({ type: "model_msg", payload: { type: "text", role: "assistant", text: "NO_REPLY" } }) },
            { event: "server_event", data: JSON.stringify({ type: "task_state", state: "idle" }) },
          ]) {
            for (const fn of subs) fn(evt);
          }
        }, 5);
        return { sessionId, queued: false };
      },
    };

    const controller = new WorldLiveController({
      worldState,
      messagingHistory: history,
      runner,
      channels,
      dataRoot: dir,
    });
    cleanups.push(async () => {
      await controller.stopAsync();
      handle.close();
    });
    controller.start();

    const scopeKey = "qq/bot_qq_demo/group/G_E2E";
    worldState.upsertAccount({
      platform: "qq",
      botId: "bot_qq_demo",
      name: "DemoBot",
      botLabel: "DemoBot",
      agentId: "agent_demo",
      enabled: true,
      config: { trustedSenders: ["U_ALICE_0001"] },
    });
    worldState.upsertBinding({
      name: "Demo Group",
      scopeKey,
      platform: "qq",
      botId: "bot_qq_demo",
      chatKind: "group",
      chatLabel: "Demo Group",
      sessionId: "sess_qq_e2e",
      on: "mention",
      enabled: true,
    });
    worldState.upsertRecentSpeaker({
      platform: "qq",
      botId: "bot_qq_demo",
      senderId: "U_BOB_99887766",
      senderLabel: "Bob",
      scopeKey,
      chatLabel: "Demo Group",
    });

    await controller.ingestFrame({
      platform: "qq",
      botId: "bot_qq_demo",
      frame: {
        t: "GROUP_AT_MESSAGE_CREATE",
        d: {
          id: "msg_e2e_1",
          group_openid: "G_E2E",
          content: "<@!BOT_SELF> 帮我看下 <@U_BOB_99887766> 和 <@U_ALICE_0001> 发的记录",
          author: { member_openid: "U_ALICE_0001", username: "Alice" },
        },
      },
    });

    expect(capturedTexts.length).toBe(1);
    expect(capturedTexts[0]).toContain("帮我看下 @Bob 和 @Alice 发的记录");
    expect(capturedTexts[0]).not.toContain("<@U_BOB_99887766>");
    expect(capturedTexts[0]).not.toContain("<@U_ALICE_0001>");

    // Real QQ GROUP_AT_MESSAGE_CREATE where Tencent already stripped `@bot`, leaving
    // `<@MEMBER_32HEX> 他是谁` at the very start of `d.content` must NOT be eaten!
    const memberOpenId = "AABBCCDD11223344556677889900FFEE";
    worldState.upsertRecentSpeaker({
      platform: "qq",
      botId: "bot_qq_demo",
      senderId: memberOpenId,
      senderLabel: "Shaoyou",
      scopeKey,
      chatLabel: "Demo Group",
    });

    // Wait for first turn mock timeout (5ms) to release FIFO session lock before second turn.
    await new Promise((r) => setTimeout(r, 30));

    await controller.ingestFrame({
      platform: "qq",
      botId: "bot_qq_demo",
      waitForReplyMs: 1_000,
      frame: {
        t: "GROUP_AT_MESSAGE_CREATE",
        d: {
          id: "msg_e2e_leading_member",
          group_openid: "G_E2E",
          content: ` <@${memberOpenId}> 他是谁`,
          author: { member_openid: "U_ALICE_0001", username: "Alice" },
        },
      },
    });
    expect(capturedTexts.length).toBe(2);
    expect(capturedTexts[1]).toContain("@Shaoyou 他是谁");
    expect(capturedTexts[1]).not.toContain(memberOpenId);

    // Double leading mention (`<@!bot> <@MEMBER_32HEX> 他是谁`) strips ONLY the bot mention.
    const doubleFrame = normalizeQqFrame(
      {
        platform: "qq",
        botId: "bot_qq_demo",
        frame: {
          t: "GROUP_AT_MESSAGE_CREATE",
          d: {
            id: "msg_double_mention",
            group_openid: "G_E2E",
            content: `<@!bot_qq_demo> <@${memberOpenId}> 他是谁`,
            mentions: [{ id: "bot_qq_demo", is_you: true }],
            author: { member_openid: "U_ALICE_0001", username: "Alice" },
          },
        },
      },
      Date.now(),
    );
    expect(doubleFrame.text).toBe(`<@${memberOpenId}> 他是谁`);
  });
});
