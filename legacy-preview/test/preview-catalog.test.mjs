import test from "node:test";
import assert from "node:assert/strict";
import { activityIssue, describe, enroll } from "../preview/catalog.mjs";

test("status distinguishes an uncertain send from timeout, expiry and unreadable input", () => {
  const prior = { task_timeout: 1, reply_unconfirmed: 1 };
  assert.equal(activityIssue(prior, prior), undefined);
  assert.equal(activityIssue({ ...prior, task_timeout: 2 }, prior), "timeout");
  assert.equal(activityIssue(prior), "unconfirmed");
  assert.equal(activityIssue({ agent_reply_unconfirmed: 1 }), "unconfirmed");
  assert.equal(activityIssue({ session_busy: 1 }), "busy");
  assert.equal(activityIssue({ reply_not_available: 1 }), "expired");
  assert.equal(activityIssue({ input_unavailable: 1 }), "input");
  assert.equal(activityIssue({ incomplete_task: 1 }), "turn");
  assert.equal(activityIssue({ task_completed: 1, replied: 1 }), undefined);
});

test("a fresh command refusal has its own reason without overwriting a delivery warning", () => {
  const denied = { rotation_refused: 1 };
  assert.equal(activityIssue(denied), "rotationRefused");
  assert.equal(activityIssue(denied, denied), undefined);
  assert.equal(activityIssue({ rotation_refused: 2 }, denied), "rotationRefused");
  assert.equal(activityIssue({ ...denied, reply_unconfirmed: 1 }), "unconfirmed");
  assert.equal(activityIssue({ control_refused: 1 }), undefined);
});

const dm = { name: "dm", key: "private", kind: "private", session: "a" };
const groups = ["four", "five"].map(name => ({ name, key: name + "Id", kind: "group" }));
const channels = [dm, ...groups];
const entries = groups.map(c => ({ scope: "qq1/" + c.name, key: c.key, state: "new", reply: true }));
const account = { account: "qq1", agent: "ema", selection: "approved", scopes: entries };
const row = c => ({ name: c.name, kind: c.kind, scope: "qq1/" + c.name, key: c.key,
  session: c.session ?? "common", version: 2, back: "origin",
  ...(c.kind === "group" ? { managedBy: "qq1", on: "mention" } : { on: "message" }) });

test("enrollment pins physical keys and keeps DM out of account scope", async () => {
  const edits = [];
  await enroll(async p => {
    if (p.op === "account.ls") return account;
    if (p.op === "ls") return [];
    edits.push(p);
  }, channels);
  assert.equal(edits.length, 2);
  assert.equal(edits[0].op, "account.set");
  assert.equal(edits[0].selection, account.selection);
  assert.deepEqual(edits[1].scope, { on: "qq1/dm", key: "private" });
  assert.equal(edits[1].on, "message");
  assert.equal(edits[1].session, "a");
  for (const scopes of [[...entries, { scope: "qq1/new" }], [entries[0]],
    entries.map(r => ({ ...r, reply: false })), entries.map(r => ({ ...r, key: "different" }))]) {
    await assert.rejects(enroll(async p => {
      assert.equal(p.op, "account.ls");
      return { ...account, scopes };
    }, channels), /unexpected_catalog/);
  }
});

test("a rapid remove and re-pair cannot revive an old conversation", async () => {
  const edits = [];
  await enroll(async p => {
    if (p.op === "account.ls") return { ...account, rule: { name: "qq1", back: "origin", version: 7 },
      scopes: entries.map((r, i) => ({ ...r, state: edits.length && !i ? "paused" : "managed" })) };
    if (p.op === "ls") return channels.map(row);
    edits.push(p);
    return { version: 8 };
  }, channels, [groups[0].key]);
  assert.deepEqual(edits.map(p => p.op), ["rm", "account.set", "account.resume"]);
  assert.equal(edits[0].name, "four");
  assert.equal(edits[2].version, 8);
  assert.equal(edits[2].key, groups[0].key);
});

test("preview recognizes a shared group session but rejects any DM overlap", () => {
  const rows = channels.map(row);
  assert.deepEqual(describe(channels, rows).map(r => r.shared), [false, true, true]);
  assert.equal(describe(channels, rows.slice(0, 1))[2].session, undefined);
  rows[0].session = rows[1].session;
  assert.throws(() => describe(channels, rows), /unexpected_catalog/);
});
