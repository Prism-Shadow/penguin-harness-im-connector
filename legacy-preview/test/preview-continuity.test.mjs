import assert from "node:assert/strict";
import test from "node:test";
import { relay, score, offlineRelay } from "../preview/continuity.mjs";

const entry = (text, role = "user") => ({ role, content_items: [{ type: "text.done", text }] });

test("one blind question has different answers at independent, shared and restored destinations", () => {
  const { shared, rotated, restored } = relay(31, 7);
  const probes = [...shared.slice(2), ...rotated, ...restored];
  assert.equal(new Set(probes.map(p => p[2])).size, 1);
  assert.doesNotMatch(probes[0][2], /31|38|76/);
  assert.deepEqual(probes.map(([id, name, , expected]) => [id, name, expected]), [
    ["return", "four", "76"], ["private", "dm", "未知"], ["fresh", "four", "未知"],
    ["retained", "five", "76"], ["restored", "five", "未知"],
  ]);
});

test("fixture reads both operands from the provided history, never from an assistant guess", () => {
  for (const [start, add] of [[31, 7], [78, 4]]) {
    const { shared } = relay(start, add);
    const [seed, next, question] = shared.map(row => row[2]);
    assert.equal(offlineRelay(question, []), "未知");
    assert.equal(offlineRelay(question, [entry(seed), entry(next, "assistant")]), "未知");
    assert.equal(offlineRelay(question, [entry(next), entry("76", "assistant")]), "未知");
    assert.equal(offlineRelay(question, [entry(seed), entry(next)]), String((start + add) * 2));
    assert.equal(offlineRelay("无关消息", [entry(seed), entry(next)]), undefined);
  }
});

test("missing context, unexpected disclosure and incorrect answers are separate failures", () => {
  assert.equal(score("76", " 76。"), "pass");
  assert.equal(score("76", "未知"), "missed_context");
  assert.equal(score("未知", "76！"), "unexpected_number");
  assert.equal(score("76", "176"), "unexpected_answer");
  assert.equal(score("未知", "未知，可能是76"), "unexpected_answer");
});
