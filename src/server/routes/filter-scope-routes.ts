/**
 * World Dual-Direction Hook Filters, Scope History, Cursors, Watermarks & Context Isolation HTTP routes:
 * - `GET/POST /filters`, `GET /filters/presets`, `POST /filters/from-preset`, `POST /filters/sync`
 * - `POST /filters/:name/test`, `GET /filters/:name/revisions`, `POST /filters/:name/rollback`, `DELETE /filters/:name`
 * - `GET /messages`, `GET/DELETE /scopes/:scopeKey/messages`, `POST /scopes/:scopeKey/history-policy`
 * - `GET/PUT/DELETE /cursors`, `GET /watermarks`
 * - `POST /scopes/:scopeKey/split-independent`, `POST /scopes/:scopeKey/request-share`
 *
 * Strict DAG: imports ONLY `./shared.js`, `./fallbacks.js`, and lower layers.
 */
import type { Context, Hono } from "hono";
import { HttpError, type AppEnv } from "@prismshadow/penguin-server/plugin";
import type { UpsertWorldInboundFilterInput } from "../../storage/index.js";
import {
  captureScriptSnapshotForRule,
  FilterSourceError,
  listWorldFilterPresets,
  materializeWorldFilterPreset,
  readFilterSource,
  scaffoldCustomWorldFilter,
  writeFilterSource,
} from "../../engine/index.js";
import type {
  WorldHookFilterDirection,
  WorldHookFilterRule,
  WorldInboundFilterKind,
} from "../../shared/vocabulary.js";
import {
  fallbackRequestCrossGroupShare,
  fallbackSplitScopeIndependent,
} from "./fallbacks.js";
import {
  badRequest,
  isWorldHookFilterDirection,
  isWorldPlatform,
  optionalBoolean,
  optionalString,
  readJson,
  readOptionalJson,
  requireString,
  resolveWorldDataRoot,
  rethrowControllerError,
  safeDecodeParam,
  validateFilterOnErrorForDirection,
  type WorldRouteDeps,
} from "./shared.js";

/** Persists a hook filter via the live controller when mounted, else directly in SQLite. */
export function persistFilterRule(
  deps: WorldRouteDeps,
  input: UpsertWorldInboundFilterInput,
): WorldHookFilterRule {
  if (deps.controller) {
    try {
      return deps.controller.upsertPersistedFilter(input);
    } catch (err) {
      rethrowControllerError(err);
    }
  }
  if (
    input.kind === "command" &&
    (typeof input.config?.command !== "string" || input.config.command.trim() === "")
  ) {
    throw badRequest('command 类型过滤器必须在 config 中提供非空 "command"。');
  }
  return deps.worldState.upsertInboundFilter(input);
}

async function handleSyncFilterDir(c: Context<AppEnv>, deps: WorldRouteDeps) {
  const body = await readJson(c);
  const dirPath = requireString(body, "dirPath", { minLen: 1, maxLen: 1000 }).trim();
  if (!dirPath) throw badRequest("dirPath 不能为空。");
  const scopeKey = optionalString(body, "scopeKey", { maxLen: 240 })?.trim() || undefined;
  const rawDirection = (body as { direction?: unknown }).direction;
  if (rawDirection !== undefined && !isWorldHookFilterDirection(rawDirection)) {
    throw badRequest('direction 必须为 "inbound" 或 "outbound"。');
  }
  const enabled = optionalBoolean(body, "enabled");
  if (!deps.controller) {
    throw new HttpError(503, "world_controller_unavailable", "World 实时控制器未就绪，无法从本地目录同步过滤器。");
  }
  const result = await deps.controller.syncFilterRulesFromDir(dirPath, {
    ...(scopeKey ? { scopeKey } : {}),
    ...(rawDirection ? { direction: rawDirection } : {}),
    ...(enabled !== undefined ? { enabled } : {}),
  });
  if (!result.ok) {
    const summary = result.errors.map((e) => `${e.stage}: ${e.message}`).join("; ");
    return c.json(
      {
        ...result,
        ok: false,
        error: {
          code: "filter_sync_validation_failed",
          message: summary || "本地目录过滤器校验未通过。",
        },
      },
      422,
    );
  }
  return c.json({ ...result }, 200);
}

