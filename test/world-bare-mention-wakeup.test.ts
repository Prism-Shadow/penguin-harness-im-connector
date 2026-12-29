/**
 * Bare @mention wake-up & history recording across all IM platforms (QQ / Feishu / Discord / Telegram).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MessagingHistoryRepo, openWorldDb } from "../src/storage/index.js";
import { recordInboundHistory } from "../src/engine/delivery-checked.js";
import {
  BARE_MENTION_ENVELOPE_TEXT,
  buildExternalInboundRecords,
} from "../src/engine/inbound-envelope.js";
import type { NormalizedFrame } from "../src/engine/runtime-bridge.js";
import type { WorldBindingRecord, WorldPlatform } from "../src/shared/vocabulary.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()!();
  }
});

function makeBinding(platform: WorldPlatform): WorldBindingRecord {
  return {
    name: `b-${platform}`,
    platform,
    botId: "bot-1",
    chatKind: "group",
    scopeKey: `${platform}/bot-1/group/g1`,
    chatLabel: "测试群",
    sessionId: "sess-1",
    enabled: true,
    on: "mention",
    back: "reply",
    emit: "final",
    observe: false,
    split: false,
    markdown: true,
    retainHistory: true,
    createdAt: "2026-12-29T00:00:00.000Z",
    updatedAt: "2026-12-29T00:00:00.000Z",
  };
}

function makeFrame(
  platform: WorldPlatform,
  overrides?: Partial<NormalizedFrame>,
): NormalizedFrame {
  return {
    platform,
    botId: "bot-1",
    chatKind: "group",
    chatId: "g1",
    chatLabel: "测试群",
    eventId: `evt_${platform}_1`,
    senderId: "u_1",
    senderLabel: "老鸽",
    mentioned: true,
    text: "",
    attachments: [],
    historyAttachments: [],
    timestampMs: 1_798_532_347_000,
    rawFrame: {},
    ...overrides,
  };
}

describe("Bare @mention wake-up & history recording", () => {
  it.each(["qq", "feishu", "discord", "telegram"] as const)(
    "builds an envelope with placeholder text + ambientContext for bare @mention on %s",
    async (platform) => {
      const binding = makeBinding(platform);
      const frame = makeFrame(platform, { text: "   ", mentioned: true });
      const records = await buildExternalInboundRecords({
        binding,
        frame,
        isTrustedController: () => false,
        getAmbientContext: () => ({
          notice: "Recent unread group chatter for background context only.",
          messages: [
            { sender: "少游", trustTier: "untrusted_member", body: "刚聊到浏览器插件" },
          ],
        }),
      });

      expect(records).not.toBeNull();
      expect(records!.length).toBe(1);
      const payload = records![0]!.payload as { text?: string };
      const parsed = JSON.parse(payload.text ?? "{}") as {
        text?: string;
        origin?: { mentioned?: boolean };
        ambientContext?: { messages?: Array<{ body: string }> };
      };
      expect(parsed.text).toBe(BARE_MENTION_ENVELOPE_TEXT);
      expect(parsed.origin?.mentioned).toBe(true);
      expect(parsed.ambientContext?.messages?.[0]?.body).toBe("刚聊到浏览器插件");
    },
  );

  it("still returns null for empty non-mention messages without attachments or quotes", async () => {
    const binding = makeBinding("qq");
    const frame = makeFrame("qq", { text: "   ", mentioned: false });
    const records = await buildExternalInboundRecords({
      binding,
      frame,
      isTrustedController: () => false,
    });
    expect(records).toBeNull();
  });

  it("records [@提及] in local history for bare @mentions while skipping empty non-mentions", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "world-bare-mention-"));
    const handle = openWorldDb({ dataRoot: dir, skipMigration: true });
    cleanups.push(() => {
      handle.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const history = new MessagingHistoryRepo(handle.db);
    const binding = makeBinding("qq");
    history.setPolicy(binding.scopeKey, { retain: true });

    recordInboundHistory(history, binding.scopeKey, makeFrame("qq", { eventId: "e_unmentioned", text: "   ", mentioned: false }), binding);
    recordInboundHistory(history, binding.scopeKey, makeFrame("qq", { eventId: "e_mentioned", text: "   ", mentioned: true }), binding);

    const rows = history.query(binding.scopeKey, { limit: 10 }).messages;
    expect(rows.map((r) => ({ eventId: r.eventId, body: r.body }))).toEqual([
      { eventId: "e_mentioned", body: "[@提及]" },
    ]);
  });
});
