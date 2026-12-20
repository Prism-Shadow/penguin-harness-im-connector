#!/usr/bin/env node
// Read-only cross-repo lock drift inspector and one-command local test runner.
// Never mutates git state, lockfiles, or sibling repositories.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function parseArgs(argv) {
  const args = [...argv];
  let command = "status";
  if (args[0] && !args[0].startsWith("-")) command = args.shift();
  const flags = {
    json: false,
    strict: false,
    all: false,
    repos: null,
    world: null,
    trigger: null,
    receiver: null,
    ui: null,
    joint: null,
    plugin: null,
    allowModel: null,
    help: false,
  };
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === "-h" || token === "--help") flags.help = true;
    else if (token === "--json") flags.json = true;
    else if (token === "--strict") flags.strict = true;
    else if (token === "--all") flags.all = true;
    else if (token.startsWith("--repos=")) flags.repos = token.slice("--repos=".length).split(",").filter(Boolean);
    else if (token === "--repos" && args[i + 1]) flags.repos = args[++i].split(",").filter(Boolean);
    else if (token === "--world" && args[i + 1]) flags.world = resolve(args[++i]);
    else if (token === "--trigger" && args[i + 1]) flags.trigger = resolve(args[++i]);
    else if (token === "--receiver" && args[i + 1]) flags.receiver = resolve(args[++i]);
    else if (token === "--ui" && args[i + 1]) flags.ui = resolve(args[++i]);
    else if (token === "--joint" && args[i + 1]) flags.joint = resolve(args[++i]);
    else if (token === "--plugin" && args[i + 1]) flags.plugin = resolve(args[++i]);
    else if (token === "--allow-model" && args[i + 1]) flags.allowModel = resolve(args[++i]);
    else throw Error("unknown_flag: " + token);
  }
  return { command, flags };
}

