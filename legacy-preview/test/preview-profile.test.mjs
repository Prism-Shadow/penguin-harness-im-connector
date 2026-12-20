import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { localSession, checkProfile } from "../preview/profile.mjs";

async function temporary(t) {
  const root = await mkdtemp(join(tmpdir(), "trial-profile-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  return root;
}

test("trial refuses to start a second gateway from a previously saved binding", async t => {
  const root = await temporary(t);
  checkProfile(root);
  const db = new DatabaseSync(join(root, "web.db"));
  try {
    db.exec("CREATE TABLE messaging_bindings(enabled INTEGER); INSERT INTO messaging_bindings VALUES(0);");
    checkProfile(root);
    db.exec("UPDATE messaging_bindings SET enabled=1");
    assert.throws(() => checkProfile(root), /other_connector_active/);
    assert.equal(db.prepare("SELECT enabled FROM messaging_bindings").get().enabled, 1);
  } finally { db.close() }
});

test("the desktop preserves its session pointer on transient lookup failure", async t => {
  const root = await temporary(t);
  const file = join(root, "local-session");
  let n = 0;
  const pg = { fields: { projectId: "p", agentId: "a", workspace: root },
    create: async () => "chat" + ++n };
  assert.equal(await localSession(root, pg), "chat1");
  pg.api = async () => { throw Error("api_503") };
  await assert.rejects(localSession(root, pg), /api_503/);
  assert.equal(await readFile(file, "utf8"), "chat1");
  pg.api = async () => ({ session: { ...pg.fields, sessionId: "chat1", approvalMode: "deny-all" } });
  assert.equal(await localSession(root, pg), "chat1");
  pg.api = async () => { throw Error("api_404") };
  assert.equal(await localSession(root, pg), "chat2");
  await writeFile(file, "../bad");
  await assert.rejects(localSession(root, pg), /invalid_local_session/);
  assert.equal(n, 2);
});
