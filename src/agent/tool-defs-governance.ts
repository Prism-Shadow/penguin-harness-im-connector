/**
 * Governance & Binding Control World Agent Tools:
 * - world_request_action (approval-gated sensitive operations)
 * - world_manage_binding (single-scope binding management)
 *
 * Strict DAG rule: imports only `./tool-guard.js` and `../shared/vocabulary.js`.
 */
import type { BuiltinTool, HostToolContext, ToolExecutionContext } from "@prismshadow/penguin-core";
import type { WorldApprovalRecord, WorldBindingRecord } from "../shared/vocabulary.js";
import {
  asNonEmptyString,
  asOptBool,
  boolProp,
  denyUntrusted,
  emitJsonResult,
  failCaught,
  failFatal,
  failUnresolvedScope,
  parseBackMode,
  parseEmitMode,
  parseOfflineCatchUpMode,
  parseOnMode,
  resolveRequestedBy,
  resolveScopeTarget,
  resolveTriggerOrigin,
  stripUndefined,
  strProp,
  type WorldAgentToolsController,
  type WorldAgentToolsDeps,
} from "./tool-guard.js";

const serializeSafeBinding = (b: WorldBindingRecord) =>
  stripUndefined({
    name: b.name,
    scopeKey: b.scopeKey,
    sessionId: b.sessionId,
    platform: b.platform,
    botId: b.botId,
    chatKind: b.chatKind,
    chatLabel: b.chatLabel,
    topicLabel: b.topicLabel || undefined,
    enabled: b.enabled,
    on: b.on,
    observe: b.observe,
    back: b.back,
    emit: b.emit,
    split: b.split,
    markdown: b.markdown,
    retainHistory: b.retainHistory,
    inboundFilter: b.inboundFilter || undefined,
    outboundFilter: b.outboundFilter || undefined,
    offlineCatchUp: b.offlineCatchUp || undefined,
  });

const serializeSafeApproval = (a: WorldApprovalRecord) =>
  stripUndefined({
    approvalId: a.id,
    kind: a.kind,
    kindLabel: a.kindLabel,
    status: a.status,
    viewVersion: a.viewVersion ?? 1,
    title: a.title,
    summary: a.summary,
    sourceScopeKey: a.sourceScopeKey || undefined,
    targetScopeKey: a.targetScopeKey || undefined,
  });

function submitApprovalByKind(
  controller: WorldAgentToolsController,
  action: "group_reopen" | "cross_group_share" | "file_send" | "github_pr_merge",
  scopeKey: string,
  args: Record<string, unknown>,
  requestedBy: string,
  targetScopeKey?: string,
): { ok: true; approval: WorldApprovalRecord } | { ok: false; code: string; reason: string } {
  const reason = asNonEmptyString(args["reason"]);
  const summary = asNonEmptyString(args["summary"]);
  if (action === "cross_group_share") {
    return {
      ok: true,
      approval: controller.requestCrossGroupShare(scopeKey, stripUndefined({ targetScopeKey, requestedBy }))
        .approval,
    };
  }
  if (action === "group_reopen") {
    return {
      ok: true,
      approval: controller.requestGroupReopenApproval(scopeKey, stripUndefined({ reason, requestedBy }))
        .approval,
    };
  }
  if (action === "github_pr_merge") {
    if (!controller.requestGitHubPrMerge) {
      return { ok: false, code: "unsupported_action", reason: "当前运行时未启用 GitHub PR 合并审批入口。" };
    }
    const rawMethod = asNonEmptyString(args["mergeMethod"]);
    const mergeMethod: "merge" | "squash" | "rebase" | undefined =
      rawMethod === "squash" || rawMethod === "rebase" || rawMethod === "merge"
        ? rawMethod
        : undefined;
    return {
      ok: true,
      approval: controller.requestGitHubPrMerge(
        scopeKey,
        stripUndefined({
          mergeMethod,
          commitTitle: asNonEmptyString(args["commitTitle"]),
          commitMessage: asNonEmptyString(args["commitMessage"]),
          sha: asNonEmptyString(args["sha"]),
          reason,
          requestedBy,
        }),
      ).approval,
    };
  }
  return {
    ok: true,
    approval: controller.requestFileSendApproval(
      scopeKey,
      stripUndefined({ summary, reason, requestedBy }),
    ).approval,
  };
}

