/**
 * Issue #9: QQ inbound `<faceType=...>` Base64 emoji tag decoding and `<@OPENID>` inline mention resolution.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openWorldDb, WorldStateRepo } from "../src/storage/index.js";
import { normalizeQqFrame, sanitizeQqProtocolTags } from "../src/engine/normalizers/qq.js";
import { resolveQqInlineMentions } from "../src/engine/speaker-labels.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

describe("Issue #9: QQ inbound protocol tag sanitization", () => {
  it("decodes <faceType=...,ext=base64> emoji tags cleanly in normalizeQqFrame", () => {
    const emptyTextB64 = Buffer.from(JSON.stringify({ text: "" }), "utf8").toString("base64");
    const smileTextB64 = Buffer.from(JSON.stringify({ text: "/微笑" }), "utf8").toString("base64");

    expect(sanitizeQqProtocolTags(`<faceType=6,faceId="0",ext="${emptyTextB64}">`)).toBe("[表情]");
    expect(sanitizeQqProtocolTags(`哈哈<faceType=1,faceId="14",ext="${smileTextB64}">不错`)).toBe("哈哈[微笑]不错");
    expect(sanitizeQqProtocolTags(`<faceType=6,faceId="0",ext="not-valid-json">`)).toBe("[表情]");

    const frame = normalizeQqFrame(
      {
        platform: "qq",
        botId: "1906706705",
        frame: {
          t: "GROUP_AT_MESSAGE_CREATE",
          d: {
            id: "m_face_1",
            group_openid: "G_QQ",
            content: `<@!BOT_SELF> <faceType=6,faceId="0",ext="${emptyTextB64}"> 看这个`,
            author: { member_openid: "u_1", username: "Helian" },
          },
        },
      },
      Date.now(),
    );
    expect(frame.text).toBe("[表情] 看这个");
  });

  it("resolves known <@OPENID> inline mentions via world_recent_speakers while preserving unknown IDs", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "world-issue9-qq-"));
    const handle = openWorldDb({ dataRoot: dir, skipMigration: true });
    const worldState = new WorldStateRepo(handle.db);
    cleanups.push(() => {
      handle.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    worldState.upsertRecentSpeaker({
      platform: "qq",
      botId: "1906706705",
      senderId: "26D0BFA6F6D7C4BD980780BBA96237C1",
      senderLabel: "今天早睡了吗",
      scopeKey: "qq/1906706705/group/G_QQ",
      chatLabel: "研发群",
    });

    expect(
      resolveQqInlineMentions(
        worldState,
        "1906706705",
        "<@26D0BFA6F6D7C4BD980780BBA96237C1> 这个是 argon <@UNKNOWN_OPENID_999>",
      ),
    ).toBe("@今天早睡了吗 这个是 argon <@UNKNOWN_OPENID_999>");
  });
});
