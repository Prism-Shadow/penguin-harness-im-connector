/**
 * Multi-File Package Revision Snapshot, Semver Bump & Full-Package Rollback Helpers (R44).
 *
 * Ensures Level 2 directory packages hash and snapshot ALL editable source files
 * (`manifest.json`, `index.mjs`, `lib/*`, `SKILL.md`, `templates/*` — never `data/`),
 * compute per-revision `changedFiles`, support `patch | minor | major` version bumps,
 * and restore full multi-file state cleanly on rollback.
 *
 * Strict L4 DAG: imports ONLY `node:*`, L0 vocabulary, `./filter-source.js`,
 * `./extension-packages.js`, and `./extension-storage.js`.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { WorldExtensionVersionBump } from "../shared/vocabulary.js";
import { atomicWriteScriptFile, sha256Text } from "./filter-source.js";
import {
  listPackageSourceFiles,
  readPackageSourceFile,
  resolveSafePackageFilePath,
  writePackageSourceFile,
} from "./extension-packages.js";

/** Increments a semver string (`X.Y.Z`) according to `patch | minor | major`. */
export function bumpSemver(current: string | undefined, bump: WorldExtensionVersionBump): string {
  const raw = (current ?? "").trim().replace(/^v/i, "");
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(raw);
  const major = match ? Number(match[1]) : 1;
  const minor = match ? Number(match[2]) : 0;
  const patch = match && match[3] !== undefined ? Number(match[3]) : 0;
  if (bump === "major") return `${major + 1}.0.0`;
  if (bump === "minor") return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}

/** Reads all allowed editable source files in a Level 2 directory package into a deterministic map. */
export function collectPackageSnapshotFiles(extDir: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const item of listPackageSourceFiles(extDir)) {
    try {
      const read = readPackageSourceFile(extDir, item.relPath);
      files[read.relPath] = read.content;
    } catch {
      // Ignore transient unreadable file during snapshot
    }
  }
  return files;
}

/** Computes a deterministic SHA-256 across all package source files (or single-file source). */
export function computePackageSnapshotSha256(
  files: Record<string, string> | undefined,
  fallbackSource: string,
): string {
  if (!files || Object.keys(files).length === 0) {
    return sha256Text(fallbackSource);
  }
  const hash = createHash("sha256");
  const keys = Object.keys(files).sort((a, b) => a.localeCompare(b));
  for (const key of keys) {
    hash.update(key, "utf8");
    hash.update("\0", "utf8");
    hash.update(files[key] ?? "", "utf8");
    hash.update("\0\n", "utf8");
  }
  return hash.digest("hex");
}

/** Returns sorted relative paths added, modified, or removed between two package snapshots. */
export function diffRevisionFileMaps(
  prevFiles: Record<string, string> | undefined,
  nextFiles: Record<string, string> | undefined,
): string[] {
  if (!nextFiles) return [];
  const allKeys = new Set<string>([
    ...Object.keys(prevFiles ?? {}),
    ...Object.keys(nextFiles),
  ]);
  const changed: string[] = [];
  for (const key of allKeys) {
    if ((prevFiles?.[key] ?? undefined) !== (nextFiles[key] ?? undefined)) {
      changed.push(key);
    }
  }
  return changed.sort((a, b) => a.localeCompare(b));
}

/** Bumps `version` inside a Level 2 package's `manifest.json` on disk and returns the new version. */
export function bumpDirectoryPackageManifestVersion(
  extensionsDir: string,
  extDir: string,
  bump: WorldExtensionVersionBump,
): string {
  const manifestPath = path.join(extDir, "manifest.json");
  let manifestObj: Record<string, unknown> = {};
  if (fs.existsSync(manifestPath)) {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        manifestObj = { ...(parsed as Record<string, unknown>) };
      }
    } catch {
      manifestObj = {};
    }
  }
  const currentVer = typeof manifestObj.version === "string" ? manifestObj.version : "1.0.0";
  const nextVer = bumpSemver(currentVer, bump);
  manifestObj.version = nextVer;
  writePackageSourceFile(
    extensionsDir,
    extDir,
    "manifest.json",
    `${JSON.stringify(manifestObj, null, 2)}\n`,
  );
  return nextVer;
}

/** Bumps `version: "X.Y.Z"` inline in a Level 1 single-file `.mjs` export if present. */
export function bumpSingleFileSourceVersion(
  sourceCode: string,
  currentVersion: string | undefined,
  bump: WorldExtensionVersionBump,
): { sourceCode: string; version: string } {
  const nextVer = bumpSemver(currentVersion, bump);
  const replaced = sourceCode.replace(
    /(\bversion\s*:\s*["'])([^"']+)(["'])/,
    `$1${nextVer}$3`,
  );
  return { sourceCode: replaced, version: nextVer };
}

/** Restores all files from a Level 2 revision snapshot onto disk without touching `data/`. */
export function restorePackageSnapshotFiles(
  extensionsDir: string,
  extDir: string,
  snapshotFiles: Record<string, string>,
): void {
  const currentFiles = listPackageSourceFiles(extDir).map((f) => f.relPath);
  const targetKeys = new Set(Object.keys(snapshotFiles));

  // Validate and write every target file
  for (const [relPath, content] of Object.entries(snapshotFiles)) {
    writePackageSourceFile(extensionsDir, extDir, relPath, content);
  }

  // Remove editable source files that did not exist in the target revision (never touches data/)
  for (const relPath of currentFiles) {
    if (targetKeys.has(relPath)) continue;
    try {
      const { fullPath } = resolveSafePackageFilePath(extDir, relPath);
      if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
        fs.unlinkSync(fullPath);
      }
    } catch {
      // ignore non-removable stale file
    }
  }
}

/** Restores a single-file or full directory package revision onto disk for rollback. */
export function writeRevisionSnapshotToDisk(args: {
  extensionsDir: string;
  filePath: string;
  packageDir?: string;
  sourceCode: string;
  files?: Record<string, string>;
}): void {
  if (args.packageDir && args.files && Object.keys(args.files).length > 0) {
    restorePackageSnapshotFiles(args.extensionsDir, args.packageDir, args.files);
    return;
  }
  atomicWriteScriptFile(args.filePath, args.sourceCode);
}
