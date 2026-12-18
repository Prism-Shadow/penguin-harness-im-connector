import { expect, it, vi } from "vitest";
// @ts-expect-error The standalone lab has no declaration file.
import { fieldTargets, fieldSession, fieldPreview, plainMatch } from "./field-session.mjs";

const a = { openid: "one", senderOpenid: "first" };
const b = { openid: "two", senderOpenid: "second" };
const dm = { openid: "one", senderOpenid: "one" };

it("keeps the DM distinct from a group, even with identical openids", () => {
  const targets = fieldTargets({ a, b, dm });
  expect(targets.dm).toEqual({ kind: "c2c", ...dm });
  expect(targets.a).toEqual({ kind: "group", ...a });
  expect(() => fieldTargets({ a, b: a, dm })).toThrow();
  expect(() => fieldTargets({ a, b, dm: a })).toThrow();
});

it("never opens a gateway when the run lacks explicit mode or has been cancelled", async () => {
  const dial = vi.fn();
  const base = {
    targets: { a, b, dm },
    op: vi.fn(),
    dial,
    appId: "42",
    client: { permissions: vi.fn(), sendMessage: vi.fn(), prepareMedia: vi.fn() },
  };
  await expect(fieldSession(base)).rejects.toThrow("field_check_failed");
  await expect(
    fieldSession({ ...base, mode: "mock", signal: AbortSignal.abort() }),
  ).rejects.toThrow("field_check_failed");
  expect(dial).not.toHaveBeenCalled();
  expect(base.op).not.toHaveBeenCalled();
});

it("observes only a bare normalized control in the selected group", () => {
  const event = {
    ...b,
    kind: "group",
    full: true,
    mentioned: false,
    messageId: "m",
    content: "B00",
  };
  expect(plainMatch(event, b, "B00")).toBe(true);
  expect(plainMatch(event, a, "B00")).toBe(false);
  for (const patch of [
    { content: " B00" },
    { content: "B00!" },
    { senderOpenid: "other" },
    { messageId: "" },
    { quoted: "B00" },
    { attachments: [] },
    { original: true },
    { full: false },
    { mentioned: true },
  ])
    expect(plainMatch({ ...event, ...patch }, b, "B00")).toBe(false);
});

it("matches the whole proposal, with the same scope order and version as the host", () => {
  expect(
    fieldPreview({
      a: { name: "auto_2", scope: "qq1/a", version: 3 },
      b: { name: "auto_1", scope: "qq1/b", version: 1 },
    }),
  ).toBe(
    [
      "以下群将共用一个新会话，后续对话可跨群影响回答。",
      "auto_1（qq1/b，版本 1，当前会话 1）",
      "auto_2（qq1/a，版本 3，当前会话 2）",
      "只变更以上群。旧会话保留历史，历史不会转入新会话。",
      "请在 5 分钟内于本私聊直接发送 /confirm ",
    ].join("\n"),
  );
});
