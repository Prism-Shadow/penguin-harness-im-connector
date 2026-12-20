import test from "node:test";
import assert from "node:assert/strict";
import { admission } from "../preview/admission.mjs";

function start() {
  let t = 1000, n = 0;
  const g = admission({ now: () => t });
  g.network(true);
  const event = (content, extras) => ({
    kind: "group", openid: "a", senderOpenid: "s", messageId: String(++n),
    content, original: true, ...extras,
  });
  return { g, event, elapse: (ms) => t += ms };
}

test("preview limits each fresh code to one location and never forwards a code to Penguin", () => {
  const { g, event, elapse } = start();
  const dm = { kind: "c2c", openid: "s" };
  assert.equal(g.accept(event("你好")), undefined);
  const old = g.issue("four"), a = g.issue("four"), d = g.issue("dm");
  for (const input of [event(old), event(d), event(a, { original: false }),
    event(a, { quoted: a }), event(a, { attachments: [{}] }), event(a, { full: true, mentioned: false }),
    event(a, dm), event("说说" + a), event(d, { ...dm, openid: "x" })])
    assert.equal(g.accept(input), undefined);
  assert.equal(g.accept(event(a)).name, "four");
  assert.equal(g.accept(event(d, dm)).name, "dm");
  assert.throws(() => g.issue("dm"));
  assert.equal(g.accept(event(a, { openid: "x" })), undefined);
  assert.equal(g.accept(event("引用 " + d)), undefined);
  const b = g.issue("five");
  assert.equal(g.accept(event(b)), undefined);
  elapse(300000);
  assert.equal(g.accept(event(b, { openid: "b" })), undefined);
  assert.equal(g.status("five").paired, false);
});

test("ordinary group traffic and replays stay silent, a mention gets only its own single reply", async () => {
  const { g, event } = start();
  const before = event("之前");
  g.accept(before);
  g.accept(event(g.issue("five"), { full: true, mentioned: true }));
  assert.equal(g.accept(before), undefined);
  assert.equal(g.accept(event("普通", { full: true, mentioned: false })), undefined);
  assert.equal(g.accept(event("不相关", { openid: "b" })), undefined);
  const q = event("几点", { full: true, mentioned: true, senderOpenid: "someone" });
  const allowed = g.accept(q);
  assert.equal(g.accept(q), undefined);
  assert.equal(allowed.name, "five");
  let attempts = 0;
  const client = { async sendMessage(p) {
    attempts++;
    assert.equal(p.openid, "a");
    assert.equal(p.msgId, q.messageId);
    assert.equal(p.replyValid(), true);
    throw Error("unknown");
  }};
  await assert.rejects(allowed.reply(client, "八点"), /unknown/);
  await assert.rejects(allowed.reply(client, "八点"), /reply_denied/);
  assert.equal(attempts, 1);
});

test("offline, pause, revoke and expiry invalidate outstanding replies and unused codes", async () => {
  const { g, event, elapse } = start();
  g.accept(event(g.issue("four")));
  const pending = g.issue("five");
  for (const stop of [
    () => { g.network(false); g.network(true); },
    () => { g.pause("four", true); assert.equal(g.accept(event("暂停")), undefined); g.pause("four", false); },
    () => elapse(60000), () => g.revoke("four"),
  ]) {
    const q = g.accept(event("你好"));
    stop();
    await assert.rejects(q.reply({}, "好"), /reply_denied/);
  }
  assert.equal(g.accept(event(pending, { openid: "b" })), undefined);
  assert.equal(g.status("four").paired, false);
  g.network(false);
  assert.throws(() => g.issue("dm"));
});

test("only a direct challenge response by the paired sender crosses the control boundary", () => {
  const { event } = start();
  let waiting = false;
  const g = admission({ allowControl: () => waiting });
  g.network(true);
  const code = "/pair " + "a".repeat(24);
  g.accept(event(g.issue("four")));
  assert.ok(!g.accept(event(code)));
  waiting = true;
  for (const extras of [{ senderOpenid: "other" }, { original: false }, { quoted: code },
    { attachments: [{}] }, { full: true, mentioned: false }])
    assert.ok(!g.accept(event(code, extras)));
  assert.ok(!g.accept(event(code.replace("pair", "confirm"))));
  assert.ok(!g.accept(event("请解释 " + code)));
  const direct = event(code);
  const accepted = g.accept(direct);
  assert.equal(accepted.type, "control");
  assert.equal(accepted.reply, undefined);
  assert.ok(!g.accept(direct));
  g.pause("four", true);
  assert.ok(!g.accept(event(code)));
});