function git(cwd, ...args) {
  return execFileSync("git", args, {
    cwd,
    windowsHide: true,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

export function inspectRepo(name, dir, pinnedSha = null) {
  if (!existsSync(dir)) {
    return { name, dir, exists: false, state: "missing", pinned: pinnedSha };
  }
  try {
    const head = git(dir, "rev-parse", "HEAD");
    const branch = git(dir, "rev-parse", "--abbrev-ref", "HEAD");
    const porcelain = git(dir, "status", "--porcelain");
    const dirty = porcelain ? porcelain.split(/\r?\n/).filter(Boolean).length : 0;
    let state = "unpinned";
    if (pinnedSha) {
      state = head === pinnedSha ? "aligned" : "drift";
    }
    return {
      name,
      dir,
      exists: true,
      branch,
      head,
      shortHead: head.slice(0, 12),
      pinned: pinnedSha,
      shortPinned: pinnedSha ? pinnedSha.slice(0, 12) : null,
      dirty,
      state,
    };
  } catch (err) {
    return {
      name,
      dir,
      exists: true,
      state: "error",
      pinned: pinnedSha,
      error: err instanceof Error ? err.message : "git_failed",
    };
  }
}

export function inspectWorkspace({ root = REPO_ROOT, overrides = {} } = {}) {
  const parent = resolve(root, "..");
  const sources = JSON.parse(readFileSync(join(root, "sources.lock.json"), "utf8"));
  const modulesLock = JSON.parse(readFileSync(join(root, "modules.lock.json"), "utf8"));
  const missingModules = Object.keys(modulesLock).filter((rel) => !existsSync(join(root, rel)));

  const repos = [
    inspectRepo("connector", root, null),
    inspectRepo("world-im", overrides.world ?? join(parent, "world-im"), sources.world),
    inspectRepo(
      "penguin-world-trigger",
      overrides.trigger ?? join(parent, "penguin-world-trigger"),
      sources.trigger?.head ?? null,
    ),
    inspectRepo(
      "penguin-world-receiver",
      overrides.receiver ?? join(parent, "penguin-world-receiver"),
      sources.receiver?.head ?? null,
    ),
    inspectRepo(
      "penguin-world-ui",
      overrides.ui ?? join(parent, "penguin-world-ui"),
      sources.penguin ?? null,
    ),
  ];

  const driftCount = repos.filter((r) => r.state === "drift").length;
  const missingCount = repos.filter((r) => r.state === "missing" || r.state === "error").length;

  return {
    root,
    sources,
    modules: {
      locked: Object.keys(modulesLock).length,
      missing: missingModules,
    },
    repos,
    summary: {
      aligned: driftCount === 0 && missingCount === 0 && missingModules.length === 0,
      driftCount,
      missingCount,
    },
  };
}

export function formatStatusTable(report) {
  const lines = [
    "Cross-Repo Lock & Workspace Status (read-only)",
    "--------------------------------------------------------------------------------",
    "Repo                     Branch                 HEAD          Pinned        State",
    "--------------------------------------------------------------------------------",
  ];
  for (const r of report.repos) {
    const col = (s, n) => String(s ?? "-").padEnd(n);
    const dirtyTag = r.dirty ? ` (+${r.dirty} dirty)` : "";
    lines.push(
      `${col(r.name, 25)}${col(r.branch ?? "-", 23)}${col(r.shortHead ?? "-", 14)}${col(r.shortPinned ?? "-", 14)}${r.state}${dirtyTag}`,
    );
  }
  lines.push("--------------------------------------------------------------------------------");
  lines.push(
    `modules.lock.json: ${report.modules.locked} pinned entries, ${report.modules.missing.length} missing`,
  );
  if (report.modules.missing.length) {
    lines.push("Missing module files: " + report.modules.missing.join(", "));
  }
  return lines.join("\n");
}

function runStep(label, command, args, cwd) {
  const started = Date.now();
  const result = spawnSync(command, args, {
    cwd,
    stdio: "inherit",
    windowsHide: true,
    shell: process.platform === "win32" && command === "npm",
  });
  const ms = Date.now() - started;
  const ok = result.status === 0;
  return { label, ok, status: result.status ?? 1, ms };
}

function runTests(report, flags) {
  const selected = new Set(flags.repos ?? (flags.all ? ["connector", "world-im"] : ["connector"]));
  const results = [];
  if (selected.has("connector")) {
    results.push(runStep("connector (node --test)", process.execPath, ["--test", "test/*.test.mjs"], report.root));
  }
  if (selected.has("world-im") || selected.has("world")) {
    const worldRepo = report.repos.find((r) => r.name === "world-im");
    if (worldRepo?.exists) {
      results.push(runStep("world-im (npm test)", "npm", ["test"], worldRepo.dir));
    } else {
      results.push({ label: "world-im", ok: false, status: 1, ms: 0, error: "missing_repo" });
    }
  }
  return results;
}

function printHelp() {
  console.log(`Usage: node scripts/dev-sync.mjs [command] [options]

Commands:
  status        Read-only 4-repo git & sources.lock.json drift check (default)
  test          Run connector unit tests (add --all or --repos=connector,world)
  check         Run status + unit tests (+ optional preview/check.mjs when --joint & --plugin are given)
  help          Show this help

Options:
  --json                Output machine-readable JSON (status)
  --strict              Exit non-zero if any repo drifts from sources.lock.json or is missing
  --all                 Include sibling world-im tests in 'test' / 'check'
  --repos=a,b           Explicit comma-separated repos for test runner (connector,world)
  --world <dir>         Override ../world-im path
  --trigger <dir>       Override ../penguin-world-trigger path
  --receiver <dir>      Override ../penguin-world-receiver path
  --ui <dir>            Override ../penguin-world-ui path
  --joint <dir>         Built joint runtime directory for preview/check.mjs
  --plugin <dir>        Built portable plugin directory for preview/check.mjs
  --allow-model <dir>   Use real Penguin model data dir instead of --offline (incurs model cost)`);
}

function main() {
  const { command, flags } = parseArgs(process.argv.slice(2));
  if (flags.help || command === "help") {
    printHelp();
    return;
  }
  const report = inspectWorkspace({
    root: REPO_ROOT,
    overrides: {
      world: flags.world,
      trigger: flags.trigger,
      receiver: flags.receiver,
      ui: flags.ui,
    },
  });

  if (command === "status") {
    if (flags.json) console.log(JSON.stringify(report, null, 2));
    else console.log(formatStatusTable(report));
    if (flags.strict && !report.summary.aligned) process.exitCode = 1;
    return;
  }

  if (command === "test" || command === "check") {
    if (command === "check") {
      console.log(formatStatusTable(report));
      if (flags.strict && !report.summary.aligned) {
        process.exitCode = 1;
        return;
      }
    }
    const results = runTests(report, flags);
    if (command === "check" && flags.joint && flags.plugin) {
      const checkArgs = [
        join(REPO_ROOT, "preview/check.mjs"),
        flags.joint,
        flags.plugin,
        ...(flags.allowModel ? ["--allow-model", flags.allowModel] : ["--offline"]),
        "--media",
        "--sharing",
        "--continuity",
      ];
      results.push(runStep("preview/check.mjs", process.execPath, checkArgs, REPO_ROOT));
    }
    console.log("\nSummary:");
    for (const r of results) {
      console.log(`  [${r.ok ? "PASS" : "FAIL"}] ${r.label} (${r.ms}ms)`);
    }
    if (results.some((r) => !r.ok)) process.exitCode = 1;
    return;
  }

  throw Error("unknown_command: " + command);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}
