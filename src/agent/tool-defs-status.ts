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
        "【Day 0 接入与四象限/双端脚本/扩展插件协作首选指南】当用户问「我想接一个 QQ/微信/Telegram/Discord/飞书/GitHub 机器人」「怎么把你接到手机上聊天」「怎么配置多群协同或 Router-Worker」「多人并发聊天会不会串群或越权」「怎么配置 30% 概率群触发或出站自动脱敏/草稿拦截脚本」「怎么写或安装群聊扩展插件（签到/群梳理/资讯捕手/读空气/按钮指令）」时，请第一时间调用本工具（并配合 world_onboard / world_extension）查阅官方标准配方，切勿凭空猜测步骤！覆盖主题：Day 0 零 WebUI 接入与首消息认主（onboarding）、4 类高频多群协同与多人并发安全（multi_group）、双端脚本 Hook（入站 30% 概率/合批/VIP + 出站脱敏/草稿拦截，group_timing）、DSH Super-Agent / Magpie 范式 Router-Worker 并发研发与上限护栏（router_worker）、四象限原子 CLI（cli_atoms）、World 扩展插件冷启动与内置精选包（extensions）。只读安全，支持中英文模糊主题查询（如「扩展」「插件」「精选包」「多群」「出站脚本」「30%」「脱敏」「四象限」「认主」「沉默」「router」）。\n" +
        "FIRST-CALL Day 0, World v2 4-quadrant & extension collaboration guide: whenever the user asks how to connect a bot, configure multi-group workflows, inbound/outbound hook scripts, concurrency/FIFO queues, Router-Worker automation, or install/build World extensions (extensions topic), ALWAYS call this tool first instead of guessing. Strictly read-only and safe for all tiers.",
      parameters: {
        type: "object",
        properties: {
          topic: {
            type: "string",
            description:
              "Optional topic ID or keyword (e.g. 'onboarding', 'multi_group', 'group_timing', 'router_worker', 'cli_atoms', 'extensions', or keywords like '扩展', '插件', '精选包', '出站脚本', '30%', '脱敏', '四象限', '多群', '认主', '沉默', 'router') / 可选主题或中英文关键词",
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
        "读取或维护消费端在某个聊天空间上的持久化消息进度游标（cursorSeq），用于按单调 seq 增量拉取消息（配合 world_read_history 的 sinceSeq，属于 ① 主动接收通道，与 Binding 解耦）。get/list 为只读查询；set/rm 仅允许电脑端或可信主人执行，严禁未授权群友修改游标。\n" +
        "Get, list, set, or remove persisted per-(consumer, scopeKey) sequence cursors for incremental message polling. get/list are read-only; set/rm are hard-denied for untrusted_member.",
      parameters: {
        type: "object",
        required: ["action"],
        properties: {
          action: {
            type: "string",
            enum: ["get", "set", "rm", "list"],
            description: "Cursor operation: get, set, rm, or list / 游标操作类型",
          },
          consumer: {
            type: "string",
            description:
              "Consumer identifier (required for get/set/rm; optional filter for list) / 消费者标识（如 daily-digest、unanswered-3m）",
          },
          scopeKey: {
            type: "string",
            description:
              "Target scopeKey (required for get/set/rm unless auto-resolvable; optional filter for list) / 目标空间 scopeKey",
          },
          cursorSeq: {
            type: "integer",
            minimum: 0,
            description: "Non-negative integer sequence cursor (required for set) / 单调递增游标序号（set 必填）",
          },
          metadata: {
            type: "object",
            description: "Optional JSON metadata object stored alongside the cursor (for set) / 可选附加元信息",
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
        "只读查询已派发的 Router-Worker 后台任务状态（running / completed / failed / awaiting_human）、隔离 Git Worktree 路径、分支名、执行摘要与 PR 链接。\n" +
        "Read-only status lookup of dispatched Workers (status, worktreePath, branch, summary, prUrl).",
      parameters: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["list", "get"],
            description:
              'Lookup mode: "list" or "get" (defaults to "get" when sessionId is given, else "list") / 查询模式',
          },
          sessionId: {
            type: "string",
            description: "Target Worker sessionId (required for get) / 目标 Worker 会话 ID（get 必填）",
          },
          scopeKey: {
            type: "string",
            description: "Optional scopeKey filter for list / 可选按空间筛选",
          },
          status: {
            type: "string",
            enum: ["running", "completed", "failed", "awaiting_human"],
            description: "Optional status filter for list / 可选按状态筛选",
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
