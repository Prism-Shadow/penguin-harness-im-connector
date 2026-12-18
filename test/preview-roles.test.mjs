import test from "node:test";
import assert from "node:assert/strict";
import { roles } from "../preview/roles.mjs";

function host() {
  const channels = ["dm", "four", "five"].map((name, i) => ({
    name, key: "key-" + name, sender: "paired-" + name, kind: i ? "group" : "private",
  }));
  const rows = channels.map(c => ({ ...c, id: "hook-" + c.name, name: "auto-" + c.name, version: 1,
    contextBlocked: false, session: "old-" + c.name }));
  const pending = [], grants = [];
  let index = 0;
  const auth = roles(async p => {
    switch (p.op) {
      case "ls": return rows;
      case "rotate": {
        const h = rows.find(t => t.name === p.name && t.version === p.version);
        assert.equal(h.contextBlocked, true);
        rows[rows.indexOf(h)] = { ...h, version: h.version + 1, contextBlocked: false, session: "new-" + h.name };
        return rows.find(t => t.name === p.name);
      }
      case "identity.ls": return grants;
      case "identity.pending": return pending;
      case "identity.begin": {
        const proof = { id: "test-" + ++index, role: p.role, expected: p.sender, name: p.name,
          targets: p.targets?.map(t => t.name) ?? [p.name], expiresAt: Date.now() + 20000 };
        pending.push(proof);
        return { ...proof, code: "e".repeat(24) };
      }
      case "identity.confirm": {
        const proof = pending.find(item => item.id === p.id);
        assert.equal(p.sender, proof.expected);
        const grant = { ...proof, sender: p.sender };
        grants.push(grant);
        return grant;
      }
      case "identity.revoke":
        assert.equal(grants.pop().id, p.id);
        return { revoked: true };
      default: throw Error("unexpected command");
    }
  }, channels);
  const view = async name => (await auth.views(rows))[name];
  const act = async (cmd, name, ticket) => auth.act(cmd, name, ticket ?? (await view(name)).ticket);
  return { rows, pending, grants, view, act };
}

test("group operator needs the paired sender, local confirmation and current approval", async () => {
  const { rows, pending, grants, view, act } = host();
  assert.equal((await view("four")).state, "none");
  assert.match(await act("begin", "four"), /^\/pair [a-f0-9]{24}$/);
  assert.equal(pending[0].role, "operator");
  assert.deepEqual(pending[0].targets, ["auto-four"]);
  await assert.rejects(act("grant", "four"));
  pending[0].sender = "stranger";
  await assert.rejects(view("four"));
  pending[0].sender = pending[0].expected;
  const approved = await view("four");
  assert.equal(approved.state, "verified");
  assert.doesNotMatch(JSON.stringify(approved), /paired-|key-|test-|auto-|\/pair /);
  rows[1].version++;
  await assert.rejects(act("grant", "four", approved.ticket));
  assert.equal(grants.length, 0);
  rows[1].version--;
  await act("grant", "four");
  await assert.rejects(act("grant", "four", approved.ticket));
  assert.equal((await view("four")).state, "granted");
  assert.equal((await view("five")).state, "none");
  await act("drop", "four");
  assert.equal(grants.length, 0);
});

test("a private steward can target only the two materialized groups", async () => {
  const { rows, pending, view, act } = host();
  const previous = await view("dm");
  const other = rows.pop();
  assert.ok(!await view("dm"));
  await assert.rejects(act("begin", "dm", previous.ticket));
  rows.push(other);
  await act("begin", "dm");
  assert.equal(pending[0].role, "steward");
  assert.deepEqual(pending[0].targets, ["auto-four", "auto-five"]);
  await act("cancelRole", "dm");
  pending[0].sender = pending[0].expected;
  await assert.rejects(act("grant", "dm"));
  assert.equal((await view("dm")).state, "none");
});

test("only an inactive shared context can be replaced from a current group card", async () => {
  const { rows, view, act } = host();
  const prior = (await view("five")).ticket;
  await assert.rejects(act("fresh", "dm"));
  await assert.rejects(act("fresh", "five"));
  delete rows[2].contextBlocked;
  assert.ok(!await view("dm"));
  rows[2].contextBlocked = true;
  assert.ok(!await view("dm"));
  await assert.rejects(act("fresh", "five", prior));
  await assert.rejects(act("begin", "five"));
  const fresh = (await view("five")).ticket;
  await act("fresh", "five", fresh);
  await assert.rejects(act("fresh", "five", fresh));
  assert.deepEqual(rows.map(h => h.session), ["old-dm", "old-four", "new-auto-five"]);
  assert.equal((await view("dm")).state, "none");
});
