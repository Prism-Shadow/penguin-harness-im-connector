/**
 * World Bindings HTTP routes & barrel registrar combining `./filter-scope-routes.ts`:
 * - `POST /bindings`, `PATCH /bindings/:name`, `DELETE /bindings/:name`
 * - delegates `/filters/*`, `/messages`, `/scopes/*`, `/cursors` to `./filter-scope-routes.ts`
 *
 * Strict DAG: ZERO imports from `./index.js`.
 */
import type { Context, Hono } from "hono";
import { HttpError, type AppEnv } from "@prismshadow/penguin-server/plugin";
import type {
  WorldChatKind,
  WorldHookFilterDirection,
  WorldHookFilterOnError,
  WorldHookFilterRule,
  WorldOfflineCatchUpMode,
} from "../../shared/vocabulary.js";
import {
  persistFilterRule,
  registerFilterEndpoints,
  registerScopeHistoryEndpoints,
} from "./filter-scope-routes.js";
import {
  badRequest,
  evaluateCompatibility,
  isWorldBackMode,
  isWorldChatKind,
  isWorldEmitMode,
  isWorldOfflineCatchUpMode,
  isWorldOnMode,
  isWorldPlatform,
  optionalBoolean,
  optionalString,
  readJson,
  requireString,
  safeDecodeParam,
  sanitizeSlug,
  validateFilterOnErrorForDirection,
  type WorldRouteDeps,
} from "./shared.js";

interface ParsedBindingScriptSpec {
  command: string;
  args?: string[];
  timeoutMs?: number;
  cwd?: string;
  onError?: WorldHookFilterOnError;
  enabled?: boolean;
}

function omitUndefined<T extends object>(obj: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out as T;
}

function parseBindingScriptObject(
  obj: Record<string, unknown>,
  fieldName: string,
  direction: WorldHookFilterDirection,
): ParsedBindingScriptSpec {
  const command = typeof obj.command === "string" ? obj.command.trim() : "";
  if (!command) throw badRequest(`${fieldName}.command 必须为非空字符串。`);

  let args: string[] | undefined;
  if (obj.args !== undefined) {
    if (!Array.isArray(obj.args) || !obj.args.every((item) => typeof item === "string")) {
      throw badRequest(`${fieldName}.args 必须为字符串数组。`);
    }
    args = obj.args;
  }
  let timeoutMs: number | undefined;
  if (obj.timeoutMs !== undefined) {
    if (typeof obj.timeoutMs !== "number" || !Number.isFinite(obj.timeoutMs) || obj.timeoutMs <= 0) {
      throw badRequest(`${fieldName}.timeoutMs 必须为正数。`);
    }
    timeoutMs = Math.floor(obj.timeoutMs);
  }
  let cwd: string | undefined;
  if (obj.cwd !== undefined) {
    if (typeof obj.cwd !== "string") throw badRequest(`${fieldName}.cwd 必须为字符串。`);
    cwd = obj.cwd.trim() || undefined;
  }
  const onError = validateFilterOnErrorForDirection(obj.onError, direction);
  if (obj.enabled !== undefined && typeof obj.enabled !== "boolean") {
    throw badRequest(`${fieldName}.enabled 必须为布尔值。`);
  }
  return omitUndefined<ParsedBindingScriptSpec>({
    command,
    args,
    timeoutMs,
    cwd,
    onError,
    enabled: obj.enabled as boolean | undefined,
  });
}

function parseBindingScriptInput(
  raw: unknown,
  direction: WorldHookFilterDirection,
  allowNull: boolean,
): ParsedBindingScriptSpec | null | undefined {
  if (raw === undefined) return undefined;
  const fieldName = direction === "outbound" ? "outboundScript" : "inboundScript";
  if (raw === null) {
    if (allowNull) return null;
    throw badRequest(`${fieldName} 必须为命令字符串或脚本配置对象。`);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) {
      if (allowNull) return null;
      throw badRequest(`${fieldName} 命令不能为空。`);
    }
    return { command: trimmed };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw badRequest(`${fieldName} 必须为命令字符串或脚本配置对象。`);
  }
  return parseBindingScriptObject(raw as Record<string, unknown>, fieldName, direction);
}

