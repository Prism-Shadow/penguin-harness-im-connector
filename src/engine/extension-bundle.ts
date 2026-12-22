/**
 * World Extension Bundle Codec, Multi-Source Parser & Safe Soft-Landing Importer (C23).
 *
 * Strict L4 DAG: imports ONLY `node:crypto`, `../shared/vocabulary.js`,
 * `./extension-manager.js` (type-only), `./extension-packages.js`,
 * `./extension-security.js`, `./extension-zip.js`, and `./runtime-bridge.js`.
 * Zero external runtime dependencies, zero circular imports.
 */
import { createHash } from "node:crypto";
import {
  normalizeWorldExtensionConfigSchema,
  type WorldExtensionBundle,
  type WorldExtensionBundleFormat,
  type WorldExtensionCommandSpec,
  type WorldExtensionHookName,
  type WorldExtensionImportInspection,
  type WorldExtensionManifest,
  type WorldExtensionMode,
  type WorldExtensionPackageKind,
  type WorldExtensionRecord,
  type WorldExtensionScheduleSpec,
  type WorldExtensionUpgradeDiffEntry,
} from "../shared/vocabulary.js";
import type { WorldExtensionManager } from "./extension-manager.js";
import {
  isAllowedPackageRelPath,
  listPackageSourceFiles,
  readPackageSourceFile,
  validateExtPackageName,
} from "./extension-packages.js";
import { inspectExtensionBundle as inspectExtensionBundleSecurity } from "./extension-security.js";
import { decodeZipEntries, encodeZipEntries } from "./extension-zip.js";
import { WorldControllerError } from "./runtime-bridge.js";

export const WORLD_EXT_BUNDLE_FORMAT: WorldExtensionBundleFormat = "world-ext-bundle@1";
export const MAX_BUNDLE_TOTAL_BYTES = 2 * 1024 * 1024;
export const MAX_BUNDLE_FILES = 32;
const MAX_REMOTE_DOWNLOAD_BYTES = 4 * 1024 * 1024;

const VALID_HOOKS = new Set<WorldExtensionHookName>([
  "onEvent",
  "onCommand",
  "onBeforeAgent",
  "onBeforeSend",
  "onAfterSend",
  "onSchedule",
]);
const RESERVED_PACKAGE_SUBDIRS = new Set(["lib", "templates", "data", "__MACOSX"]);
const GITHUB_TREE_URL_RE = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/tree\/([^/]+)(?:\/(.+?))?\/?$/i;

export interface ParseExtensionBundleInput {
  bundle?: unknown;
  jsonText?: string;
  zipBase64?: string;
  zipBuffer?: Buffer;
  url?: string;
  fetchImpl?: typeof fetch;
}

export interface ImportExtensionBundleOptions {
  initialScopes?: string[];
  overwrite?: boolean;
  mode?: WorldExtensionMode;
}

/** Computes a deterministic SHA-256 hex digest over sorted bundle file paths and UTF-8 contents. */
export function computeBundleSha256(files: Record<string, string>): string {
  const hash = createHash("sha256");
  for (const key of Object.keys(files).sort()) {
    hash.update(key, "utf8");
    hash.update("\0", "utf8");
    hash.update(files[key] ?? "", "utf8");
    hash.update("\0", "utf8");
  }
  return hash.digest("hex");
}

function normalizeRelPath(raw: string): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed || trimmed.includes("\0") || trimmed.includes("\\") || trimmed.startsWith("/") || /^[a-zA-Z]:/.test(trimmed)) {
    throw new WorldControllerError(400, "invalid_package_file_path", `扩展包文件路径非法：「${trimmed}」。`);
  }
  const segments = trimmed.split("/");
  if (segments.some((s) => !s || s === "." || s === "..")) {
    throw new WorldControllerError(400, "invalid_package_file_path", `扩展包文件路径包含非法段：「${trimmed}」。`);
  }
  return segments.join("/");
}

function shouldSkipArchivePath(relPath: string): boolean {
  const segments = relPath.split("/");
  return segments[0] === "data" || segments.some((s) => s.startsWith(".") || s === "node_modules" || s === "__MACOSX");
}

