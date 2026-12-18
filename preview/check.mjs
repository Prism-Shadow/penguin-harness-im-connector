import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { penguin } from "./penguin.mjs";
import { switchboard } from "./switchboard.mjs";

const [joint, portable, flag, source, ...extra] = process.argv.slice(2);
assert.ok(joint && portable && flag === "--allow-model" && source && !extra.length);
const root = await mkdtemp(join(tmpdir(), "penguin-qq-ui-"));
let pg, board;
const replies = [];
const ids = ["dm", "four", "five"];
let n = 0;
function receive(name, text, options) {
  const event = { original: true, messageId: "case" + ++n,
    content: text, kind: name === "dm" ? "c2c" : "group", openid: name,
    senderOpenid: name === "dm" ? name : "owner", ...(name === "five" && { full: true, mentioned: true }),
    ...options };
  board.handlers.onMessage(event);
  return event;
}
async function wait(fn) {
  for (let i = 0; i < 340; i++) {
    const rows = board.snapshot().rooms;
    const failed = rows.find(r => r.state === "failed");
    if (failed) throw Error(failed.issue);
    if (fn(rows)) return;
    await delay(250);
  }
  console.error(JSON.stringify(board.snapshot().rooms));
  throw Error("condition_timeout");
}
try {
  pg = await penguin({ root, joint: resolve(joint), portable: resolve(portable), source: resolve(source) });
  board = await switchboard({ pg, appId: "10000", client: {
    async sendMessage(p) { if (p.replyValid()) replies.push(p) },
  } });
  board.handlers.onReady();
  assert.equal(board.handlers.receivesGroup("five", false), false);
  receive("dm", "未配对");
  for (const name of ids) receive(name, board.act("code", name));
  await wait(rows => rows.every(r => r.state === "ready"));
  const before = ids.map(name => board.session(name));
  assert.equal(new Set(before).size, 3);
  console.log("3 independent bindings ready");
  receive("five", "普通消息", { mentioned: false });
  receive("other", "其他群");
  board.act("pause", "dm");
  receive("dm", "暂停");
  board.act("resume", "dm");
  assert.equal(board.snapshot().rooms.every(r => !r.received), true);
  board.handlers.onPermission({ kind: "group", openid: "five", allow: false });
  const expected = ["D71", "A72", "B73"];
  const events = ids.map((name, i) => receive(name, "只回复 " + expected[i]));
  board.handlers.onMessage(events[2]);
  await wait(() => replies.length >= 3);
  for (const [i, name] of ids.entries()) {
    const r = replies.find(p => p.openid === name);
    assert.ok(r && r.msgId === events[i].messageId && r.content.trim() === expected[i]);
  }
  receive("four", "/new");
  await wait(rows => rows.find(r => r.name === "four").version === 2);
  assert.notEqual(board.session("four"), before[1]);
  assert.equal(board.session("dm"), before[0]);
  assert.equal(board.session("five"), before[2]);
  board.handlers.onPermission({ kind: "group", openid: "five", allow: false });
  board.handlers.onPermission({ kind: "c2c", openid: "five", removed: true });
  assert.equal(board.session("five"), before[2]);
  board.handlers.onPermission({ kind: "group", openid: "five", removed: true });
  board.handlers.onPermission({ kind: "group", openid: "five", allow: true });
  receive("five", "已解除");
  assert.ok(!board.session("five"));
  assert.ok(board.session("four"));
  assert.equal(board.session("dm"), before[0]);
  assert.equal(replies.length, 3);
  console.log(JSON.stringify({ mode: "simulated_qq", model: pg.model, sendsToQQ: 0,
    matched: 3, distinct: 3, rotated: 1, deniedAfterRemoval: true }));
} finally {
  await board?.close();
  await pg?.close();
  await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
}
