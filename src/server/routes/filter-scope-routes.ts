/**
 * World Dual-Direction Hook Filters, Scope History, Cursors & Context Isolation HTTP routes:
 * - `GET/POST /filters`, `GET /filters/presets`, `POST /filters/from-preset`, `DELETE /filters/:name`
 * - `GET /messages`, `GET/DELETE /scopes/:scopeKey/messages`, `POST /scopes/:scopeKey/history-policy`
 * - `GET/PUT/DELETE /cursors`
 * - `POST /scopes/:scopeKey/split-independent`, `POST /scopes/:scopeKey/request-share`
 *
 * Strict DAG: imports ONLY `./shared.js`, `./fallbacks.js`, and lower layers.
 */
import type { Context, Hono } from "hono";
import { HttpError, type AppEnv } from "@prismshadow/penguin-server/plugin";
import type { UpsertWorldInboundFilterInput } from "../../storage/index.js";
import {
  listWorldFilterPresets,
  materializeWorldFilterPreset,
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
    const rawKind = (body as { kind?: unknown }).kind;
    if (rawKind !== "debounce" && rawKind !== "command") {
      throw badRequest('kind 必须为 "debounce" 或 "command"。');
    }
    const kind: WorldInboundFilterKind = rawKind;
    if (direction === "outbound" && kind === "debounce") {
      throw badRequest('出站过滤器（direction="outbound"）不支持 debounce 类型，仅支持 "command" 脚本。');
    }
    const rawConfig = (body as { config?: unknown }).config;
    if (rawConfig !== undefined && (rawConfig === null || typeof rawConfig !== "object" || Array.isArray(rawConfig))) {
      throw badRequest("config 必须为 JSON 对象。");
    }
    const config = (rawConfig as Record<string, unknown> | undefined) ?? {};
    const onError = validateFilterOnErrorForDirection(
      (body as { onError?: unknown }).onError,
      direction,
    );
    const enabled = optionalBoolean(body, "enabled") ?? true;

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

  app.delete("/filters/:name", (c) => {
    const name = safeDecodeParam(c.req.param("name")).trim();
    if (!name) throw badRequest("name 不能为空。");
    const deleted = deps.controller
      ? deps.controller.deletePersistedFilter(name)
      : deps.worldState.deleteInboundFilter(name);
    return c.json({ deleted, name }, 200);
  });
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