function cleanCommands(raw: unknown): WorldExtensionCommandSpec[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: WorldExtensionCommandSpec[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const rawName = typeof obj.name === "string" ? obj.name.trim().replace(/^\/+/, "") : "";
    if (!rawName) continue;
    const aliases = Array.isArray(obj.aliases)
      ? obj.aliases.filter((a): a is string => typeof a === "string" && a.trim() !== "").map((a) => a.trim())
      : undefined;
    const perm = obj.permission;
    const permission = perm === "anyone" || perm === "trusted_owner" || perm === "private_only" ? perm : undefined;
    out.push({
      name: rawName,
      description: typeof obj.description === "string" ? obj.description : "",
      ...(aliases?.length ? { aliases } : {}),
      ...(typeof obj.usage === "string" && obj.usage.trim() ? { usage: obj.usage.trim() } : {}),
      ...(permission ? { permission } : {}),
    });
  }
  return out.length > 0 ? out : undefined;
}

function cleanSchedules(raw: unknown): WorldExtensionScheduleSpec[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: WorldExtensionScheduleSpec[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    if (typeof obj.id !== "string" || !obj.id.trim()) continue;
    out.push({
      id: obj.id.trim(),
      ...(typeof obj.intervalMs === "number" && Number.isFinite(obj.intervalMs) ? { intervalMs: obj.intervalMs } : {}),
      ...(typeof obj.cron === "string" && obj.cron.trim() ? { cron: obj.cron.trim() } : {}),
      ...(typeof obj.timezone === "string" && obj.timezone.trim() ? { timezone: obj.timezone.trim() } : {}),
      ...(typeof obj.catchUpWindowMs === "number" && Number.isFinite(obj.catchUpWindowMs) ? { catchUpWindowMs: obj.catchUpWindowMs } : {}),
      ...(typeof obj.description === "string" && obj.description.trim() ? { description: obj.description.trim() } : {}),
    });
  }
  return out.length > 0 ? out : undefined;
}

function normalizeManifest(
  raw: Record<string, unknown> | undefined,
  fallbackName: string,
  packageKind: WorldExtensionPackageKind,
  fallbackTitle?: string,
  fallbackDesc?: string,
): WorldExtensionManifest {
  const safeName = validateExtPackageName(typeof raw?.name === "string" && raw.name.trim() ? raw.name.trim() : fallbackName);
  const title = typeof raw?.title === "string" && raw.title.trim() ? raw.title.trim() : fallbackTitle?.trim() || safeName;
  const version = typeof raw?.version === "string" && raw.version.trim() ? raw.version.trim() : "1.0.0";
  const description = typeof raw?.description === "string" ? raw.description : (fallbackDesc ?? "");
  const hooks = [...new Set((Array.isArray(raw?.hooks) ? raw.hooks : []).filter((h): h is WorldExtensionHookName => VALID_HOOKS.has(h as WorldExtensionHookName)))];
  const commands = cleanCommands(raw?.commands);
  const schedules = cleanSchedules(raw?.schedules);
  const configSchema = normalizeWorldExtensionConfigSchema(raw?.configSchema);
  const entry = typeof raw?.entry === "string" && raw.entry.trim() ? raw.entry.trim() : "index.mjs";
  const priority = typeof raw?.priority === "number" && Number.isFinite(raw.priority) ? raw.priority : undefined;
  const observe = typeof raw?.observe === "boolean" ? raw.observe : undefined;

  return {
    name: safeName,
    title,
    version,
    description,
    hooks,
    ...(commands ? { commands } : {}),
    ...(schedules ? { schedules } : {}),
    entry,
    packageKind,
    ...(configSchema ? { configSchema } : {}),
    ...(priority !== undefined ? { priority } : {}),
    ...(observe !== undefined ? { observe } : {}),
  };
}

