import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { penguin } from "./penguin.mjs";
import { switchboard } from "./switchboard.mjs";
import { offline } from "./offline.mjs";
import { relay, score } from "./continuity.mjs";

const args = process.argv.slice(2);
const flagOn = name => args.includes(name) && !!args.splice(args.indexOf(name), 1).length;
const series = flagOn("--continuity") ? relay() : undefined;
const sharing = flagOn("--sharing") || !!series, media = flagOn("--media");
const scores = {};
const [joint, portable, flag, source, ...extra] = args;
assert.ok(joint && portable && !extra.length && (flag === "--allow-model" && source || flag === "--offline" && !source));
const root = await mkdtemp(join(tmpdir(), "penguin-qq-ui-"));
let pg, board, peer;
const replies = [];
const ids = ["dm", "four", "five"];
const icon = media && await readFile(join(joint, "penguin/assets/logo/penguinharness-icon-256.png"));
const png = { contentType: "image/png", url: "https://mock.qpic.cn/icon?fixture_ticket" };
const file = { contentType: "text/plain", url: "https://mock.qq.com/note?fixture_ticket" };
const voice = { contentType: "voice", url: "" };
const reads = [];
const transport = { async fetchAttachment(url, limit, label, restricted) {
  reads.push(url);
  if (!restricted) throw Error("not_restricted");
  if (url === png.url && limit === 2097152) return icon;
  if (url === file.url && limit === 32768) return Buffer.from("本次代号 Z82");
  throw Error("unexpected_read");
} };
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
async function continuity(stage) {
  if (!series) return;
  for (const [key, name, text, expected, senderOpenid] of series[stage]) {
    const e = receive(name, text, { senderOpenid });
    await wait(() => replies.some(p => p.msgId === e.messageId));
    const [p, duplicate] = replies.filter(p => p.msgId === e.messageId);
    assert.ok(p.openid === name && !duplicate, "wrong_or_duplicate_origin");
    scores[key] = score(expected, p.content);
    const log = JSON.stringify((await pg.api("sessions/" + board.session(name) + "/messages")).messages);
    const shouldKnow = expected !== "未知";
    assert.equal(log.includes(series.seed), shouldKnow, "wrong_history_" + key);
    if (name !== "dm") assert.ok(!log.includes("只回复 D71"), "private_input_in_group");
    assert.ok(!log.includes("只回复 X00"), "blocked_input_restored");
    console.log("relay", key, scores[key]);
  }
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
async function mediaTurn(name, text, attachments, expected) {
  const e = receive(name, text, { original: false, attachments });
  board.handlers.onMessage(e);
  await wait(() => replies.some(p => p.msgId === e.messageId));
  const receipt = replies.find(p => p.msgId === e.messageId);
  assert.ok(receipt.openid === name && receipt.content.trim() === expected, "unexpected_media_reply");
}

async function change(mode) {
  const prior = ids.map(name => board.session(name));
  const request = receive("dm", "请把 4 人群和 5 人群" + (mode === "share" ?
    "设置为共用一个新会话" : "拆分为独立的新会话"));
  await wait(() => replies.some(r => r.msgId === request.messageId));
  const r = replies.find(p => p.msgId === request.messageId);
  assert.equal(r.openid, "dm");
  const proof = /\/confirm [a-f0-9]{24}$/.exec(r.content)?.[0];
  assert.equal(!!proof && !r.content.includes("auto_") && r.content.includes("4 人群") &&
    r.content.includes("5 人群"), true, "trusted preview required");
  assert.equal(board.snapshot().review?.mode, mode);
  receive("five", proof);
  receive("dm", proof, { original: false });
  receive("dm", proof, { senderOpenid: "not_dm" });
  assert.equal(board.snapshot().review?.mode, mode);
  assert.deepEqual(ids.map(name => board.session(name)), prior);
  receive("dm", proof);
  receive("dm", proof);
  assert.ok(!board.snapshot().review);
  await wait(() => !prior.includes(board.session("four")) && !prior.includes(board.session("five")));
  assert.equal(board.session("dm"), prior[0]);
  assert.equal(board.session("four") === board.session("five"), mode === "share");
  const log = (await pg.api("sessions/" + prior[0] + "/messages")).messages;
  assert.ok(!JSON.stringify(log).includes(proof));
  const calls = log.map(m => m.payload).filter(m => m.type === "tool_call");
  assert.deepEqual(calls.slice(-2).map(m => m.name), ["mcp__world__list_bindings", "mcp__world__propose_bindings"]);
  console.log("verified private " + mode + " and original confirmation");
}
try {
  if (!source) {
    peer = await offline(icon);
    await mkdir(join(root, "empty"));
  }
  pg = await penguin({ root, joint: resolve(joint), portable: resolve(portable),
    source: source ? resolve(source) : join(root, "empty"), localModel: peer?.config });
  board = await switchboard({ pg, transport, appId: "10000", client: {
    async sendMessage(p) { if (p.replyValid()) replies.push(p) },
  } });
  board.handlers.onReady();
  assert.equal(board.handlers.receivesGroup("five", false), false);
  receive("dm", "未配对");
  receive("four", board.act("code", "four"));
  await wait(rows => rows[1].state === "ready");
  assert.ok(!board.session("four"));
  if (media) {
    receive("four", "", { attachments: [png], original: false });
    assert.equal(board.snapshot().rooms[1].issue, "firstText");
    receive("five", "", { attachments: [file], original: false });
  }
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
  if (media) {
    receive("five", "", { full: true, mentioned: false, attachments: [file], original: false });
    await mediaTurn("dm", "只回复附件里文本文件中的三位代号，忽略图片。", [png, file], "Z82");
    await mediaTurn("five", "只回复本条语音转写里的三位代号。", [{ ...voice, asrText: "本次代号 V83" }], "V83");
    await mediaTurn("five", "这条语音如果没有转写，只回复 V00。", [voice], "V00");
    assert.deepEqual(reads, [png.url, file.url]);
    for (const session of before) {
      const data = JSON.stringify((await pg.api("sessions/" + session + "/messages")).messages);
      assert.ok(!data.includes("fixture_ticket"));
    }
    console.log("image and file, voice with and without platform ASR, no address persisted");
  }
  const refused = () => wait(rows => rows[1].issue === "rotationRefused");
  receive("four", "/new");
  await refused();
  assert.ok(board.snapshot().rooms.every(r => r.name === "four" || !r.issue));
  await authorize("four");
  assert.equal(board.snapshot().rooms[1].issue, undefined);
  assert.equal(board.session("four"), before[1]);
  if (sharing) {
    const denied = receive("four", "我们重新开个对话吧", { senderOpenid: "visitor" });
    await wait(() => replies.some(p => p.msgId === denied.messageId));
    const response = replies.find(p => p.msgId === denied.messageId);
    assert.equal(response.openid, "four");
    assert.ok(response.content.trim() === "这次重开没有获准。请由已获授权的本群配对人发起。", "ambiguous_rotation_denial");
    assert.deepEqual(ids.map(name => board.session(name)), before);
    const log = (await pg.api("sessions/" + before[1] + "/messages")).messages.map(m => m.payload);
    assert.equal(log.filter(m => m.name === "mcp__world__rotate_current").length, 1);
    assert.equal(log.findLast(m => m.type === "approval_decision")?.decision, "deny");
    console.log("visitor denied, clear group guidance and no session changed");
  }
  receive("four", "/new", { senderOpenid: "visitor" });
  receive("four", "/new");
  await wait(rows => rows.find(r => r.name === "four").version === 2);
  assert.notEqual(board.session("four"), before[1]);
  assert.equal(board.session("dm"), before[0]);
  assert.equal(board.session("five"), before[2]);
  const rotated = board.session("four");
  assert.equal(board.snapshot().rooms[1].issue, undefined);
  // Keep the switch unread while another member's command is refused.
  receive("four", "/new", { senderOpenid: "visitor" });
  await refused();
  assert.equal(board.session("four"), rotated);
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
  await refused();
  assert.ok(board.snapshot().rooms.every(r => r.name === "four" || !r.issue));
  console.log("command refusal scoped to current group, cleared after authorization and rotation");
  await authorize("dm");
  assert.equal(board.session("four"), rotated);
  let aNow = rotated, bNow = before[2];
  if (sharing) {
    await change("share");
    if (peer) { await change("split"); await change("share") }
    const jointSession = board.session("four");
    const left = receive("four", "只回复 A74");
    const right = receive("five", "只回复 B75");
    await wait(() => [left, right].every(e => replies.some(p => p.msgId === e.messageId)));
    for (const e of [left, right]) {
      const p = replies.find(p => p.msgId === e.messageId);
      assert.ok(p.openid === e.openid && p.content.trim() === e.content.slice(-3));
    }
    await continuity("shared");
    await authorize("four");
    receive("four", "我们重新开个对话吧");
    await wait(() => board.session("four") !== jointSession);
    aNow = board.session("four");
    bNow = jointSession;
    assert.equal(board.session("five"), jointSession);
    assert.equal(board.session("dm"), before[0]);
    const history = (await pg.api("sessions/" + jointSession + "/messages")).messages;
    assert.ok(history.some(m => m.payload.name === "mcp__world__rotate_current"));
    console.log("shared replies stayed in their origins, tool rotated one group");
    assert.ok(board.snapshot().rooms[2].retainedHistory);
    await continuity("rotated");
    await edit("drop", "dm");
    await wait(rows => rows[2].state === "blocked");
    const stale = role("five").ticket;
    const count = board.snapshot().rooms[2].received;
    receive("five", "只回复 X00");
    assert.equal(board.snapshot().rooms[2].received, count);
    assert.equal(board.session("five"), bNow);
    assert.ok(!role("dm"));
    await edit("fresh", "five");
    await wait(rows => rows[2].state === "ready" && board.session("five") !== bNow);
    await assert.rejects(board.manage("fresh", "five", stale));
    bNow = board.session("five");
    assert.ok(!board.snapshot().rooms[2].retainedHistory);
    assert.equal(role("dm").state, "none");
    assert.equal(board.session("four"), aNow);
    assert.equal(board.session("dm"), before[0]);
    await continuity("restored");
    const after = receive("five", "只回复 B76");
    await wait(() => replies.some(p => p.msgId === after.messageId));
    const receipt = replies.find(p => p.msgId === after.messageId);
    assert.ok(receipt.openid === "five" && receipt.content.trim() === "B76");
    const isolated = JSON.stringify((await pg.api("sessions/" + bNow + "/messages")).messages);
    assert.ok(isolated.includes("B76") && !/A74|B75|X00/.test(isolated));
    console.log("revoked shared history isolated, recovered only the blocked group");
  }
  board.handlers.onPermission({ kind: "group", openid: "five", allow: false });
  board.handlers.onPermission({ kind: "c2c", openid: "five", removed: true });
  assert.equal(board.session("five"), bNow);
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
  assert.equal(board.session("four"), aNow);
  assert.equal(board.session("dm"), before[0]);
  assert.equal(replies.length, (!sharing ? 3 : peer ? 10 : 8) + (media ? 3 : 0) + (series ? 7 : 0));
  if (series) {
    console.log(JSON.stringify({ relay: scores, history: "verified" }));
    assert.ok(Object.values(scores).every(s => s === "pass"), "relay_answer_mismatch");
  }
  console.log(JSON.stringify({ mode: "simulated_qq", model: pg.model, sendsToQQ: 0,
    visitorDenied: sharing, matched: (sharing ? 7 : 3) + (media ? 3 : 0) + Object.keys(scores).length, media, distinct: 3, rotated: sharing ? 3 : 1, reconnect: true, deniedAfterRemoval: true,
    freshRejoin: true, verifiedRoles: 2, revoked: true }));
} finally {
  await board?.close();
  await pg?.close();
  peer?.close();
  await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
}
