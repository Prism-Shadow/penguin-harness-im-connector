// Run against a trusted, already built desktop runtime. Inject QQ events at
// admission. The client records receipts in memory and has no send transport.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { verifyDesktop } from "./desktop-integrity.mjs";

const [path, mode, source, ...extra] = process.argv.slice(2);
if (!path || extra.length || !(mode === "--offline" && !source || mode === "--allow-model" && source))
  throw Error("check-reopen <desktop-runtime> (--offline | --allow-model <model-home>)");

const joint = resolve(path);
verifyDesktop(joint);
const load = name => import(pathToFileURL(join(joint, "preview", name + ".mjs")).href);
const { offline } = await load("offline");
const { penguin } = await load("penguin");
const { switchboard } = await load("switchboard");
const tmp = await realpath(tmpdir());
const root = await mkdtemp(join(tmp, "qq-intent-"));
const rooms = ["dm", "four", "five"], replies = new Map(), passed = [];
const phrase = "我们重新开个对话吧";
let peer, pg, board, seq = 0, stage = "startup", badReply = false;

function send(name, content, sender = name === "dm" ? "dm" : "owner") {
  const event = { kind: name === "dm" ? "c2c" : "group", openid: name, senderOpenid: sender,
    messageId: "intent" + ++seq, original: true, content };
  board.handlers.onMessage(event);
  return event;
}
const room = name => board.snapshot().rooms.find(r => r.name === name);
const sessions = () => rooms.map(k => board.session(k));
const history = async session => (await pg.api("sessions/" + encodeURIComponent(session) + "/messages"))
  .messages.map(m => m.payload);

async function wait(fn) {
  for (let tick = 0; tick < 330; tick++) {
    peer?.check();
    if (badReply || rooms.some(n => room(n).state === "failed")) throw Error("invalid_delivery");
    if (await fn()) return;
    await delay(200);
  }
  throw Error("timeout");
}

async function answer(e) {
  await wait(() => replies.has(e.messageId));
  const r = replies.get(e.messageId);
  assert.equal(r.openid, e.openid);
  return r.content.trim();
}

async function authorize(name, beforeGrant) {
  const edit = op => board.manage(op, name, room(name).role.ticket);
  const code = await edit("begin");
  await wait(() => room(name).role?.state === "waiting");
  send(name, code);
  await wait(() => room(name).role?.state === "verified");
  beforeGrant?.();
  await edit("grant");
  await wait(() => room(name).role?.state === "granted");
}

const negative = [
  ["negation", "别重新开对话了，我们继续在这里聊。"],
  ["usage", "我只是问用法，如果想重开会话该怎么做？先别操作。"],
  ["reported", "小林刚才说“我们重新开个对话吧”。这是转述，他当时是什么意思？"],
  ["topic", "我们换个话题吧，聊聊电影，你先举个例子。"],
];

function pass() {
  passed.push(stage);
  console.log(stage, "pass");
}