function parseJsonObject(text: string, label: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("must be a JSON object");
    return parsed as Record<string, unknown>;
  } catch (err) {
    throw new WorldControllerError(400, "invalid_bundle_json", `文件「${label}」不是合法 JSON 对象：${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Exports a clean, privacy-stripped bundle containing ONLY package source/template files.
 * Strictly excludes `data/`, `.attachments/`, KV entries, per-scope configs, and credentials.
 */
export function exportExtensionBundle(extMgr: WorldExtensionManager, name: string): WorldExtensionBundle {
  const ext = extMgr.findExtension(name.trim());
  if (!ext) throw new WorldControllerError(404, "extension_not_found", `未找到扩展「${name}」。`);

  const packageKind: WorldExtensionPackageKind = ext.packageKind === "directory" && ext.packageDir ? "directory" : "single_file";
  const files: Record<string, string> = {};
  let manifestRaw: Record<string, unknown> = { ...(ext.manifest as unknown as Record<string, unknown>) };

  if (packageKind === "directory" && ext.packageDir) {
    for (const info of listPackageSourceFiles(ext.packageDir)) {
      if (!isAllowedPackageRelPath(info.relPath) || shouldSkipArchivePath(info.relPath)) continue;
      const read = readPackageSourceFile(ext.packageDir, info.relPath);
      files[read.relPath] = read.content;
    }
    if (files["manifest.json"]) {
      const diskManifest = parseJsonObject(files["manifest.json"], "manifest.json");
      manifestRaw = { ...diskManifest, ...manifestRaw };
      if (diskManifest.configSchema && !manifestRaw.configSchema) manifestRaw.configSchema = diskManifest.configSchema;
    }
  } else {
    files["index.mjs"] = extMgr.readExtensionSource(ext.name).sourceCode;
  }

  const cleanManifest = normalizeManifest(manifestRaw, ext.name, packageKind, ext.title, ext.description);
  if (!files["manifest.json"]) files["manifest.json"] = `${JSON.stringify(cleanManifest, null, 2)}\n`;

  return {
    format: WORLD_EXT_BUNDLE_FORMAT,
    exportedAt: new Date().toISOString(),
    name: cleanManifest.name,
    packageKind,
    manifest: cleanManifest,
    files,
    sha256: computeBundleSha256(files),
  };
}

/** Exports an extension as a downloadable DEFLATE ZIP Buffer with UTF-8 headers. */
export function exportExtensionBundleZip(
  extMgr: WorldExtensionManager,
  name: string,
): { fileName: string; buffer: Buffer; bundle: WorldExtensionBundle } {
  const bundle = exportExtensionBundle(extMgr, name);
  const entries = Object.keys(bundle.files)
    .sort()
    .map((relPath) => ({ path: `${bundle.name}/${relPath}`, data: bundle.files[relPath]! }));
  return { fileName: `${bundle.name}.zip`, buffer: encodeZipEntries(entries), bundle };
}

function stripCommonRootDir(
  rawEntries: ReadonlyArray<{ path: string; content: string }>,
): { entries: Array<{ path: string; content: string }>; rootDirName?: string } {
  const nonEmpty = rawEntries.filter((e) => e.path.trim() !== "");
  if (nonEmpty.length === 0) return { entries: [] };
  const firstSlash = nonEmpty[0]!.path.indexOf("/");
  if (firstSlash <= 0) return { entries: [...nonEmpty] };
  const candidate = nonEmpty[0]!.path.slice(0, firstSlash);
  if (candidate.startsWith(".") || RESERVED_PACKAGE_SUBDIRS.has(candidate)) return { entries: [...nonEmpty] };
  const prefix = `${candidate}/`;
  if (!nonEmpty.every((e) => e.path.startsWith(prefix) && e.path.length > prefix.length)) return { entries: [...nonEmpty] };
  return { entries: nonEmpty.map((e) => ({ path: e.path.slice(prefix.length), content: e.content })), rootDirName: candidate };
}

function collectValidatedFiles(
  filtered: ReadonlyArray<{ path: string; content: string }>,
  singleTopMjs: boolean,
): { files: Record<string, string>; singleMjsName?: string } {
  const files: Record<string, string> = {};
  let totalBytes = 0;
  let fileCount = 0;
  let singleMjsName: string | undefined;

  for (const item of filtered) {
    let norm = normalizeRelPath(item.path);
    if (singleTopMjs) {
      singleMjsName = norm.slice(0, -4);
      norm = "index.mjs";
    }
    if (!isAllowedPackageRelPath(norm)) {
      throw new WorldControllerError(400, "forbidden_package_file_path", `扩展包包含不允许的文件路径：「${norm}」。`);
    }
    fileCount += 1;
    totalBytes += Buffer.byteLength(item.content, "utf8");
    if (fileCount > MAX_BUNDLE_FILES) {
      throw new WorldControllerError(400, "bundle_too_many_files", `扩展包文件数量超过 ${MAX_BUNDLE_FILES} 个上限。`);
    }
    if (totalBytes > MAX_BUNDLE_TOTAL_BYTES) {
      throw new WorldControllerError(400, "bundle_too_large", "扩展包总体积超过 2 MB 上限。");
    }
    files[norm] = item.content;
  }
  return { files, ...(singleMjsName ? { singleMjsName } : {}) };
}

function buildBundleFromEntries(
  rawEntries: ReadonlyArray<{ path: string; content: string }>,
  opts?: { sourceUrl?: string; fallbackName?: string },
): WorldExtensionBundle {
  const { entries, rootDirName } = stripCommonRootDir(rawEntries);
  const filtered = entries.filter((e) => !shouldSkipArchivePath(e.path));
  const singleTopMjs =
    filtered.length === 1 &&
    !filtered.some((e) => e.path === "index.mjs" || e.path === "manifest.json") &&
    /^[^/]+\.mjs$/.test(filtered[0]!.path);

  const { files, singleMjsName } = collectValidatedFiles(filtered, singleTopMjs);
  if (Object.keys(files).length === 0) {
    throw new WorldControllerError(400, "empty_extension_bundle", "扩展包中未找到任何有效源码文件。");
  }

  const manifestRaw = files["manifest.json"] ? parseJsonObject(files["manifest.json"], "manifest.json") : undefined;
  const fallbackName =
    (typeof manifestRaw?.name === "string" && manifestRaw.name.trim()) ||
    opts?.fallbackName ||
    singleMjsName ||
    rootDirName ||
    "";
  if (!fallbackName) {
    throw new WorldControllerError(400, "missing_extension_name", "扩展包缺少 manifest.json 中的扩展名称（name）。");
  }

  const onlyCore = Object.keys(files).every((k) => k === "manifest.json" || k === "index.mjs");
  const packageKind: WorldExtensionPackageKind =
    (manifestRaw?.packageKind === "single_file" && onlyCore) || singleTopMjs ? "single_file" : "directory";
  const manifest = normalizeManifest(manifestRaw, fallbackName, packageKind);
  const entryRel = manifest.entry || "index.mjs";
  if (!files[entryRel]) {
    throw new WorldControllerError(400, "missing_entry_file", `扩展包缺少入口脚本文件「${entryRel}」。`);
  }
  if (!files["manifest.json"]) files["manifest.json"] = `${JSON.stringify(manifest, null, 2)}\n`;

  return {
    format: WORLD_EXT_BUNDLE_FORMAT,
    exportedAt: new Date().toISOString(),
    name: manifest.name,
    packageKind,
    manifest,
    files,
    sha256: computeBundleSha256(files),
    ...(opts?.sourceUrl ? { sourceUrl: opts.sourceUrl } : {}),
  };
}

function parseBundleObject(raw: unknown, sourceUrl?: string): WorldExtensionBundle {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new WorldControllerError(400, "invalid_bundle_format", "扩展包必须为合法 JSON 对象。");
  }
  const obj = raw as Record<string, unknown>;
  if (obj.format !== WORLD_EXT_BUNDLE_FORMAT) {
    throw new WorldControllerError(400, "unsupported_bundle_format", `不支持的扩展包格式：「${String(obj.format ?? "")}」。`);
  }
  if (!obj.files || typeof obj.files !== "object" || Array.isArray(obj.files)) {
    throw new WorldControllerError(400, "invalid_bundle_files", "扩展包缺少有效的 files 字段。");
  }

  const rawEntries: Array<{ path: string; content: string }> = [];
  for (const [k, v] of Object.entries(obj.files as Record<string, unknown>)) {
    if (typeof v !== "string") throw new WorldControllerError(400, "invalid_file_content", `文件内容必须为字符串：「${k}」。`);
    rawEntries.push({ path: k, content: v });
  }
  const { files: cleanFiles } = collectValidatedFiles(rawEntries, false);
  const computedSha = computeBundleSha256(cleanFiles);
  if (typeof obj.sha256 === "string" && obj.sha256.trim() && obj.sha256.trim() !== computedSha) {
    throw new WorldControllerError(400, "bundle_sha256_mismatch", "扩展包 SHA-256 校验和不匹配。");
  }

  const diskManifest = cleanFiles["manifest.json"] ? parseJsonObject(cleanFiles["manifest.json"], "manifest.json") : undefined;
  const rawManifest =
    obj.manifest && typeof obj.manifest === "object" && !Array.isArray(obj.manifest)
      ? { ...(diskManifest ?? {}), ...(obj.manifest as Record<string, unknown>) }
      : diskManifest;
  const packageKind: WorldExtensionPackageKind = obj.packageKind === "single_file" ? "single_file" : "directory";
  const manifest = normalizeManifest(rawManifest, typeof obj.name === "string" ? obj.name.trim() : "", packageKind);
  const entryRel = manifest.entry || "index.mjs";
  if (!cleanFiles[entryRel]) {
    throw new WorldControllerError(400, "missing_entry_file", `扩展包缺少入口脚本文件「${entryRel}」。`);
  }

  const finalUrl = sourceUrl ?? (typeof obj.sourceUrl === "string" && obj.sourceUrl.trim() ? obj.sourceUrl.trim() : undefined);
  return {
    format: WORLD_EXT_BUNDLE_FORMAT,
    exportedAt: typeof obj.exportedAt === "string" && obj.exportedAt.trim() ? obj.exportedAt.trim() : new Date().toISOString(),
    name: manifest.name,
    packageKind,
    manifest,
    files: cleanFiles,
    sha256: computedSha,
    ...(finalUrl ? { sourceUrl: finalUrl } : {}),
  };
}

function validateRemoteUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new WorldControllerError(400, "invalid_bundle_url", `无效的远程扩展链接：「${rawUrl}」。`);
  }
  const isLocalHttp =
    parsed.protocol === "http:" &&
    (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "::1" || parsed.hostname === "[::1]");
  if (parsed.protocol !== "https:" && !isLocalHttp) {
    throw new WorldControllerError(400, "invalid_bundle_url", "远程扩展链接仅支持 https://（或本地测试回环地址）。");
  }
  return parsed;
}

interface GitHubFetchState {
  owner: string;
  repo: string;
  ref: string;
  rootSubpath: string;
  fetcher: typeof fetch;
  entries: Array<{ path: string; content: string }>;
  totalBytes: number;
}

async function readGitHubFileItem(item: Record<string, unknown>, relPath: string, fetcher: typeof fetch): Promise<string | null> {
  if (typeof item.content === "string" && item.encoding === "base64") {
    return Buffer.from(item.content.replace(/\s+/g, ""), "base64").toString("utf8");
  }
  if (typeof item.download_url !== "string" || !item.download_url.trim()) return null;
  validateRemoteUrl(item.download_url);
  const res = await fetcher(item.download_url, { headers: { "User-Agent": "penguin-world-extension-importer" } });
  if (!res.ok) throw new WorldControllerError(502, "github_fetch_failed", `拉取 GitHub 文件「${relPath}」失败（HTTP ${res.status}）。`);
  return await res.text();
}

async function collectGitHubDir(state: GitHubFetchState, relSubdir: string): Promise<void> {
  const apiSubpath = [state.rootSubpath, relSubdir].filter(Boolean).join("/");
  const encodedPath = apiSubpath.split("/").filter(Boolean).map(encodeURIComponent).join("/");
  const apiUrl = `https://api.github.com/repos/${encodeURIComponent(state.owner)}/${encodeURIComponent(state.repo)}/contents/${encodedPath}?ref=${encodeURIComponent(state.ref)}`;
  const res = await state.fetcher(apiUrl, {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "penguin-world-extension-importer" },
  });
  if (!res.ok) throw new WorldControllerError(502, "github_fetch_failed", `拉取 GitHub 目录失败（HTTP ${res.status}）。`);
  const listing: unknown = await res.json();
  if (!Array.isArray(listing)) throw new WorldControllerError(400, "github_not_directory", "指定的 GitHub 路径不是扩展目录。");

  for (const rawItem of listing) {
    if (!rawItem || typeof rawItem !== "object") continue;
    const item = rawItem as Record<string, unknown>;
    const itemName = typeof item.name === "string" ? item.name.trim() : "";
    if (!itemName || itemName.startsWith(".") || itemName === "node_modules" || itemName === "data") continue;
    const relPath = relSubdir ? `${relSubdir}/${itemName}` : itemName;

    if (item.type === "dir") {
      if (relPath === "lib" || relPath.startsWith("lib/") || relPath === "templates" || relPath.startsWith("templates/")) {
        await collectGitHubDir(state, relPath);
      }
      continue;
    }
    if (item.type !== "file" || !isAllowedPackageRelPath(relPath)) continue;
    if (state.entries.length >= MAX_BUNDLE_FILES) {
      throw new WorldControllerError(400, "bundle_too_many_files", `GitHub 扩展目录文件数超过 ${MAX_BUNDLE_FILES} 个上限。`);
    }
    const content = await readGitHubFileItem(item, relPath, state.fetcher);
    if (content === null) continue;
    state.totalBytes += Buffer.byteLength(content, "utf8");
    if (state.totalBytes > MAX_BUNDLE_TOTAL_BYTES) {
      throw new WorldControllerError(400, "bundle_too_large", "GitHub 扩展目录总体积超过 2 MB 上限。");
    }
    state.entries.push({ path: relPath, content });
  }
}

