/**
 * World Extension Bundle Export / Zero-Execution Security Inspect / Safe Import HTTP routes (C25):
 * - `POST /extensions/import/inspect`
 * - `POST /extensions/import/confirm`
 * - `GET  /extensions/:name/export?format=json|zip`
 *
 * MUST be registered BEFORE dynamic `/extensions/:name` routes so `/extensions/import/*`
 * never collides with `:name`.
 *
 * Strict DAG: imports ONLY `hono`, `@prismshadow/penguin-server/plugin`,
 * `../../engine/index.js`, and `./shared.js`.
 */
import type { Context, Hono } from "hono";
import { HttpError, type AppEnv } from "@prismshadow/penguin-server/plugin";
import {
  exportExtensionBundle,
  exportExtensionBundleZip,
  importExtensionBundle,
  inspectExtensionBundle,
  parseExtensionBundleInput,
  WorldControllerError,
  type ParseExtensionBundleInput,
  type WorldExtensionManager,
} from "../../engine/index.js";
import {
  badRequest,
  optionalBoolean,
  readJson,
  safeDecodeParam,
  type WorldRouteDeps,
} from "./shared.js";

function requireExtensionManager(deps: WorldRouteDeps): WorldExtensionManager {
  if (!deps.controller) {
    throw new HttpError(
      503,
      "world_controller_unavailable",
      "World 实时控制器未就绪，无法执行扩展分享包操作。",
    );
  }
  return deps.controller.getExtensionManager();
}

function rethrowBundleError(err: unknown): never {
  if (err instanceof HttpError) throw err;
  if (err instanceof WorldControllerError) {
    throw new HttpError(err.statusCode, err.code, err.message);
  }
  if (err instanceof SyntaxError) {
    throw new HttpError(400, "invalid_bundle_json", `扩展包 JSON 解析失败：${err.message}`);
  }
  throw err;
}

function parseBundleRequestBody(body: Record<string, unknown>): ParseExtensionBundleInput {
  const input: ParseExtensionBundleInput = {};
  if (body.bundle !== undefined) {
    input.bundle = body.bundle;
  }
  if (body.jsonText !== undefined) {
    if (typeof body.jsonText !== "string") throw badRequest("jsonText 必须为字符串。");
    input.jsonText = body.jsonText;
  }
  if (body.zipBase64 !== undefined) {
    if (typeof body.zipBase64 !== "string") throw badRequest("zipBase64 必须为字符串。");
    input.zipBase64 = body.zipBase64;
  }
  if (body.url !== undefined) {
    if (typeof body.url !== "string") throw badRequest("url 必须为字符串。");
    input.url = body.url;
  }
  return input;
}

function parseOptionalInitialScopes(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw badRequest("initialScopes 必须为字符串数组。");
  }
  const scopes: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") {
      throw badRequest("initialScopes 中的每一项必须为字符串。");
    }
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    scopes.push(trimmed);
  }
  return scopes;
}

async function handleExportBundle(c: Context<AppEnv>, deps: WorldRouteDeps): Promise<Response> {
  const name = safeDecodeParam(c.req.param("name") ?? "").trim();
  if (!name) throw badRequest("name 不能为空。");
  const format = (c.req.query("format") ?? "json").trim().toLowerCase();
  if (format !== "json" && format !== "zip") {
    throw badRequest('format 必须为 "json" 或 "zip"。');
  }
  const extMgr = requireExtensionManager(deps);
  try {
    if (format === "zip") {
      const { fileName, buffer } = exportExtensionBundleZip(extMgr, name);
      return new Response(new Uint8Array(buffer), {
        status: 200,
        headers: {
          "Content-Type": "application/zip",
          "Content-Disposition": `attachment; filename="${fileName}"`,
          "Content-Length": String(buffer.byteLength),
          "Cache-Control": "no-store",
        },
      });
    }
    const bundle = exportExtensionBundle(extMgr, name);
    const jsonText = `${JSON.stringify(bundle, null, 2)}\n`;
    return new Response(jsonText, {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": `attachment; filename="${bundle.name}.wext.json"`,
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    rethrowBundleError(err);
  }
}

async function handleInspectImport(c: Context<AppEnv>, deps: WorldRouteDeps): Promise<Response> {
  const body = await readJson(c);
  const input = parseBundleRequestBody(body);
  const extMgr = requireExtensionManager(deps);
  try {
    const bundle = await parseExtensionBundleInput(input);
    const inspection = inspectExtensionBundle(extMgr, bundle);
    return c.json({ ok: true, inspection }, 200);
  } catch (err) {
    rethrowBundleError(err);
  }
}

async function handleConfirmImport(c: Context<AppEnv>, deps: WorldRouteDeps): Promise<Response> {
  const body = await readJson(c);
  const input = parseBundleRequestBody(body);
  const initialScopes = parseOptionalInitialScopes(body.initialScopes);
  const overwrite = optionalBoolean(body, "overwrite");
  const extMgr = requireExtensionManager(deps);
  try {
    const bundle = await parseExtensionBundleInput(input);
    const { extension, inspection } = await importExtensionBundle(extMgr, bundle, {
      ...(initialScopes !== undefined ? { initialScopes } : {}),
      ...(overwrite !== undefined ? { overwrite } : {}),
    });
    return c.json({ ok: true, extension, inspection }, 200);
  } catch (err) {
    rethrowBundleError(err);
  }
}

/** Registers static `/extensions/import/*` and `/extensions/:name/export` endpoints. */
export function registerExtensionBundleRoutes(app: Hono<AppEnv>, deps: WorldRouteDeps): void {
  app.post("/extensions/import/inspect", (c) => handleInspectImport(c, deps));
  app.post("/extensions/import/confirm", (c) => handleConfirmImport(c, deps));
  app.get("/extensions/:name/export", (c) => handleExportBundle(c, deps));
}
