/**
 * Automation & Hook Filter World Agent Tools:
 * - world_handover_scope (Router-Worker pass-through dispatch & release)
 * - world_filter (dual-direction inbound & outbound hook script management)
 *
 * Strict DAG rule: imports only `./tool-guard.js` and `../shared/vocabulary.js`.
 */
import type { BuiltinTool, HostToolContext, ToolExecutionContext } from "@prismshadow/penguin-core";
import type {
  WorldHookFilterDirection,
  WorldHookFilterOnError,
  WorldHookFilterRule,
  WorldInboundFilterKind,
} from "../shared/vocabulary.js";
import {
  asNonEmptyString,
  asOptBool,
  boolProp,
  denyUntrusted,
  emitJsonResult,
  extractErrorInfo,
  failCaught,
  failFatal,
  numProp,
  objProp,
  parseBackMode,
  parseOnMode,
  resolveRequestedBy,
  resolveTriggerOrigin,
  stripUndefined,
  strProp,
  type WorldAgentHandoverScopeResult,
  type WorldAgentToolsDeps,
} from "./tool-guard.js";

const INVALID_DIRECTION_MSG = '参数 direction 必须为 "inbound" 或 "outbound"。';

function matchesFilterCriteria(
  rule: WorldHookFilterRule,
  direction?: WorldHookFilterDirection,
  bindingName?: string,
  scopeKey?: string,
): boolean {
  if (direction && (rule.direction ?? "inbound") !== direction) return false;
  if (bindingName && rule.bindingName !== bindingName) return false;
  if (scopeKey && rule.scopeKey !== scopeKey) return false;
  return true;
}

function validateFilterOnError(
  direction: WorldHookFilterDirection,
  rawOnError: string,
): { ok: true; value: WorldHookFilterOnError } | { ok: false; reason: string } {
  if (rawOnError !== "drop" && rawOnError !== "dispatch" && rawOnError !== "send") {
    return { ok: false, reason: '参数 on_error 必须为 "drop"、"dispatch" 或 "send"。' };
  }
  if (direction === "outbound" && rawOnError === "dispatch") {
    return { ok: false, reason: '出站过滤（direction: "outbound"）的 on_error 仅支持 "drop"（默认）或 "send"。' };
  }
  if (direction === "inbound" && rawOnError === "send") {
    return { ok: false, reason: '入站过滤（direction: "inbound"）的 on_error 仅支持 "drop"（默认）或 "dispatch"。' };
  }
  return { ok: true, value: rawOnError };
}

function resolveHandoverSummary(res: WorldAgentHandoverScopeResult, scopeKey: string): string | undefined {
  if (res.summary) return res.summary;
  if (res.code === "worker_concurrency_limit") {
    return (
      res.reason ??
      `已达到全局并发 Worker 上限（${res.activeWorkerCount ?? "?"} / ${res.maxConcurrentWorkers ?? "?"}），请等待现有 Worker 完成或释放后再派工。`
    );
  }
  if (res.reusedExisting || res.code === "worker_already_running") {
    return `目标空间已有运行中的 Worker（${res.workerRun?.sessionId ?? res.binding?.sessionId ?? scopeKey}），已自动复用避免重复派工。`;
  }
  return undefined;
}

