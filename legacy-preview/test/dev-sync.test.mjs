import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { formatStatusTable, inspectWorkspace, parseArgs } from "../scripts/dev-sync.mjs";

function initGitRepo(dir) {
  mkdirSync(dir, { recursive: true });
  const git = (...args) => execFileSync("git", args, { cwd: dir, windowsHide: true, encoding: "utf8" }).trim();
  git("init", "-b", "main");
  git("config", "user.email", "dev@example.com");
  git("config", "user.name", "Dev");
  writeFileSync(join(dir, "README.md"), "ok\n");
  git("add", "README.md");
  git("commit", "-m", "init");
  return git("rev-parse", "HEAD");
}

test("dev-sync parses CLI options and inspects lock alignment without mutating repos", (t) => {
  assert.deepEqual(parseArgs([]).command, "status");
  const parsed = parseArgs(["check", "--strict", "--all", "--repos=connector,world"]);
  assert.equal(parsed.command, "check");
  assert.equal(parsed.flags.strict, true);
  assert.equal(parsed.flags.all, true);
  assert.deepEqual(parsed.flags.repos, ["connector", "world"]);
  assert.throws(() => parseArgs(["status", "--bogus"]), /unknown_flag/);

  const base = mkdtempSync(join(tmpdir(), "dev-sync-"));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 4 }));

  const worldDir = join(base, "world-im");
  const triggerDir = join(base, "penguin-world-trigger");
  const receiverDir = join(base, "penguin-world-receiver");
  const uiDir = join(base, "penguin-world-ui");
  const connectorDir = join(base, "connector");

  const shaWorld = initGitRepo(worldDir);
  const shaTrigger = initGitRepo(triggerDir);
  const shaReceiver = initGitRepo(receiverDir);
  const shaUi = initGitRepo(uiDir);
  initGitRepo(connectorDir);

  mkdirSync(join(connectorDir, "plugins/world-trigger/src"), { recursive: true });
  writeFileSync(join(connectorDir, "plugins/world-trigger/src/hooks.ts"), "// stub\n");
  writeFileSync(
    join(connectorDir, "sources.lock.json"),
    JSON.stringify({
      penguin: shaUi,
      world: shaWorld,
      trigger: { base: shaTrigger, head: shaTrigger },
      receiver: { base: shaReceiver, head: "0".repeat(40) },
    }),
  );
  writeFileSync(
    join(connectorDir, "modules.lock.json"),
    JSON.stringify({ "plugins/world-trigger/src/hooks.ts": "1".repeat(40) }),
  );

  const report = inspectWorkspace({
    root: connectorDir,
    overrides: { world: worldDir, trigger: triggerDir, receiver: receiverDir, ui: uiDir },
  });
  assert.equal(report.summary.aligned, false);
  assert.equal(report.summary.driftCount, 1);
  assert.equal(report.summary.missingCount, 0);
  assert.equal(report.modules.locked, 1);
  assert.deepEqual(report.modules.missing, []);
  assert.equal(report.repos.find((r) => r.name === "world-im").state, "aligned");
  assert.equal(report.repos.find((r) => r.name === "penguin-world-receiver").state, "drift");

  const table = formatStatusTable(report);
  assert.match(table, /world-im/);
  assert.match(table, /aligned/);
  assert.match(table, /drift/);
});