function upsertBindingAttachedScript(
  deps: WorldRouteDeps,
  params: {
    bindingName: string;
    scopeKey: string;
    direction: WorldHookFilterDirection;
    preferredName?: string;
    script: ParsedBindingScriptSpec;
  },
): WorldHookFilterRule {
  const ruleName = params.preferredName?.trim() || `${params.bindingName}:${params.direction}`;
  const config: Record<string, unknown> = omitUndefined({
    command: params.script.command,
    args: params.script.args,
    timeoutMs: params.script.timeoutMs,
    cwd: params.script.cwd,
  });
  return persistFilterRule(
    deps,
    omitUndefined({
      name: ruleName,
      scopeKey: params.scopeKey,
      direction: params.direction,
      bindingName: params.bindingName,
      kind: "command" as const,
      config,
      onError: params.script.onError,
      enabled: params.script.enabled ?? true,
    }),
  );
}

function parseBindingModeFields(body: Record<string, unknown>) {
  const on = (body as { on?: unknown }).on;
  if (on !== undefined && !isWorldOnMode(on)) throw badRequest("on 必须为 off、mention 或 all。");
  const back = (body as { back?: unknown }).back;
  if (back !== undefined && !isWorldBackMode(back)) throw badRequest("back 必须为 off、reply 或 send。");
  const emit = (body as { emit?: unknown }).emit;
  if (emit !== undefined && !isWorldEmitMode(emit)) throw badRequest("emit 必须为 final 或 each。");
  return { on, back, emit };
}

function parseCreateBindingBody(body: Record<string, unknown>) {
  const scopeKey = requireString(body, "scopeKey", { minLen: 1, maxLen: 200 }).trim();
  const sessionId = requireString(body, "sessionId", { minLen: 1, maxLen: 200 }).trim();
  const rawPlatform = (body as { platform?: unknown }).platform;
  if (rawPlatform !== "board" && !isWorldPlatform(rawPlatform)) {
    throw badRequest("platform 必须为 qq、feishu、telegram、discord、wechat 或 github 之一。");
  }
  const chatKindRaw = (body as { chatKind?: unknown }).chatKind;
  const chatKind: WorldChatKind = isWorldChatKind(chatKindRaw) ? chatKindRaw : "group";
  const resourceKindRaw = optionalString(body, "resourceKind", { maxLen: 64 })?.trim();
  const explicitNonImKind =
    resourceKindRaw ??
    (typeof chatKindRaw === "string" && !isWorldChatKind(chatKindRaw) ? chatKindRaw.trim() : undefined);
  const chatLabel =
    optionalString(body, "chatLabel", { maxLen: 120 })?.trim() || (chatKind === "private" ? "私聊" : "群聊");
  const rawName = optionalString(body, "name", { maxLen: 120 })?.trim();
  const rawReqFields = (body as { requiredFields?: unknown }).requiredFields;
  const requiredFields = Array.isArray(rawReqFields)
    ? rawReqFields.filter((f): f is string => typeof f === "string" && f.trim() !== "")
    : undefined;
  const modes = parseBindingModeFields(body);
  const rawOfflineCatchUp = (body as { offlineCatchUp?: unknown }).offlineCatchUp;
  if (rawOfflineCatchUp !== undefined && !isWorldOfflineCatchUpMode(rawOfflineCatchUp)) {
    throw badRequest('offlineCatchUp 必须为 "skip_to_now"、"digest_batch" 或 "replay_recent"。');
  }

  return {
    scopeKey,
    sessionId,
    rawPlatform,
    botId: optionalString(body, "botId", { maxLen: 200 })?.trim() || scopeKey.split("/")[1] || "default",
    chatKind,
    explicitNonImKind,
    chatLabel,
    topicLabel: optionalString(body, "topicLabel", { maxLen: 120 })?.trim(),
    eventType: optionalString(body, "eventType", { maxLen: 64 })?.trim(),
    consumer: optionalString(body, "consumer", { maxLen: 80 })?.trim(),
    requiredFields,
    name: rawName ? sanitizeSlug(rawName) : sanitizeSlug(`${rawPlatform}-${chatLabel}-${sessionId.slice(-6)}`),
    on: modes.on ?? ("mention" as const),
    back: modes.back ?? ("reply" as const),
    emit: modes.emit ?? ("final" as const),
    observe: optionalBoolean(body, "observe") ?? false,
    split: optionalBoolean(body, "split") ?? false,
    markdown: optionalBoolean(body, "markdown") ?? true,
    retainHistory: optionalBoolean(body, "retainHistory") ?? false,
    allowProactiveTool: optionalBoolean(body, "allowProactiveTool"),
    syncDesktopOutput: optionalBoolean(body, "syncDesktopOutput"),
    offlineCatchUp: rawOfflineCatchUp,
    enabled: optionalBoolean(body, "enabled") ?? true,
    inboundFilter: optionalString(body, "inboundFilter", { maxLen: 120 })?.trim() || undefined,
    outboundFilter: optionalString(body, "outboundFilter", { maxLen: 120 })?.trim() || undefined,
    inboundScript: parseBindingScriptInput((body as { inboundScript?: unknown }).inboundScript, "inbound", false),
    outboundScript: parseBindingScriptInput((body as { outboundScript?: unknown }).outboundScript, "outbound", false),
  };
}

