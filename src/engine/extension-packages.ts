/**
 * Level 2 Layered Directory Extension Packages, Safe Confinement, Per-Scope Configs,
 * Extension Data Files & SKILL.md Helpers (C8).
 *
 * Strict DAG: imports ONLY `node:*`, `../shared/vocabulary.js`, `../storage/index.js`,
 * `./filter-source.js`, `./extension-storage.js`, and `./runtime-bridge.js`.
 */
import fs from "node:fs";
import path from "node:path";
import type { MessagingHistory, WorldState } from "../storage/index.js";
import {
  normalizeWorldExtensionConfigSchema,
  type WorldExtensionDataFileInfo,
  type WorldExtensionPackageFileInfo,
  type WorldExtensionPackageKind,
  type WorldExtensionRecord,
  type WorldExtensionReplyFile,
  type WorldExtensionScopeInfo,
  type WorldExtensionSessionRunResult,
  type WorldPlatform,
} from "../shared/vocabulary.js";
import type { ExtensionHostCallbacks } from "./extension-host.js";
import { enforceExtensionDataDirQuota } from "./extension-governance.js";
import {
  downloadExtensionAttachment,
  type RemotePlatformAttachmentDownloader,
} from "./extension-interactive-helpers.js";
import { atomicWriteScriptFile } from "./filter-source.js";
import { resolveSafeExtensionPath, validateExtensionSyntax } from "./extension-storage.js";
import { sanitizePlatformHistoryNoise } from "./proactive-ops.js";
import {
  isWorldPlatform,
  parseScopeKey,
  WorldControllerError,
  type WorldProactiveSendAttachment,
} from "./runtime-bridge.js";

export const MAX_PACKAGE_FILE_BYTES = 256 * 1024;
export const MAX_DATA_FILE_BYTES = 2 * 1024 * 1024;
const VALID_PKG_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

const SAFE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".md": "text/markdown; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".jsonl": "application/x-ndjson; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".pdf": "application/pdf",
};

export interface DetectedExtensionPackage {
  name: string;
  packageKind: WorldExtensionPackageKind;
  entryPath: string;
  entryRel: string;
  packageDir?: string;
  manifestPath?: string;
  manifestJson?: Record<string, unknown>;
}

export interface DataFileDownloadInfo {
  fullPath: string;
  relPath: string;
  size: number;
  mimeType: string;
  url: string;
  updatedAt: string;
}

/** Validates an extension package identifier (no separators, dots, or escapes). */
export function validateExtPackageName(rawName: string): string {
  const trimmed = typeof rawName === "string" ? rawName.trim() : "";
  const base = trimmed.endsWith(".mjs") ? trimmed.slice(0, -4) : trimmed;
  if (
    !base ||
    trimmed.includes("\0") ||
    trimmed.includes("..") ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    path.isAbsolute(trimmed) ||
    !VALID_PKG_NAME_RE.test(base)
  ) {
    throw new WorldControllerError(
      400,
      "invalid_extension_name",
      `非法的扩展名称「${trimmed}」：仅允许字母、数字、连字符(-)与下划线(_)，且须以字母或数字开头。`,
    );
  }
  return base;
}

/** Maps a file path extension to a safe HTTP Content-Type MIME string. */
export function getSafeMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return SAFE_MIME_BY_EXT[ext] ?? "application/octet-stream";
}

/** Determines World outbound attachment kind from a MIME type. */
export function attachmentKindForMime(mimeType: string): "image" | "file" | "voice" {
  const lower = mimeType.toLowerCase();
  if (lower.startsWith("image/")) return "image";
  if (lower.startsWith("audio/")) return "voice";
  return "file";
}

/** Builds the safe HTTP download URL for an extension data file. */
export function buildExtensionDataFileUrl(extName: string, relPath: string): string {
  const norm = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  const encodedParts = norm
    .split("/")
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join("/");
  return `/api/world/extensions/${encodeURIComponent(extName)}/files/${encodedParts}`;
}

