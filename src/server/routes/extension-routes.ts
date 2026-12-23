/**
 * World Extension Runtime & Unified Command Registry HTTP routes (C5):
 * - `GET /extensions`, `POST /extensions`
 * - `POST /extensions/run`
 * - `GET/PUT /extensions/:name/source`
 * - `PATCH /extensions/:name`, `DELETE /extensions/:name`
 * - `POST /extensions/:name/reload`
 * - `GET /extensions/:name/revisions`, `POST /extensions/:name/rollback`
 * - `POST /extensions/:name/dry-run`
 * - `GET /extensions/:name/kv`
 * - `GET /commands`
 *
 * Strict DAG: imports ONLY `./shared.js` and lower layers (`../../shared/`, `../../engine/`).
 */
import type { Context, Hono } from "hono";
import { HttpError, type AppEnv } from "@prismshadow/penguin-server/plugin";
import {
  buildExtensionCapabilitiesReport,
  installCuratedPack,
  listCuratedPacks,
  listExtensionTemplates,
  probeRestrictedIsolationInfo,
  WorldCommandRegistry,
  WorldControllerError,
  type WorldExtensionManager,
} from "../../engine/index.js";
import type {
  WorldChatKind,
  WorldEventKind,
  WorldEventSubType,
  WorldExtensionDryRunInput,
  WorldExtensionMode,
  WorldExtensionRevisionSource,
  WorldExtensionScopePolicy,
  WorldExtensionScopePolicyMode,
  WorldPlatform,
  WorldSenderTrustTier,
} from "../../shared/vocabulary.js";
import { registerExtensionBundleRoutes } from "./extension-bundle-routes.js";
import {
  parsePackageCreateBody,
  registerExtensionPackageRoutes,
} from "./extension-package-routes.js";
import {
  badRequest,
  isWorldPlatform,
  optionalBoolean,
  optionalString,
  readJson,
  readOptionalJson,
  requireString,
  safeDecodeParam,
  type WorldRouteDeps,
} from "./shared.js";

const VALID_EVENT_KINDS = new Set<WorldEventKind>([
  "message",
  "notice",
  "reaction",
  "interaction",
  "schedule",
]);

const VALID_EVENT_SUBTYPES = new Set<WorldEventSubType>([
  "text",
  "member_join",
  "member_leave",
  "message_recall",
  "reaction_add",
  "reaction_remove",
  "cron",
  "interval",
  "button",
  "slash",
]);

const VALID_REVISION_SOURCES = new Set<WorldExtensionRevisionSource>([
  "local",
  "ai",
  "rollback",
  "template",
]);

const VALID_TRUST_TIERS = new Set<WorldSenderTrustTier>([
  "local_desktop",
  "trusted_controller",
  "untrusted_member",
]);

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

function rethrowExtensionError(err: unknown): never {
  if (err instanceof HttpError) throw err;
  if (err instanceof WorldControllerError) {
    throw new HttpError(err.statusCode, err.code, err.message);
  }
  if (err instanceof SyntaxError) {
    throw new HttpError(400, "invalid_json_file", `JSON 解析失败：${err.message}`);
  }
  if (err instanceof Error && err.message.includes("未知扩展模板")) {
    throw new HttpError(400, "invalid_extension_template", err.message);
  }
  throw err;
}

function parseOptionalMode(raw: unknown): WorldExtensionMode | undefined {
  if (raw === undefined) return undefined;
  if (raw !== "standard" && raw !== "restricted") {
    throw badRequest('mode 必须为 "standard" 或 "restricted"。');
  }
  return raw;
}

const VALID_SCOPE_POLICY_MODES = new Set<WorldExtensionScopePolicyMode>(["all", "only", "except"]);

