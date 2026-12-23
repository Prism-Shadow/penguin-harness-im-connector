/**
 * World Symmetric Inbound & Outbound Hook Filter Registry & Evaluation Pipelines.
 *
 * Responsibilities:
 * - Scope pattern matching (`matchesFilterScope`) and persisted filter input validation
 * - Compiling persisted inbound/outbound rules with strict fail-closed `onError` defaults
 * - Ordered pipeline evaluation: programmatic filters -> wildcard/scope rules -> binding-attached rules
 * - Re-exports low-level executor & debounce primitives from `./hook-filter-exec.js`
 */
import type { UpsertWorldInboundFilterInput, WorldState } from "../storage/index.js";
import {
  normalizeWorldHookFilterDirection,
  normalizeWorldHookFilterOnError,
  type WorldBindingRecord,
  type WorldHookFilterDirection,
  type WorldHookFilterOnError,
  type WorldHookFilterRule,
  type WorldInboundFilterContext,
  type WorldInboundFilterDecision,
  type WorldInboundFilterFn,
  type WorldOutboundFilterContext,
  type WorldOutboundFilterDecision,
  type WorldSenderTrustTier,
} from "../shared/vocabulary.js";
import {
  captureScriptSnapshotForRule,
  type FilterCircuitBreakerTracker,
  type FilterCircuitBreakerTripEvent,
} from "./filter-revisions.js";
import {
  asNonEmpty,
  createDebounceInboundFilter,
  executeExternalHookScript,
  isPlainObject,
  parseInboundDecisionObject,
  parseOutboundDecisionObject,
  PERSISTED_FILTER_PREFIX,
  type HookFilterActivityReporter,
  type WorldOutboundFilterFn,
} from "./hook-filter-exec.js";

export * from "./hook-filter-exec.js";

export interface CompileFilterRuntimeOptions {
  worldState?: WorldState;
  circuitBreaker?: FilterCircuitBreakerTracker;
  onCircuitBreakerTripped?: (event: FilterCircuitBreakerTripEvent) => void | Promise<void>;
}

/**
 * Matches a persisted HookFilter rule's `scopeKey` pattern against an event `scopeKey`.
 * Supports `"*"`, exact equality, or prefix wildcards ending with `"*"` (e.g. `"telegram/*"`).
 */
export function matchesFilterScope(ruleScopeKey: string, eventScopeKey: string): boolean {
  const rule = ruleScopeKey.trim();
  const event = eventScopeKey.trim();
  if (!rule || rule === "*") return true;
  if (rule === event) return true;
  if (rule.endsWith("*")) {
    const prefix = rule.slice(0, -1);
    return event.startsWith(prefix);
  }
  return false;
}

export interface CompiledPersistedInboundRule {
  rule: WorldHookFilterRule;
  fn: (
    ctx: WorldInboundFilterContext,
    meta?: { bindingName?: string; senderTrustTier?: WorldSenderTrustTier },
  ) => Promise<WorldInboundFilterDecision> | WorldInboundFilterDecision;
}

export interface CompiledPersistedOutboundRule {
  rule: WorldHookFilterRule;
  fn: WorldOutboundFilterFn;
}