async function handleTestFilterRule(c: Context<AppEnv>, deps: WorldRouteDeps) {
  const name = safeDecodeParam(c.req.param("name") ?? "").trim();
  if (!name) throw badRequest("name 不能为空。");
  const body = await readOptionalJson(c);
  const eventId = optionalString(body, "eventId", { maxLen: 200 })?.trim() || undefined;
  const scopeKey = optionalString(body, "scopeKey", { maxLen: 240 })?.trim() || undefined;
  const rawSample = (body as { sample?: unknown }).sample;
  if (rawSample !== undefined && (rawSample === null || typeof rawSample !== "object" || Array.isArray(rawSample))) {
    throw badRequest("sample 必须为 JSON 对象。");
  }
  if (!deps.controller) {
    throw new HttpError(503, "world_controller_unavailable", "World 实时控制器未就绪，无法执行过滤器试运行。");
  }
  try {
    const result = await deps.controller.testFilterRule(name, {
      ...(eventId ? { eventId } : {}),
      ...(scopeKey ? { scopeKey } : {}),
      ...(rawSample ? { sample: rawSample as Record<string, unknown> } : {}),
    });
    return c.json({ ok: result.ok, result }, 200);
  } catch (err) {
    rethrowControllerError(err);
  }
}

function handleListFilterRevisions(c: Context<AppEnv>, deps: WorldRouteDeps) {
  const name = safeDecodeParam(c.req.param("name") ?? "").trim();
  if (!name) throw badRequest("name 不能为空。");
  const limitRaw = c.req.query("limit");
  let limit = 30;
  if (limitRaw !== undefined && limitRaw !== "") {
    const parsed = Number(limitRaw);
    if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 1) {
      throw badRequest("limit 必须为正整数。");
    }
    limit = Math.min(200, parsed);
  }
  const revisions = deps.controller
    ? deps.controller.listFilterRevisions(name, limit)
    : deps.worldState.listFilterRevisions(name, limit);
  return c.json({ ruleName: name, revisions }, 200);
}

async function handleRollbackFilterRevision(c: Context<AppEnv>, deps: WorldRouteDeps) {
  const name = safeDecodeParam(c.req.param("name") ?? "").trim();
  if (!name) throw badRequest("name 不能为空。");
  const body = await readJson(c);
  const rawRevision = (body as { revision?: unknown }).revision;
  if (typeof rawRevision !== "number" || !Number.isInteger(rawRevision) || rawRevision < 1) {
    throw badRequest("revision 必须为正整数。");
  }
  if (!deps.controller) {
    throw new HttpError(503, "world_controller_unavailable", "World 实时控制器未就绪，无法回滚过滤器版本。");
  }
  try {
    const result = deps.controller.rollbackFilterRevision(name, rawRevision);
    if (!result.ok) {
      const status = result.errorCode === "revision_not_found" ? 404 : 400;
      return c.json(
        {
          ok: false,
          error: {
            code: result.errorCode ?? "rollback_failed",
            message: result.detail ?? "过滤器版本回滚失败。",
          },
          result,
        },
        status,
      );
    }
    return c.json({ ...result, ok: true, result }, 200);
  } catch (err) {
    rethrowControllerError(err);
  }
}

function rethrowFilterSourceError(err: unknown): never {
  if (err instanceof FilterSourceError) {
    throw new HttpError(err.statusCode, err.code, err.message);
  }
  rethrowControllerError(err);
}

async function handleReadFilterSource(c: Context<AppEnv>, deps: WorldRouteDeps) {
  const name = safeDecodeParam(c.req.param("name") ?? "").trim();
  if (!name) throw badRequest("name 不能为空。");
  try {
    const source = deps.controller
      ? await deps.controller.readFilterSource(name)
      : await readFilterSource({ worldState: deps.worldState }, name);
    return c.json({ ok: true, source }, 200);
  } catch (err) {
    rethrowFilterSourceError(err);
  }
}

async function handleWriteFilterSource(c: Context<AppEnv>, deps: WorldRouteDeps) {
  const name = safeDecodeParam(c.req.param("name") ?? "").trim();
  if (!name) throw badRequest("name 不能为空。");
  const body = await readJson(c);
  const rawContent = (body as { content?: unknown }).content;
  if (typeof rawContent !== "string") {
    throw badRequest("content 必须为字符串。");
  }
  const note = optionalString(body, "note", { maxLen: 200 })?.trim() || undefined;
  try {
    const source = deps.controller
      ? await deps.controller.writeFilterSource(name, rawContent, note)
      : await writeFilterSource({ worldState: deps.worldState }, name, rawContent, note);
    return c.json({ ok: true, source }, 200);
  } catch (err) {
    rethrowFilterSourceError(err);
  }
}