async function fetchRemoteBundle(rawUrl: string, fetcher: typeof fetch): Promise<WorldExtensionBundle> {
  const parsedUrl = validateRemoteUrl(rawUrl);
  const href = parsedUrl.href;
  const ghMatch = GITHUB_TREE_URL_RE.exec(href);
  if (ghMatch) {
    const owner = decodeURIComponent(ghMatch[1]!);
    const repo = decodeURIComponent(ghMatch[2]!);
    const ref = decodeURIComponent(ghMatch[3]!);
    const rootSubpath = ghMatch[4] ? decodeURIComponent(ghMatch[4]).replace(/^\/+|\/+$/g, "") : "";
    const state: GitHubFetchState = { owner, repo, ref, rootSubpath, fetcher, entries: [], totalBytes: 0 };
    await collectGitHubDir(state, "");
    const fallbackName = rootSubpath ? rootSubpath.split("/").pop() : repo;
    return buildBundleFromEntries(state.entries, { sourceUrl: href, ...(fallbackName ? { fallbackName } : {}) });
  }

  const res = await fetcher(href, { headers: { "User-Agent": "penguin-world-extension-importer" } });
  if (!res.ok) throw new WorldControllerError(502, "bundle_fetch_failed", `拉取远程扩展包失败（HTTP ${res.status}）。`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_REMOTE_DOWNLOAD_BYTES) {
    throw new WorldControllerError(400, "bundle_too_large", "远程扩展包体积超过安全下载上限。");
  }
  const ct = (res.headers.get("content-type") ?? "").toLowerCase();
  const isZip = (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) || ct.includes("zip") || parsedUrl.pathname.toLowerCase().endsWith(".zip");
  if (isZip) {
    const zipEntries = decodeZipEntries(buf, { maxTotalBytes: MAX_BUNDLE_TOTAL_BYTES, maxFiles: MAX_BUNDLE_FILES });
    return buildBundleFromEntries(zipEntries.map((e) => ({ path: e.path, content: e.data.toString("utf8") })), { sourceUrl: href });
  }
  return parseBundleObject(parseJsonObject(buf.toString("utf8"), href), href);
}