function normalizeAndRejectEscape(rawRel: string, errorCode: string): string {
  const trimmed = typeof rawRel === "string" ? rawRel.trim() : "";
  if (!trimmed || trimmed.includes("\0") || path.isAbsolute(trimmed) || /^[a-zA-Z]:/.test(trimmed)) {
    throw new WorldControllerError(400, errorCode, `非法文件路径「${trimmed}」：禁止绝对路径或空路径。`);
  }
  const norm = trimmed.replace(/\\/g, "/");
  if (norm.startsWith("/") || norm.endsWith("/")) {
    throw new WorldControllerError(400, errorCode, `非法文件路径「${trimmed}」。`);
  }
  const segments = norm.split("/");
  if (segments.some((s) => !s || s === "." || s === "..")) {
    throw new WorldControllerError(400, errorCode, `非法文件路径「${trimmed}」：禁止路径穿越（..）。`);
  }
  return segments.join("/");
}

/** Checks whether a normalized package-relative path is allowed in a Level 2 directory package. */
export function isAllowedPackageRelPath(normRel: string): boolean {
  const segments = normRel.split("/");
  if (segments.some((s) => s.startsWith(".") || s === "node_modules")) return false;
  if (segments[0] === "data") return false;
  if (normRel === "manifest.json" || normRel === "index.mjs" || normRel === "SKILL.md") return true;
  if (/^lib\/(?:[^/]+\/)*[^/]+\.(?:mjs|js)$/.test(normRel)) return true;
  if (/^templates\/.+$/.test(normRel)) return true;
  if (/^[^/]+\.(?:md|json)$/.test(normRel)) return true;
  return false;
}

/** Strictly confines a package source file path inside `extDir`. */
export function resolveSafePackageFilePath(
  extDir: string,
  relPath: string,
): { relPath: string; fullPath: string } {
  const norm = normalizeAndRejectEscape(relPath, "invalid_package_file_path");
  if (!isAllowedPackageRelPath(norm)) {
    throw new WorldControllerError(
      400,
      "forbidden_package_file_path",
      `不允许访问或写入扩展包路径「${norm}」：仅允许 manifest.json、index.mjs、SKILL.md、lib/**/*.mjs|js、templates/**/* 与顶层 *.md/*.json。`,
    );
  }
  const root = path.resolve(extDir);
  const fullPath = path.resolve(root, norm);
  const rel = path.relative(root, fullPath);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new WorldControllerError(400, "package_path_escape", "扩展包文件路径越界，已拒绝访问。");
  }
  return { relPath: norm, fullPath };
}

/** Resolves the isolated runtime data directory for a directory or single-file extension. */
export function resolveExtensionDataDir(
  extensionsDir: string,
  name: string,
  packageKind: WorldExtensionPackageKind = "single_file",
): string {
  const safeName = validateExtPackageName(name);
  const base = path.resolve(extensionsDir);
  return packageKind === "directory"
    ? path.resolve(base, safeName, "data")
    : path.resolve(base, ".data", safeName);
}

/** Strictly confines an extension runtime data file path inside `dataDir`. */
export function resolveSafeDataFilePath(
  dataDir: string,
  relPath: string,
): { relPath: string; fullPath: string } {
  const norm = normalizeAndRejectEscape(relPath, "invalid_data_file_path");
  const root = path.resolve(dataDir);
  const fullPath = path.resolve(root, norm);
  const rel = path.relative(root, fullPath);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new WorldControllerError(400, "data_path_escape", "扩展数据文件路径越界，已拒绝访问。");
  }
  return { relPath: norm, fullPath };
}