function* executeFallbackHandover(
  deps: WorldAgentToolsDeps,
  action: "handover" | "release",
  scopeKey: string,
  args: Record<string, unknown>,
  effectiveSessionId: string | undefined,
  requestedBy: string,
  execCtx: ToolExecutionContext,
) {
  const { controller } = deps;
  if (action === "release") {
    const res = controller.manageScopeBinding({ operation: "remove", scopeKey, requestedBy });
    return yield* emitJsonResult(
      execCtx,
      stripUndefined({
        ok: res.ok,
        action: "release",
        scopeKey,
        removedBindingName: res.binding?.name,
        summary: res.summary || undefined,
        code: res.code || undefined,
        reason: res.reason || undefined,
      }),
    );
  }

  if (!effectiveSessionId) {
    return yield* emitJsonResult(execCtx, {
      ok: false,
      action: "handover",
      scopeKey,
      code: "missing_session_id",
      reason: "handover 需要提供目标 Worker 的 sessionId。",
    });
  }

  const res = controller.manageScopeBinding(
    stripUndefined({
      operation: "upsert" as const,
      scopeKey,
      sessionId: effectiveSessionId,
      chatLabel: asNonEmptyString(args["title"]),
      on: parseOnMode(args["on"]) ?? ("all" as const),
      back: parseBackMode(args["back"]) ?? ("reply" as const),
      retainHistory: asOptBool(args["retainHistory"]),
      requestedBy,
    }),
  );
  return yield* emitJsonResult(
    execCtx,
    stripUndefined({
      ok: res.ok,
      action: "handover",
      scopeKey,
      isPassThrough: res.ok,
      binding: res.binding || undefined,
      summary: res.summary || undefined,
      code: res.code || undefined,
      reason: res.reason || undefined,
    }),
  );
}

async function* executeHandoverScope(
  deps: WorldAgentToolsDeps,
  ctx: HostToolContext,
  args: Record<string, unknown>,
  execCtx: ToolExecutionContext,
) {
  const { controller } = deps;
  const trigger = resolveTriggerOrigin(controller, ctx.sessionId);
  if (trigger.tier === "untrusted_member") {
    return yield* denyUntrusted(
      execCtx,
      trigger.tier,
      "权限不足：当前消息来自未授权的普通群成员或公开评论者，无权执行空间直通接管（handover）或摘绑释放（release）。请由获授权的可信主人或在电脑端操作。",
    );
  }

  const action = asNonEmptyString(args["action"]);
  if (action !== "handover" && action !== "release" && action !== "background") {
    return yield* failFatal(execCtx, "invalid_action", '参数 action 必须为 "handover"、"release" 或 "background"。');
  }

  const scopeKey =
    asNonEmptyString(args["scopeKey"]) ??
    (action === "background" ? trigger.scopeKey : undefined);
  if (!scopeKey) return yield* failFatal(execCtx, "missing_scope_key", "缺少必填参数 scopeKey。", { action });

  const prompt = asNonEmptyString(args["prompt"]);
  if (action === "background" && !prompt) {
    return yield* failFatal(execCtx, "missing_prompt", "操作 background 缺少必填参数 prompt（要交由后台独立执行的任务说明）。", { action, scopeKey });
  }
  const repoPath = asNonEmptyString(args["repoPath"]);
  const branch = asNonEmptyString(args["branch"]);
  const effectiveSessionId =
    asNonEmptyString(args["sessionId"]) ??
    (action === "handover" && !Boolean(prompt || repoPath || branch) ? ctx.sessionId : undefined);
  const replyToMessageId =
    asNonEmptyString(args["replyToMessageId"]) ??
    (action === "background" && trigger.eventId && trigger.scopeKey === scopeKey ? trigger.eventId : undefined);
  const requestedBy = resolveRequestedBy(ctx);

  try {
    if (!controller.handoverScope) {
      if (action === "background") {
        return yield* failFatal(execCtx, "background_unavailable", "当前运行时未启用后台 Worker 调度能力。", { action, scopeKey });
      }
      return yield* executeFallbackHandover(
        deps,
        action,
        scopeKey,
        args,
        effectiveSessionId,
        requestedBy,
        execCtx,
      );
    }
    const res = await controller.handoverScope(
      stripUndefined({
        action,
        release: action === "release",
        scopeKey,
        sessionId: effectiveSessionId,
        parentSessionId: ctx.sessionId,
        title: asNonEmptyString(args["title"]),
        prompt,
        repoPath,
        branch,
        notifyScopeKey: asNonEmptyString(args["notifyScopeKey"]),
        replyToMessageId,
        cleanupWorktree: asOptBool(args["cleanupWorktree"]),
        forceNew: asOptBool(args["forceNew"]),
        on: parseOnMode(args["on"]),
        back: parseBackMode(args["back"]),
        retainHistory: asOptBool(args["retainHistory"]),
        requestedBy,
      }),
    );
    const summary = resolveHandoverSummary(res, scopeKey);
    const bgInstruction =
      action === "background" && res.ok
        ? `后台独立任务已启动（workerSessionId=${res.sessionId ?? "unknown"}），当前群聊前台绑定未受影响——请现在简短自然地告诉群友你已在后台开始处理，并立即结束本轮释放群聊对话锁，切勿在前台重复执行同一重任务。`
        : undefined;
    return yield* emitJsonResult(
      execCtx,
      stripUndefined({
        ...res,
        ok: res.ok,
        action: res.action ?? action,
        scopeKey: res.scopeKey ?? scopeKey,
        reusedExisting: res.reusedExisting,
        code: res.code || undefined,
        activeWorkerCount: res.activeWorkerCount,
        maxConcurrentWorkers: res.maxConcurrentWorkers,
        activeWorkers: res.activeWorkers,
        summary: summary || undefined,
        reason: res.reason || undefined,
        instruction: bgInstruction,
      }),
    );
  } catch (err) {
    const info = extractErrorInfo(err);
    const rec = err && typeof err === "object" ? (err as Record<string, unknown>) : undefined;
    return yield* emitJsonResult(
      execCtx,
      stripUndefined({
        ok: false,
        action,
        scopeKey,
        code: info.code,
        reason: info.reason,
        summary:
          typeof rec?.summary === "string"
            ? rec.summary
            : info.code === "worker_concurrency_limit"
              ? info.reason
              : undefined,
        activeWorkerCount: typeof rec?.activeWorkerCount === "number" ? rec.activeWorkerCount : undefined,
        maxConcurrentWorkers:
          typeof rec?.maxConcurrentWorkers === "number" ? rec.maxConcurrentWorkers : undefined,
        activeWorkers: Array.isArray(rec?.activeWorkers) ? rec.activeWorkers : undefined,
      }),
    );
  }
}