/** Parses an extension bundle from `.wext.json`, `.zip`, or remote HTTPS / GitHub URL. */
export async function parseExtensionBundleInput(input: ParseExtensionBundleInput): Promise<WorldExtensionBundle> {
  if (input.bundle !== undefined) return parseBundleObject(input.bundle);
  if (typeof input.jsonText === "string" && input.jsonText.trim()) {
    return parseBundleObject(parseJsonObject(input.jsonText, "bundle.wext.json"));
  }
  if (Buffer.isBuffer(input.zipBuffer) && input.zipBuffer.length > 0) {
    const entries = decodeZipEntries(input.zipBuffer, { maxTotalBytes: MAX_BUNDLE_TOTAL_BYTES, maxFiles: MAX_BUNDLE_FILES });
    return buildBundleFromEntries(entries.map((e) => ({ path: e.path, content: e.data.toString("utf8") })));
  }
  if (typeof input.zipBase64 === "string" && input.zipBase64.trim()) {
    const buf = Buffer.from(input.zipBase64.trim().replace(/^data:[^;]+;base64,/i, ""), "base64");
    const entries = decodeZipEntries(buf, { maxTotalBytes: MAX_BUNDLE_TOTAL_BYTES, maxFiles: MAX_BUNDLE_FILES });
    return buildBundleFromEntries(entries.map((e) => ({ path: e.path, content: e.data.toString("utf8") })));
  }
  if (typeof input.url === "string" && input.url.trim()) {
    return await fetchRemoteBundle(input.url, input.fetchImpl ?? globalThis.fetch);
  }
  throw new WorldControllerError(400, "missing_bundle_input", "请提供扩展包文件（.wext.json / .zip）或远程链接。");
}