/** Builds the `world_request_action` local-approval submission tool. */
export function buildRequestActionTool(
  deps: WorldAgentToolsDeps,
  ctx: HostToolContext,
): BuiltinTool {
  const { worldState, controller } = deps;
  return {
    name: "world_request_action",
    definition: {
      name: "world_request_action",
      permission: "rw",
      description:
        "为敏感 World 操作（单群重开对话 group_reopen、跨群共享上下文 cross_group_share、外部文件发送 file_send、合并 GitHub PR github_pr_merge）发起一条真实的本机审批请求（viewVersion: 1）。绝不绕过审批，返回审批 ID 并提示用户在 Penguin「本机审批」中确认。\n" +
        "Submit a sensitive World action (group_reopen, cross_group_share, file_send, or github_pr_merge) into Penguin's local approval state machine (viewVersion: 1). Never bypasses approval; returns approval ID and instructs the user to confirm in local approvals.",
      parameters: {
        type: "object",
        required: ["action"],
        properties: {
          action: strProp("Sensitive operation type / 敏感操作类型", [
            "group_reopen",
            "cross_group_share",
            "file_send",
            "github_pr_merge",
          ]),
          scopeKey: strProp("Source scopeKey (optional; auto-resolves from current session if omitted)"),
          chatLabel: strProp("Source chat/group name (optional)"),
          targetScopeKey: strProp("Target peer group scopeKey for cross_group_share (optional)"),
          targetChatLabel: strProp("Target peer group name for cross_group_share (optional)"),
          summary: strProp("Short description of file/attachment to send for file_send (optional)"),
          reason: strProp("Reason for requesting this action (optional)"),
          mergeMethod: strProp("GitHub PR merge method for github_pr_merge (merge/squash/rebase, optional)", [
            "merge",
            "squash",
            "rebase",
          ]),
          commitTitle: strProp("Optional custom merge commit title for github_pr_merge"),
          commitMessage: strProp("Optional custom merge commit message for github_pr_merge"),
          sha: strProp("Optional expected head commit SHA for github_pr_merge safety check"),
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const trigger = resolveTriggerOrigin(controller, ctx.sessionId);
      if (trigger.tier === "untrusted_member") {
        return yield* denyUntrusted(
          execCtx,
          trigger.tier,
          "权限不足：当前消息来自未授权的普通群成员或公开评论者，无权让 AI 发起重开会话、跨群共享、外发本地文件或合并 GitHub PR 等高危申请。请由获授权的可信主人或在电脑端操作。",
        );
      }

      const action = asNonEmptyString(args["action"]);
      if (
        action !== "group_reopen" &&
        action !== "cross_group_share" &&
        action !== "file_send" &&
        action !== "github_pr_merge"
      ) {
        return yield* failFatal(
          execCtx,
          "invalid_action",
          '参数 action 必须为 "group_reopen"、"cross_group_share"、"file_send" 或 "github_pr_merge" 之一。',
        );
      }

      const resolved = resolveScopeTarget(
        { scopeKey: asNonEmptyString(args["scopeKey"]), chatLabel: asNonEmptyString(args["chatLabel"]) },
        worldState,
        ctx.sessionId,
      );
      if (!resolved.ok) return yield* failUnresolvedScope(execCtx, resolved);

      let targetScopeKey = asNonEmptyString(args["targetScopeKey"]);
      const targetChatLabel = asNonEmptyString(args["targetChatLabel"]);
      if (!targetScopeKey && targetChatLabel) {
        const targetRes = resolveScopeTarget({ chatLabel: targetChatLabel }, worldState, ctx.sessionId);
        if (!targetRes.ok) {
          return yield* emitJsonResult(execCtx, {
            ok: false,
            code: "target_scope_not_found",
            reason: `未找到目标群聊「${targetChatLabel}」：${targetRes.reason}`,
            availableScopes: targetRes.availableScopes,
          });
        }
        targetScopeKey = targetRes.target.scopeKey;
      }

      try {
        const submitted = submitApprovalByKind(
          controller,
          action,
          resolved.target.scopeKey,
          args,
          resolveRequestedBy(ctx),
          targetScopeKey,
        );
        if (!submitted.ok) {
          return yield* emitJsonResult(execCtx, {
            ok: false,
            code: submitted.code,
            reason: submitted.reason,
          });
        }
        const { approval } = submitted;
        const version = approval.viewVersion ?? 1;
        const canAutoApprove =
          trigger.tier === "trusted_controller" &&
          controller.getGlobalSettings?.().trustedAutoApprove === true &&
          typeof controller.resolveApprovalGuarded === "function";
        if (canAutoApprove) {
          const resolvedOutcome = await controller.resolveApprovalGuarded!(approval.id, {
            decision: "approved",
            resolvedBy: "auto:trusted_controller",
            note: "可信管理员自动过审批模式已开启",
            viewVersion: version,
          });
          if (resolvedOutcome.status === "accepted" && resolvedOutcome.approval) {
            return yield* emitJsonResult(
              execCtx,
              stripUndefined({
                ok: true,
                autoApproved: true,
                status: resolvedOutcome.approval.status,
                approvalId: approval.id,
                kind: approval.kind,
                kindLabel: approval.kindLabel,
                viewVersion: resolvedOutcome.approval.viewVersion ?? version + 1,
                title: approval.title,
                summary: approval.summary,
                effect: resolvedOutcome.effect,
                instruction: `已按「可信管理员自动过审批」模式自动通过并执行（${approval.kindLabel}）：${resolvedOutcome.effect?.summary ?? "已完成"}。`,
              }),
            );
          }
        }
        return yield* emitJsonResult(
          execCtx,
          stripUndefined({
            ok: true,
            status: approval.status,
            approvalId: approval.id,
            kind: approval.kind,
            kindLabel: approval.kindLabel,
            viewVersion: version,
            title: approval.title,
            summary: approval.summary,
            impact: approval.impact,
            sourceScopeKey: approval.sourceScopeKey ?? resolved.target.scopeKey,
            targetScopeKey: approval.targetScopeKey || undefined,
            instruction: `已提交本机审批请求（审批 ID: ${approval.id}，版本 v${version}），敏感操作绝不会自动跳过审批。请提示用户前往 Penguin「本机审批」面板核对后点击批准或拒绝。`,
          }),
        );
      } catch (err) {
        return yield* failCaught(execCtx, err, { scopeKey: resolved.target.scopeKey });
      }
    },
  };
}

async function* executeManageBinding(
  deps: WorldAgentToolsDeps,
  ctx: HostToolContext,
  args: Record<string, unknown>,
  execCtx: ToolExecutionContext,
) {
  const { worldState, controller } = deps;
  const trigger = resolveTriggerOrigin(controller, ctx.sessionId);
  if (trigger.tier === "untrusted_member") {
    return yield* denyUntrusted(
      execCtx,
      trigger.tier,
      "权限不足：当前消息来自未授权的普通群成员，无权修改机器人的唤醒、回复、历史、播报或解绑规则。请由获授权的可信主人或在电脑端「回复规则」中修改。",
      { operation: asNonEmptyString(args["operation"]) ?? "update" },
    );
  }

  const op = asNonEmptyString(args["operation"]);
  if (op !== "upsert" && op !== "update" && op !== "pause" && op !== "resume" && op !== "remove") {
    return yield* failFatal(
      execCtx,
      "invalid_operation",
      '参数 operation 必须为 "upsert"、"update"、"pause"、"resume" 或 "remove" 之一。',
    );
  }

  const bindingName = asNonEmptyString(args["bindingName"]);
  let scopeKey = asNonEmptyString(args["scopeKey"]);
  const chatLabel = asNonEmptyString(args["chatLabel"]);
  if (!scopeKey && !bindingName) {
    const resolved = resolveScopeTarget(chatLabel ? { chatLabel } : {}, worldState, ctx.sessionId);
    if (!resolved.ok) return yield* failUnresolvedScope(execCtx, resolved);
    scopeKey = resolved.target.scopeKey;
  }

  const inboundFilter =
    args["inboundFilter"] === null
      ? null
      : asNonEmptyString(args["inboundFilter"]) ?? asNonEmptyString(args["inbound_filter"]);
  const outboundFilter =
    args["outboundFilter"] === null
      ? null
      : asNonEmptyString(args["outboundFilter"]) ?? asNonEmptyString(args["outbound_filter"]);

  const rawOfflineCatchUp = args["offlineCatchUp"] ?? args["offline_catchup"];
  let offlineCatchUp: ReturnType<typeof parseOfflineCatchUpMode> | null = undefined;
  if (rawOfflineCatchUp === null) {
    offlineCatchUp = null;
  } else if (rawOfflineCatchUp !== undefined) {
    const parsedMode = parseOfflineCatchUpMode(rawOfflineCatchUp);
    if (!parsedMode) {
      return yield* failFatal(
        execCtx,
        "invalid_offline_catchup",
        '参数 offlineCatchUp 必须为 "skip_to_now"、"digest_batch" 或 "replay_recent"。',
        { operation: op },
      );
    }
    offlineCatchUp = parsedMode;
  }

  try {
    const res = controller.manageScopeBinding(
      stripUndefined({
        operation: op,
        scopeKey,
        bindingName,
        on: parseOnMode(args["on"]),
        observe: asOptBool(args["observe"]),
        back: parseBackMode(args["back"]),
        emit: parseEmitMode(args["emit"]),
        split: asOptBool(args["split"]),
        markdown: asOptBool(args["markdown"]),
        retainHistory: asOptBool(args["retainHistory"]),
        allowProactiveTool: asOptBool(args["allowProactiveTool"]),
        syncDesktopOutput: asOptBool(args["syncDesktopOutput"]),
        inboundFilter,
        outboundFilter,
        offlineCatchUp,
        sessionId: asNonEmptyString(args["sessionId"]) ?? (op === "upsert" ? ctx.sessionId : undefined),
        chatLabel,
        requestedBy: resolveRequestedBy(ctx),
      }),
    );
    return yield* emitJsonResult(
      execCtx,
      stripUndefined({
        ok: res.ok,
        operation: res.operation,
        requiresApproval: res.requiresApproval ? true : undefined,
        approval: res.approval ? serializeSafeApproval(res.approval) : undefined,
        binding: res.binding ? serializeSafeBinding(res.binding) : undefined,
        summary: res.summary || undefined,
        code: res.code || undefined,
        reason: res.reason || undefined,
      }),
    );
  } catch (err) {
    return yield* failCaught(execCtx, err, { operation: op });
  }
}

/** Builds the `world_manage_binding` single-scope binding configuration tool. */
export function buildManageBindingTool(
  deps: WorldAgentToolsDeps,
  ctx: HostToolContext,
): BuiltinTool {
  return {
    name: "world_manage_binding",
    definition: {
      name: "world_manage_binding",
      permission: "rw",
      description:
        "以受控方式调整单个聊天空间的被动收发挂载规则（upsert/update/pause/resume/remove，如修改 on、observe、back、emit、split、markdown、retainHistory、inboundFilter、outboundFilter、offlineCatchUp）。严禁绕过跨群隔离边界：若尝试把不同群绑到已绑定的会话，会自动触发真实本机审批（viewVersion: 1）而不是直接生效。绝不返回任何密钥。\n" +
        "Manage single-scope World binding settings (upsert, update, pause, resume, remove, including optional inboundFilter / outboundFilter hook names and offlineCatchUp policy). Enforces cross-group isolation boundary by automatically raising a real v1 cross_group_share approval instead of sharing a session directly. Never exposes raw secrets.",
      parameters: {
        type: "object",
        required: ["operation"],
        properties: {
          operation: strProp("Binding management operation / 操作类型", [
            "upsert",
            "update",
            "pause",
            "resume",
            "remove",
          ]),
          scopeKey: strProp("Target scopeKey (optional; auto-resolves from current session if omitted)"),
          chatLabel: strProp("Target chat/group name to resolve or set (optional)"),
          bindingName: strProp("Existing binding name (optional)"),
          on: strProp("Inbound wakeup mode / 触发方式", ["off", "mention", "all"]),
          observe: boolProp("Observe-only mode / 是否仅观察"),
          back: strProp("Outbound mode / 发回方式", ["off", "reply", "send"]),
          emit: strProp("Emit cadence / 发送时机", ["final", "each"]),
          split: boolProp("Split reply by line / 是否按行拆分回复"),
          markdown: boolProp("Render Markdown / 是否启用 Markdown"),
          retainHistory: boolProp("Opt-in local history retention / 是否开启本机记录"),
          allowProactiveTool: boolProp(
            "Allow explicit Agent proactive send via world_send_message (independent of auto-reply) / 是否允许 AI 按指令主动发群消息",
          ),
          syncDesktopOutput: boolProp(
            "Auto-broadcast desktop-initiated session replies to this chat (default false to prevent leaks) / 是否将电脑端对话自动同步进群（播报模式，默认关闭）",
          ),
          inboundFilter: strProp(
            "Optional persisted inbound filter rule name attached to this binding / 可选绑定的入站过滤脚本名",
          ),
          outboundFilter: strProp(
            "Optional persisted outbound filter rule name attached to this binding / 可选绑定的出站过滤脚本名",
          ),
          offlineCatchUp: strProp(
            'Optional offline catch-up policy override for this binding ("skip_to_now", "digest_batch", or "replay_recent") / 可选离线追平策略（覆盖账号与全局默认）',
            ["skip_to_now", "digest_batch", "replay_recent"],
          ),
          sessionId: strProp("Target sessionId (optional; defaults to current session for upsert)"),
        },
        additionalProperties: false,
      },
    },
    execute(args, execCtx) {
      return executeManageBinding(deps, ctx, args, execCtx);
    },
  };
}