export function validatePersistedFilterInput(
  input: UpsertWorldInboundFilterInput,
): {
  name: string;
  scopeKey: string;
  direction: WorldHookFilterDirection;
  bindingName?: string;
  kind: "debounce" | "command";
  config: Record<string, unknown>;
  onError?: WorldHookFilterOnError;
  enabled: boolean;
} {
  const name = input.name.trim();
  if (!name) {
    throw Object.assign(new Error("过滤器名称不能为空。"), {
      statusCode: 400,
      code: "invalid_filter_name",
    });
  }
  const direction = normalizeWorldHookFilterDirection(input.direction);
  if (input.kind !== "debounce" && input.kind !== "command") {
    throw Object.assign(new Error('过滤器类型必须为 "debounce" 或 "command"。'), {
      statusCode: 400,
      code: "invalid_filter_kind",
    });
  }
  if (direction === "outbound" && input.kind === "debounce") {
    throw Object.assign(new Error('出站过滤器仅支持 "command" 脚本类型。'), {
      statusCode: 400,
      code: "invalid_filter_kind",
    });
  }
  const config = isPlainObject(input.config) ? input.config : {};
  if (input.kind === "command") {
    const command = asNonEmpty(config.command);
    if (!command) {
      throw Object.assign(new Error('command 类型过滤器必须在 config 中提供非空 "command"。'), {
        statusCode: 400,
        code: "invalid_filter_config",
      });
    }
  }
  const bindingName = input.bindingName?.trim() || undefined;
  const onError =
    input.onError !== undefined
      ? normalizeWorldHookFilterOnError(input.onError, direction)
      : undefined;
  return {
    name,
    scopeKey: input.scopeKey.trim() || "*",
    direction,
    ...(bindingName ? { bindingName } : {}),
    kind: input.kind,
    config,
    ...(onError ? { onError } : {}),
    enabled: input.enabled ?? true,
  };
}

export function compilePersistedInboundRule(
  rule: WorldHookFilterRule,
  reportActivity?: HookFilterActivityReporter,
  runtimeOpts?: CompileFilterRuntimeOptions,
): CompiledPersistedInboundRule {
  if (rule.kind === "debounce") {
    const rawWindow = Number(rule.config.windowMs);
    const windowMs = Number.isFinite(rawWindow) && rawWindow > 0 ? Math.floor(rawWindow) : 4_000;
    const rawMaxWait = Number(rule.config.maxWaitMs);
    const maxWaitMs =
      Number.isFinite(rawMaxWait) && rawMaxWait > 0 ? Math.floor(rawMaxWait) : undefined;
    const debounceFn = createDebounceInboundFilter({
      windowMs,
      ...(maxWaitMs !== undefined ? { maxWaitMs } : {}),
    });
    return {
      rule,
      fn: (ctx) => debounceFn(ctx),
    };
  }

  const onError = normalizeWorldHookFilterOnError(rule.onError, "inbound");
  const fallbackAction: "drop" | "dispatch" = onError === "dispatch" ? "dispatch" : "drop";

  return {
    rule,
    fn: async (ctx, meta) => {
      const command = asNonEmpty(rule.config.command);
      if (!command) {
        return { action: fallbackAction, reason: `inbound_filter_missing_command:${rule.name}` };
      }
      if (runtimeOpts?.worldState) {
        captureScriptSnapshotForRule(runtimeOpts.worldState, rule, "auto_pre_exec");
      }
      const rawArgs = Array.isArray(rule.config.args) ? rule.config.args : [];
      const args = rawArgs.map((item) => String(item));
      const rawTimeout = Number(rule.config.timeoutMs);
      const cwd = asNonEmpty(rule.config.cwd);

      const stdinPayload = {
        ...ctx,
        direction: "inbound" as const,
        ...(meta?.bindingName ? { bindingName: meta.bindingName } : {}),
        ...(ctx.senderName ? { senderLabel: ctx.senderName } : {}),
        ...(meta?.senderTrustTier ? { senderTrustTier: meta.senderTrustTier } : {}),
        bufferedCount: ctx.deferredMessages?.length ?? 0,
        timestamp: ctx.timestampMs,
      };

      const res = await executeExternalHookScript({
        command,
        args,
        ...(cwd ? { cwd } : {}),
        ...(Number.isFinite(rawTimeout) && rawTimeout > 0 ? { timeoutMs: rawTimeout } : {}),
        payload: stdinPayload,
      });

      if (!res.ok) {
        reportActivity?.({
          kind: "skipped",
          status: "warning",
          platform: ctx.platform,
          scopeKey: ctx.scopeKey,
          chatLabel: ctx.chatLabel,
          summary:
            fallbackAction === "dispatch"
              ? `入站命令过滤器「${rule.name}」执行异常，按 onError=dispatch 安全放行`
              : `入站命令过滤器「${rule.name}」执行异常，按默认 fail-closed 策略丢弃`,
          detail: res.detail.slice(0, 300),
        });
        if (runtimeOpts?.worldState && runtimeOpts.circuitBreaker) {
          runtimeOpts.circuitBreaker.recordFailure({
            worldState: runtimeOpts.worldState,
            rule,
            errorCode: res.errorCode,
            detail: res.detail,
            reportActivity,
            onTripped: runtimeOpts.onCircuitBreakerTripped,
          });
        }
        return {
          action: fallbackAction,
          reason:
            fallbackAction === "dispatch"
              ? `inbound_filter_error_fallback:${rule.name}`
              : `inbound_filter_error:${rule.name}:${res.errorCode}`,
        };
      }

      const decision = parseInboundDecisionObject(res.parsed);
      if (!decision) {
        reportActivity?.({
          kind: "skipped",
          status: "warning",
          platform: ctx.platform,
          scopeKey: ctx.scopeKey,
          chatLabel: ctx.chatLabel,
          summary:
            fallbackAction === "dispatch"
              ? `入站命令过滤器「${rule.name}」返回无效决策，按 onError=dispatch 放行`
              : `入站命令过滤器「${rule.name}」返回无效决策，按默认 fail-closed 策略丢弃`,
          detail: "invalid_inbound_decision_action",
        });
        if (runtimeOpts?.worldState && runtimeOpts.circuitBreaker) {
          runtimeOpts.circuitBreaker.recordFailure({
            worldState: runtimeOpts.worldState,
            rule,
            errorCode: "invalid_json",
            detail: "invalid_inbound_decision_action",
            reportActivity,
            onTripped: runtimeOpts.onCircuitBreakerTripped,
          });
        }
        return {
          action: fallbackAction,
          reason:
            fallbackAction === "dispatch"
              ? `inbound_filter_invalid_fallback:${rule.name}`
              : `inbound_filter_invalid_decision:${rule.name}`,
        };
      }
      runtimeOpts?.circuitBreaker?.recordSuccess(rule.name);
      return decision;
    },
  };
}