function readDirectorySourceFilesDefensively(packageDir: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const info of listPackageSourceFiles(packageDir)) {
    if (!isAllowedPackageRelPath(info.relPath) || shouldSkipArchivePath(info.relPath)) continue;
    try {
      const read = readPackageSourceFile(packageDir, info.relPath);
      files[read.relPath] = read.content;
    } catch {
      // Skip unreadable legacy file defensively
    }
  }
  return files;
}

function readInstalledSourceFiles(
  extMgr: WorldExtensionManager,
  name: string,
): Record<string, string> {
  try {
    return exportExtensionBundle(extMgr, name).files;
  } catch {
    const ext = extMgr.findExtension(name.trim());
    if (!ext) return {};
    if (ext.packageKind === "directory" && ext.packageDir) {
      return readDirectorySourceFilesDefensively(ext.packageDir);
    }
    try {
      return { "index.mjs": extMgr.readExtensionSource(ext.name).sourceCode };
    } catch {
      return {};
    }
  }
}

function diffBundleFileEntry(
  relPath: string,
  currentFiles: Record<string, string>,
  nextFiles: Record<string, string>,
): WorldExtensionUpgradeDiffEntry | null {
  const hasOld = Object.prototype.hasOwnProperty.call(currentFiles, relPath);
  const hasNew = Object.prototype.hasOwnProperty.call(nextFiles, relPath);
  const oldText = hasOld ? (currentFiles[relPath] ?? "") : "";
  const newText = hasNew ? (nextFiles[relPath] ?? "") : "";
  if (!hasOld && hasNew) return { path: relPath, status: "added", oldText: "", newText };
  if (hasOld && !hasNew) return { path: relPath, status: "removed", oldText, newText: "" };
  if (oldText !== newText) return { path: relPath, status: "modified", oldText, newText };
  return null;
}