/** Builds the `world_handover_scope` Router-Worker pass-through tool. */
export function buildHandoverScopeTool(
  deps: WorldAgentToolsDeps,
  ctx: HostToolContext,
): BuiltinTool {
  return {
    name: "world_handover_scope",
    definition: {
      name: "world_handover_scope",
      permission: "rw",
      description:
        "在 Router-Worker 并发协作中将某个精确空间直通接管给 Worker Session（handover）、摘除直通（release），或在不改动当前群聊绑定的前提下派生独立后台重任务（background，立刻释放前台聊天锁让群里继续秒回闲聊，后台干完后自动把结果/图片回推原群）。内置全局并发上限护栏（maxConcurrentWorkers）。仅允许本机电脑端或可信主人调用，严禁未授权群友或公开评论者调用。\n" +
        "Hand over an exact scope to a Worker session (`handover`), release it (`release`), or offload a heavy multi-minute task to an isolated background Worker without blocking the foreground chat (`background`, automatically delivers result back to the requesting scope on completion). Allowed ONLY for local_desktop and trusted_controller.",
      parameters: {
        type: "object",
        required: ["action"],
        properties: {
          action: strProp(
            "handover (bind exact scope to Worker), release (remove Pass-Through), or background (offload heavy task without rebinding foreground chat)",
            ["handover", "release", "background"],
          ),
          scopeKey: strProp(
            "Target scopeKey (required for handover/release; auto-resolves to current chat scope for background) / 目标空间 scopeKey",
          ),
          sessionId: strProp(
            "Target Worker sessionId for handover (optional; when prompt/repoPath/branch is given without sessionId, spawns a new Worker session; otherwise defaults to current session)",
          ),
          title: strProp("Optional Worker session/binding title for handover / 可选接管标题或备注"),
          prompt: strProp("Optional initial task prompt to dispatch to the Worker session / 可选派发给 Worker 的任务提示词"),
          repoPath: strProp("Optional local git repository path for isolated worktree creation / 可选本地 Git 仓库路径（用于派生隔离 worktree）"),
          branch: strProp("Optional git branch name for the Worker worktree / 可选 Worker 工作分支名"),
          notifyScopeKey: strProp(
            "Optional scopeKey (e.g. owner private chat) to notify on Worker completion or failure / 可选完成后回报通知空间",
          ),
          cleanupWorktree: boolProp("Optional flag on release to clean up the Worker's git worktree / release 时是否清理 Worker 的隔离 worktree"),
          forceNew: boolProp(
            "Optional flag on handover to force spawning a brand-new Worker even if this scopeKey already has a running Worker (default false — reuses existing Worker with code 'worker_already_running') / 可选：强制新开 Worker（默认 false，已有运行中 Worker 时自动复用）",
          ),
          on: strProp("Optional inbound wakeup mode for the Pass-Through binding / 可选触发方式", [
            "off",
            "mention",
            "all",
          ]),
          back: strProp("Optional outbound reply mode for the Pass-Through binding / 可选发回方式", [
            "off",
            "reply",
            "send",
          ]),
          retainHistory: boolProp("Optional opt-in local history retention flag / 可选是否开启本机历史留存"),
        },
        additionalProperties: false,
      },
    },
    execute(args, execCtx) {
      return executeHandoverScope(deps, ctx, args, execCtx);
    },
  };
}