function tryReadJsonObject(filePath: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** Detects whether `name` is a Level 2 directory package or a Level 1 single-file `.mjs`. */
export function detectExtensionPackage(
  extensionsDir: string,
  name: string,
): DetectedExtensionPackage | null {
  const safeName = validateExtPackageName(name);
  const root = path.resolve(extensionsDir);
  const pkgDir = path.resolve(root, safeName);
  const manifestPath = path.join(pkgDir, "manifest.json");

  if (fs.existsSync(manifestPath) && fs.statSync(manifestPath).isFile()) {
    const manifestJson = tryReadJsonObject(manifestPath);
    const rawEntry =
      typeof manifestJson?.entry === "string" && manifestJson.entry.trim()
        ? manifestJson.entry.trim()
        : "index.mjs";
    const { relPath: entryRel, fullPath: entryPath } = resolveSafePackageFilePath(pkgDir, rawEntry);
    return {
      name: safeName,
      packageKind: "directory",
      entryPath,
      entryRel,
      packageDir: pkgDir,
      manifestPath,
      ...(manifestJson ? { manifestJson } : {}),
    };
  }

  const singlePath = path.resolve(root, `${safeName}.mjs`);
  if (fs.existsSync(singlePath) && fs.statSync(singlePath).isFile()) {
    return {
      name: safeName,
      packageKind: "single_file",
      entryPath: singlePath,
      entryRel: `${safeName}.mjs`,
    };
  }
  return null;
}

/** Scans `<extensionsDir>` for both Level 2 `<dir>/manifest.json` packages and Level 1 `*.mjs`. */
export function discoverDiskExtensions(extensionsDir: string): DetectedExtensionPackage[] {
  const root = path.resolve(extensionsDir);
  if (!fs.existsSync(root)) return [];

  const found = new Map<string, DetectedExtensionPackage>();
  const entries = fs.readdirSync(root, { withFileTypes: true });

  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    if (entry.isDirectory() && VALID_PKG_NAME_RE.test(entry.name)) {
      const manifestPath = path.join(root, entry.name, "manifest.json");
      if (!fs.existsSync(manifestPath)) continue;
      try {
        const detected = detectExtensionPackage(root, entry.name);
        if (detected && fs.existsSync(detected.entryPath)) found.set(detected.name, detected);
      } catch {
        // skip invalid directory manifest on discovery scan
      }
    }
  }

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".mjs") || entry.name.startsWith(".")) continue;
    const baseName = entry.name.slice(0, -4);
    if (!VALID_PKG_NAME_RE.test(baseName) || found.has(baseName)) continue;
    found.set(baseName, {
      name: baseName,
      packageKind: "single_file",
      entryPath: path.resolve(root, entry.name),
      entryRel: entry.name,
    });
  }

  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function collectFilesRecursive(
  rootDir: string,
  currentDir: string,
  skipHiddenAndData: boolean,
  out: Array<{ relPath: string; stat: fs.Stats }>,
): void {
  if (!fs.existsSync(currentDir)) return;
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    if (skipHiddenAndData && (entry.name.startsWith(".") || entry.name === "node_modules")) continue;
    const full = path.join(currentDir, entry.name);
    const rel = path.relative(rootDir, full).replace(/\\/g, "/");
    if (skipHiddenAndData && (rel === "data" || rel.startsWith("data/"))) continue;
    if (entry.isDirectory()) {
      collectFilesRecursive(rootDir, full, skipHiddenAndData, out);
    } else if (entry.isFile()) {
      out.push({ relPath: rel, stat: fs.statSync(full) });
    }
  }
}

/** Lists editable source files inside a Level 2 directory package. */
export function listPackageSourceFiles(extDir: string): WorldExtensionPackageFileInfo[] {
  const root = path.resolve(extDir);
  if (!fs.existsSync(root)) return [];
  const raw: Array<{ relPath: string; stat: fs.Stats }> = [];
  collectFilesRecursive(root, root, true, raw);
  return raw
    .filter((item) => isAllowedPackageRelPath(item.relPath))
    .sort((a, b) => a.relPath.localeCompare(b.relPath))
    .map((item) => ({
      relPath: item.relPath,
      size: item.stat.size,
      editable: true,
      updatedAt: item.stat.mtime.toISOString(),
    }));
}

/** Reads a validated source file inside a Level 2 directory package. */
export function readPackageSourceFile(
  extDir: string,
  relPath: string,
): { relPath: string; content: string; size: number; updatedAt: string } {
  const { relPath: norm, fullPath } = resolveSafePackageFilePath(extDir, relPath);
  if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
    throw new WorldControllerError(404, "package_file_not_found", `扩展包文件「${norm}」不存在。`);
  }
  const content = fs.readFileSync(fullPath, "utf8");
  const stat = fs.statSync(fullPath);
  return { relPath: norm, content, size: stat.size, updatedAt: stat.mtime.toISOString() };
}

