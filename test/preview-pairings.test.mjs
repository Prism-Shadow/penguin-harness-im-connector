import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { admission } from "../preview/admission.mjs";
import { enroll } from "../preview/catalog.mjs";
import { botScopeKey, createPairingStore, PAIRINGS_VERSION } from "../preview/pairings.mjs";

const hex64 = (label) => createHash("sha256").update(label).digest("hex");

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "qq-pairings-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  return dir;
}

function makeSlot(name, extras = {}) {
  const kind = name === "dm" ? "c2c" : "group";
  const openid = name + "_openid";
  const senderOpenid = kind === "c2c" ? openid : "owner_" + name;
  return {
    name,
    alias: name === "dm" ? "私聊" : name === "four" ? "4 人群" : "5 人群",
    kind,
    openid,
    senderOpenid,
    peer: "peer_" + name,
    key: hex64("key_" + name),
    sender: hex64("sender_" + name),
    session: "sess_" + name,
    paused: false,
    pairedAt: 1700000000000,
    ...extras,
  };
}

test("pairings store saves atomically, loads cleanly, and removes unlinked slots", (t) => {
  const dir = tempDir(t);
  let clock = 1700000001000;
  const store = createPairingStore({ dir, appId: "bot_alpha", now: () => ++clock });

  assert.deepEqual(store.load(), { ok: true, slots: {} });

  const dm = makeSlot("dm");
  const four = makeSlot("four");
  const five = makeSlot("five", { paused: true, session: null });
  store.save({ dm, four, five });

  // No leftover temp files after atomic rename.
  const files = readdirSync(dir);
  assert.equal(files.length, 1);
  assert.ok(files[0].startsWith("qq-pairings-") && files[0].endsWith(".json"));

  const raw = readFileSync(store.file, "utf8");
  const parsed = JSON.parse(raw);
  assert.equal(parsed.version, PAIRINGS_VERSION);
  assert.equal(parsed.botKey, botScopeKey("bot_alpha"));
  assert.doesNotMatch(raw, /appSecret|联接码|\/pair|\/confirm|steward|operator/);

  const loaded = store.load();
  assert.equal(loaded.ok, true);
  assert.deepEqual(Object.keys(loaded.slots).sort(), ["dm", "five", "four"]);
  assert.equal(loaded.slots.dm.session, "sess_dm");
  assert.equal(loaded.slots.five.paused, true);
  assert.equal(loaded.slots.five.session, null);

  // Unlinking removes the slot immediately and leaves other slots intact.
  store.remove("five");
  const afterRemove = store.load();
  assert.equal(afterRemove.ok, true);
  assert.deepEqual(Object.keys(afterRemove.slots).sort(), ["dm", "four"]);
  assert.equal(afterRemove.slots.five, undefined);
});

test("pairings store enforces strict bot-identity isolation even if a file is copied across bots", (t) => {
  const dir = tempDir(t);
  const botA = createPairingStore({ dir, appId: "app_A" });
  const botB = createPairingStore({ dir, appId: "app_B" });

  assert.notEqual(botA.file, botB.file);
  assert.notEqual(botA.botKey, botB.botKey);

  botA.save({ dm: makeSlot("dm"), four: makeSlot("four") });
  assert.equal(Object.keys(botA.load().slots).length, 2);
  assert.deepEqual(botB.load(), { ok: true, slots: {} });

  // Even if someone copies botA's file over botB's path, botKey mismatch fails closed.
  writeFileSync(botB.file, readFileSync(botA.file, "utf8"));
  const crossLoaded = botB.load();
  assert.equal(crossLoaded.ok, false);
  assert.equal(crossLoaded.reason, "bot_mismatch");
  assert.deepEqual(crossLoaded.slots, {});
});

test("pairings store fails closed on corrupted, version-mismatched, secret-tainted, or invalid files", (t) => {
  const dir = tempDir(t);
  const store = createPairingStore({ dir, appId: "app_failclosed" });
  const validPayload = store.save({ dm: makeSlot("dm") });

  const cases = [
    ["truncated JSON", "{not valid json"],
    ["non-object root", "[]"],
    ["version mismatch", JSON.stringify({ ...validPayload, version: 99 })],
    ["extra top-level secret", JSON.stringify({ ...validPayload, appSecret: "s3cr3t" })],
    ["extra slot role", JSON.stringify({ ...validPayload, slots: { dm: { ...validPayload.slots.dm, role: "steward" } } })],
    ["extra slot proof", JSON.stringify({ ...validPayload, slots: { dm: { ...validPayload.slots.dm, proof: "abc" } } })],
    ["mismatched slot kind", JSON.stringify({ ...validPayload, slots: { dm: { ...validPayload.slots.dm, kind: "group" } } })],
    ["dm sender mismatch", JSON.stringify({ ...validPayload, slots: { dm: { ...validPayload.slots.dm, senderOpenid: "other" } } })],
    ["reserved code in alias", JSON.stringify({ ...validPayload, slots: { dm: { ...validPayload.slots.dm, alias: "联接码 " + "a".repeat(24) } } })],
    ["unknown slot name", JSON.stringify({ ...validPayload, slots: { extra: makeSlot("four", { name: "extra" }) } })],
    ["duplicate peer across slots", JSON.stringify({
      ...validPayload,
      slots: {
        four: makeSlot("four", { openid: "same_group" }),
        five: makeSlot("five", { openid: "same_group" }),
      },
    })],
    ["oversized file", " ".repeat(70000)],
  ];

  for (const [label, body] of cases) {
    writeFileSync(store.file, body, "utf8");
    const result = store.load();
    assert.equal(result.ok, false, "expected fail-closed for: " + label);
    assert.deepEqual(result.slots, {}, "expected 0 slots for: " + label);
  }

  // Validation callback failure also fails closed.
  store.save({ dm: makeSlot("dm") });
  const rejected = store.load({ validate: () => false });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.reason, "validation_failed");
  assert.deepEqual(rejected.slots, {});
});