function registerFilterLifecycleEndpoints(app: Hono<AppEnv>, deps: WorldRouteDeps): void {
  app.post("/filters/sync", (c) => handleSyncFilterDir(c, deps));
  app.post("/filters/:name/test", (c) => handleTestFilterRule(c, deps));
  app.get("/filters/:name/revisions", (c) => handleListFilterRevisions(c, deps));
  app.post("/filters/:name/rollback", (c) => handleRollbackFilterRevision(c, deps));
  app.get("/filters/:name/source", (c) => handleReadFilterSource(c, deps));
  app.put("/filters/:name/source", (c) => handleWriteFilterSource(c, deps));
  app.delete("/filters/:name", (c) => {
    const name = safeDecodeParam(c.req.param("name")).trim();
    if (!name) throw badRequest("name 不能为空。");
    const deleted = deps.controller
      ? deps.controller.deletePersistedFilter(name)
      : deps.worldState.deleteInboundFilter(name);
    return c.json({ deleted, name }, 200);
  });
}

/** Registers `/filters/*` endpoints on the World Hono sub-app. */
export function registerFilterEndpoints(app: Hono<AppEnv>, deps: WorldRouteDeps): void {
  app.get("/filters", (c) => {
    const rawDirection = c.req.query("direction")?.trim();
    let direction: WorldHookFilterDirection | undefined;
    if (rawDirection !== undefined && rawDirection !== "") {
      if (!isWorldHookFilterDirection(rawDirection)) {
        throw badRequest('direction 必须为 "inbound" 或 "outbound"。');
      }
      direction = rawDirection;
    }
    const scopeKey = c.req.query("scopeKey")?.trim() || undefined;
    const bindingName = c.req.query("bindingName")?.trim() || undefined;
    const filter = {
      ...(direction ? { direction } : {}),
      ...(scopeKey ? { scopeKey } : {}),
      ...(bindingName ? { bindingName } : {}),
    };
    const filters = deps.controller
      ? deps.controller.listPersistedFilters(filter)
      : deps.worldState.listHookFilters(filter);
    return c.json({ filters });
  });

  app.post("/filters", async (c) => {
    const body = await readJson(c);
    const name = requireString(body, "name", { minLen: 1, maxLen: 120 }).trim();
    const scopeKey = optionalString(body, "scopeKey", { maxLen: 240 })?.trim() || "*";
    const rawDirection = (body as { direction?: unknown }).direction;
    if (rawDirection !== undefined && !isWorldHookFilterDirection(rawDirection)) {
      throw badRequest('direction 必须为 "inbound" 或 "outbound"。');
    }
    const direction: WorldHookFilterDirection = rawDirection ?? "inbound";
    const bindingName = optionalString(body, "bindingName", { maxLen: 120 })?.trim() || undefined;
    const scaffold = optionalBoolean(body, "scaffold") === true;
    const rawKind = (body as { kind?: unknown }).kind;
    let kind: WorldInboundFilterKind;
    if (scaffold) {
      if (rawKind !== undefined && rawKind !== "command") {
        throw badRequest('scaffold=true 仅支持 "command" 脚本过滤器。');
      }
      kind = "command";
    } else {
      if (rawKind !== "debounce" && rawKind !== "command") {
        throw badRequest('kind 必须为 "debounce" 或 "command"。');
      }
      kind = rawKind;
    }
    if (direction === "outbound" && kind === "debounce") {
      throw badRequest('出站过滤器（direction="outbound"）不支持 debounce 类型，仅支持 "command" 脚本。');
    }
    const rawConfig = (body as { config?: unknown }).config;
    if (rawConfig !== undefined && (rawConfig === null || typeof rawConfig !== "object" || Array.isArray(rawConfig))) {
      throw badRequest("config 必须为 JSON 对象。");
    }
    let config = (rawConfig as Record<string, unknown> | undefined) ?? {};
    const onError = validateFilterOnErrorForDirection(
      (body as { onError?: unknown }).onError,
      direction,
    );
    const enabled = optionalBoolean(body, "enabled") ?? true;

    if (scaffold) {
      let scaffolded: Awaited<ReturnType<typeof scaffoldCustomWorldFilter>>;
      try {
        scaffolded = await scaffoldCustomWorldFilter({
          dataRoot: resolveWorldDataRoot(deps),
          name,
          direction,
        });
      } catch (err) {
        rethrowFilterSourceError(err);
      }
      config = {
        ...config,
        command: scaffolded.command,
        args: scaffolded.args,
      };
      const filter = persistFilterRule(deps, {
        name,
        scopeKey,
        direction,
        ...(bindingName ? { bindingName } : {}),
        kind,
        config,
        ...(onError ? { onError } : {}),
        enabled,
      });
      captureScriptSnapshotForRule(deps.worldState, filter, "scaffold");
      return c.json({ ok: true, filter, scriptPath: scaffolded.scriptPath }, 201);
    }

    const filter = persistFilterRule(deps, {
      name,
      scopeKey,
      direction,
      ...(bindingName ? { bindingName } : {}),
      kind,
      config,
      ...(onError ? { onError } : {}),
      enabled,
    });
    return c.json({ filter }, 201);
  });

  app.get("/filters/presets", (c) => c.json({ ok: true, presets: listWorldFilterPresets() }));

  app.post("/filters/from-preset", async (c) => {
    const body = await readJson(c);
    const presetId = requireString(body, "presetId", { minLen: 1, maxLen: 80 }).trim();
    const scopeKey = requireString(body, "scopeKey", { minLen: 1, maxLen: 240 }).trim();
    const name = optionalString(body, "name", { maxLen: 120 })?.trim() || undefined;
    const enabled = optionalBoolean(body, "enabled") ?? true;
    const rawWindowMs = (body as { windowMs?: unknown }).windowMs;
    let windowMs: number | undefined;
    if (rawWindowMs !== undefined) {
      if (typeof rawWindowMs !== "number" || !Number.isFinite(rawWindowMs) || rawWindowMs <= 0) {
        throw badRequest("windowMs 必须为正整数毫秒。");
      }
      windowMs = Math.floor(rawWindowMs);
    }

    let materialized: ReturnType<typeof materializeWorldFilterPreset>;
    try {
      materialized = materializeWorldFilterPreset({
        presetId,
        dataRoot: resolveWorldDataRoot(deps),
        scopeKey,
        ...(name ? { name } : {}),
        enabled,
        ...(windowMs !== undefined ? { windowMs } : {}),
      });
    } catch (err) {
      const e = err as Error & { statusCode?: number; code?: string };
      throw new HttpError(e.statusCode ?? 400, e.code ?? "invalid_filter_preset", e.message);
    }

    const filter = persistFilterRule(deps, materialized.ruleInput);
    return c.json({ ok: true, filter, scriptPath: materialized.scriptPath }, 201);
  });

  registerFilterLifecycleEndpoints(app, deps);
}