async function* handleFilterList(
  deps: WorldAgentToolsDeps,
  args: Record<string, unknown>,
  execCtx: ToolExecutionContext,
) {
  const { worldState, controller } = deps;
  const rawDir = asNonEmptyString(args["direction"]);
  if (rawDir !== undefined && rawDir !== "inbound" && rawDir !== "outbound") {
    return yield* failFatal(execCtx, "invalid_filter_direction", INVALID_DIRECTION_MSG, { action: "list" });
  }
  const direction = rawDir as WorldHookFilterDirection | undefined;
  const bindingName = asNonEmptyString(args["binding_name"]) ?? asNonEmptyString(args["bindingName"]);
  const scopeKeyFilter = asNonEmptyString(args["scopeKey"]) ?? asNonEmptyString(args["scope_key"]);
  const listFilter = stripUndefined({ direction, bindingName, scopeKey: scopeKeyFilter });

  let filters: WorldHookFilterRule[];
  if (controller.listPersistedFilters) {
    filters = await controller.listPersistedFilters(listFilter);
  } else if (controller.listPersistedInboundFilters) {
    filters = (await controller.listPersistedInboundFilters()).filter((r) =>
      matchesFilterCriteria(r, direction, bindingName, scopeKeyFilter),
    );
  } else if (typeof worldState.listHookFilters === "function") {
    filters = worldState.listHookFilters(listFilter);
  } else {
    filters = worldState
      .listInboundFilters()
      .filter((r) => matchesFilterCriteria(r, direction, bindingName, scopeKeyFilter));
  }
  return yield* emitJsonResult(execCtx, {
    ok: true,
    action: "list",
    ...listFilter,
    count: filters.length,
    filters,
  });
}

