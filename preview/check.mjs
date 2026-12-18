import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { penguin } from "./penguin.mjs";
import { switchboard } from "./switchboard.mjs";
import { offline } from "./offline.mjs";

const [joint, portable, flag, source, ...extra] = process.argv.slice(2);
assert.ok(joint && portable && !extra.length && (flag === "--allow-model" && source || flag === "--offline" && !source));
const root = await mkdtemp(join(tmpdir(), "penguin-qq-ui-"));
let pg, board, peer;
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
    peer?.check();
    const failed = rows.find(r => r.state === "failed");
    if (failed) throw Error(failed.issue);
    if (fn(rows)) return;
    await delay(250);
  }
  console.error(JSON.stringify(board.snapshot().rooms.map(({ name, state, received, replies, issue, version }) =>
    ({ name, state, received, replies, issue, version }))));
  throw Error("condition_timeout");
}
const role = name => board.snapshot().rooms.find(r => r.name === name)?.role;
const edit = (cmd, name) => board.manage(cmd, name, role(name).ticket);
async function authorize(name) {
  const command = await edit("begin", name);
  await wait(() => role(name)?.state === "waiting");
  receive(name, command, { original: false });
  receive(name, command, { senderOpenid: "visitor" });
  await assert.rejects(edit("grant", name));
  receive(name, command);
  await wait(() => role(name)?.state === "verified");
  const ticket = role(name).ticket;
  await edit("grant", name);
  await wait(() => role(name)?.state === "granted");
  await assert.rejects(board.manage("grant", name, ticket));
}
try {
  if (!source) {
    peer = await offline();
    await mkdir(join(root, "empty"));
  }
  pg = await penguin({ root, joint: resolve(joint), portable: resolve(portable),
    source: source ? resolve(source) : join(root, "empty"), localModel: peer?.config });
  board = await switchboard({ pg, appId: "10000", client: {
    async sendMessage(p) { if (p.replyValid()) replies.push(p) },
  } });
  board.handlers.onReady();
  assert.equal(board.handlers.receivesGroup("five", false), false);
  receive("dm", "未配对");
  receive("four", board.act("code", "four"));
  await wait(rows => rows[1].state === "ready");
  assert.ok(!board.session("four"));
  receive("five", "普通消息", { mentioned: false });
  receive("other", "其他群");
  const expected = ["D71", "A72", "B73"];
  const a = receive("four", "只回复 " + expected[1]);
  receive("dm", board.act("code", "dm"));
  receive("five", board.act("code", "five"));
  board.act("pause", "dm");
  receive("dm", "暂停");
  board.act("resume", "dm");
  assert.deepEqual(board.snapshot().rooms.map(r => r.received), [0, 1, 0]);
  board.handlers.onPermission({ kind: "group", openid: "five", allow: false });
  const events = ids.map((name, i) => i === 1 ? a : receive(name, "只回复 " + expected[i]));
  assert.equal(board.snapshot().rooms[2].queued, 1);
  board.handlers.onMessage(events[2]);
  await wait(rows => replies.length >= 3 && rows.every(r => r.hasSession));
  const before = ids.map(name => board.session(name));
  assert.equal(new Set(before).size, 3);
  console.log("3 independent bindings ready");
  for (const [i, name] of ids.entries()) {
    const r = replies.find(p => p.openid === name);
    assert.ok(r && r.msgId === events[i].messageId && r.content.trim() === expected[i]);
  }
  receive("four", "/new");
  await authorize("four");
  assert.equal(board.session("four"), before[1]);
  receive("four", "/new", { senderOpenid: "visitor" });
  receive("four", "/new");
  await wait(rows => rows.find(r => r.name === "four").version === 2);
  assert.notEqual(board.session("four"), before[1]);
  assert.equal(board.session("dm"), before[0]);
  assert.equal(board.session("five"), before[2]);
  const rotated = board.session("four");
  assert.equal(board.snapshot().rooms[1].changed, true);
  board.act("viewed", "four");
  const unexpected = board.act.bind(board, "code", "five");
  assert.throws(unexpected);
  board.handlers.onError();
  receive("four", "/new");
  board.handlers.onReady();
  await wait(rows => rows.every(r => r.state === "ready"));
  assert.equal(board.session("four"), rotated);
  assert.equal(board.snapshot().rooms[1].changed, false);
  assert.equal(role("four").state, "granted");
  await edit("drop", "four");
  await wait(() => role("four")?.state === "none");
  receive("four", "/new");
  await authorize("dm");
  assert.equal(board.session("four"), rotated);
  board.handlers.onPermission({ kind: "group", openid: "five", allow: false });
  board.handlers.onPermission({ kind: "c2c", openid: "five", removed: true });
  assert.equal(board.session("five"), before[2]);
  board.handlers.onPermission({ kind: "group", openid: "five", removed: true });
  board.handlers.onPermission({ kind: "group", openid: "five", allow: true });
  receive("five", "已解除");
  assert.ok(!board.session("five"));
  assert.ok(!role("dm"));
  assert.ok(board.session("four"));
  assert.equal(board.session("dm"), before[0]);
  receive("five", board.act("code", "five"));
  await wait(rows => rows.every(r => r.state === "ready"));
  assert.ok(!board.session("five"));
  assert.ok(!role("dm"));
  assert.equal(board.session("four"), rotated);
  assert.equal(board.session("dm"), before[0]);
  assert.equal(replies.length, 3);
  console.log(JSON.stringify({ mode: "simulated_qq", model: pg.model, sendsToQQ: 0,
    matched: 3, distinct: 3, rotated: 1, reconnect: true, deniedAfterRemoval: true,
    freshRejoin: true, verifiedRoles: 2, revoked: true }));
} finally {
  await board?.close();
  await pg?.close();
  peer?.close();
  await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
}