function applyBindingScriptAttachment(
  deps: WorldRouteDeps,
  bindingName: string,
  scopeKey: string,
  direction: WorldHookFilterDirection,
  filterName: string | null | undefined,
  script: ParsedBindingScriptSpec | null | undefined,
): string | null | undefined {
  if (script === null && filterName === undefined) return null;
  if (!script) return filterName;
  return upsertBindingAttachedScript(deps, omitUndefined({
    bindingName,
    scopeKey,
    direction,
    preferredName: typeof filterName === "string" && filterName ? filterName : undefined,
    script,
  })).name;
}

async function handleCreateBinding(c: Context<AppEnv>, deps: WorldRouteDeps) {
  const parsed = parseCreateBindingBody(await readJson(c));
  const compatibility = evaluateCompatibility(
    deps,
    omitUndefined({
      platform: parsed.rawPlatform,
      scopeKey: parsed.scopeKey,
      chatKind: parsed.chatKind,
      resourceKind: parsed.explicitNonImKind,
      topicLabel: parsed.topicLabel,
      on: parsed.on,
      observe: parsed.observe,
      back: parsed.back,
      eventType: parsed.eventType,
      requiredFields: parsed.requiredFields,
      consumer: parsed.consumer,
    }),
  );

  if (compatibility.status === "incompatible" || !isWorldPlatform(parsed.rawPlatform)) {
    return c.json(
      {
        error: {
          code: compatibility.code || "incompatible_binding",
          message: compatibility.reason || "当前平台或资源类型与 IM 消费者不兼容，无法创建挂载。",
        },
        compatibility,
      },
      422,
    );
  }

  const inboundFilter = applyBindingScriptAttachment(
    deps, parsed.name, parsed.scopeKey, "inbound", parsed.inboundFilter, parsed.inboundScript,
  );
  const outboundFilter = applyBindingScriptAttachment(
    deps, parsed.name, parsed.scopeKey, "outbound", parsed.outboundFilter, parsed.outboundScript,
  );

  const binding = deps.worldState.upsertBinding(
    omitUndefined({
      name: parsed.name,
      scopeKey: parsed.scopeKey,
      sessionId: parsed.sessionId,
      botId: parsed.botId,
      platform: parsed.rawPlatform,
      chatKind: parsed.chatKind,
      chatLabel: parsed.chatLabel,
      topicLabel: parsed.topicLabel,
      on: parsed.on,
      observe: parsed.observe,
      back: parsed.back,
      emit: parsed.emit,
      split: parsed.split,
      markdown: parsed.markdown,
      retainHistory: parsed.retainHistory,
      allowProactiveTool: parsed.allowProactiveTool,
      syncDesktopOutput: parsed.syncDesktopOutput,
      inboundFilter: inboundFilter ?? undefined,
      outboundFilter: outboundFilter ?? undefined,
      offlineCatchUp: parsed.offlineCatchUp,
      enabled: parsed.enabled,
    }),
  );

  deps.worldState.deleteDiscoveredScope(parsed.scopeKey);
  deps.messagingHistory.setPolicy(parsed.scopeKey, { retain: parsed.retainHistory });
  deps.controller?.sync();
  return c.json({ binding: { ...binding, compatibility }, compatibility }, 201);
}

function parseNullableFilterName(raw: unknown, field: string): string | null | undefined {
  if (raw !== undefined && raw !== null && typeof raw !== "string") {
    throw badRequest(`${field} 必须为字符串或 null。`);
  }
  if (raw === null) return null;
  if (typeof raw === "string") return raw.trim() || null;
  return undefined;
}