async function* handleFilterSet(
  deps: WorldAgentToolsDeps,
  name: string,
  args: Record<string, unknown>,
  execCtx: ToolExecutionContext,
) {
  const { worldState, controller } = deps;
  const rawDir = asNonEmptyString(args["direction"]);
  if (rawDir !== undefined && rawDir !== "inbound" && rawDir !== "outbound") {
    return yield* failFatal(execCtx, "invalid_filter_direction", INVALID_DIRECTION_MSG, { action: "set" });
  }
  const direction: WorldHookFilterDirection = rawDir === "outbound" ? "outbound" : "inbound";

  const rawKind = asNonEmptyString(args["kind"]);
  if (rawKind !== "debounce" && rawKind !== "command") {
    return yield* failFatal(execCtx, "invalid_filter_kind", '参数 kind 必须为 "debounce" 或 "command"。', {
      action: "set",
    });
  }
  const kind: WorldInboundFilterKind = rawKind;
  if (direction === "outbound" && kind === "debounce") {
    return yield* failFatal(
      execCtx,
      "outbound_debounce_unsupported",
      '出站过滤（direction: "outbound"）不支持 debounce 防抖模式，出站仅支持 command 外部脚本过滤。',
      { action: "set" },
    );
  }

  const rawOnError = asNonEmptyString(args["on_error"]) ?? asNonEmptyString(args["onError"]);
  let onError: WorldHookFilterOnError | undefined;
  if (rawOnError !== undefined) {
    const check = validateFilterOnError(direction, rawOnError);
    if (!check.ok) {
      return yield* failFatal(execCtx, "invalid_filter_on_error", check.reason, { action: "set" });
    }
    onError = check.value;
  }

  const rawConfig = args["config"];
  if (rawConfig !== undefined && (rawConfig === null || typeof rawConfig !== "object" || Array.isArray(rawConfig))) {
    return yield* failFatal(execCtx, "invalid_filter_config", "参数 config 必须为 JSON 对象。", {
      action: "set",
    });
  }

  const upsertPayload = stripUndefined({
    name,
    scopeKey: asNonEmptyString(args["scopeKey"]) ?? asNonEmptyString(args["scope_key"]) ?? "*",
    direction,
    bindingName: asNonEmptyString(args["binding_name"]) ?? asNonEmptyString(args["bindingName"]),
    kind,
    config: (rawConfig as Record<string, unknown> | undefined) ?? {},
    onError,
    enabled: asOptBool(args["enabled"]) ?? true,
  });
  const upserter = controller.upsertPersistedFilter ?? controller.upsertPersistedInboundFilter;
  const filter = upserter
    ? await upserter.call(controller, upsertPayload)
    : worldState.upsertInboundFilter(upsertPayload);
  return yield* emitJsonResult(execCtx, { ok: true, action: "set", filter });
}

async function* handleFilterTest(
  deps: WorldAgentToolsDeps,
  name: string,
  args: Record<string, unknown>,
  execCtx: ToolExecutionContext,
) {
  const { controller } = deps;
  if (!controller.testFilterRule) {
    return yield* emitJsonResult(execCtx, {
      ok: false,
      action: "test",
      name,
      code: "unsupported_action",
      reason: "当前运行时未启用过滤器试运行（test）能力。",
    });
  }
  const rawSample = args["sample"];
  if (rawSample !== undefined && (rawSample === null || typeof rawSample !== "object" || Array.isArray(rawSample))) {
    return yield* failFatal(execCtx, "invalid_filter_sample", "参数 sample 必须为 JSON 对象。", {
      action: "test",
      name,
    });
  }
  const result = await controller.testFilterRule(
    name,
    stripUndefined({
      eventId: asNonEmptyString(args["eventId"]),
      scopeKey: asNonEmptyString(args["scopeKey"]) ?? asNonEmptyString(args["scope_key"]),
      sample: rawSample as Record<string, unknown> | undefined,
    }),
  );
  return yield* emitJsonResult(execCtx, { ok: result.ok, action: "test", name, result });
}

async function* handleFilterRevisions(
  deps: WorldAgentToolsDeps,
  name: string,
  args: Record<string, unknown>,
  execCtx: ToolExecutionContext,
) {
  const { worldState, controller } = deps;
  const rawLimit = args["limit"];
  let limit: number | undefined;
  if (rawLimit !== undefined) {
    if (typeof rawLimit !== "number" || !Number.isInteger(rawLimit) || rawLimit < 1) {
      return yield* failFatal(execCtx, "invalid_limit", "参数 limit 必须为正整数。", {
        action: "revisions",
        name,
      });
    }
    limit = Math.min(200, rawLimit);
  }
  const revisions = controller.listFilterRevisions
    ? await controller.listFilterRevisions(name, limit)
    : worldState.listFilterRevisions(name, limit);
  return yield* emitJsonResult(execCtx, {
    ok: true,
    action: "revisions",
    name,
    count: revisions.length,
    revisions,
  });
}