/** Validates syntax/JSON and atomically writes a source file inside a Level 2 directory package. */
export function writePackageSourceFile(
  extensionsDir: string,
  extDir: string,
  relPath: string,
  content: string,
): { relPath: string; fullPath: string; size: number; updatedAt: string } {
  const { relPath: norm, fullPath } = resolveSafePackageFilePath(extDir, relPath);
  if (typeof content !== "string") {
    throw new WorldControllerError(400, "invalid_file_content", "文件内容必须为字符串。");
  }
  if (Buffer.byteLength(content, "utf8") > MAX_PACKAGE_FILE_BYTES) {
    throw new WorldControllerError(
      400,
      "package_file_too_large",
      `扩展包文件体积超过 ${Math.floor(MAX_PACKAGE_FILE_BYTES / 1024)} KB 上限。`,
    );
  }
  if (norm.endsWith(".mjs") || norm.endsWith(".js")) {
    validateExtensionSyntax(extensionsDir, content, norm);
  } else if (norm.endsWith(".json")) {
    try {
      const parsed: unknown = JSON.parse(content);
      if (norm === "manifest.json" && (!parsed || typeof parsed !== "object" || Array.isArray(parsed))) {
        throw new Error("manifest.json must be a JSON object");
      }
    } catch (err) {
      throw new WorldControllerError(
        400,
        "invalid_json_file",
        `JSON 文件「${norm}」语法错误：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  atomicWriteScriptFile(fullPath, content);
  const stat = fs.statSync(fullPath);
  return { relPath: norm, fullPath, size: stat.size, updatedAt: stat.mtime.toISOString() };
}

/** Lists runtime data files generated by an extension (e.g. reports, charts, exports). */
export function listExtensionDataFiles(
  dataDir: string,
  extName: string,
  prefix?: string,
): WorldExtensionDataFileInfo[] {
  const root = path.resolve(dataDir);
  if (!fs.existsSync(root)) return [];
  const raw: Array<{ relPath: string; stat: fs.Stats }> = [];
  collectFilesRecursive(root, root, false, raw);
  const normPrefix = prefix ? prefix.replace(/\\/g, "/").replace(/^\/+/, "") : "";
  return raw
    .filter((item) => (!normPrefix ? true : item.relPath.startsWith(normPrefix)))
    .sort((a, b) => a.relPath.localeCompare(b.relPath))
    .map((item) => ({
      relPath: item.relPath,
      size: item.stat.size,
      mimeType: getSafeMimeType(item.relPath),
      url: buildExtensionDataFileUrl(extName, item.relPath),
      updatedAt: item.stat.mtime.toISOString(),
    }));
}

/** Reads an extension runtime data file as UTF-8 text, returning `null` if absent. */
export function readExtensionDataFile(dataDir: string, relPath: string): string | null {
  const { fullPath } = resolveSafeDataFilePath(dataDir, relPath);
  if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) return null;
  return fs.readFileSync(fullPath, "utf8");
}

/** Atomically writes a runtime data file inside the extension's confined data directory. */
export function writeExtensionDataFile(
  dataDir: string,
  extName: string,
  relPath: string,
  data: string | Buffer,
  quotaOpts?: { maxTotalBytes?: number; maxFiles?: number },
): WorldExtensionDataFileInfo {
  const { relPath: norm, fullPath } = resolveSafeDataFilePath(dataDir, relPath);
  const buf = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  if (buf.byteLength > MAX_DATA_FILE_BYTES) {
    throw new WorldControllerError(
      400,
      "data_file_too_large",
      `扩展数据文件体积超过 ${Math.floor(MAX_DATA_FILE_BYTES / 1024 / 1024)} MB 上限。`,
    );
  }
  enforceExtensionDataDirQuota(dataDir, norm, buf.byteLength, quotaOpts);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, buf);
  const stat = fs.statSync(fullPath);
  return {
    relPath: norm,
    size: stat.size,
    mimeType: getSafeMimeType(norm),
    url: buildExtensionDataFileUrl(extName, norm),
    updatedAt: stat.mtime.toISOString(),
  };
}

/** Resolves an extension data file for safe HTTP download with MIME mapping. */
export function resolveDataFileDownload(
  dataDir: string,
  extName: string,
  relPath: string,
): DataFileDownloadInfo {
  const { relPath: norm, fullPath } = resolveSafeDataFilePath(dataDir, relPath);
  if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
    throw new WorldControllerError(404, "data_file_not_found", `扩展数据文件「${norm}」不存在。`);
  }
  const stat = fs.statSync(fullPath);
  return {
    fullPath,
    relPath: norm,
    size: stat.size,
    mimeType: getSafeMimeType(norm),
    url: buildExtensionDataFileUrl(extName, norm),
    updatedAt: stat.mtime.toISOString(),
  };
}

/** Merges `configSchema` defaults -> `"*"` persisted config -> exact `scopeKey` overrides. */
export function resolveMergedConfig(
  worldState: WorldState,
  ext: Pick<WorldExtensionRecord, "name" | "manifest">,
  scopeKey?: string,
): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  const schema = normalizeWorldExtensionConfigSchema(ext.manifest?.configSchema);
  if (schema) {
    for (const field of schema) {
      if (field.default !== undefined) {
        merged[field.key] = field.default;
      }
    }
  }
  Object.assign(merged, worldState.getExtensionConfig(ext.name, "*"));
  const scoped = scopeKey?.trim();
  if (scoped && scoped !== "*") {
    Object.assign(merged, worldState.getExtensionConfig(ext.name, scoped));
  }
  return merged;
}

/** Reads `SKILL.md` (or a safe package-relative skill file) for a Level 2 directory package. */
export function readPackageSkill(extDir: string | undefined, skillRel?: string): string | null {
  if (!extDir) return null;
  const target = skillRel?.trim() || "SKILL.md";
  const { fullPath } = resolveSafePackageFilePath(extDir, target);
  if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) return null;
  return fs.readFileSync(fullPath, "utf8");
}

/**
 * Reads a template asset strictly confined inside `<extDir>/templates/`.
 * Accepts either `"digest.html"` (auto-prefixed) or `"templates/digest.html"`.
 */
export function readPackageTemplate(extDir: string | undefined, relPath: string): string | null {
  const normInput = normalizeAndRejectEscape(relPath, "invalid_template_path");
  const target = normInput.startsWith("templates/") ? normInput : `templates/${normInput}`;
  if (!extDir) return null;
  const { relPath: norm, fullPath } = resolveSafePackageFilePath(extDir, target);
  if (!norm.startsWith("templates/")) {
    throw new WorldControllerError(400, "invalid_template_path", `模板路径必须位于 templates/ 目录下：「${relPath}」。`);
  }
  const tplRoot = path.resolve(extDir, "templates");
  const relToTpl = path.relative(tplRoot, fullPath);
  if (!relToTpl || relToTpl.startsWith("..") || path.isAbsolute(relToTpl)) {
    throw new WorldControllerError(400, "template_path_escape", "模板路径越界，已拒绝访问。");
  }
  if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) return null;
  return fs.readFileSync(fullPath, "utf8");
}

/** Converts `WorldExtensionReplyFile[]` into validated outbound attachment descriptors. */
export function resolveReplyFilesToAttachments(
  dataDir: string,
  files?: readonly WorldExtensionReplyFile[],
): WorldProactiveSendAttachment[] {
  if (!Array.isArray(files) || files.length === 0) return [];
  const out: WorldProactiveSendAttachment[] = [];
  for (const item of files) {
    if (!item || typeof item !== "object") continue;
    let filePath = "";
    if (typeof item.dataFile === "string" && item.dataFile.trim()) {
      filePath = resolveSafeDataFilePath(dataDir, item.dataFile).fullPath;
    } else if (typeof item.path === "string" && item.path.trim()) {
      const raw = item.path.trim();
      filePath = path.isAbsolute(raw) ? path.resolve(raw) : resolveSafeDataFilePath(dataDir, raw).fullPath;
    }
    if (!filePath || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) continue;
    const mimeType = item.mimeType?.trim() || getSafeMimeType(filePath);
    out.push({
      kind: attachmentKindForMime(mimeType),
      filePath,
      fileName: item.name?.trim() || path.basename(filePath),
      mimeType,
    });
  }
  return out;
}

/** Validates and writes a full Level 2 directory extension package atomically to disk. */
export function writeDirectoryPackageFiles(args: {
  extensionsDir: string;
  name: string;
  manifest?: Record<string, unknown>;
  entrySource: string;
  skillMd?: string;
  files?: Record<string, string>;
}): { safeName: string; packageDir: string; entryPath: string; entryRel: string } {
  const safeName = validateExtPackageName(args.name);
  const packageDir = path.resolve(args.extensionsDir, safeName);
  const manifestObj: Record<string, unknown> = {
    name: safeName,
    version: "1.0.0",
    entry: "index.mjs",
    ...(args.manifest ?? {}),
  };
  const entryRel =
    typeof manifestObj.entry === "string" && manifestObj.entry.trim()
      ? manifestObj.entry.trim()
      : "index.mjs";

  const staged = new Map<string, string>();
  staged.set("manifest.json", `${JSON.stringify(manifestObj, null, 2)}\n`);
  staged.set(entryRel, args.entrySource);
  if (typeof args.skillMd === "string") staged.set("SKILL.md", args.skillMd);
  if (args.files) {
    for (const [rel, content] of Object.entries(args.files)) {
      staged.set(rel, content);
    }
  }

  for (const [rel, content] of staged.entries()) {
    const { relPath: norm } = resolveSafePackageFilePath(packageDir, rel);
    if (norm.endsWith(".mjs") || norm.endsWith(".js")) {
      validateExtensionSyntax(args.extensionsDir, content, norm);
    } else if (norm.endsWith(".json")) {
      JSON.parse(content);
    }
  }

  fs.mkdirSync(packageDir, { recursive: true });
  for (const [rel, content] of staged.entries()) {
    writePackageSourceFile(args.extensionsDir, packageDir, rel, content);
  }
  const { fullPath: entryPath } = resolveSafePackageFilePath(packageDir, entryRel);
  return { safeName, packageDir, entryPath, entryRel };
}

/** Auto-registers any Level 2 directory packages or Level 1 `.mjs` files found on disk. */
export function syncDiscoveredDiskExtensions(worldState: WorldState, extensionsDir: string): void {
  const discovered = discoverDiskExtensions(extensionsDir);
  for (const pkg of discovered) {
    const existing = worldState.findExtension(pkg.name);
    if (!existing) {
      const mj = pkg.manifestJson;
      worldState.upsertExtension({
        name: pkg.name,
        title: typeof mj?.title === "string" && mj.title.trim() ? mj.title.trim() : pkg.name,
        description: typeof mj?.description === "string" ? mj.description : "",
        filePath: pkg.entryPath,
        scopeKey: "*",
        enabled: true,
        status: "active",
        packageKind: pkg.packageKind,
      });
    } else if (existing.filePath !== pkg.entryPath || existing.packageKind !== pkg.packageKind) {
      worldState.patchExtension(pkg.name, { filePath: pkg.entryPath, packageKind: pkg.packageKind });
    }
  }
}

/** Confined disk removal for both Level 2 directory packages and Level 1 single-file `.mjs`. */
export function removeExtensionFromDisk(extensionsDir: string, ext: WorldExtensionRecord): void {
  try {
    if (ext.packageKind === "directory" && ext.packageDir) {
      const root = path.resolve(extensionsDir);
      const target = path.resolve(ext.packageDir);
      const rel = path.relative(root, target);
      if (rel && !rel.startsWith("..") && !path.isAbsolute(rel) && fs.existsSync(target)) {
        fs.rmSync(target, { recursive: true, force: true });
      }
      return;
    }
    const { filePath } = resolveSafeExtensionPath(extensionsDir, ext.name);
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    // ignore safe cleanup error
  }
}

/** Aggregates bound + discovered scopes deduplicated by `scopeKey`, with optional online status & filters. */
export function collectExtensionScopes(
  worldState: WorldState,
  filter?: { platform?: WorldPlatform | string; enabledOnly?: boolean },
  isBotOnline?: (platform: WorldPlatform, botId: string) => boolean,
): WorldExtensionScopeInfo[] {
  const byScope = new Map<string, WorldExtensionScopeInfo>();
  for (const b of worldState.listBindings()) {
    const existing = byScope.get(b.scopeKey);
    if (existing && existing.enabled && !b.enabled) continue;
    const parsed = parseScopeKey(b.scopeKey, b.platform, b.botId, b.chatKind);
    const online = isBotOnline ? isBotOnline(b.platform, b.botId) : undefined;
    byScope.set(b.scopeKey, {
      scopeKey: b.scopeKey,
      platform: b.platform,
      botId: b.botId,
      chatId: parsed.chatId,
      chatKind: b.chatKind,
      ...(b.chatLabel ? { chatLabel: b.chatLabel } : {}),
      ...(b.topicLabel ? { topicLabel: b.topicLabel } : {}),
      enabled: b.enabled,
      bound: true,
      ...(online !== undefined ? { online } : {}),
    });
  }
  for (const d of worldState.listDiscoveredScopes()) {
    if (byScope.has(d.scopeKey)) continue;
    const parsed = parseScopeKey(d.scopeKey, d.platform, d.botId, d.chatKind);
    const online = isBotOnline ? isBotOnline(d.platform, d.botId) : undefined;
    byScope.set(d.scopeKey, {
      scopeKey: d.scopeKey,
      platform: d.platform,
      botId: d.botId,
      chatId: parsed.chatId,
      chatKind: d.chatKind,
      ...(d.chatLabel ? { chatLabel: d.chatLabel } : {}),
      ...(d.topicLabel ? { topicLabel: d.topicLabel } : {}),
      enabled: false,
      bound: false,
      ...(online !== undefined ? { online } : {}),
    });
  }
  const platformFilter = typeof filter?.platform === "string" && isWorldPlatform(filter.platform)
    ? filter.platform
    : undefined;
  const enabledOnly = filter?.enabledOnly === true;
  return [...byScope.values()]
    .filter((item) => (!platformFilter || item.platform === platformFilter) && (!enabledOnly || item.enabled))
    .sort((a, b) => a.scopeKey.localeCompare(b.scopeKey));
}

export interface HostCallbackWiringInput {
  worldState: WorldState;
  messagingHistory: MessagingHistory;
  getExtensionsDir: () => string;
  now: () => number;
  log: (line: string) => void;
  listScopes?: (filter?: { platform?: WorldPlatform; enabledOnly?: boolean }) => WorldExtensionScopeInfo[];
  readHistory?: (scopeKey: string, opts?: Record<string, unknown>) => Promise<unknown> | unknown;
  sendProactive?: (
    scopeKey: string,
    text: string,
    opts?: { markdown?: boolean; attachments?: WorldProactiveSendAttachment[] },
  ) => Promise<unknown>;
  callAction?: (scopeKey: string, action: string, args?: Record<string, unknown>) => Promise<unknown> | unknown;
  askUser?: (scopeKey: string, question: string, options: unknown[]) => Promise<unknown> | unknown;
  runSessionTask?: (args: {
    extName: string;
    scopeKey: string;
    prompt: string;
    skillText?: string;
    isolate?: boolean;
    timeoutMs?: number;
    json?: boolean;
    messageId?: string;
  }) => Promise<WorldExtensionSessionRunResult>;
  downloadPlatformAttachment?: RemotePlatformAttachmentDownloader;
  onScheduleTick: (
    extName: string,
    scheduleId: string,
    scopeKey: string,
    meta?: { windowKey?: string; timezone?: string; catchUp?: boolean },
  ) => Promise<void>;
}

/** Builds the full `ExtensionHostCallbacks` table bridging worker reverse-RPC calls to host services. */
export function buildExtensionHostCallbacks(input: HostCallbackWiringInput): ExtensionHostCallbacks {
  const resolveDataDir = (extName: string): string => {
    const ext = input.worldState.findExtension(extName.trim());
    const kind: WorldExtensionPackageKind = ext?.packageKind ?? "single_file";
    return resolveExtensionDataDir(input.getExtensionsDir(), ext?.name ?? validateExtPackageName(extName), kind);
  };

  return {
    kvGet: (extName, scopeKey, key) => input.worldState.getExtensionKv(extName, scopeKey, key),
    kvSet: (extName, scopeKey, key, value) => input.worldState.setExtensionKv(extName, scopeKey, key, value),
    kvIncr: (extName, scopeKey, key, delta) => input.worldState.incrExtensionKv(extName, scopeKey, key, delta),
    kvDel: (extName, scopeKey, key) => input.worldState.deleteExtensionKv(extName, scopeKey, key),
    kvList: (extName, scopeKey, prefix) =>
      input.worldState.listExtensionKv(extName, { scopeKey, ...(prefix ? { prefix } : {}) }),
    listScopes: (_extName, filter) => {
      const normalized = filter
        ? {
            ...(typeof filter.platform === "string" && isWorldPlatform(filter.platform)
              ? { platform: filter.platform }
              : {}),
            ...(filter.enabledOnly === true ? { enabledOnly: true } : {}),
          }
        : undefined;
      return input.listScopes
        ? input.listScopes(normalized)
        : collectExtensionScopes(input.worldState, normalized);
    },
    readHistory: async (_extName, scopeKey, opts) => {
      if (input.readHistory) return await input.readHistory(scopeKey, opts);
      const limit =
        typeof opts?.limit === "number" && Number.isFinite(opts.limit)
          ? Math.max(1, Math.min(200, Math.floor(opts.limit)))
          : 20;
      const hours =
        typeof opts?.hours === "number" && Number.isFinite(opts.hours) && opts.hours > 0
          ? opts.hours
          : undefined;
      const sinceMs = hours !== undefined ? input.now() - Math.floor(hours * 3_600_000) : undefined;
      const queried = input.messagingHistory.query(scopeKey, { limit, ...(sinceMs !== undefined ? { sinceMs } : {}) });
      if (opts?.includeSystemNoise === true) return queried;
      const cleaned = sanitizePlatformHistoryNoise(queried.messages);
      return { ...queried, messages: cleaned, count: cleaned.length };
    },
    send: async (extName, scopeKey, text, opts) => {
      if (!input.sendProactive) return { ok: false, reason: "proactive_send_unavailable" };
      const markdown = typeof opts?.markdown === "boolean" ? opts.markdown : undefined;
      const files = Array.isArray(opts?.files) ? (opts.files as WorldExtensionReplyFile[]) : undefined;
      const attachments = files?.length ? resolveReplyFilesToAttachments(resolveDataDir(extName), files) : undefined;
      return await input.sendProactive(scopeKey, text, {
        ...(markdown !== undefined ? { markdown } : {}),
        ...(attachments && attachments.length > 0 ? { attachments } : {}),
      });
    },
    configGet: (extName, scopeKey, key) => {
      const ext = input.worldState.findExtension(extName.trim());
      if (!ext) return key !== undefined ? undefined : {};
      const merged = resolveMergedConfig(input.worldState, ext, scopeKey);
      return key !== undefined ? merged[key] : merged;
    },
    filesRead: (extName, relPath) => readExtensionDataFile(resolveDataDir(extName), relPath),
    filesWrite: (extName, relPath, data, dryRun) => {
      const dataDir = resolveDataDir(extName);
      if (dryRun) {
        const { relPath: norm } = resolveSafeDataFilePath(dataDir, relPath);
        return {
          relPath: norm,
          size: Buffer.byteLength(data, "utf8"),
          mimeType: getSafeMimeType(norm),
          url: buildExtensionDataFileUrl(extName, norm),
          updatedAt: new Date(input.now()).toISOString(),
        };
      }
      return writeExtensionDataFile(dataDir, extName, relPath, data);
    },
    filesList: (extName, prefix) => {
      const ext = input.worldState.findExtension(extName.trim());
      const safeName = ext?.name ?? validateExtPackageName(extName);
      return listExtensionDataFiles(resolveDataDir(safeName), safeName, prefix);
    },
    templateRead: (extName, relPath) => {
      const ext = input.worldState.findExtension(extName.trim());
      return readPackageTemplate(ext?.packageDir, relPath);
    },
    action: async (_extName, scopeKey, action, args) =>
      input.callAction ? await input.callAction(scopeKey, action, args) : { ok: false, reason: "action_unavailable" },
    ask: async (_extName, scopeKey, question, options) =>
      input.askUser ? await input.askUser(scopeKey, question, options) : { ok: false, reason: "ask_unavailable" },
    sessionRun: async (extName, scopeKey, params) => {
      const prompt = String(params.prompt ?? "");
      if (params.dryRun === true) {
        return params.json === true
          ? { ok: true, text: "{}", data: {} }
          : { ok: true, text: `[dryRun preview] ${prompt.slice(0, 120)}` };
      }
      if (!input.runSessionTask) return { ok: false, text: "", error: "session_runner_unavailable" };
      const ext = input.worldState.findExtension(extName);
      const skillRel = typeof params.skill === "string" ? params.skill : undefined;
      const skillText = params.skill === false ? undefined : (readPackageSkill(ext?.packageDir, skillRel) ?? undefined);
      const messageId = typeof params.messageId === "string" && params.messageId.trim() ? params.messageId.trim() : undefined;
      return await input.runSessionTask({
        extName,
        scopeKey,
        prompt,
        ...(skillText ? { skillText } : {}),
        isolate: params.isolate !== false,
        ...(typeof params.timeoutMs === "number" ? { timeoutMs: params.timeoutMs } : {}),
        ...(params.json === true ? { json: true } : {}),
        ...(messageId ? { messageId } : {}),
      });
    },
    downloadAttachment: async (extName, scopeKey, attachment) =>
      await downloadExtensionAttachment({
        extensionsDir: input.getExtensionsDir(),
        extName,
        scopeKey,
        attachment,
        ...(input.downloadPlatformAttachment ? { downloadRemote: input.downloadPlatformAttachment } : {}),
      }),
    onLog: (extName, level, message) => {
      input.log(`[world:ext:${extName ?? "worker"}:${level}] ${message}`);
    },
    onScheduleTick: input.onScheduleTick,
  };
}