function parsePatchBindingInput(
  deps: WorldRouteDeps,
  name: string,
  scopeKey: string,
  body: Record<string, unknown>,
) {
  const modes = parseBindingModeFields(body);
  const rawTopic = (body as { topicLabel?: unknown }).topicLabel;
  const topicLabel =
    rawTopic === null ? null : typeof rawTopic === "string" ? rawTopic.trim() || null : undefined;
  const inboundFilter = applyBindingScriptAttachment(
    deps,
    name,
    scopeKey,
    "inbound",
    parseNullableFilterName((body as { inboundFilter?: unknown }).inboundFilter, "inboundFilter"),
    parseBindingScriptInput((body as { inboundScript?: unknown }).inboundScript, "inbound", true),
  );
  const outboundFilter = applyBindingScriptAttachment(
    deps,
    name,
    scopeKey,
    "outbound",
    parseNullableFilterName((body as { outboundFilter?: unknown }).outboundFilter, "outboundFilter"),
    parseBindingScriptInput((body as { outboundScript?: unknown }).outboundScript, "outbound", true),
  );
  const retainHistory = optionalBoolean(body, "retainHistory");
  const rawOfflineCatchUp = (body as { offlineCatchUp?: unknown }).offlineCatchUp;
  let offlineCatchUp: WorldOfflineCatchUpMode | null | undefined;
  if (rawOfflineCatchUp === null) {
    offlineCatchUp = null;
  } else if (rawOfflineCatchUp !== undefined) {
    if (!isWorldOfflineCatchUpMode(rawOfflineCatchUp)) {
      throw badRequest('offlineCatchUp 必须为 "skip_to_now"、"digest_batch"、"replay_recent" 或 null。');
    }
    offlineCatchUp = rawOfflineCatchUp;
  }
  const patch = omitUndefined({
    sessionId: optionalString(body, "sessionId", { maxLen: 200 })?.trim() || undefined,
    chatLabel: optionalString(body, "chatLabel", { maxLen: 120 })?.trim() || undefined,
    topicLabel,
    on: modes.on,
    observe: optionalBoolean(body, "observe"),
    back: modes.back,
    emit: modes.emit,
    split: optionalBoolean(body, "split"),
    markdown: optionalBoolean(body, "markdown"),
    retainHistory,
    allowProactiveTool: optionalBoolean(body, "allowProactiveTool"),
    syncDesktopOutput: optionalBoolean(body, "syncDesktopOutput"),
    inboundFilter,
    outboundFilter,
    offlineCatchUp,
    enabled: optionalBoolean(body, "enabled"),
  });
  return { patch, retainHistory };
}

async function handlePatchBinding(c: Context<AppEnv>, deps: WorldRouteDeps) {
  const name = safeDecodeParam(c.req.param("name") ?? "").trim();
  const existing = deps.worldState.findBinding(name);
  if (!existing) {
    throw new HttpError(404, "world_binding_not_found", "未找到对应的空间挂载规则。");
  }
  const { patch, retainHistory } = parsePatchBindingInput(deps, name, existing.scopeKey, await readJson(c));
  const binding = deps.worldState.patchBinding(name, patch);

  if (retainHistory !== undefined && binding) {
    deps.messagingHistory.setPolicy(binding.scopeKey, { retain: retainHistory });
  }
  deps.controller?.sync();

  const compatibility = binding
    ? evaluateCompatibility(deps, {
        platform: binding.platform,
        scopeKey: binding.scopeKey,
        chatKind: binding.chatKind,
        topicLabel: binding.topicLabel,
        on: binding.on,
        observe: binding.observe,
        back: binding.back,
      })
    : undefined;

  return c.json(
    omitUndefined({
      binding: binding && compatibility ? { ...binding, compatibility } : binding,
      compatibility,
    }),
  );
}

function registerBindingEndpoints(app: Hono<AppEnv>, deps: WorldRouteDeps): void {
  app.post("/bindings", (c) => handleCreateBinding(c, deps));
  app.patch("/bindings/:name", (c) => handlePatchBinding(c, deps));

  app.delete("/bindings/:name", (c) => {
    const name = safeDecodeParam(c.req.param("name")).trim();
    const deleted = deps.worldState.deleteBinding(name);
    if (!deleted) {
      throw new HttpError(404, "world_binding_not_found", "未找到对应的空间挂载规则。");
    }
    const purgeHistory = c.req.query("purgeHistory") === "true";
    const remaining = deps.worldState.listBindings().filter((b) => b.scopeKey === deleted.scopeKey);
    if (purgeHistory || (remaining.length === 0 && deleted.retainHistory)) {
      deps.messagingHistory.setPolicy(deleted.scopeKey, {
        retain: false,
        purgeOnDisable: purgeHistory,
      });
    }
    deps.controller?.sync();
    return c.json({ ok: true, name });
  });
}

/** Registers `/filters/*`, `/messages`, `/scopes/*`, `/cursors`, and `/bindings/*` endpoints. */
export function registerBindingFilterRoutes(app: Hono<AppEnv>, deps: WorldRouteDeps): void {
  registerFilterEndpoints(app, deps);
  registerScopeHistoryEndpoints(app, deps);
  registerBindingEndpoints(app, deps);
}