async function* handleFilterRollback(
  deps: WorldAgentToolsDeps,
  name: string,
  args: Record<string, unknown>,
  execCtx: ToolExecutionContext,
) {
  const { controller } = deps;
  const rawRevision = args["revision"];
  if (typeof rawRevision !== "number" || !Number.isInteger(rawRevision) || rawRevision < 1) {
    return yield* failFatal(execCtx, "invalid_revision", "操作 rollback 需要提供正整数参数 revision。", {
      action: "rollback",
      name,
    });
  }
  if (!controller.rollbackFilterRevision) {
    return yield* emitJsonResult(execCtx, {
      ok: false,
      action: "rollback",
      name,
      code: "unsupported_action",
      reason: "当前运行时未启用过滤器版本回滚（rollback）能力。",
    });
  }
  const result = await controller.rollbackFilterRevision(name, rawRevision);
  return yield* emitJsonResult(execCtx, { ok: result.ok, action: "rollback", name, result });
}

async function* handleFilterSync(
  deps: WorldAgentToolsDeps,
  args: Record<string, unknown>,
  execCtx: ToolExecutionContext,
) {
  const { controller } = deps;
  const dirPath = asNonEmptyString(args["dirPath"]);
  if (!dirPath) {
    return yield* failFatal(execCtx, "missing_dir_path", "操作 sync 缺少必填参数 dirPath。", {
      action: "sync",
    });
  }
  const rawDir = asNonEmptyString(args["direction"]);
  if (rawDir !== undefined && rawDir !== "inbound" && rawDir !== "outbound") {
    return yield* failFatal(execCtx, "invalid_filter_direction", INVALID_DIRECTION_MSG, {
      action: "sync",
    });
  }
  if (!controller.syncFilterRulesFromDir) {
    return yield* emitJsonResult(execCtx, {
      ok: false,
      action: "sync",
      code: "unsupported_action",
      reason: "当前运行时未启用本地目录同步（sync）能力。",
    });
  }
  const result = await controller.syncFilterRulesFromDir(
    dirPath,
    stripUndefined({
      scopeKey: asNonEmptyString(args["scopeKey"]) ?? asNonEmptyString(args["scope_key"]),
      direction: rawDir as WorldHookFilterDirection | undefined,
      enabled: asOptBool(args["enabled"]),
    }),
  );
  return yield* emitJsonResult(execCtx, { ok: result.ok, action: "sync", result });
}

const VALID_FILTER_ACTIONS = new Set([
  "list",
  "set",
  "rm",
  "test",
  "revisions",
  "rollback",
  "sync",
]);