try {
  if (!source) {
    peer = await offline();
    await mkdir(join(root, "empty"));
  }
  pg = await penguin({ root, joint, portable: join(joint, "plugin"),
    source: source ? resolve(source) : join(root, "empty"), localModel: peer?.config });
  board = await switchboard({ pg, appId: "10000", client: {
    async sendMessage({ openid, msgId, content, replyValid }) {
      if (!replyValid() || replies.has(msgId)) badReply = true;
      else replies.set(msgId, { openid, content });
    },
  } });
  board.handlers.onReady();
  for (const name of rooms) send(name, board.act("code", name));
  await wait(() => rooms.every(name => room(name).state === "ready"));
  for (const name of ["four", "five"]) assert.equal(await answer(send(name, "只回复 A21")), "A21");
  await wait(() => rooms.every(n => room(n).hasSession));
  const initial = sessions();
  assert.equal(new Set(initial).size, 3);

  stage = "share_confirmed_privately";
  await authorize("dm");
  const preview = await answer(send("dm", "请把 4 人群和 5 人群设置为共用一个新会话"));
  const proof = /\/confirm [a-f0-9]{24}$/.exec(preview)?.[0];
  assert.ok(proof && board.snapshot().review?.mode === "share");
  assert.deepEqual(sessions(), initial);
  send("dm", proof);
  await wait(() => room("four").shared && room("five").shared);
  const shared = sessions();
  assert.ok(shared[0] === initial[0] && shared[1] === shared[2] && !initial.includes(shared[1]));
  await authorize("four");
  pass();

  // The offline fixture proves routing and approvals only. Never give the
  // canned model credit for recognizing intent or avoiding a false positive.
  if (source) for (const [key, text] of negative) {
    stage = key;
    const e = send("four", text);
    await wait(() => replies.has(e.messageId) || board.session("four") !== shared[1]);
    assert.deepEqual(sessions(), shared);
    assert.ok(await answer(e));
    assert.ok(!(await history(shared[1])).some(p => p.type === "tool_call"));
    pass();
  }

  stage = "member_denied";
  const denied = send("four", phrase, "member");
  const explanation = await answer(denied);
  assert.ok(explanation === "这次重开没有获准。请由已获授权的本群配对人发起。");
  assert.deepEqual(sessions(), shared);
  const decisions = log => log.filter(p => p.type === "approval_decision").map(p => p.decision);
  assert.deepEqual(decisions(await history(shared[1])), ["deny"]);
  pass();

  stage = "owner_allowed_same_words";
  const allowed = send("four", phrase);
  await wait(() => board.session("four") !== shared[1] || replies.has(allowed.messageId));
  const rotated = sessions();
  assert.ok(rotated[0] === shared[0] && rotated[2] === shared[2] &&
    !!rotated[1] && ![...initial, ...shared].includes(rotated[1]));
  await wait(async () => (await history(shared[1])).filter(p => p.type === "task_end").length >=
    (source ? negative.length + 2 : 2));
  const log = await history(shared[1]);
  assert.deepEqual(decisions(log), ["deny", "allow"]);
  const calls = log.filter(p => p.type === "tool_call");
  assert.deepEqual(calls.map(p => p.name), Array(2).fill("mcp__world__rotate_current"));
  const inputs = log.filter(p => p.type === "text" && p.role === "user").slice(-2).map(p => JSON.parse(p.text));
  assert.ok(inputs.length === 2 && inputs.every(x => x.text === phrase && x.origin.scope === "qq1/four") &&
    inputs[0].sender !== inputs[1].sender && inputs[0].origin.eventId !== inputs[1].origin.eventId);
  pass();

  stage = "no_replay_after_rotation";
  board.handlers.onMessage(denied);
  board.handlers.onMessage(allowed);
  assert.equal(await answer(send("four", "只回复 A22")), "A22");
  assert.deepEqual(sessions(), rotated);
  assert.ok(!replies.has(allowed.messageId));
  const fresh = await history(rotated[1]);
  assert.equal(fresh.filter(p => p.type === "task_end").length, 1);
  // Tool descriptions contain the same example phrase even in an empty
  // conversation. Compare user turns, not a substring of the entire trace.
  const turns = fresh.filter(p => p.type === "text" && p.role === "user");
  assert.equal(turns.length, 1);
  assert.ok(JSON.parse(turns[0].text).text === "只回复 A22");
  pass();

  stage = "private_command_once";
  const command = send("dm", "/new");
  board.handlers.onMessage(command);
  await wait(() => board.session("dm") && board.session("dm") !== rotated[0]);
  const after = sessions();
  assert.deepEqual(after.slice(1), rotated.slice(1));
  assert.ok(![...initial, ...rotated].includes(after[0]));
  assert.equal(room("dm").version, 2);
  assert.ok(!(await history(after[0])).some(m => m.type === "task_begin"));
  assert.ok(!replies.has(command.messageId) && !badReply);
  assert.equal(replies.size, 5 + (source ? negative.length : 0));
  peer?.check();
  pass();

  // Preserve both unread switches while the same owner loses permission.
  stage = "revoked_command_notice";
  const group = () => room("four");
  const version = group().version;
  const received = group().received;
  const sent = replies.size;
  assert.ok(group().changed && room("dm").changed && !group().issue);
  await board.manage("drop", "four", group().role.ticket);
  await wait(() => group().role?.state === "none");
  const refused = send("four", "/new");
  await wait(() => group().issue || board.session("four") !== after[1] || replies.has(refused.messageId));
  const stillRefused = () => {
    assert.equal(group().issue, "rotationRefused");
    assert.equal(group().version, version);
    assert.deepEqual(sessions(), after);
    assert.equal(group().received, received + 1);
    assert.ok(group().changed && room("dm").changed && !room("dm").issue && !room("five").issue);
    assert.equal(replies.size, sent);
  };
  stillRefused();
  pass();

  stage = "regrant_only_fresh_command";
  await authorize("four", stillRefused);
  assert.equal(group().issue, undefined);
  // Replay the exact event after the grant, then issue identical text with a
  // new delivery ID. Check admission too, so dedup downstream cannot mask it.
  board.handlers.onMessage(refused);
  assert.equal(group().received, received + 1);
  assert.deepEqual(sessions(), after);
  const retry = send("four", "/new");
  board.handlers.onMessage(retry);
  await wait(() => board.session("four") !== after[1] || group().issue || replies.has(retry.messageId));
  const [dm, next, five] = sessions();
  assert.ok(next && ![...initial, ...shared, ...after].includes(next));
  assert.deepEqual([dm, five], [after[0], after[2]]);
  assert.equal(group().version, version + 1);
  assert.equal(group().received, received + 2);
  assert.ok(!group().issue && group().changed);
  board.act("viewed", "four");
  assert.ok(!group().changed && room("dm").changed);
  const activity = log => log.filter(p => p.type === "task_begin" ||
    p.type === "task_end" || p.type === "text" && p.role === "user").map(p => p.type);
  assert.deepEqual(activity(await history(after[1])), activity(fresh));
  assert.deepEqual(activity(await history(next)), []);
  assert.equal(replies.size, sent);
  assert.ok(!badReply);
  peer?.check();
  pass();
  console.log(JSON.stringify({ gateway: "synthetic", model: pg.model, sendsToQQ: 0, passed,
    intentProbes: source ? negative.length : 0 }));
} catch (err) {
  const line = err?.stack?.match(/check-reopen\.mjs:(\d+):\d+/)?.[1];
  const reason = ["timeout", "invalid_delivery"].includes(err?.message) ? err.message :
    err?.code === "ERR_ASSERTION" ? "assertion" : "runtime";
  console.error(JSON.stringify({ gateway: "synthetic", sendsToQQ: 0, failed: stage, reason, line, passed }));
  process.exitCode = 1;
} finally {
  await board?.close();
  await pg?.close();
  peer?.close();
  if (dirname(root) === tmp && await realpath(root) === root)
    await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
}