function parseOptionalScopePolicy(
  raw: unknown,
): { provided: false } | { provided: true; policy: WorldExtensionScopePolicy | null } {
  if (raw === undefined) return { provided: false };
  if (raw === null) return { provided: true, policy: null };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw badRequest('scopePolicy 必须为 null 或 { mode: "all" | "only" | "except", scopes: string[] }。');
  }
  const obj = raw as Record<string, unknown>;
  const mode = typeof obj.mode === "string" ? obj.mode.trim() : "";
  if (!VALID_SCOPE_POLICY_MODES.has(mode as WorldExtensionScopePolicyMode)) {
    throw badRequest('scopePolicy.mode 必须为 "all"、"only" 或 "except"。');
  }
  const rawScopes = obj.scopes;
  if (rawScopes !== undefined && !Array.isArray(rawScopes)) {
    throw badRequest("scopePolicy.scopes 必须为字符串数组。");
  }
  const scopes: string[] = [];
  const seen = new Set<string>();
  for (const item of rawScopes ?? []) {
    if (typeof item !== "string") {
      throw badRequest("scopePolicy.scopes 中的每一项必须为字符串。");
    }
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    scopes.push(trimmed);
  }
  const typedMode = mode as WorldExtensionScopePolicyMode;
  return {
    provided: true,
    policy: typedMode === "all" && scopes.length === 0 ? null : { mode: typedMode, scopes },
  };
}

function parseMockAttachmentBody(
  raw: unknown,
): NonNullable<WorldExtensionDryRunInput["mockAttachment"]> {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw badRequest("mockAttachment 必须为 JSON 对象。");
  }
  const obj = raw as Record<string, unknown>;
  const fileName = optionalString(obj, "fileName", { maxLen: 240 })?.trim();
  const mimeType = optionalString(obj, "mimeType", { maxLen: 120 })?.trim();
  const localPath = optionalString(obj, "localPath", { maxLen: 500 })?.trim();
  if (obj.content !== undefined && typeof obj.content !== "string") {
    throw badRequest("mockAttachment.content 必须为字符串。");
  }
  return {
    ...(fileName ? { fileName } : {}),
    ...(mimeType ? { mimeType } : {}),
    ...(typeof obj.content === "string" ? { content: obj.content } : {}),
    ...(localPath ? { localPath } : {}),
  };
}

function parseOptionalSource(raw: unknown): WorldExtensionRevisionSource | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !VALID_REVISION_SOURCES.has(raw as WorldExtensionRevisionSource)) {
    throw badRequest('source 必须为 "local"、"ai"、"rollback" 或 "template"。');
  }
  return raw as WorldExtensionRevisionSource;
}

function parsePositiveIntQuery(raw: string | undefined, label: string, maxVal: number): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 1) {
    throw badRequest(`${label} 必须为正整数。`);
  }
  return Math.min(maxVal, parsed);
}