test("admission.restore rehydrates paired routing and rejects invalid or duplicate entries", () => {
  let allowedControl = false;
  const gate = admission({ allowControl: () => allowedControl });
  gate.restore({ name: "dm", kind: "c2c", openid: "user1", senderOpenid: "user1" });
  gate.restore({ name: "four", kind: "group", openid: "grp4", senderOpenid: "owner4" });
  gate.restore({ name: "five", kind: "group", openid: "grp5", senderOpenid: "owner5", paused: true });

  assert.equal(gate.status("dm").paired, true);
  assert.equal(gate.status("four").paired, true);
  assert.equal(gate.status("five").paused, true);

  assert.throws(() => gate.restore({ name: "dm", kind: "c2c", openid: "user2", senderOpenid: "user2" }), /invalid_restore/);
  assert.throws(() => gate.issue("dm"), /unavailable/);

  gate.network(true);
  // Restored dm & four accept messages without /pair; paused five ignores messages.
  const dmMsg = gate.accept({
    kind: "c2c", openid: "user1", senderOpenid: "user1", messageId: "m1", content: "你好", original: true,
  });
  assert.equal(dmMsg?.type, "message");
  assert.equal(dmMsg?.name, "dm");

  const fourMsg = gate.accept({
    kind: "group", openid: "grp4", senderOpenid: "visitor", messageId: "m2", content: "在吗", original: true, mentioned: true,
  });
  assert.equal(fourMsg?.type, "message");
  assert.equal(fourMsg?.name, "four");

  const pausedMsg = gate.accept({
    kind: "group", openid: "grp5", senderOpenid: "owner5", messageId: "m3", content: "忽略", original: true, mentioned: true,
  });
  assert.equal(pausedMsg, undefined);

  // Restored issuer still enforces control sender check.
  allowedControl = true;
  const code = "/pair " + "b".repeat(24);
  assert.equal(gate.accept({
    kind: "group", openid: "grp4", senderOpenid: "visitor", messageId: "m4", content: code, original: true, mentioned: true,
  }), undefined);
  const ctrl = gate.accept({
    kind: "group", openid: "grp4", senderOpenid: "owner4", messageId: "m5", content: code, original: true, mentioned: true,
  });
  assert.equal(ctrl?.type, "control");
  assert.equal(ctrl?.name, "four");

  // Duplicate peer across slots is rejected.
  const gate2 = admission();
  gate2.restore({ name: "four", kind: "group", openid: "dup_grp", senderOpenid: "owner" });
  assert.throws(
    () => gate2.restore({ name: "five", kind: "group", openid: "dup_grp", senderOpenid: "owner" }),
    /duplicate_restore/,
  );
});

test("catalog.enroll revokes leftover elevated grants only when resetRoles is true", async () => {
  const dm = { name: "dm", key: hex64("dm"), kind: "private", session: "s_dm" };
  const groups = ["four", "five"].map((name) => ({ name, key: hex64(name), kind: "group" }));
  const channels = [dm, ...groups];
  const grants = [{ id: "g_op" }, { id: "g_steward" }];
  const revoked = [];

  const hook = async (p) => {
    if (p.op === "account.ls") {
      return {
        account: "qq1",
        agent: "ema_qq",
        selection: "sel1",
        rule: { name: "qq1", back: "origin", version: 1 },
        scopes: groups.map((c) => ({ scope: "qq1/" + c.name, key: c.key, state: "managed", reply: true })),
      };
    }
    if (p.op === "ls") {
      return channels.map((c) => ({
        name: c.name,
        kind: c.kind,
        scope: "qq1/" + c.name,
        key: c.key,
        session: c.session ?? "s_" + c.name,
        version: 1,
        back: "origin",
        ...(c.kind === "group" ? { managedBy: "qq1", on: "mention" } : { on: "message" }),
      }));
    }
    if (p.op === "account.set") return { version: 2 };
    if (p.op === "identity.ls") return [...grants];
    if (p.op === "identity.revoke") {
      revoked.push(p.id);
      return { revoked: true };
    }
    throw Error("unexpected_op: " + p.op);
  };

  await enroll(hook, channels, [], { resetRoles: false });
  assert.deepEqual(revoked, []);

  await enroll(hook, channels, [], { resetRoles: true });
  assert.deepEqual(revoked, ["g_op", "g_steward"]);
});