async function queryScopeMessages(c: Context<AppEnv>, deps: WorldRouteDeps, scopeKey: string) {
  const limitRaw = c.req.query("limit");
  const sinceRaw = c.req.query("since");
  const sinceSeqRaw = c.req.query("sinceSeq") ?? c.req.query("afterSeq") ?? c.req.query("sinceId");
  const beforeSeqRaw = c.req.query("beforeSeq") ?? c.req.query("beforeId");
  const limit = limitRaw !== undefined ? Number(limitRaw) : 30;
  const sinceMs = sinceRaw !== undefined ? Number(sinceRaw) : undefined;
  const sinceSeq = sinceSeqRaw !== undefined && sinceSeqRaw !== "" ? Number(sinceSeqRaw) : undefined;
  const beforeSeq = beforeSeqRaw !== undefined && beforeSeqRaw !== "" ? Number(beforeSeqRaw) : undefined;

  if (!Number.isFinite(limit) || limit < 1) throw badRequest("limit 必须为正整数。");
  if (sinceMs !== undefined && !Number.isFinite(sinceMs)) throw badRequest("since 必须为毫秒时间戳。");
  if (sinceSeq !== undefined && (!Number.isFinite(sinceSeq) || sinceSeq < 0)) {
    throw badRequest("sinceSeq / sinceId 必须为非负整数。");
  }
  if (beforeSeq !== undefined && (!Number.isFinite(beforeSeq) || beforeSeq < 1)) {
    throw badRequest("beforeSeq / beforeId 必须为正整数。");
  }
  const queryOpts = {
    limit: Math.min(500, Math.floor(limit)),
    ...(sinceMs !== undefined ? { sinceMs: Math.floor(sinceMs) } : {}),
    ...(sinceSeq !== undefined ? { sinceSeq: Math.floor(sinceSeq) } : {}),
    ...(beforeSeq !== undefined ? { beforeSeq: Math.floor(beforeSeq) } : {}),
  };
  if (deps.controller) {
    return c.json(await deps.controller.getScopeHistory(scopeKey, queryOpts));
  }
  return c.json(deps.messagingHistory.query(scopeKey, queryOpts));
}

