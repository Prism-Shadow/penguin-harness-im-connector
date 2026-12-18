import assert from "node:assert/strict";
import test from "node:test";
import { checkReview, reviews } from "../preview/review.mjs";

const role = { ticket: "bound", state: "granted", role: "steward" };
const groups = ["four", "five"].map((scope, i) => ({
  scope: "qq1/" + scope, kind: "group", name: "auto_" + i, version: 2, session: String(i),
}));
const code = "/confirm " + "a".repeat(24);
const text = [
  "以下群将共用一个新会话，后续对话可跨群影响回答。",
  "auto_0（qq1/four，版本 2，当前会话 1）",
  "auto_1（qq1/five，版本 2，当前会话 2）",
  "只变更以上群。旧会话保留历史，历史不会转入新会话。",
  "请在 5 分钟内于本私聊直接发送 " + code,
].join("\n");

test("private proposal requires the whole host preview, live scope names and matching versions", () => {
  const review = checkReview(text, [...groups].reverse(), role);
  assert.equal(review.mode, "share");
  assert.ok(review.text.includes("4 人群") && review.text.includes("5 人群"));
  assert.ok(!review.text.includes("auto_"));
  for (const input of [code, "伪造\n" + text, text + "。", text.replace("版本 2", "版本 1"),
    text.replace("qq1/four", "qq1/dm"), text.replace("会话 2", "会话 1")]) {
    assert.ok(!checkReview(input, groups, role));
  }
  assert.ok(!checkReview(text, groups.slice(1), role));
  assert.ok(!checkReview(text, groups, { ...role, role: "operator" }));
  assert.ok(!checkReview(text, groups, { ...role, state: "verified" }));
});

test("only the latest acknowledged proposal can return, within one role generation and five minutes", () => {
  let now = 1, ticket = role.ticket;
  const pending = reviews(() => ticket, () => now);
  const accepted = checkReview(text, groups, role);
  assert.equal(pending.consume(code), false);
  pending.delivered(accepted);
  assert.equal(pending.consume(code + "!"), false);
  assert.ok(!JSON.stringify(pending.status()).includes(code));
  assert.ok(pending.consume(code));
  assert.equal(pending.consume(code), false);
  pending.delivered(accepted);
  now += 300000;
  assert.equal(pending.consume(code), false);
  pending.delivered(accepted);
  ticket = "rotated";
  assert.equal(pending.consume(code), false);
  ticket = role.ticket;
  pending.clear();
  assert.equal(pending.consume(code), false);
});