export function compilePersistedOutboundRule(
  rule: WorldHookFilterRule,
  reportActivity?: HookFilterActivityReporter,
  runtimeOpts?: CompileFilterRuntimeOptions,
): CompiledPersistedOutboundRule {
  // STRICT fail-closed: only sends on error if `onError === "send"` was explicitly opted in.
  const onError = normalizeWorldHookFilterOnError(rule.onError, "outbound");
  const fallbackAction: "drop" | "send" = onError === "send" ? "send" : "drop";

  return {
    rule,
    fn: async (ctx) => {
      const command = asNonEmpty(rule.config.command);
      if (!command) {
        return { action: fallbackAction, reason: `outbound_filter_missing_command:${rule.name}` };
      }
      if (runtimeOpts?.worldState) {
        captureScriptSnapshotForRule(runtimeOpts.worldState, rule, "auto_pre_exec");
      }
      const rawArgs = Array.isArray(rule.config.args) ? rule.config.args : [];
      const args = rawArgs.map((item) => String(item));
      const rawTimeout = Number(rule.config.timeoutMs);
      const cwd = asNonEmpty(rule.config.cwd);

      const res = await executeExternalHookScript({
        command,
        args,
        ...(cwd ? { cwd } : {}),
        ...(Number.isFinite(rawTimeout) && rawTimeout > 0 ? { timeoutMs: rawTimeout } : {}),
        payload: ctx,
      });

      if (!res.ok) {
        reportActivity?.({
          kind: "delivery",
          status: "warning",
          platform: ctx.platform,
          scopeKey: ctx.scopeKey,
          sessionId: ctx.sessionId,
          summary:
            fallbackAction === "send"
              ? `出站命令过滤器「${rule.name}」执行异常，按显式 onError=send 放行`
              : `出站命令过滤器「${rule.name}」执行异常，已按 fail-closed 严格拦截外发`,
          detail: res.detail.slice(0, 300),
        });
        if (runtimeOpts?.worldState && runtimeOpts.circuitBreaker) {
          runtimeOpts.circuitBreaker.recordFailure({
            worldState: runtimeOpts.worldState,
            rule,
            errorCode: res.errorCode,
            detail: res.detail,
            reportActivity,
            onTripped: runtimeOpts.onCircuitBreakerTripped,
          });
        }
        return {
          action: fallbackAction,
          reason:
            fallbackAction === "send"
              ? `outbound_filter_error_fallback:${rule.name}`
              : `outbound_filter_error:${rule.name}:${res.errorCode}`,
        };
      }

      const decision = parseOutboundDecisionObject(res.parsed);
      if (!decision) {
        reportActivity?.({
          kind: "delivery",
          status: "warning",
          platform: ctx.platform,
          scopeKey: ctx.scopeKey,
          sessionId: ctx.sessionId,
          summary:
            fallbackAction === "send"
              ? `出站命令过滤器「${rule.name}」返回无效决策，按显式 onError=send 放行`
              : `出站命令过滤器「${rule.name}」返回无效决策，已按 fail-closed 严格拦截外发`,
          detail: "invalid_outbound_decision_action",
        });
        if (runtimeOpts?.worldState && runtimeOpts.circuitBreaker) {
          runtimeOpts.circuitBreaker.recordFailure({
            worldState: runtimeOpts.worldState,
            rule,
            errorCode: "invalid_json",
            detail: "invalid_outbound_decision_action",
            reportActivity,
            onTripped: runtimeOpts.onCircuitBreakerTripped,
          });
        }
        return {
          action: fallbackAction,
          reason:
            fallbackAction === "send"
              ? `outbound_filter_invalid_fallback:${rule.name}`
              : `outbound_filter_invalid_decision:${rule.name}`,
        };
      }
      runtimeOpts?.circuitBreaker?.recordSuccess(rule.name);
      return decision;
    },
  };
}