function parseDryRunStepBody(
  body: Record<string, unknown>,
  allowSteps: boolean,
): WorldExtensionDryRunInput {
  const out: WorldExtensionDryRunInput = {};
  const kind = optionalString(body, "kind", { maxLen: 40 })?.trim();
  if (kind !== undefined) {
    if (!VALID_EVENT_KINDS.has(kind as WorldEventKind)) {
      throw badRequest('kind 必须为 "message"、"notice"、"reaction"、"interaction" 或 "schedule"。');
    }
    out.kind = kind as WorldEventKind;
  }
  const subType = optionalString(body, "subType", { maxLen: 40 })?.trim();
  if (subType !== undefined) {
    if (!VALID_EVENT_SUBTYPES.has(subType as WorldEventSubType)) {
      throw badRequest("subType 取值无效。");
    }
    out.subType = subType as WorldEventSubType;
  }
  const scopeKey = optionalString(body, "scopeKey", { maxLen: 240 })?.trim();
  if (scopeKey) out.scopeKey = scopeKey;
  const platform = optionalString(body, "platform", { maxLen: 40 })?.trim();
  if (platform !== undefined) {
    if (!isWorldPlatform(platform)) {
      throw badRequest("platform 必须为 qq、feishu、telegram、discord、wechat 或 github 之一。");
    }
    out.platform = platform as WorldPlatform;
  }
  const chatKind = optionalString(body, "chatKind", { maxLen: 20 })?.trim();
  if (chatKind !== undefined) {
    if (chatKind !== "group" && chatKind !== "private") {
      throw badRequest('chatKind 必须为 "group" 或 "private"。');
    }
    out.chatKind = chatKind as WorldChatKind;
  }
  const senderId = optionalString(body, "senderId", { maxLen: 160 })?.trim();
  if (senderId) out.senderId = senderId;
  const senderLabel = optionalString(body, "senderLabel", { maxLen: 160 })?.trim();
  if (senderLabel) out.senderLabel = senderLabel;
  const tier = optionalString(body, "senderTrustTier", { maxLen: 40 })?.trim();
  if (tier !== undefined) {
    if (!VALID_TRUST_TIERS.has(tier as WorldSenderTrustTier)) {
      throw badRequest('senderTrustTier 必须为 "local_desktop"、"trusted_controller" 或 "untrusted_member"。');
    }
    out.senderTrustTier = tier as WorldSenderTrustTier;
  }
  const mentioned = optionalBoolean(body, "mentioned");
  if (mentioned !== undefined) out.mentioned = mentioned;
  if (body.text !== undefined) {
    if (typeof body.text !== "string") throw badRequest("text 必须为字符串。");
    out.text = body.text;
  }
  const scheduleId = optionalString(body, "scheduleId", { maxLen: 120 })?.trim();
  if (scheduleId) out.scheduleId = scheduleId;
  if (body.outboundText !== undefined) {
    if (typeof body.outboundText !== "string") throw badRequest("outboundText 必须为字符串。");
    out.outboundText = body.outboundText;
  }
  const eventId = optionalString(body, "eventId", { maxLen: 160 })?.trim();
  if (eventId) out.eventId = eventId;
  if (body.mockSessionText !== undefined) {
    if (typeof body.mockSessionText !== "string") throw badRequest("mockSessionText 必须为字符串。");
    out.mockSessionText = body.mockSessionText;
  }
  const buttonId = optionalString(body, "buttonId", { maxLen: 240 })?.trim();
  if (buttonId) out.buttonId = buttonId;
  const targetMessageId = optionalString(body, "targetMessageId", { maxLen: 160 })?.trim();
  if (targetMessageId) out.targetMessageId = targetMessageId;
  if (body.rawMeta !== undefined) {
    if (body.rawMeta === null || typeof body.rawMeta !== "object" || Array.isArray(body.rawMeta)) {
      throw badRequest("rawMeta 必须为 JSON 对象。");
    }
    out.rawMeta = body.rawMeta as Record<string, unknown>;
  }
  if (body.mockAttachment !== undefined) {
    out.mockAttachment = parseMockAttachmentBody(body.mockAttachment);
  }
  if (allowSteps && body.steps !== undefined) {
    if (!Array.isArray(body.steps)) throw badRequest("steps 必须为对象数组。");
    out.steps = body.steps.map((item, idx) => {
      if (item === null || typeof item !== "object" || Array.isArray(item)) {
        throw badRequest(`steps[${idx}] 必须为 JSON 对象。`);
      }
      return parseDryRunStepBody(item as Record<string, unknown>, false);
    });
  }
  return out;
}

function parseDryRunBody(body: Record<string, unknown>): WorldExtensionDryRunInput {
  return parseDryRunStepBody(body, true);
}

function listRouteAccountStatuses(deps: WorldRouteDeps) {
  try {
    const receivers = deps.controller?.status().activeReceivers ?? [];
    return receivers.map((r) => ({
      platform: r.platform,
      status: r.transportState ?? r.connection,
      connected:
        r.transportState === "connected" ||
        r.connection === "connected" ||
        r.connection === "online",
    }));
  } catch {
    return [];
  }
}

function listFallbackCommands(deps: WorldRouteDeps, scopeKey?: string) {
  const reg = new WorldCommandRegistry();
  reg.syncFromExtensions(deps.worldState.listExtensions());
  return reg.listCommands(scopeKey);
}

