import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { switchboard } from "../preview/switchboard.mjs";
import { enroll, describe } from "../preview/catalog.mjs";
import { roles } from "../preview/roles.mjs";
import { pairingsPath } from "../preview/pairings.mjs";

const digest = (parts) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const qqPeer = (appId, kind, openid) => digest(["qq-peer", appId, kind, openid]).slice(0, 32);
const channelKey = ({ platform, bot, kind, topic, peer }) =>
  digest([platform, bot, kind, peer, topic]);

const fakeSdk = async () => ({ qqPeer, channelKey, digest });

// Persistent SQLite-backed hook host that faithfully models catalog.enroll(),
// catalog.describe(), roles.mjs, and per-bot SQLite state across restarts.
function createPersistentHost(pg) {
  function openDb(dbPath) {
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE IF NOT EXISTS hooks (
        name TEXT PRIMARY KEY,
        id TEXT NOT NULL,
        scope TEXT NOT NULL,
        key TEXT NOT NULL,
        kind TEXT NOT NULL,
        session TEXT NOT NULL,
        version INTEGER NOT NULL,
        on_mode TEXT NOT NULL,
        back TEXT NOT NULL,
        managed_by TEXT
      );
      CREATE TABLE IF NOT EXISTS account_rule (
        name TEXT PRIMARY KEY,
        version INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS account_paused (
        key TEXT PRIMARY KEY
      );
      CREATE TABLE IF NOT EXISTS grants (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        role TEXT NOT NULL,
        sender TEXT NOT NULL,
        targets_json TEXT NOT NULL
      );
    `);
    return db;
  }

  return function launchImpl(_pg, init, receive, fail) {
    const db = openDb(init.db);
    const pendingProofs = new Map();
    let seq = 0;
    let closed = false;
    let perm;
    const channels = init.channels;

    const listHooks = () =>
      db.prepare("SELECT * FROM hooks ORDER BY name").all().map((r) => ({
        name: r.name,
        id: r.id,
        scope: r.scope,
        key: r.key,
        kind: r.kind,
        session: r.session,
        version: Number(r.version),
        on: r.on_mode,
        back: r.back,
        observe: false,
        contextBlocked: false,
        ...(r.managed_by ? { managedBy: r.managed_by } : {}),
      }));

    async function hook(op) {
      if (op.op === "account.ls") {
        const ruleRow = db.prepare("SELECT name, version FROM account_rule WHERE name='qq1'").get();
        const hooks = listHooks();
        const paused = new Set(db.prepare("SELECT key FROM account_paused").all().map((r) => r.key));
        const groups = channels.filter((c) => c.kind === "group");
        return {
          account: "qq1",
          agent: init.agentId,
          selection: digest(groups.map((g) => g.key)),
          ...(ruleRow ? { rule: { name: ruleRow.name, back: "origin", version: Number(ruleRow.version) } } : {}),
          scopes: groups.map((c) => ({
            scope: "qq1/" + c.name,
            key: c.key,
            reply: true,
            state: paused.has(c.key)
              ? "paused"
              : hooks.some((h) => h.key === c.key)
                ? "managed"
                : "pending",
          })),
        };
      }
      if (op.op === "ls") return listHooks();
      if (op.op === "rm") {
        const row = db.prepare("SELECT * FROM hooks WHERE name=? AND version=?").get(op.name, op.version);
        assert.ok(row, "missing hook for rm");
        db.prepare("DELETE FROM hooks WHERE name=?").run(op.name);
        db.prepare("DELETE FROM grants WHERE name=?").run(op.name);
        if (row.managed_by) db.prepare("INSERT OR IGNORE INTO account_paused VALUES (?)").run(row.key);
        return { removed: op.name, version: op.version };
      }
      if (op.op === "account.set") {
        const prev = db.prepare("SELECT version FROM account_rule WHERE name='qq1'").get();
        const nextVer = prev ? Number(prev.version) + 1 : 1;
        db.prepare("INSERT INTO account_rule VALUES ('qq1', ?) ON CONFLICT(name) DO UPDATE SET version=?").run(nextVer, nextVer);
        return { version: nextVer };
      }
      if (op.op === "account.resume") {
        db.prepare("DELETE FROM account_paused WHERE key=?").run(op.key);
        const prev = db.prepare("SELECT version FROM account_rule WHERE name='qq1'").get();
        const nextVer = Number(prev.version) + 1;
        db.prepare("UPDATE account_rule SET version=? WHERE name='qq1'").run(nextVer);
        return { version: nextVer };
      }
      if (op.op === "set") {
        db.prepare(
          `INSERT INTO hooks(name, id, scope, key, kind, session, version, on_mode, back, managed_by)
           VALUES (?,?,?,?,?,?,1,?,?,NULL)
           ON CONFLICT(name) DO UPDATE SET scope=excluded.scope, key=excluded.key, session=excluded.session, version=version+1`,
        ).run(op.name, "hk_" + op.name, op.scope.on, op.scope.key, "private", op.session, op.on, op.back);
        return listHooks().find((h) => h.name === op.name);
      }
      if (op.op === "identity.ls") {
        const existing = new Set(listHooks().map((h) => h.name));
        return db.prepare("SELECT * FROM grants").all()
          .filter((r) => existing.has(r.name))
          .map((r) => ({
            id: r.id,
            name: r.name,
            role: r.role,
            sender: r.sender,
            targets: JSON.parse(r.targets_json),
          }));
      }
      if (op.op === "identity.pending") {
        return [...pendingProofs.values()];
      }
      if (op.op === "identity.begin") {
        const code = digest(["pair-code", op.name, ++seq]).slice(0, 24);
        const proof = {
          id: "proof_" + seq,
          name: op.name,
          role: op.role,
          expected: op.sender,
          targets: op.targets ? op.targets.map((t) => t.name) : [op.name],
          expiresAt: Date.now() + 60_000,
          code,
        };
        pendingProofs.set(proof.id, proof);
        return proof;
      }
      if (op.op === "identity.confirm") {
        const proof = pendingProofs.get(op.id);
        assert.ok(proof && proof.sender === op.sender);
        const grantId = "grant_" + ++seq;
        db.prepare("INSERT INTO grants VALUES (?,?,?,?,?)").run(
          grantId, proof.name, proof.role, op.sender, JSON.stringify(proof.targets),
        );
        pendingProofs.delete(op.id);
        return { id: grantId, name: proof.name, role: proof.role, sender: op.sender, targets: proof.targets };
      }
      if (op.op === "identity.revoke") {
        const changed = db.prepare("DELETE FROM grants WHERE id=?").run(op.id).changes === 1;
        return { revoked: changed };
      }
      throw Error("unsupported_hook_op:" + op.op);
    }

    async function emitBindings() {
      if (closed) return;
      const rows = listHooks();
      receive({
        type: "bindings",
        rows: describe(channels, rows),
        roles: await perm.views(rows),
      });
    }

    const readyPromise = (async () => {
      try {
        perm = roles(hook, channels);
        await enroll(hook, channels, init.retired, { resetRoles: init.resetRoles === true });
        await emitBindings();
      } catch (err) {
        if (!closed) fail(err?.message ?? "startup");
      }
    })();

    return {
      pending: new Map(),
      async drain() { await readyPromise; },
      async close() {
        closed = true;
        try { db.close(); } catch {}
      },
      async manage({ cmd, name, ticket }) {
        await readyPromise;
        const command = await perm.act(cmd, name, ticket);
        await emitBindings();
        return command;
      },
      send(msg) {
        if (closed || msg.type !== "message") return;
        const ev = msg.event;
        const ch = channels.find(
          (c) => c.kind === (ev.kind === "group" ? "group" : "private") &&
            c.peer === qqPeer(init.appId, c.kind, ev.openid),
        );
        if (!ch) return;

        // Control message (/pair <24hex>) verifies matching pending proof.
        if (ev.content.startsWith("/pair ")) {
          const code = ev.content.slice(6);
          const senderDigest = digest([ch.key, ev.senderOpenid]);
          for (const p of pendingProofs.values()) {
            if (p.code === code && p.expected === senderDigest) {
              p.sender = senderDigest;
            }
          }
          void emitBindings();
          return;
        }

        // Normal message: provision group session on first message, then reply with session id.
        void (async () => {
          await readyPromise;
          let row = listHooks().find((h) => h.key === ch.key);
          if (!row && ch.kind === "group") {
            const sess = await pg.create("QQ · " + ch.name, true);
            db.prepare(
              `INSERT INTO hooks(name, id, scope, key, kind, session, version, on_mode, back, managed_by)
               VALUES (?,?,?,?,?,?,1,'mention','origin','qq1')`,
            ).run("auto_" + ch.name, "hk_" + ch.name, "qq1/" + ch.name, ch.key, "group", sess);
            row = listHooks().find((h) => h.key === ch.key);
            await emitBindings();
          }
          if (!row || closed) return;
          pg.routed.push({ slot: ch.name, session: row.session, text: ev.content });
          receive({ type: "reply", id: msg.id, text: `${row.session}:${ev.content}` });
        })();
      },
    };
  };
}

function createFakePg(root) {
  let nextSession = 0;
  const sessions = new Map();
  const routed = [];
  return {
    model: "offline-restart-model",
    routed,
    qq: { agentId: "ema_qq", env: {} },
    fields: { joint: root, home: root, workspace: root, projectId: "default_project", agentId: "ema_trial" },
    async create(title) {
      const id = "sess_" + ++nextSession;
      sessions.set(id, { sessionId: id, title, archived: false });
      return id;
    },
    async api(path, body, method) {
      if (path.startsWith("sessions/") && !method) {
        const id = decodeURIComponent(path.slice("sessions/".length));
        const row = sessions.get(id);
        if (!row) throw Error("api_404");
        return { session: row };
      }
      return { ok: true };
    },
  };
}

async function waitFor(fn, label = "condition") {
  for (let i = 0; i < 120; i++) {
    if (fn()) return;
    await delay(25);
  }
  throw Error("timeout_waiting_for_" + label);
}

test("end-to-end offline restart restores 3 paired slots, resets elevated roles, respects unlink, and isolates bots", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "qq-restart-e2e-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true, maxRetries: 4 }));

  const pg = createFakePg(dataDir);
  const launchImpl = createPersistentHost(pg);
  let msgSeq = 0;

  function boot(appId) {
    const replies = [];
    const send = (board, name, text, extra = {}) => {
      const ev = {
        kind: name === "dm" ? "c2c" : "group",
        openid: name + "_id",
        senderOpenid: name === "dm" ? name + "_id" : "owner_user",
        messageId: "msg_" + ++msgSeq,
        content: text,
        original: true,
        ...(name !== "dm" ? { mentioned: true } : {}),
        ...extra,
      };
      board.handlers.onMessage(ev);
      return ev;
    };
    return switchboard({
      pg,
      appId,
      sdkImpl: fakeSdk,
      launchImpl,
      client: {
        async sendMessage(p) {
          if (p.replyValid()) replies.push(p);
        },
      },
    }).then((board) => ({ board, replies, send: (name, text, extra) => send(board, name, text, extra) }));
  }

  // --- Launch 1: pair all 3 slots, exchange messages, grant operator & steward ---
  const run1 = await boot("10000");
  run1.board.handlers.onReady();

  const codeDm = run1.board.act("code", "dm");
  const codeFour = run1.board.act("code", "four");
  const codeFive = run1.board.act("code", "five");
  run1.send("dm", codeDm);
  run1.send("four", codeFour);
  run1.send("five", codeFive);
  await waitFor(() => run1.board.snapshot().rooms.every((r) => r.paired && r.state === "ready"), "launch1_ready");

  const m1 = run1.send("dm", "hello_dm_1");
  const m2 = run1.send("four", "hello_four_1");
  const m3 = run1.send("five", "hello_five_1");
  await waitFor(() => [m1, m2, m3].every((m) => run1.replies.some((r) => r.msgId === m.messageId)), "launch1_replies");

  const sDm = run1.board.session("dm");
  const sFour = run1.board.session("four");
  const sFive = run1.board.session("five");
  assert.equal(new Set([sDm, sFour, sFive]).size, 3);

  // Elevate temporary roles on launch 1 (operator on four, steward on dm).
  const grantRole = async (slot) => {
    const before = run1.board.snapshot().rooms.find((r) => r.name === slot).role;
    const pairCmd = await run1.board.manage("begin", slot, before.ticket);
    await waitFor(() => run1.board.snapshot().rooms.find((r) => r.name === slot).role.state === "waiting", slot + "_waiting");
    run1.send(slot, pairCmd);
    await waitFor(() => run1.board.snapshot().rooms.find((r) => r.name === slot).role.state === "verified", slot + "_verified");
    const verified = run1.board.snapshot().rooms.find((r) => r.name === slot).role;
    await run1.board.manage("grant", slot, verified.ticket);
    await waitFor(() => run1.board.snapshot().rooms.find((r) => r.name === slot).role.state === "granted", slot + "_granted");
  };
  await grantRole("four");
  await grantRole("dm");

  // Inspect persisted file: zero secrets, zero one-time codes, zero roles.
  const persistedFile = pairingsPath(dataDir, "10000");
  const persistedRaw = readFileSync(persistedFile, "utf8");
  assert.doesNotMatch(persistedRaw, /联接码|\/pair|\/confirm|steward|operator|appSecret|grant_/);

  await run1.board.close();

  // --- Launch 2: restart with SAME dataDir -> auto-restore all 3 WITHOUT /pair ---
  const run2 = await boot("10000");
  assert.equal(run2.board.snapshot().rooms.every((r) => r.paired), true);
  run2.board.handlers.onReady();
  await waitFor(() => run2.board.snapshot().rooms.every((r) => r.state === "ready" && r.hasSession), "launch2_restore");

  assert.equal(run2.board.session("dm"), sDm);
  assert.equal(run2.board.session("four"), sFour);
  assert.equal(run2.board.session("five"), sFive);

  // Elevated roles MUST NOT silently escalate across restart!
  assert.equal(run2.board.snapshot().rooms.find((r) => r.name === "four").role.state, "none");
  assert.equal(run2.board.snapshot().rooms.find((r) => r.name === "dm").role.state, "none");

  // Messages after restart route directly to existing sessions.
  const r1 = run2.send("dm", "after_restart_dm");
  const r2 = run2.send("four", "after_restart_four");
  const r3 = run2.send("five", "after_restart_five");
  await waitFor(() => [r1, r2, r3].every((m) => run2.replies.some((p) => p.msgId === m.messageId)), "launch2_replies");
  assert.equal(run2.replies.find((p) => p.msgId === r1.messageId).content, sDm + ":after_restart_dm");
  assert.equal(run2.replies.find((p) => p.msgId === r2.messageId).content, sFour + ":after_restart_four");
  assert.equal(run2.replies.find((p) => p.msgId === r3.messageId).content, sFive + ":after_restart_five");

  // Unlink group "five", wait for reload, then stop.
  run2.board.act("remove", "five");
  await waitFor(() => {
    const rooms = run2.board.snapshot().rooms;
    return !rooms.find((r) => r.name === "five").paired &&
      rooms.find((r) => r.name === "dm").state === "ready" &&
      rooms.find((r) => r.name === "four").state === "ready";
  }, "launch2_unlink");
  await run2.board.close();

  // --- Launch 3: restart -> "five" stays unpaired, "dm" & "four" stay paired ---
  const run3 = await boot("10000");
  run3.board.handlers.onReady();
  await waitFor(() => {
    const rooms = run3.board.snapshot().rooms;
    return rooms.find((r) => r.name === "dm").state === "ready" &&
      rooms.find((r) => r.name === "four").state === "ready";
  }, "launch3_restore");

  assert.equal(run3.board.snapshot().rooms.find((r) => r.name === "five").paired, false);
  assert.equal(run3.board.session("five"), undefined);
  assert.equal(run3.board.session("dm"), sDm);
  assert.equal(run3.board.session("four"), sFour);

  // Unlinked "five" ignores messages, while "four" still routes to sFour.
  run3.send("five", "should_be_ignored");
  const f3 = run3.send("four", "still_paired_four");
  await waitFor(() => run3.replies.some((p) => p.msgId === f3.messageId), "launch3_four_reply");
  assert.equal(run3.replies.find((p) => p.msgId === f3.messageId).content, sFour + ":still_paired_four");
  assert.equal(run3.replies.length, 1);

  // Fresh re-pair of "five" after unlink works cleanly and creates a brand-new session.
  const reCode = run3.board.act("code", "five");
  run3.send("five", reCode);
  await waitFor(() => run3.board.snapshot().rooms.find((r) => r.name === "five").state === "ready", "launch3_repair");
  const reMsg = run3.send("five", "fresh_after_repair");
  await waitFor(() => run3.replies.some((p) => p.msgId === reMsg.messageId), "launch3_repair_reply");
  const sFiveNew = run3.board.session("five");
  assert.ok(sFiveNew && sFiveNew !== sFive);
  await run3.board.close();

  // --- Launch 4: switching to a DIFFERENT bot appId NEVER inherits old pairings ---
  const otherBot = await boot("20000");
  assert.equal(otherBot.board.snapshot().rooms.every((r) => !r.paired), true);
  await otherBot.board.close();

  // --- Launch 5: corrupted persistence file fails closed (0 paired slots, no crash) ---
  writeFileSync(persistedFile, "{corrupted_json", "utf8");
  const corrupted = await boot("10000");
  assert.equal(corrupted.board.snapshot().rooms.every((r) => !r.paired), true);
  await corrupted.board.close();
});
