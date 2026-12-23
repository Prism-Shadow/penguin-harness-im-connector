#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function resolveHostDir() {
  const candidates = [
    process.env.PENGUIN_HOST_DIR,
    path.resolve(pkgRoot, "../penguin-world-plugin-host"),
    path.resolve(pkgRoot, "../penguin-harness"),
  ].filter(Boolean);
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "scripts/penguin-kit.mjs"))) {
      return dir;
    }
  }
  return null;
}

function run(cmd, args, cwd = pkgRoot) {
  const result = spawnSync(cmd, args, {
    cwd,
    stdio: "inherit",
    shell: process.platform === "win32" && !cmd.endsWith(".exe") && cmd !== process.execPath,
  });
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

const hostDir = resolveHostDir();
if (hostDir) {
  const kit = path.join(hostDir, "scripts/penguin-kit.mjs");
  run(process.execPath, [kit, "build", "--project", "tsconfig.server.json", "--sources", "src", "--out", "ifaces.json"]);
  if (fs.existsSync(path.join(pkgRoot, "src/cli"))) {
    run(process.execPath, [kit, "build", "--project", "tsconfig.cli.json", "--sources", "src/cli", "--out", "cli-ifaces.json"]);
  }
} else {
  console.warn(
    "[world-plugin] PENGUIN_HOST_DIR not found (checked env and sibling penguin-world-plugin-host / penguin-harness); skipping penguin-kit iface generation.",
  );
}

const tsupBin = path.join(
  pkgRoot,
  "node_modules",
  ".bin",
  process.platform === "win32" ? "tsup.cmd" : "tsup",
);
if (fs.existsSync(tsupBin)) {
  run(tsupBin, []);
} else {
  run("pnpm", ["exec", "tsup"]);
}