async function handleCreateExtension(c: Context<AppEnv>, deps: WorldRouteDeps) {
  const body = await readJson(c);
  const name = requireString(body, "name", { minLen: 1, maxLen: 120 }).trim();
  if (!name) throw badRequest("name 不能为空。");
  const templateId = optionalString(body, "templateId", { maxLen: 80 })?.trim() || undefined;
  const rawSource = body.sourceCode !== undefined ? body.sourceCode : body.content;
  if (rawSource !== undefined && typeof rawSource !== "string") {
    throw badRequest("sourceCode 必须为字符串。");
  }
  const scopeKey = optionalString(body, "scopeKey", { maxLen: 240 })?.trim() || undefined;
  const title = optionalString(body, "title", { maxLen: 160 })?.trim() || undefined;
  const description = optionalString(body, "description", { maxLen: 500 });
  const mode = parseOptionalMode(body.mode);
  const enabled = optionalBoolean(body, "enabled");
  const note = optionalString(body, "note", { maxLen: 200 })?.trim() || undefined;
  const source = parseOptionalSource(body.source);

  const pkgPayload = parsePackageCreateBody(body, rawSource);

  const extMgr = requireExtensionManager(deps);
  try {
    if (pkgPayload.isPackage) {
      const res = await extMgr.saveDirectoryPackage({
        name,
        entrySource: pkgPayload.entrySource,
        ...(pkgPayload.manifest ? { manifest: pkgPayload.manifest } : {}),
        ...(pkgPayload.skillMd !== undefined ? { skillMd: pkgPayload.skillMd } : {}),
        files: pkgPayload.files,
        ...(scopeKey ? { scopeKey } : {}),
        ...(title ? { title } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(mode ? { mode } : {}),
        ...(enabled !== undefined ? { enabled } : {}),
        ...(note ? { note } : {}),
        ...(source ? { source } : {}),
      });
      return c.json({ extension: res.extension, revision: res.revision }, 201);
    }
    if (templateId && (rawSource === undefined || rawSource.trim() === "")) {
      const res = await extMgr.scaffoldExtension({
        name,
        templateId,
        ...(scopeKey ? { scopeKey } : {}),
        ...(title ? { title } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(mode ? { mode } : {}),
        ...(enabled !== undefined ? { enabled } : {}),
        ...(note ? { note } : {}),
      });
      return c.json({ extension: res.extension, revision: res.revision, template: res.template }, 201);
    }
    if (typeof rawSource !== "string" || !rawSource.trim()) {
      throw badRequest("请提供非空 sourceCode，或指定 templateId 从内置模板创建。");
    }
    const res = await extMgr.saveExtensionSource({
      name,
      sourceCode: rawSource,
      ...(scopeKey ? { scopeKey } : {}),
      ...(title ? { title } : {}),
      ...(description !== undefined ? { description } : {}),
      ...(mode ? { mode } : {}),
      ...(enabled !== undefined ? { enabled } : {}),
      ...(note ? { note } : {}),
      ...(source ? { source } : {}),
    });
    return c.json({ extension: res.extension, revision: res.revision }, 201);
  } catch (err) {
    rethrowExtensionError(err);
  }
}

async function handlePutExtensionSource(c: Context<AppEnv>, deps: WorldRouteDeps) {
  const name = safeDecodeParam(c.req.param("name") ?? "").trim();
  if (!name) throw badRequest("name 不能为空。");
  const body = await readJson(c);
  const rawContent = body.content !== undefined ? body.content : body.sourceCode;
  if (typeof rawContent !== "string") {
    throw badRequest("content 必须为字符串。");
  }
  const note = optionalString(body, "note", { maxLen: 200 })?.trim() || undefined;
  const scopeKey = optionalString(body, "scopeKey", { maxLen: 240 })?.trim() || undefined;
  const mode = parseOptionalMode(body.mode);
  const enabled = optionalBoolean(body, "enabled");
  const title = optionalString(body, "title", { maxLen: 160 })?.trim() || undefined;
  const description = optionalString(body, "description", { maxLen: 500 });

  const extMgr = requireExtensionManager(deps);
  try {
    const { extension, revision } = await extMgr.saveExtensionSource({
      name,
      sourceCode: rawContent,
      ...(note ? { note } : {}),
      ...(scopeKey ? { scopeKey } : {}),
      ...(mode ? { mode } : {}),
      ...(enabled !== undefined ? { enabled } : {}),
      ...(title ? { title } : {}),
      ...(description !== undefined ? { description } : {}),
      source: "local",
    });
    const source = {
      name: extension.name,
      filePath: extension.filePath,
      content: rawContent,
      sha256: revision.contentSha256,
      activeRevision: extension.activeRevision,
      updatedAt: extension.updatedAt,
    };
    return c.json({ extension, revision, source }, 200);
  } catch (err) {
    rethrowExtensionError(err);
  }
}

async function handlePatchExtension(c: Context<AppEnv>, deps: WorldRouteDeps) {
  const name = safeDecodeParam(c.req.param("name") ?? "").trim();
  if (!name) throw badRequest("name 不能为空。");
  const body = await readJson(c);
  const enabled = optionalBoolean(body, "enabled");
  const mode = parseOptionalMode(body.mode);
  const scopeKey = optionalString(body, "scopeKey", { maxLen: 240 })?.trim();
  const scopePolicyOpt = parseOptionalScopePolicy(body.scopePolicy);
  if (
    enabled === undefined &&
    mode === undefined &&
    scopeKey === undefined &&
    !scopePolicyOpt.provided
  ) {
    throw badRequest("请至少提供 enabled、mode、scopeKey 或 scopePolicy 之一。");
  }

  const extMgr = requireExtensionManager(deps);
  try {
    let ext = extMgr.findExtension(name);
    if (!ext) {
      throw new HttpError(404, "extension_not_found", `未找到名为「${name}」的扩展插件。`);
    }
    if (scopeKey !== undefined) {
      const normalizedScope = scopeKey || "*";
      ext = deps.worldState.patchExtension(ext.name, { scopeKey: normalizedScope }) ?? ext;
      const all = deps.worldState.listExtensions();
      extMgr.getCommandRegistry().syncFromExtensions(all);
      extMgr.getHost().syncSchedules(all);
    }
    if (scopePolicyOpt.provided) {
      ext = extMgr.setExtensionScopePolicy(ext.name, scopePolicyOpt.policy);
    }
    if (mode !== undefined) {
      ext = extMgr.setExtensionMode(ext.name, mode);
    }
    if (enabled !== undefined) {
      ext = await extMgr.toggleExtension(ext.name, enabled);
    }
    return c.json({ extension: ext }, 200);
  } catch (err) {
    rethrowExtensionError(err);
  }
}

function handleGetExtensionSource(c: Context<AppEnv>, deps: WorldRouteDeps) {
  const name = safeDecodeParam(c.req.param("name") ?? "").trim();
  if (!name) throw badRequest("name 不能为空。");
  const extMgr = requireExtensionManager(deps);
  try {
    const { extension, sourceCode, sha256 } = extMgr.readExtensionSource(name);
    return c.json(
      {
        name: extension.name,
        filePath: extension.filePath,
        content: sourceCode,
        sha256,
        activeRevision: extension.activeRevision,
        updatedAt: extension.updatedAt,
      },
      200,
    );
  } catch (err) {
    rethrowExtensionError(err);
  }
}

function mapRunExtensionErrorStatus(errorCode?: string): 400 | 403 | 404 {
  if (errorCode === "permission_denied") return 403;
  if (errorCode === "command_not_found" || errorCode === "extension_not_found") return 404;
  return 400;
}

async function handleRunExtensionCommand(c: Context<AppEnv>, deps: WorldRouteDeps) {
  if (!deps.controller) {
    throw new HttpError(
      503,
      "world_controller_unavailable",
      "World 实时控制器未就绪，无法执行扩展指令。",
    );
  }
  const body = await readJson(c);
  const scopeKey = requireString(body, "scopeKey", { minLen: 1, maxLen: 240 }).trim();
  if (!scopeKey) throw badRequest("scopeKey 不能为空。");
  const commandText = optionalString(body, "commandText", { maxLen: 2000 })?.trim() || undefined;
  const name = optionalString(body, "name", { maxLen: 120 })?.trim() || undefined;
  const command = optionalString(body, "command", { maxLen: 120 })?.trim() || undefined;
  const args = optionalString(body, "args", { maxLen: 2000 });
  const deliver = optionalBoolean(body, "deliver");

  try {
    const result = await deps.controller.runExtensionCommand({
      ...(commandText ? { commandText } : {}),
      ...(name ? { name } : {}),
      ...(command ? { command } : {}),
      ...(args !== undefined ? { args } : {}),
      scopeKey,
      ...(deliver !== undefined ? { deliver } : {}),
      senderId: "local_desktop",
      senderLabel: "本机调用",
      senderTrustTier: "local_desktop",
    });
    if (result.ok) {
      return c.json({ ...result }, 200);
    }
    return c.json({ ...result }, mapRunExtensionErrorStatus(result.errorCode));
  } catch (err) {
    rethrowExtensionError(err);
  }
}

/** Registers static capability, curated pack, and runtime log endpoints before dynamic `:name` routes. */
function registerExtensionMetaRoutes(app: Hono<AppEnv>, deps: WorldRouteDeps): void {
  app.get("/extensions/capabilities", (c) => {
    const extMgr = requireExtensionManager(deps);
    const capabilities = buildExtensionCapabilitiesReport({
      extMgr,
      listAccounts: () => listRouteAccountStatuses(deps),
    });
    return c.json({ ok: true, capabilities }, 200);
  });

  app.get("/extensions/packs", (c) => {
    const extMgr = requireExtensionManager(deps);
    const packs = listCuratedPacks(extMgr);
    return c.json({ ok: true, packs }, 200);
  });

  app.post("/extensions/packs/:packId/install", async (c) => {
    const packId = safeDecodeParam(c.req.param("packId") ?? "").trim();
    if (!packId) throw badRequest("packId 不能为空。");
    const body = await readOptionalJson(c);
    const scopeKey = optionalString(body, "scopeKey", { maxLen: 240 })?.trim() || undefined;
    const overwrite = optionalBoolean(body, "overwrite");
    const extMgr = requireExtensionManager(deps);
    try {
      const result = await installCuratedPack(extMgr, packId, {
        ...(scopeKey ? { scopeKey } : {}),
        ...(overwrite !== undefined ? { overwrite } : {}),
      });
      return c.json(result, 200);
    } catch (err) {
      rethrowExtensionError(err);
    }
  });

  app.get("/extensions/:name/logs", (c) => {
    const name = safeDecodeParam(c.req.param("name") ?? "").trim();
    if (!name) throw badRequest("name 不能为空。");
    const limit = parsePositiveIntQuery(c.req.query("limit"), "limit", 200);
    const extMgr = requireExtensionManager(deps);
    const logs = extMgr.listExtensionLogs(name, limit);
    const stats = extMgr.getExtensionLogStats(name);
    return c.json({ ok: true, name, logs, stats }, 200);
  });
}

/** Registers `/extensions/*` and `/commands` endpoints on the World Hono sub-app. */
export function registerExtensionRoutes(app: Hono<AppEnv>, deps: WorldRouteDeps): void {
  app.get("/extensions", (c) => {
    const scopeKey = c.req.query("scopeKey")?.trim() || undefined;
    const rawEnabled = c.req.query("enabled")?.trim();
    const enabled = rawEnabled === "true" ? true : rawEnabled === "false" ? false : undefined;
    const filter = {
      ...(scopeKey ? { scopeKey } : {}),
      ...(enabled !== undefined ? { enabled } : {}),
    };
    const extensions = deps.controller
      ? deps.controller.listExtensions(filter)
      : deps.worldState.listExtensions(filter);
    const commands = deps.controller
      ? deps.controller.listRegisteredCommands(scopeKey)
      : listFallbackCommands(deps, scopeKey);
    const templates = deps.controller
      ? deps.controller.getExtensionManager().listTemplates()
      : listExtensionTemplates();
    return c.json(
      {
        ok: true,
        extensions,
        commands,
        templates,
        restrictedIsolation: probeRestrictedIsolationInfo(),
      },
      200,
    );
  });

  app.post("/extensions", (c) => handleCreateExtension(c, deps));
  app.post("/extensions/run", (c) => handleRunExtensionCommand(c, deps));
  registerExtensionMetaRoutes(app, deps);
  registerExtensionBundleRoutes(app, deps);

  app.get("/extensions/:name/source", (c) => handleGetExtensionSource(c, deps));

  app.put("/extensions/:name/source", (c) => handlePutExtensionSource(c, deps));
  app.patch("/extensions/:name", (c) => handlePatchExtension(c, deps));

  app.delete("/extensions/:name", async (c) => {
    const name = safeDecodeParam(c.req.param("name") ?? "").trim();
    if (!name) throw badRequest("name 不能为空。");
    const extMgr = requireExtensionManager(deps);
    try {
      const deleted = await extMgr.deleteExtension(name);
      return c.json({ ok: true, deleted }, 200);
    } catch (err) {
      rethrowExtensionError(err);
    }
  });

  app.post("/extensions/:name/reload", async (c) => {
    const name = safeDecodeParam(c.req.param("name") ?? "").trim();
    if (!name) throw badRequest("name 不能为空。");
    const body = await readOptionalJson(c);
    const note = optionalString(body, "note", { maxLen: 200 })?.trim() || undefined;
    const rawBump = optionalString(body, "bumpVersion", { maxLen: 16 })?.trim();
    const bumpVersion =
      rawBump === "patch" || rawBump === "minor" || rawBump === "major" ? rawBump : undefined;
    const extMgr = requireExtensionManager(deps);
    try {
      const extension = await extMgr.reloadExtension(name, {
        ...(note ? { note } : {}),
        ...(bumpVersion ? { bumpVersion } : {}),
        source: "local",
      });
      return c.json({ ok: true, extension }, 200);
    } catch (err) {
      rethrowExtensionError(err);
    }
  });

  app.get("/extensions/:name/revisions", (c) => {
    const name = safeDecodeParam(c.req.param("name") ?? "").trim();
    if (!name) throw badRequest("name 不能为空。");
    const limit = parsePositiveIntQuery(c.req.query("limit"), "limit", 200);
    const revisions = deps.controller
      ? deps.controller.getExtensionManager().listRevisions(name, limit)
      : deps.worldState.listExtensionRevisions(name, limit);
    return c.json({ revisions }, 200);
  });

  app.post("/extensions/:name/rollback", async (c) => {
    const name = safeDecodeParam(c.req.param("name") ?? "").trim();
    if (!name) throw badRequest("name 不能为空。");
    const body = await readJson(c);
    const rawRev = body.revision;
    if (typeof rawRev !== "number" || !Number.isInteger(rawRev) || rawRev < 1) {
      throw badRequest("revision 必须为正整数。");
    }
    const extMgr = requireExtensionManager(deps);
    try {
      const { extension, revision } = await extMgr.rollbackExtension(name, rawRev);
      return c.json({ extension, revision }, 200);
    } catch (err) {
      rethrowExtensionError(err);
    }
  });

  app.post("/extensions/:name/dry-run", async (c) => {
    const name = safeDecodeParam(c.req.param("name") ?? "").trim();
    if (!name) throw badRequest("name 不能为空。");
    const input = parseDryRunBody(await readOptionalJson(c));
    const extMgr = requireExtensionManager(deps);
    try {
      const result = await extMgr.dryRunExtension(name, input);
      return c.json(result, 200);
    } catch (err) {
      rethrowExtensionError(err);
    }
  });

  app.get("/extensions/:name/kv", (c) => {
    const name = safeDecodeParam(c.req.param("name") ?? "").trim();
    if (!name) throw badRequest("name 不能为空。");
    const scopeKey = c.req.query("scopeKey")?.trim() || undefined;
    const prefix = c.req.query("prefix")?.trim() || undefined;
    const limit = parsePositiveIntQuery(c.req.query("limit"), "limit", 500);
    const opts = {
      ...(scopeKey ? { scopeKey } : {}),
      ...(prefix ? { prefix } : {}),
      ...(limit !== undefined ? { limit } : {}),
    };
    const entries = deps.controller
      ? deps.controller.getExtensionManager().listExtensionKv(name, opts)
      : deps.worldState.listExtensionKv(name, opts);
    return c.json({ entries }, 200);
  });

  app.get("/commands", (c) => {
    const scopeKey = c.req.query("scopeKey")?.trim() || undefined;
    const commands = deps.controller
      ? deps.controller.listRegisteredCommands(scopeKey)
      : listFallbackCommands(deps, scopeKey);
    return c.json({ commands }, 200);
  });

  registerExtensionPackageRoutes(app, deps);
}
