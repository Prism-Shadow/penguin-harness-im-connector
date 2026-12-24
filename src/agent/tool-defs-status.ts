/**
 * Status, Guide, Cursor & Worker Lookup World Agent Tools:
 * - world_guide
 * - world_cursor (get/list read-only; set/rm gated by trust tier)
 * - world_worker_status
 *
 * Strict DAG rule: imports only `./tool-guard.js`, `../engine/recipes.js`, and `../shared/`.
 */
import type { BuiltinTool, HostToolContext, ToolExecutionContext } from "@prismshadow/penguin-core";
import { getWorldGuideRecipes } from "../engine/recipes.js";
import type { WorldWorkerRunStatus } from "../shared/vocabulary.js";
import {
  asNonEmptyString,
  emitJsonResult,
  extractErrorInfo,
  failFatal,
  resolveScopeTarget,
  resolveTriggerOrigin,
  type WorldAgentToolsDeps,
} from "./tool-guard.js";

/** Builds the `world_guide` read-only Day 0 & workflow recipe lookup tool. */
export function buildGuideTool(): BuiltinTool {
  return {
    name: "world_guide",
    definition: {
      name: "world_guide",
      permission: "r",
      description:
        "Read-only World workflow guide covering bot onboarding (`onboarding`), multi-group collaboration (`multi_group`), inbound/outbound hook scripts (`group_timing`), Router-Worker concurrency (`router_worker`), 4-quadrant CLI atoms (`cli_atoms`), and World extensions (`extensions`). Call before guessing setup or workflow steps.",
      parameters: {
        type: "object",
        properties: {
          topic: {
            type: "string",
            description:
              "Optional topic ID or search keyword (e.g. 'onboarding', 'multi_group', 'group_timing', 'router_worker', 'cli_atoms', 'extensions')",
          },
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const topic = asNonEmptyString(args["topic"]);
      const guide = getWorldGuideRecipes(topic);
      return yield* emitJsonResult(execCtx, { ok: true, ...guide });
    },
  };
}

function* executeCursorSet(
  deps: WorldAgentToolsDeps,
  args: Record<string, unknown>,
  execCtx: ToolExecutionContext,
  consumer: string,
  scopeKey: string,
) {
  const rawSeq = args["cursorSeq"];
  if (
    typeof rawSeq !== "number" ||
    !Number.isFinite(rawSeq) ||
    rawSeq < 0 ||
    !Number.isInteger(rawSeq)
  ) {
    return yield* failFatal(execCtx, "invalid_cursor_seq", "参数 cursorSeq 必须为非负整数。", {
      action: "set",
    });
  }
  const rawMeta = args["metadata"];
  const metadata =
    rawMeta !== null && typeof rawMeta === "object" && !Array.isArray(rawMeta)
      ? (rawMeta as Record<string, unknown>)
      : undefined;
  const cursor = deps.worldState.upsertCursor({
    consumer,
    scopeKey,
    cursorSeq: rawSeq,
    ...(metadata ? { metadata } : {}),
  });
  return yield* emitJsonResult(execCtx, { ok: true, action: "set", cursor });
}

/** Builds the `world_cursor` incremental sequence cursor tool. */
export function buildCursorTool(deps: WorldAgentToolsDeps, ctx: HostToolContext): BuiltinTool {
  const { worldState, controller } = deps;
  return {
    name: "world_cursor",
    definition: {
      name: "world_cursor",
      permission: "rw",
      description:
        "Get, list, set, or remove persisted per-(consumer, scopeKey) sequence cursors (`cursorSeq`) for incremental message polling paired with `world_read_history(sinceSeq)` (decoupled from bindings). `get`/`list` are read-only; `set`/`rm` are hard-denied for `untrusted_member`.",
      parameters: {
        type: "object",
        required: ["action"],
        properties: {
          action: {
            type: "string",
            enum: ["get", "set", "rm", "list"],
            description: "Cursor operation: get, set, rm, or list",
          },
          consumer: {
            type: "string",
            description:
              "Consumer identifier (required for get/set/rm; optional filter for list, e.g. 'daily-digest')",
          },
          scopeKey: {
            type: "string",
            description:
              "Target scopeKey (required for get/set/rm unless auto-resolvable; optional filter for list)",
          },
          cursorSeq: {
            type: "integer",
            minimum: 0,
            description: "Non-negative integer sequence cursor (required for set)",
          },
          metadata: {
            type: "object",
            description: "Optional JSON metadata object stored alongside the cursor (for set)",
          },
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const action = asNonEmptyString(args["action"]);
      if (action !== "get" && action !== "set" && action !== "rm" && action !== "list") {
        return yield* failFatal(
          execCtx,
          "invalid_action",
          '参数 action 必须为 "get"、"set"、"rm" 或 "list" 之一。',
        );
      }
      if (action === "set" || action === "rm") {
        const trigger = resolveTriggerOrigin(controller, ctx.sessionId);
        if (trigger.tier === "untrusted_member") {
          return yield* emitJsonResult(execCtx, {
            ok: false,
            action,
            code: "untrusted_member_denied",
            triggerTier: trigger.tier,
            reason:
              "权限不足：当前消息来自未授权的普通群成员，无权写入或删除消息进度游标（world_cursor set/rm）。请由获授权的可信主人或在电脑端操作。",
          });
        }
      }

      const consumer = asNonEmptyString(args["consumer"]);
      let scopeKey = asNonEmptyString(args["scopeKey"]);
      if (action === "list") {
        const cursors = worldState.listCursors({
          ...(consumer ? { consumer } : {}),
          ...(scopeKey ? { scopeKey } : {}),
        });
        return yield* emitJsonResult(execCtx, {
          ok: true,
          action: "list",
          count: cursors.length,
          cursors,
        });
      }

      if (!consumer) {
        return yield* failFatal(execCtx, "invalid_consumer", `操作 ${action} 缺少必填参数 consumer。`, {
          action,
        });
      }
      if (!scopeKey) {
        const resolved = resolveScopeTarget({}, worldState, ctx.sessionId);
        if (resolved.ok) scopeKey = resolved.target.scopeKey;
      }
      if (!scopeKey) {
        return yield* failFatal(
          execCtx,
          "missing_scope_key",
          `操作 ${action} 缺少参数 scopeKey，且当前会话未绑定默认空间。`,
          { action },
        );
      }

      if (action === "get") {
        const cursor = worldState.getCursor(consumer, scopeKey);
        return yield* emitJsonResult(execCtx, {
          ok: true,
          action: "get",
          consumer,
          scopeKey,
          found: cursor !== null,
          cursor,
        });
      }
      if (action === "rm") {
        const removed = worldState.deleteCursor(consumer, scopeKey);
        return yield* emitJsonResult(execCtx, { ok: true, action: "rm", consumer, scopeKey, removed });
      }
      return yield* executeCursorSet(deps, args, execCtx, consumer, scopeKey);
    },
  };
}

/** Builds the `world_worker_status` read-only Worker run status lookup tool. */
export function buildWorkerStatusTool(deps: WorldAgentToolsDeps): BuiltinTool {
  const { worldState, controller } = deps;
  return {
    name: "world_worker_status",
    definition: {
      name: "world_worker_status",
      permission: "r",
      description:
        "Read-only status lookup of dispatched Router-Worker runs (`running` / `completed` / `failed` / `awaiting_human`, `worktreePath`, `branch`, `summary`, `prUrl`).",
      parameters: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["list", "get"],
            description:
              'Lookup mode: "list" or "get" (defaults to "get" when sessionId is given, else "list")',
          },
          sessionId: {
            type: "string",
            description: "Target Worker sessionId (required for get)",
          },
          scopeKey: {
            type: "string",
            description: "Optional scopeKey filter for list",
          },
          status: {
            type: "string",
            enum: ["running", "completed", "failed", "awaiting_human"],
            description: "Optional status filter for list",
          },
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const sessionId = asNonEmptyString(args["sessionId"]);
      const rawAction = asNonEmptyString(args["action"]);
      const action = rawAction ?? (sessionId ? "get" : "list");
      if (action !== "list" && action !== "get") {
        return yield* failFatal(execCtx, "invalid_action", '参数 action 必须为 "list" 或 "get"。');
      }

      try {
        if (action === "get") {
          if (!sessionId) {
            return yield* failFatal(execCtx, "missing_session_id", "get 操作缺少必填参数 sessionId。", {
              action: "get",
            });
          }
          const worker = controller.getWorkerRun
            ? await controller.getWorkerRun(sessionId)
            : worldState.findWorkerRun(sessionId);
          return yield* emitJsonResult(execCtx, {
            ok: true,
            action: "get",
            sessionId,
            found: worker !== null,
            worker,
          });
        }

        const scopeKey = asNonEmptyString(args["scopeKey"]);
        const rawStatus = asNonEmptyString(args["status"]);
        const status: WorldWorkerRunStatus | undefined =
          rawStatus === "running" ||
          rawStatus === "completed" ||
          rawStatus === "failed" ||
          rawStatus === "awaiting_human"
            ? rawStatus
            : undefined;
        if (rawStatus !== undefined && !status) {
          return yield* failFatal(
            execCtx,
            "invalid_status",
            '参数 status 必须为 "running"、"completed"、"failed" 或 "awaiting_human"。',
            { action: "list" },
          );
        }

        const filter = { ...(scopeKey ? { scopeKey } : {}), ...(status ? { status } : {}) };
        const workers = controller.listWorkerRuns
          ? await controller.listWorkerRuns(filter)
          : worldState.listWorkerRuns(filter);
        return yield* emitJsonResult(execCtx, {
          ok: true,
          action: "list",
          count: workers.length,
          workers,
        });
      } catch (err) {
        const info = extractErrorInfo(err);
        return yield* emitJsonResult(execCtx, {
          ok: false,
          action,
          code: info.code,
          reason: info.reason,
        });
      }
    },
  };
}