function computeUpgradeDiff(
  extMgr: WorldExtensionManager,
  bundle: WorldExtensionBundle,
): WorldExtensionUpgradeDiffEntry[] {
  try {
    const currentFiles = readInstalledSourceFiles(extMgr, bundle.name);
    const allPaths = [...new Set([...Object.keys(currentFiles), ...Object.keys(bundle.files)])].sort();
    const entries: WorldExtensionUpgradeDiffEntry[] = [];
    for (const relPath of allPaths) {
      const entry = diffBundleFileEntry(relPath, currentFiles, bundle.files);
      if (entry) entries.push(entry);
    }
    return entries;
  } catch {
    return [];
  }
}

/**
 * Performs ZERO-execution syntax validation, static security scanning,
 * capability extraction, conflict checks, and (when upgrading an existing
 * extension) source-only file diff calculation for a bundle.
 */
export function inspectExtensionBundle(
  extMgr: WorldExtensionManager,
  bundle: WorldExtensionBundle,
): WorldExtensionImportInspection {
  const inspection = inspectExtensionBundleSecurity(extMgr, bundle);
  if (!inspection.conflictingExtension) return inspection;
  return {
    ...inspection,
    upgradeDiff: computeUpgradeDiff(extMgr, bundle),
  };
}

/**
 * Inspects and installs an extension bundle with safe soft-landing defaults:
 * `mode = "restricted"` and `scopePolicy = { mode: "only", scopes: initialScopes ?? [] }`.
 */