/**
 * Evaluates the full inbound filter chain for an inbound event:
 * 1. Programmatic inbound filters (in registration order);
 * 2. Matching persisted wildcard/scope inbound rules;
 * 3. Matching persisted binding-specific inbound rules.
 *
 * Short-circuits immediately on `drop` or `defer`; chains `textOverride` across rules.
 */
export async function evaluateInboundFilterChain(args: {
  ctx: WorldInboundFilterContext;
  primary: Pick<WorldBindingRecord, "name" | "inboundFilter">;
  senderTrustTier?: WorldSenderTrustTier;
  programmaticFilters: ReadonlyMap<string, WorldInboundFilterFn>;
  persistedRules: readonly CompiledPersistedInboundRule[];
  reportActivity?: HookFilterActivityReporter;
}): Promise<WorldInboundFilterDecision> {
  const { ctx: baseCtx, primary, senderTrustTier, programmaticFilters, persistedRules, reportActivity } = args;
  let effectiveText = baseCtx.text;
  let hasOverride = false;
  let lastReason: string | undefined;

  const wildcardRules: CompiledPersistedInboundRule[] = [];
  const bindingRules: CompiledPersistedInboundRule[] = [];
  const seenNames = new Set<string>();

  for (const compiled of persistedRules) {
    const r = compiled.rule;
    if (!r.enabled || r.direction !== "inbound") continue;
    const isDirectBindingMatch =
      (Boolean(r.bindingName) && r.bindingName === primary.name) ||
      (Boolean(primary.inboundFilter) && r.name === primary.inboundFilter);
    if (isDirectBindingMatch) {
      if (!seenNames.has(r.name)) {
        seenNames.add(r.name);
        bindingRules.push(compiled);
      }
    } else if (!r.bindingName && matchesFilterScope(r.scopeKey, baseCtx.scopeKey)) {
      if (!seenNames.has(r.name)) {
        seenNames.add(r.name);
        wildcardRules.push(compiled);
      }
    }
  }

  const runStep = async (
    stepName: string,
    exec: (currentCtx: WorldInboundFilterContext) => Promise<WorldInboundFilterDecision> | WorldInboundFilterDecision,
  ): Promise<WorldInboundFilterDecision | null> => {
    const currentCtx: WorldInboundFilterContext = {
      ...baseCtx,
      text: effectiveText,
    };
    let decision: WorldInboundFilterDecision;
    try {
      decision = await exec(currentCtx);
    } catch (err) {
      reportActivity?.({
        kind: "skipped",
        status: "warning",
        platform: baseCtx.platform,
        scopeKey: baseCtx.scopeKey,
        chatLabel: baseCtx.chatLabel,
        summary: `入站过滤器「${stepName}」抛出异常，已按 fail-closed 丢弃`,
        detail: (err instanceof Error ? err.message : String(err)).slice(0, 300),
      });
      return { action: "drop", reason: `inbound_filter_exception:${stepName}` };
    }

    if (decision.action === "drop") {
      return {
        action: "drop",
        reason: decision.reason ?? `dropped_by_inbound_filter:${stepName}`,
      };
    }
    if (decision.action === "defer") {
      const delayMs =
        typeof decision.delayMs === "number" && Number.isFinite(decision.delayMs)
          ? Math.max(1, Math.min(60_000, Math.floor(decision.delayMs)))
          : 50;
      return {
        action: "defer",
        delayMs,
        reason: decision.reason ?? `deferred_by_inbound_filter:${stepName}`,
      };
    }
    if (decision.textOverride !== undefined) {
      effectiveText = decision.textOverride;
      hasOverride = true;
    }
    if (decision.reason) {
      lastReason = decision.reason;
    }
    return null;
  };

  for (const [filterName, fn] of programmaticFilters.entries()) {
    const stop = await runStep(filterName, fn);
    if (stop) return stop;
  }

  for (const compiled of wildcardRules) {
    const stop = await runStep(`${PERSISTED_FILTER_PREFIX}${compiled.rule.name}`, (c) =>
      compiled.fn(c, { bindingName: primary.name, ...(senderTrustTier ? { senderTrustTier } : {}) }),
    );
    if (stop) return stop;
  }

  for (const compiled of bindingRules) {
    const stop = await runStep(`${PERSISTED_FILTER_PREFIX}${compiled.rule.name}`, (c) =>
      compiled.fn(c, { bindingName: primary.name, ...(senderTrustTier ? { senderTrustTier } : {}) }),
    );
    if (stop) return stop;
  }

  return {
    action: "dispatch",
    ...(hasOverride ? { textOverride: effectiveText } : {}),
    ...(lastReason ? { reason: lastReason } : {}),
  };
}