/** Builds the `world_filter` dual-direction hook filter management tool. */
export function buildFilterTool(deps: WorldAgentToolsDeps, ctx: HostToolContext): BuiltinTool {
  const { worldState, controller } = deps;
  return {
    name: "world_filter",
    definition: {
      name: "world_filter",
      permission: "rw",
      description:
        "查看（list）、配置（set）、移除（rm）、无副作用试运行（test）、查看本地版本快照（revisions）、回滚历史版本（rollback）或从本地目录原子校验同步（sync）持久化运行时双端过滤脚本（支持 direction: 'inbound' / 'outbound'，支持 binding_name 与 fail-closed on_error；出站方向仅支持 command 脚本）。list 对所有角色只读可用；其余写/执行/版本操作严格限制为本机电脑端（local_desktop）或可信主人（trusted_controller），严禁未授权普通群友调用。\n" +
        "List, create/update, remove, dry-run test, inspect local revisions, rollback to a prior revision, or atomically sync *.mjs scripts from a local directory for persisted inbound/outbound hook filters. `list` is read-only for all tiers; mutating/execution actions are STRICTLY restricted to local_desktop and trusted_controller.",
      parameters: {
        type: "object",
        required: ["action"],
        properties: {
          action: strProp("Filter operation: list, set, rm, test, revisions, rollback, or sync / 操作类型", [
            "list",
            "set",
            "rm",
            "test",
            "revisions",
            "rollback",
            "sync",
          ]),
          name: strProp("Unique filter name (required for set, rm, test, revisions, rollback) / 过滤器唯一名称"),
          direction: strProp(
            'Hook direction: "inbound" (default) or "outbound" (also optional filter for list/sync) / 过滤方向：入站（默认）或出站',
            ["inbound", "outbound"],
          ),
          binding_name: strProp(
            "Optional Binding name to attach this filter directly to (or filter by in list) / 可选直挂的 Binding 名称（list 时也可用于筛选）",
          ),
          bindingName: strProp("Alias of binding_name / binding_name 别名"),
          scopeKey: strProp(
            'Target scopeKey or "*" wildcard (default "*" for set; optional for list/test/sync) / 生效空间（支持 "*" 或平台前缀）',
          ),
          scope_key: strProp("Alias of scopeKey / scopeKey 别名"),
          kind: strProp(
            'Filter kind (required for set): "debounce" (inbound only) or "command" / 过滤器类型（set 必填；出站仅支持 command）',
            ["debounce", "command"],
          ),
          config: objProp(
            "Kind-specific filter config (debounce: { windowMs, maxWaitMs }; command: { command, args, timeoutMs }) / 过滤器配置对象",
          ),
          on_error: strProp(
            'Error/timeout fallback policy: "drop" (default fail-closed for both directions), "dispatch" (inbound only), or "send" (outbound only) / 脚本异常或超时兜底策略（默认 drop）',
            ["drop", "dispatch", "send"],
          ),
          onError: strProp("Alias of on_error / on_error 别名", ["drop", "dispatch", "send"]),
          enabled: boolProp("Whether the filter is enabled (default true for set; optional for sync) / 是否启用"),
          eventId: strProp("Optional retained history event ID to replay during test dry-run / 可选：test 回放的历史事件 ID"),
          sample: objProp("Optional custom JSON sample payload for test dry-run / 可选：test 自定义试运行样本对象"),
          revision: numProp("Target revision number (positive integer) to restore for rollback / rollback 目标版本号"),
          limit: numProp("Optional max revision count to return for revisions (default 30) / revisions 返回条数上限"),
          dirPath: strProp("Local directory path containing *.mjs scripts for sync / sync 扫描的本地脚本目录路径"),
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const action = asNonEmptyString(args["action"]);
      if (!action || !VALID_FILTER_ACTIONS.has(action)) {
        return yield* failFatal(
          execCtx,
          "invalid_action",
          '参数 action 必须为 "list"、"set"、"rm"、"test"、"revisions"、"rollback" 或 "sync" 之一。',
        );
      }
      if (action !== "list") {
        const trigger = resolveTriggerOrigin(controller, ctx.sessionId);
        if (trigger.tier === "untrusted_member") {
          return yield* denyUntrusted(
            execCtx,
            trigger.tier,
            `权限不足：当前消息来自未授权的普通群成员，严禁执行入站/出站过滤脚本操作（world_filter ${action}），防止挂载或探查本机命令钩子。请由获授权的可信主人或在电脑端操作。`,
            { action },
          );
        }
      }

      try {
        if (action === "list") return yield* handleFilterList(deps, args, execCtx);
        if (action === "sync") return yield* handleFilterSync(deps, args, execCtx);
        const name = asNonEmptyString(args["name"]);
        if (!name) {
          return yield* failFatal(execCtx, "missing_filter_name", `操作 ${action} 缺少必填参数 name。`, {
            action,
          });
        }
        if (action === "rm") {
          const remover = controller.deletePersistedFilter ?? controller.deletePersistedInboundFilter;
          const removed = remover ? await remover.call(controller, name) : worldState.deleteInboundFilter(name);
          return yield* emitJsonResult(execCtx, { ok: true, action: "rm", name, removed });
        }
        if (action === "test") return yield* handleFilterTest(deps, name, args, execCtx);
        if (action === "revisions") return yield* handleFilterRevisions(deps, name, args, execCtx);
        if (action === "rollback") return yield* handleFilterRollback(deps, name, args, execCtx);
        return yield* handleFilterSet(deps, name, args, execCtx);
      } catch (err) {
        return yield* failCaught(execCtx, err, { action });
      }
    },
  };
}
