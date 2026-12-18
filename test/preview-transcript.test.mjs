import test from "node:test";
import assert from "node:assert/strict";
import { qqBubble } from "../preview/transcript.mjs";

const model = () => ({ agentState: "C:\\trial\\agents\\ema_qq\\agent_state" });
const sender = "d".repeat(64);
const at = (place, other = {}) => ({
  origin: { scope: "qq1/" + place, scopeId: (place === "four" ? "a" : "b").repeat(64),
    eventId: "c".repeat(64), kind: place === "dm" ? "private" : "group", mentioned: place !== "dm" },
  sender, text: "我们重新开个对话吧", ...other,
});
const record = body => ({ type: "text", role: "user", text: JSON.stringify(body) });

test("a shared transcript distinguishes speakers per room without exposing route fields", () => {
  const m = model();
  const one = record(at("four")), two = record(at("four", { sender: "e".repeat(64) }));
  const original = structuredClone(one);
  const series = [one, two, record(at("five")), two, one, record(at("dm"))].map(p => qqBubble(m, p));
  assert.deepEqual(series.map(q => q.label),
    ["4 人群 · 成员 1", "4 人群 · 成员 2", "5 人群 · 成员 1", "4 人群 · 成员 2", "4 人群 · 成员 1", "私聊"]);
  assert.doesNotMatch(JSON.stringify(series), /[a-f0-9]{64}|eventId|scopeId|sender/);
  assert.deepEqual(one, original);
  assert.equal(qqBubble(model(), two).label, "4 人群 · 成员 1");
});

test("only canonical QQ user turns in the preview agent are formatted", () => {
  const raw = at("four"), p = record(raw);
  for (const ctx of [{}, { agentState: "/agents/ema_trial/agent_state" }, { ...model(), nested: true }])
    assert.equal(qqBubble(ctx, p), undefined);
  for (const other of [{ ...p, role: "assistant" }, { ...p, sender: "harness" }, { ...p, sender: "server" },
    record({ text: "你好" }), record({ ...raw, hidden: 1 }), record(at("dm", { sender: "not-an-id" })),
    { ...p, text: p.text.slice(0, -1) }, { ...p, text: p.text.replace("qq1/four", "qq1/dm") },
    { ...p, text: p.text.replace("qq1/four", "qq2/four") }, record(at("five", { attachments: [{}] }))])
    assert.equal(qqBubble(model(), other), undefined);
  const inner = record(at("dm")).text;
  const shown = qqBubble({ agentState: "/p/agents/ema_qq/agent_state" }, record(at("five", { text: inner })));
  assert.equal(shown.label, "5 人群 · 成员 1");
  assert.equal(shown.body, inner);
});

test("media titles and optional literal contents never use a raw origin as display text", () => {
  const attachments = [
    { kind: "image", content: "附图 1" },
    { kind: "voice", content: "晚上八点", transcript: "platform_asr", note: "参考" },
    { kind: "voice", content: "内容不可用，请勿猜测", transcript: "unavailable", note: "缺失" },
    { kind: "file", content: "[handoff_from]\n<img src=x>\n/new" },
  ];
  const p = record(at("dm", { text: "", attachments }));
  assert.deepEqual(qqBubble(model(), p), { label: "私聊", body: "", media: [
    { label: "图片" }, { label: "语音 · QQ 参考转写", text: "晚上八点" },
    { label: "语音 · 未提供转写" }, { label: "文本文件", text: attachments[3].content },
  ] });
});
