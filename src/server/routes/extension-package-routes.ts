/**
 * World Extension Level 2 Package Files, Per-Scope Config & Data-Files HTTP routes (C9):
 * - `GET/PUT /extensions/:name/files-source`
 * - `GET/PATCH /extensions/:name/config`
 * - `GET /extensions/:name/data-files` (list or `?path=` download)
 * - `GET /extensions/:name/data-files/*` & `GET /extensions/:name/files/*` (raw download w/ safe CSP)
 *
 * Strict DAG: imports ONLY `node:*`, `hono`, `@prismshadow/penguin-server/plugin`,
 * `../../engine/index.js`, and `./shared.js`.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Context, Hono } from "hono";
import { HttpError, type AppEnv } from "@prismshadow/penguin-server/plugin";
import { WorldControllerError, type WorldExtensionManager } from "../../engine/index.js";
import {
  badRequest,
  optionalString,
  readJson,
  requireString,
  safeDecodeParam,
  type WorldRouteDeps,
} from "./shared.js";

const HTML_DATA_FILE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data: https:; font-src 'self' data:; script-src 'none'";

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === "object" && !Array.isArray(val);
}

function requireExtensionManager(deps: WorldRouteDeps): WorldExtensionManager {
  if (!deps.controller) {
    throw new HttpError(
      503,
      "world_controller_unavailable",
      "World 实时控制器未就绪，无法执行扩展插件操作。",
    );
  }
  return deps.controller.getExtensionManager();
}

function rethrowPkgError(err: unknown): never {
  if (err instanceof HttpError) throw err;
  if (err instanceof WorldControllerError) {
    throw new HttpError(err.statusCode, err.code, err.message);
  }
  if (err instanceof SyntaxError) {
    throw new HttpError(400, "invalid_json_file", `JSON 解析失败：${err.message}`);
  }
  throw err;
}

export interface ParsedPackageCreatePayload {
  isPackage: true;
  entrySource: string;
  manifest?: Record<string, unknown>;
  skillMd?: string;
  files: Record<string, string>;
}

/** Parses optional `files` / `manifest` / `skillMd` fields on `POST /api/world/extensions`. */
export function parsePackageCreateBody(
  body: Record<string, unknown>,
  rawSource: string | undefined,
): ParsedPackageCreatePayload | { isPackage: false } {
  if (body.files === undefined) return { isPackage: false };
  if (!isPlainRecord(body.files)) {
    throw badRequest("files 必须为以相对路径为键、字符串为值的 JSON 对象。");
  }
  const files: Record<string, string> = {};
  for (const [rel, val] of Object.entries(body.files)) {
    if (typeof val !== "string") {
      throw badRequest(`files["${rel}"] 必须为字符串。`);
    }
    if (rel.toLowerCase().endsWith(".json")) {
      try {
        const parsed: unknown = JSON.parse(val);
        if (rel.trim() === "manifest.json" && !isPlainRecord(parsed)) {
          throw badRequest("manifest.json 必须为 JSON 对象。");
        }
      } catch (err) {
        if (err instanceof HttpError) throw err;
        throw new HttpError(
          400,
          "invalid_json_file",
          `JSON 文件「${rel}」语法错误：${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    files[rel] = val;
  }
  if (Object.keys(files).length === 0) {
    throw badRequest("files 不能为空对象。");
  }

  let manifest: Record<string, unknown> | undefined;
  if (typeof files["manifest.json"] === "string") {
    manifest = JSON.parse(files["manifest.json"]) as Record<string, unknown>;
  }
  if (body.manifest !== undefined) {
    if (!isPlainRecord(body.manifest)) throw badRequest("manifest 必须为 JSON 对象。");
    manifest = { ...(manifest ?? {}), ...body.manifest };
  }
  const skillMd =
    body.skillMd !== undefined
      ? requireString(body, "skillMd")
      : typeof files["SKILL.md"] === "string"
        ? files["SKILL.md"]
        : undefined;

  const entryRel =
    typeof manifest?.entry === "string" && manifest.entry.trim() ? manifest.entry.trim() : "index.mjs";
  const entrySource =
    typeof rawSource === "string" && rawSource.trim()
      ? rawSource
      : files[entryRel] ?? files["index.mjs"];
  if (typeof entrySource !== "string" || !entrySource.trim()) {
    throw badRequest(`目录扩展包缺少入口文件 ${entryRel}（或 sourceCode）。`);
  }

  return {
    isPackage: true,
    entrySource,
    ...(manifest ? { manifest } : {}),
    ...(skillMd !== undefined ? { skillMd } : {}),
    files,
  };
}

function extractWildcardRelPath(c: Context<AppEnv>): string {
  const pathname = new URL(c.req.url).pathname;
  const match = pathname.match(/\/extensions\/[^/]+\/(?:data-files|files)\/(.+)$/);
  if (!match?.[1]) return "";
  return match[1]
    .split("/")
    .map((seg) => safeDecodeParam(seg))
    .join("/");
}

function serveDataFileDownload(
  c: Context<AppEnv>,
  deps: WorldRouteDeps,
  name: string,
  relPath: string,
): Response {
  const trimmedRel = relPath.trim();
  if (!trimmedRel) throw badRequest("缺少数据文件路径。");
  const extMgr = requireExtensionManager(deps);
  try {
    const info = extMgr.getDataFileDownload(name, trimmedRel);
    const bytes = fs.readFileSync(info.fullPath);
    const headers = new Headers({
      "Content-Type": info.mimeType,
      "X-Content-Type-Options": "nosniff",
      "Content-Length": String(bytes.byteLength),
      "Cache-Control": "no-store",
    });
    if (info.mimeType.toLowerCase().startsWith("text/html")) {
      headers.set("Content-Security-Policy", HTML_DATA_FILE_CSP);
    }
    return new Response(bytes, { status: 200, headers });
  } catch (err) {
    rethrowPkgError(err);
  }
}

async function handleGetFilesSource(c: Context<AppEnv>, deps: WorldRouteDeps) {
  const name = safeDecodeParam(c.req.param("name") ?? "").trim();
  if (!name) throw badRequest("name 不能为空。");
  const relPath = c.req.query("relPath")?.trim() || undefined;
  const extMgr = requireExtensionManager(deps);
  try {
    const ext = extMgr.findExtension(name);
    if (!ext) {
      throw new HttpError(404, "extension_not_found", `未找到名为「${name}」的扩展插件。`);
    }
    const packageKind = ext.packageKind ?? "single_file";
    if (!relPath) {
      const files = extMgr.listPackageFiles(ext.name);
      return c.json({ name: ext.name, packageKind, files }, 200);
    }
    if (packageKind === "single_file") {
      const entryBase = ext.filePath ? path.basename(ext.filePath) : `${ext.name}.mjs`;
      if (relPath === entryBase || relPath === `${ext.name}.mjs`) {
        const src = extMgr.readExtensionSource(ext.name);
        return c.json(
          {
            name: ext.name,
            packageKind,
            relPath: entryBase,
            content: src.sourceCode,
            sha256: src.sha256,
            updatedAt: ext.updatedAt,
          },
          200,
        );
      }
    }
    const file = extMgr.readPackageFile(ext.name, relPath);
    return c.json(
      {
        name: ext.name,
        packageKind,
        relPath: file.relPath,
        content: file.content,
        sha256: sha256Hex(file.content),
        updatedAt: file.updatedAt,
      },
      200,
    );
  } catch (err) {
    rethrowPkgError(err);
  }
}

async function handlePutFilesSource(c: Context<AppEnv>, deps: WorldRouteDeps) {
  const name = safeDecodeParam(c.req.param("name") ?? "").trim();
  if (!name) throw badRequest("name 不能为空。");
  const body = await readJson(c);
  const relPath = requireString(body, "relPath", { minLen: 1, maxLen: 260 }).trim();
  if (!relPath) throw badRequest("relPath 不能为空。");
  if (typeof body.content !== "string") throw badRequest("content 必须为字符串。");
  const content = body.content;
  const note = optionalString(body, "note", { maxLen: 200 })?.trim() || undefined;
  const rawBump = optionalString(body, "bumpVersion", { maxLen: 16 })?.trim();
  const bumpVersion =
    rawBump === "patch" || rawBump === "minor" || rawBump === "major" ? rawBump : undefined;

  const extMgr = requireExtensionManager(deps);
  try {
    const ext = extMgr.findExtension(name);
    if (!ext) {
      throw new HttpError(404, "extension_not_found", `未找到名为「${name}」的扩展插件。`);
    }
    if ((ext.packageKind ?? "single_file") === "single_file") {
      const entryBase = ext.filePath ? path.basename(ext.filePath) : `${ext.name}.mjs`;
      if (relPath === entryBase || relPath === `${ext.name}.mjs`) {
        const saved = await extMgr.saveExtensionSource({
          name: ext.name,
          sourceCode: content,
          ...(note ? { note } : {}),
          ...(bumpVersion ? { bumpVersion } : {}),
          source: "local",
        });
        return c.json(
          {
            extension: saved.extension,
            relPath: entryBase,
            sha256: saved.revision.contentSha256,
            revision: saved.revision,
          },
          200,
        );
      }
    }
    const { extension, file, revision } = await extMgr.writePackageFile(ext.name, relPath, content, {
      ...(note ? { note } : {}),
      ...(bumpVersion ? { bumpVersion } : {}),
      source: "local",
    });
    return c.json(
      {
        extension,
        relPath: file.relPath,
        sha256: revision.contentSha256,
        revision,
      },
      200,
    );
  } catch (err) {
    rethrowPkgError(err);
  }
}

async function handleGetConfig(c: Context<AppEnv>, deps: WorldRouteDeps) {
  const name = safeDecodeParam(c.req.param("name") ?? "").trim();
  if (!name) throw badRequest("name 不能为空。");
  const scopeKey = c.req.query("scopeKey")?.trim() || "*";
  const extMgr = requireExtensionManager(deps);
  try {
    const ext = extMgr.findExtension(name);
    if (!ext) {
      throw new HttpError(404, "extension_not_found", `未找到名为「${name}」的扩展插件。`);
    }
    const schema = ext.manifest.configSchema ?? [];
    const effective = extMgr.getExtensionConfig(ext.name, scopeKey);
    const persisted = deps.worldState.getExtensionConfig(ext.name, scopeKey);
    const scopes = deps.worldState.listExtensionConfigs(ext.name).map((r) => r.scopeKey);
    return c.json({ name: ext.name, scopeKey, schema, effective, persisted, scopes }, 200);
  } catch (err) {
    rethrowPkgError(err);
  }
}

async function handlePatchConfig(c: Context<AppEnv>, deps: WorldRouteDeps) {
  const name = safeDecodeParam(c.req.param("name") ?? "").trim();
  if (!name) throw badRequest("name 不能为空。");
  const body = await readJson(c);
  if (!isPlainRecord(body.config)) {
    throw badRequest("config 必须为 JSON 对象。");
  }
  const scopeKey = optionalString(body, "scopeKey", { maxLen: 240 })?.trim() || "*";
  const extMgr = requireExtensionManager(deps);
  try {
    const effective = extMgr.patchExtensionConfig(name, body.config, scopeKey);
    const ext = extMgr.findExtension(name)!;
    const persisted = deps.worldState.getExtensionConfig(ext.name, scopeKey);
    return c.json({ name: ext.name, scopeKey, effective, persisted }, 200);
  } catch (err) {
    rethrowPkgError(err);
  }
}

/** Registers C9 package source files, per-scope config, and data-file endpoints. */
export function registerExtensionPackageRoutes(app: Hono<AppEnv>, deps: WorldRouteDeps): void {
  app.get("/extensions/:name/files-source", (c) => handleGetFilesSource(c, deps));
  app.put("/extensions/:name/files-source", (c) => handlePutFilesSource(c, deps));
  app.get("/extensions/:name/config", (c) => handleGetConfig(c, deps));
  app.patch("/extensions/:name/config", (c) => handlePatchConfig(c, deps));

  app.get("/extensions/:name/data-files", (c) => {
    const name = safeDecodeParam(c.req.param("name") ?? "").trim();
    if (!name) throw badRequest("name 不能为空。");
    const queryPath = c.req.query("path")?.trim();
    if (queryPath) return serveDataFileDownload(c, deps, name, queryPath);
    const prefix = c.req.query("prefix")?.trim() || undefined;
    const extMgr = requireExtensionManager(deps);
    try {
      const ext = extMgr.findExtension(name);
      if (!ext) {
        throw new HttpError(404, "extension_not_found", `未找到名为「${name}」的扩展插件。`);
      }
      const files = extMgr.listDataFiles(ext.name, prefix);
      return c.json({ name: ext.name, files }, 200);
    } catch (err) {
      rethrowPkgError(err);
    }
  });

  app.get("/extensions/:name/data-files/*", (c) => {
    const name = safeDecodeParam(c.req.param("name") ?? "").trim();
    if (!name) throw badRequest("name 不能为空。");
    return serveDataFileDownload(c, deps, name, extractWildcardRelPath(c));
  });

  app.get("/extensions/:name/files/*", (c) => {
    const name = safeDecodeParam(c.req.param("name") ?? "").trim();
    if (!name) throw badRequest("name 不能为空。");
    return serveDataFileDownload(c, deps, name, extractWildcardRelPath(c));
  });
}