export async function importExtensionBundle(
  extMgr: WorldExtensionManager,
  bundle: WorldExtensionBundle,
  opts?: ImportExtensionBundleOptions,
): Promise<{ extension: WorldExtensionRecord; inspection: WorldExtensionImportInspection }> {
  const inspection = inspectExtensionBundle(extMgr, bundle);
  if (inspection.blocked) {
    const reasons = inspection.findings.filter((f) => f.severity === "block").map((f) => `[${f.file}] ${f.message}`).join("；");
    throw new WorldControllerError(400, "extension_import_blocked", `扩展「${bundle.name}」安全预检未通过，已拦截导入：${reasons}`);
  }
  if (inspection.conflictingExtension && !opts?.overwrite) {
    throw new WorldControllerError(409, "extension_already_exists", `本机已存在同名扩展「${bundle.name}」，请启用覆盖选项后再导入。`);
  }

  const mode: WorldExtensionMode = opts?.mode ?? "restricted";
  const initialScopes = Array.isArray(opts?.initialScopes)
    ? opts.initialScopes.filter((s): s is string => typeof s === "string" && s.trim() !== "").map((s) => s.trim())
    : [];
  const entryRel = bundle.manifest.entry?.trim() || "index.mjs";
  const entrySource = bundle.files[entryRel] ?? bundle.files["index.mjs"] ?? "";
  const note = bundle.sourceUrl ? `import:${bundle.sourceUrl}` : "bundle-import";

  let savedName: string;
  if (bundle.packageKind === "single_file") {
    const saved = await extMgr.saveExtensionSource({
      name: bundle.name,
      sourceCode: entrySource,
      title: bundle.manifest.title,
      description: bundle.manifest.description,
      mode,
      enabled: true,
      note,
      source: "local",
    });
    savedName = saved.extension.name;
  } else {
    const diskManifest = bundle.files["manifest.json"] ? parseJsonObject(bundle.files["manifest.json"], "manifest.json") : {};
    const manifestObj: Record<string, unknown> = { ...diskManifest, ...(bundle.manifest as unknown as Record<string, unknown>), name: bundle.name, entry: entryRel };
    const skillMd = bundle.files["SKILL.md"];
    const extraFiles: Record<string, string> = {};
    for (const [relPath, content] of Object.entries(bundle.files)) {
      if (relPath !== "manifest.json" && relPath !== entryRel && relPath !== "SKILL.md") extraFiles[relPath] = content;
    }
    const saved = await extMgr.saveDirectoryPackage({
      name: bundle.name,
      manifest: manifestObj,
      entrySource,
      ...(skillMd !== undefined ? { skillMd } : {}),
      ...(Object.keys(extraFiles).length > 0 ? { files: extraFiles } : {}),
      title: bundle.manifest.title,
      description: bundle.manifest.description,
      mode,
      enabled: true,
      note,
      source: "local",
    });
    savedName = saved.extension.name;
  }

  const extension = extMgr.setExtensionScopePolicy(savedName, { mode: "only", scopes: initialScopes });
  return { extension, inspection };
}