/** Registers `/messages`, `/scopes/*`, and `/cursors` endpoints. */
export function registerScopeHistoryEndpoints(app: Hono<AppEnv>, deps: WorldRouteDeps): void {
  app.get("/messages", async (c) => {
    const scopeKey = c.req.query("scopeKey")?.trim() ?? "";
    if (scopeKey === "") throw badRequest("scopeKey 不能为空。");
    return await queryScopeMessages(c, deps, scopeKey);
  });

  app.get("/scopes/:scopeKey/messages", async (c) => {
    const scopeKey = safeDecodeParam(c.req.param("scopeKey")).trim();
    if (scopeKey === "") throw badRequest("scopeKey 不能为空。");
    return await queryScopeMessages(c, deps, scopeKey);
  });

  app.delete("/scopes/:scopeKey/messages", (c) => {
    const scopeKey = safeDecodeParam(c.req.param("scopeKey")).trim();
    if (scopeKey === "") throw badRequest("scopeKey 不能为空。");
    const deleted = deps.messagingHistory.purgeScope(scopeKey);
    return c.json({ ok: true, scopeKey, deleted });
  });

  app.post("/scopes/:scopeKey/history-policy", async (c) => {
    const scopeKey = safeDecodeParam(c.req.param("scopeKey")).trim();
    if (scopeKey === "") throw badRequest("scopeKey 不能为空。");
    const body = await readJson(c);
    const retain = (body as { retain?: unknown }).retain;
    if (typeof retain !== "boolean") throw badRequest("retain 必须为布尔值。");
    const maxMessagesRaw = (body as { maxMessages?: unknown }).maxMessages;
    const ttlMsRaw = (body as { ttlMs?: unknown }).ttlMs;
    const purgeOnDisable = optionalBoolean(body, "purgeOnDisable") ?? false;
    const policy = deps.messagingHistory.setPolicy(scopeKey, {
      retain,
      ...(typeof maxMessagesRaw === "number" && Number.isFinite(maxMessagesRaw)
        ? { maxMessages: maxMessagesRaw }
        : {}),
      ...(typeof ttlMsRaw === "number" && Number.isFinite(ttlMsRaw) ? { ttlMs: ttlMsRaw } : {}),
      purgeOnDisable,
    });
    for (const b of deps.worldState.listBindings()) {
      if (b.scopeKey === scopeKey && b.retainHistory !== retain) {
        deps.worldState.patchBinding(b.name, { retainHistory: retain });
      }
    }
    deps.controller?.sync();
    return c.json({ policy });
  });

  app.get("/cursors", (c) => {
    const consumer = c.req.query("consumer")?.trim() || undefined;
    const scopeKey = c.req.query("scopeKey")?.trim() || undefined;
    const cursors = deps.worldState.listCursors({
      ...(consumer ? { consumer } : {}),
      ...(scopeKey ? { scopeKey } : {}),
    });
    return c.json({ cursors });
  });

  app.put("/cursors", async (c) => {
    const body = await readJson(c);
    const consumer = requireString(body, "consumer", { minLen: 1, maxLen: 160 }).trim();
    const scopeKey = requireString(body, "scopeKey", { minLen: 1, maxLen: 240 }).trim();
    const rawSeq = (body as { cursorSeq?: unknown }).cursorSeq;
    if (typeof rawSeq !== "number" || !Number.isFinite(rawSeq) || rawSeq < 0) {
      throw badRequest("cursorSeq 必须为非负整数。");
    }
    const rawMeta = (body as { metadata?: unknown }).metadata;
    if (rawMeta !== undefined && (rawMeta === null || typeof rawMeta !== "object" || Array.isArray(rawMeta))) {
      throw badRequest("metadata 必须为 JSON 对象。");
    }
    const cursor = deps.worldState.upsertCursor({
      consumer,
      scopeKey,
      cursorSeq: Math.floor(rawSeq),
      ...(rawMeta ? { metadata: rawMeta as Record<string, unknown> } : {}),
    });
    return c.json({ cursor });
  });

  app.delete("/cursors", (c) => {
    const consumer = c.req.query("consumer")?.trim() ?? "";
    const scopeKey = c.req.query("scopeKey")?.trim() ?? "";
    if (consumer === "" || scopeKey === "") {
      throw badRequest("consumer 与 scopeKey 均不能为空。");
    }
    const deleted = deps.worldState.deleteCursor(consumer, scopeKey);
    return c.json({ deleted, consumer, scopeKey });
  });

  app.get("/watermarks", (c) => {
    const accountName = c.req.query("accountName")?.trim() || undefined;
    const rawPlatform = c.req.query("platform")?.trim() || undefined;
    if (rawPlatform !== undefined && !isWorldPlatform(rawPlatform)) {
      throw badRequest("platform 必须为 qq、feishu、telegram、discord、wechat 或 github 之一。");
    }
    const filter = {
      ...(accountName ? { accountName } : {}),
      ...(rawPlatform ? { platform: rawPlatform } : {}),
    };
    const watermarks = deps.controller
      ? deps.controller.listTransportWatermarks(filter)
      : deps.worldState.listTransportWatermarks(filter);
    return c.json({ watermarks }, 200);
  });

  app.delete("/discovered-scopes", async (c) => {
    const queryScopeKey = c.req.query("scopeKey")?.trim() || "";
    const body = queryScopeKey ? {} : await readOptionalJson(c);
    const bodyScopeKey = optionalString(body, "scopeKey", { maxLen: 240 })?.trim() || "";
    const scopeKey = queryScopeKey || bodyScopeKey;
    if (!scopeKey) {
      throw badRequest("scopeKey 不能为空。");
    }
    const hasActiveBinding = deps.worldState.listBindings().some((b) => b.scopeKey === scopeKey);
    if (hasActiveBinding) {
      throw new HttpError(409, "scope_is_bound", "该空间当前存在绑定规则，请先解绑后再清理。");
    }
    const deleted = deps.controller
      ? deps.controller.deleteDiscoveredScope(scopeKey)
      : deps.worldState.deleteDiscoveredScope(scopeKey);
    return c.json({ ok: true, scopeKey, deleted }, 200);
  });

  app.post("/scopes/:scopeKey/split-independent", async (c) => {
    const scopeKey = safeDecodeParam(c.req.param("scopeKey")).trim();
    if (scopeKey === "") throw badRequest("scopeKey 不能为空。");
    if (deps.controller) {
      try {
        return c.json(await deps.controller.splitScopeToIndependentSession(scopeKey), 200);
      } catch (err) {
        rethrowControllerError(err);
      }
    }
    return c.json(fallbackSplitScopeIndependent(deps.worldState, scopeKey), 200);
  });

  app.post("/scopes/:scopeKey/request-share", async (c) => {
    const scopeKey = safeDecodeParam(c.req.param("scopeKey")).trim();
    if (scopeKey === "") throw badRequest("scopeKey 不能为空。");
    const body = await readOptionalJson(c);
    const targetScopeKey = optionalString(body, "targetScopeKey", { maxLen: 200 })?.trim();
    const requestedBy = c.var.user?.userId ?? "local_user";

    if (deps.controller) {
      try {
        return c.json(
          deps.controller.requestCrossGroupShare(scopeKey, {
            ...(targetScopeKey ? { targetScopeKey } : {}),
            requestedBy,
          }),
          201,
        );
      } catch (err) {
        rethrowControllerError(err);
      }
    }
    return c.json(
      fallbackRequestCrossGroupShare(deps.worldState, scopeKey, targetScopeKey, requestedBy),
      201,
    );
  });
}