/**
 * Evaluates the full outbound filter chain for a passive outbound delivery (`inbound_reply` or `desktop_sync`):
 * 1. Programmatic outbound filters (in registration order);
 * 2. Matching persisted wildcard/scope outbound rules;
 * 3. Matching persisted binding-specific outbound rules.
 *
 * Chains `textOverride` and `markdown` across rules; short-circuits immediately on `drop`;
 * STRICT fail-closed on exceptions/errors/timeouts (defaults to `drop`, never leaks raw text!).
 */
export async function evaluateOutboundFilterChain(args: {
  ctx: WorldOutboundFilterContext;
  primary?: Pick<WorldBindingRecord, "name" | "outboundFilter"> | null;
  programmaticFilters: ReadonlyMap<string, WorldOutboundFilterFn>;
  persistedRules: readonly CompiledPersistedOutboundRule[];
  reportActivity?: HookFilterActivityReporter;
}): Promise<WorldOutboundFilterDecision> {
  const { ctx: baseCtx, primary, programmaticFilters, persistedRules, reportActivity } = args;
  let effectiveText = baseCtx.text;
  let effectiveMarkdown = baseCtx.markdown;
  let hasTextOverride = false;
  let hasMarkdownOverride = false;
  let lastReason: string | undefined;

  const targetBindingName = primary?.name ?? baseCtx.bindingName;
  const attachedFilterName = primary?.outboundFilter;

  const wildcardRules: CompiledPersistedOutboundRule[] = [];
  const bindingRules: CompiledPersistedOutboundRule[] = [];
  const seenNames = new Set<string>();

  for (const compiled of persistedRules) {
    const r = compiled.rule;
    if (!r.enabled || r.direction !== "outbound") continue;
    const isDirectBindingMatch =
      (Boolean(r.bindingName) && Boolean(targetBindingName) && r.bindingName === targetBindingName) ||
      (Boolean(attachedFilterName) && r.name === attachedFilterName);
    if (isDirectBindingMatch) {
      if (!seenNames.has(r.name)) {
        seenNames.add(r.name);
        bindingRules.push(compiled);
      }
    } else if (!r.bindingName && matchesFilterScope(r.scopeKey, baseCtx.scopeKey)) {
      if (!seenNames.has(r.name)) {
        seenNames.add(r.name);
        wildcardRules.push(compiled);
      }
    }
  }

  const runStep = async (
    stepName: string,
    fn: WorldOutboundFilterFn,
  ): Promise<WorldOutboundFilterDecision | null> => {
    const currentCtx: WorldOutboundFilterContext = {
      ...baseCtx,
      text: effectiveText,
      markdown: effectiveMarkdown,
    };
    let decision: WorldOutboundFilterDecision;
    try {
      decision = await fn(currentCtx);
    } catch (err) {
      reportActivity?.({
        kind: "delivery",
        status: "warning",
        platform: baseCtx.platform,
        scopeKey: baseCtx.scopeKey,
        sessionId: baseCtx.sessionId,
        summary: `出站过滤器「${stepName}」抛出异常，已按 fail-closed 严格拦截外发`,
        detail: (err instanceof Error ? err.message : String(err)).slice(0, 300),
      });
      return { action: "drop", reason: `outbound_filter_exception:${stepName}` };
    }

    if (decision.action === "drop") {
      return {
        action: "drop",
        reason: decision.reason ?? `dropped_by_outbound_filter:${stepName}`,
      };
    }
    if (decision.textOverride !== undefined) {
      effectiveText = decision.textOverride;
      hasTextOverride = true;
    }
    if (decision.markdown !== undefined) {
      effectiveMarkdown = decision.markdown;
      hasMarkdownOverride = true;
    }
    if (decision.reason) {
      lastReason = decision.reason;
    }
    return null;
  };

  for (const [filterName, fn] of programmaticFilters.entries()) {
    const stop = await runStep(filterName, fn);
    if (stop) return stop;
  }

  for (const compiled of wildcardRules) {
    const stop = await runStep(`${PERSISTED_FILTER_PREFIX}${compiled.rule.name}`, compiled.fn);
    if (stop) return stop;
  }

  for (const compiled of bindingRules) {
    const stop = await runStep(`${PERSISTED_FILTER_PREFIX}${compiled.rule.name}`, compiled.fn);
    if (stop) return stop;
  }

  return {
    action: "send",
    ...(hasTextOverride ? { textOverride: effectiveText } : {}),
    ...(hasMarkdownOverride ? { markdown: effectiveMarkdown } : {}),
    ...(lastReason ? { reason: lastReason } : {}),
  };
}
