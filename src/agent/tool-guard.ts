/**
 * World Host Tool Guard, trust-tier helpers, scope resolution utilities, and
 * common schema/result builders for World Agent Tools.
 *
 * Strict DAG rule: imports only `./tool-types.js`, `../storage/`, and `../shared/`.
 * MUST NOT import `./index.js` or any `./tool-defs-*.js` module.
 */
import { partialToolCallOutput } from "@prismshadow/penguin-core";
import type {
  AmspRecord,
  HostToolContext,
  HostToolGuard,
  HostToolGuardDecision,
  HostToolGuardInput,
  ToolExecutionContext,
  ToolResult,
} from "@prismshadow/penguin-core";
import type { WorldState } from "../storage/index.js";
import {
  parseGitHubScopePath,
  type WorldBackMode,
  type WorldBindingRecord,
  type WorldChatKind,
  type WorldDiscoveredScope,
  type WorldEmitMode,
  type WorldExplainPreset,
  type WorldMemberToolPolicy,
  type WorldOfflineCatchUpMode,
  type WorldOnMode,
  type WorldPlatform,
  type WorldSessionTriggerOrigin,
} from "../shared/vocabulary.js";
import type { WorldAgentToolsController } from "./tool-types.js";
import { evaluateImGitHubCliGuard } from "./github-cli-guard.js";
import { isSafeReadOnlyWebExecCall, isSafeReadOnlyWebTool } from "./web-cli-guard.js";

export {
  evaluateImGitHubCliGuard,
  type ImGitHubCliGuardDecision,
  type ImGitHubCliGuardOptions,
} from "./github-cli-guard.js";

export type {
  WorldAgentAuthStatusResult,
  WorldAgentClaimOwnerArgs,
  WorldAgentClaimOwnerResult,
  WorldAgentHandoverScopeArgs,
  WorldAgentHandoverScopeResult,
  WorldAgentManageBindingArgs,
  WorldAgentManageBindingResult,
  WorldAgentScopeActionArgs,
  WorldAgentScopeActionResult,
  WorldAgentToolsController,
  WorldAgentToolsDeps,
  WorldAskUserControllerResult,
  WorldControllerRound18Methods,
  WorldProactiveSendResult,
} from "./tool-types.js";

export const UNRETAINED_HISTORY_NOTICE =
  "当前空间未开启本机聊天记录，无法查看历史消息，请勿编造。";

export const ONBOARD_SECURITY_NOTICE =
  "安全红线：严禁在聊天框、大模型上下文或第三方 IM 中粘贴或发送任何明文 AppSecret、BotToken、Token 或 PEM 私钥！请仅通过 Penguin 桌面安全输入卡、一次性本机提交链接或本机终端 `penguin world --server <url> auth set <platform> ...` 完成凭据录入。";

export const WORLD_PLATFORMS: readonly WorldPlatform[] = [
  "qq",
  "feishu",
  "telegram",
  "discord",
  "wechat",
  "github",
];

export const READ_ONLY_WORLD_ACTIONS = new Set([
  "qq.group.state",
  "qq.group.info",
  "discord.channel.info",
  "telegram.chat.info",
  "github.repo.overview",
  "github.pr.list",
  "github.issue.list",
  "github.issue.info",
  "github.pr.files",
  "github.pr.checks",
]);

export const SAFE_READONLY_WORLD_TOOLS = new Set([
  "world_list_scopes",
  "world_inspect_capabilities",
  "world_read_history",
  "world_explain_routing",
  "world_guide",
  "world_worker_status",
]);

export const READ_ONLY_WORLD_TOOLS = SAFE_READONLY_WORLD_TOOLS;

export const READ_ONLY_EXTENSION_ACTIONS = new Set([
  "capabilities",
  "packs",
  "logs",
  "revisions",
  "list",
  "templates",
  "read",
  "commands",
  "kv",
  "dry_run",
  "list_files",
  "read_file",
  "get_config",
  "data_files",
  "export_bundle",
  "inspect_import",
]);

export const ALWAYS_DANGEROUS_UNTRUSTED_TOOLS = new Set([
  "bash",
  "shell",
  "exec",
  "run_command",
  "terminal",
  "spawn",
  "write",
  "write_file",
  "edit",
  "edit_file",
  "patch",
  "delete_file",
  "world_manage_binding",
  "world_send_message",
  "world_request_action",
  "world_onboard",
  "world_claim_owner",
  "world_handover_scope",
  "world_ask_user",
  "world_relay_session",
  "world_stop_turn",
]);

export const PLATFORM_LABELS: Readonly<Record<WorldPlatform, string>> = {
  qq: "QQ",
  feishu: "飞书",
  telegram: "Telegram",
  discord: "Discord",
  wechat: "微信",
  github: "GitHub",
};

export const VALID_EXPLAIN_PRESETS = new Set<WorldExplainPreset>([
  "plain_group",
  "mention_group",
  "rich_parts",
  "channel_button",
  "topic_button",
  "board_event",
]);

export function resolveTriggerOrigin(
  controller: WorldAgentToolsController,
  sessionId?: string,
): WorldSessionTriggerOrigin {
  return (
    controller.getActiveTriggerOrigin?.(sessionId) ?? {
      tier: "local_desktop",
      startedAtMs: 0,
    }
  );
}

type GuardController = Pick<
  WorldAgentToolsController,
  "getActiveTriggerOrigin" | "getMemberToolPolicy" | "recordToolGuardBlock"
>;

function blockUntrustedTool(
  controller: GuardController,
  trigger: WorldSessionTriggerOrigin,
  sessionId: string | undefined,
  toolName: string,
  policy: WorldMemberToolPolicy,
  reason: string,
): HostToolGuardDecision {
  controller.recordToolGuardBlock?.({
    platform: trigger.platform,
    scopeKey: trigger.scopeKey,
    chatLabel: trigger.chatLabel,
    sessionId,
    toolName,
    policy,
    senderLabel: trigger.senderLabel,
    senderId: trigger.senderId,
  });
  return { allow: false, code: "untrusted_member_tool_blocked", reason };
}

function evaluateMixedWorldToolGuard(
  controller: GuardController,
  trigger: WorldSessionTriggerOrigin,
  input: HostToolGuardInput,
): HostToolGuardDecision | undefined {
  const { toolName } = input;
  const action = typeof input.args?.["action"] === "string" ? input.args["action"].trim() : "";
  const policy = controller.getMemberToolPolicy?.(trigger.platform, trigger.botId) ?? "chat_only";

  if (toolName === "world_cursor") {
    if (action === "get" || action === "list") return { allow: true };
    return blockUntrustedTool(
      controller,
      trigger,
      input.context.sessionId,
      `${toolName}:${action || "unknown"}`,
      policy,
      `安全边界拦截：当前消息来自未授权的普通群成员，无权修改或删除消息游标（world_cursor:${action || "unknown"}）。仅允许只读查询（get / list），修改游标需由可信主人或电脑端操作。`,
    );
  }
  if (toolName === "world_filter") {
    if (action === "list") return { allow: true };
    return blockUntrustedTool(
      controller,
      trigger,
      input.context.sessionId,
      `${toolName}:${action || "unknown"}`,
      policy,
      `安全边界拦截：当前消息来自未授权的普通群成员，无权配置或删除入站/出站过滤脚本（world_filter:${action || "unknown"}）。仅允许只读查询（list），修改或挂载本地命令过滤器需由可信主人或电脑端操作。`,
    );
  }
  if (toolName === "world_extension") {
    if (READ_ONLY_EXTENSION_ACTIONS.has(action)) return { allow: true };
    // Keep `run` outside `READ_ONLY_EXTENSION_ACTIONS` (since it executes extension handlers),
    // while explicitly allowing it for `untrusted_member`: L5 enforces same-scope confinement
    // + real triggerOrigin identity inheritance, and L4 enforces `anyone`-only command permissions.
    if (action === "run") return { allow: true };
    return blockUntrustedTool(
      controller,
      trigger,
      input.context.sessionId,
      `${toolName}:${action || "unknown"}`,
      policy,
      `安全边界拦截：当前消息来自未授权的普通群成员，无权创建、修改、回滚、启停、导入或删除 World 扩展插件代码或配置（world_extension:${action || "unknown"}）。仅允许只读查询、无副作用试运行、分享包导出/预检，以及在本群内代执行 anyone 权限扩展指令（run），代码或配置修改需由可信主人审批或在电脑端操作。`,
    );
  }
  if (toolName === "world_call_action") {
    const isGitHubAction = trigger.platform === "github" || action.startsWith("github.");
    if (READ_ONLY_WORLD_ACTIONS.has(action)) {
      // Under strictest `chat_only`, block cross-platform GitHub repo queries from non-GitHub IM chats.
      if (action.startsWith("github.") && trigger.platform !== "github" && policy === "chat_only") {
        return blockUntrustedTool(
          controller,
          trigger,
          input.context.sessionId,
          `${toolName}:${action}`,
          policy,
          `安全边界拦截：当前消息来自未授权的普通群成员，当前群友安全档位为「纯聊天最安全」，禁止在群聊中调用外部 GitHub 查询（${action}）。如需允许群友查询公开 GitHub 仓库，请将群友安全档位调整为「仅联网只读」或以上。`,
        );
      }
      return { allow: true };
    }
    return blockUntrustedTool(
      controller,
      trigger,
      input.context.sessionId,
      `${toolName}:${action || "unknown"}`,
      policy,
      isGitHubAction
        ? `安全边界拦截：当前消息来自未授权的公开 GitHub 评论者（非可信主人/维护者），无权执行维护者写类操作（${action || "unknown"}）。公开评论者仅允许只读查询（github.repo.overview、github.pr.list、github.issue.list、github.issue.info、github.pr.files、github.pr.checks）。`
        : `安全边界拦截：当前消息来自未授权的普通群成员，无权调用写类平台动作（${action || "unknown"}）。请仅正常聊天回答，或由可信主人在电脑端操作。`,
    );
  }
  return undefined;
}

export interface WorldHostToolGuardOptions {
  hasGitHubAccount?: () => boolean;
}

/**
 * Creates a `HostToolGuard` for `@prismshadow/penguin-core`'s `registerHostToolGuard` seam.
 * Enforces the 3-tier trust boundary across ALL builtin, custom, and MCP tools BEFORE execution
 * so prompt-injected untrusted group members can never touch the host machine under default
 * `chat_only` or `workspace_readonly` policies, and redirects covered IM `gh` CLI calls to
 * World's budgeted builtin GitHub tools.
 */
const MAX_NUDGED_GH_KEYS = 500;

export function createWorldHostToolGuard(
  controller: GuardController,
  opts?: WorldHostToolGuardOptions,
): HostToolGuard {
  const nudgedGhTurnKeys = new Set<string>();

  const rememberGhNudge = (key: string) => {
    nudgedGhTurnKeys.add(key);
    if (nudgedGhTurnKeys.size > MAX_NUDGED_GH_KEYS) {
      const oldest = nudgedGhTurnKeys.values().next().value;
      if (oldest !== undefined) nudgedGhTurnKeys.delete(oldest);
    }
  };

  const evaluateTwoStepGhDecision = (
    trigger: WorldSessionTriggerOrigin,
    sessionId: string | undefined,
    decision: ReturnType<typeof evaluateImGitHubCliGuard>,
  ): HostToolGuardDecision | null => {
    if (!decision) return null;
    if (decision.hardBlock) {
      return { allow: false, code: "world_github_builtin_preferred", reason: decision.reason };
    }
    if (decision.kind === "write_redirect" && trigger.tier !== "trusted_controller") {
      return { allow: false, code: "world_github_builtin_preferred", reason: decision.reason };
    }
    if (
      decision.kind === "write_redirect" &&
      decision.allowPersonalOverride &&
      trigger.tier === "trusted_controller"
    ) {
      return null;
    }
    const hasValidTurnIdentity =
      Boolean(sessionId?.trim()) &&
      (Boolean(trigger.eventId?.trim()) ||
        (Number.isFinite(trigger.startedAtMs) && trigger.startedAtMs > 0));
    if (!hasValidTurnIdentity) {
      return { allow: false, code: "world_github_builtin_preferred", reason: decision.reason };
    }
    const key = `${sessionId}:${trigger.eventId ?? ""}:${trigger.startedAtMs}:${decision.escalationKey ?? decision.kind}`;
    if (nudgedGhTurnKeys.has(key)) {
      return null;
    }
    rememberGhNudge(key);
    return { allow: false, code: "world_github_builtin_preferred", reason: decision.reason };
  };

  return (input: HostToolGuardInput): HostToolGuardDecision => {
    const trigger = controller.getActiveTriggerOrigin?.(input.context.sessionId);
    if (!trigger || trigger.tier === "local_desktop") {
      return { allow: true };
    }

    const hasGitHubAccount = opts?.hasGitHubAccount?.();
    if (trigger.tier === "trusted_controller") {
      const ghRedirect = evaluateImGitHubCliGuard(input.toolName, input.args, {
        triggerTier: trigger.tier,
        ...(hasGitHubAccount !== undefined ? { hasGitHubAccount } : {}),
      });
      const blocked = evaluateTwoStepGhDecision(trigger, input.context.sessionId, ghRedirect);
      if (blocked) return blocked;
      return { allow: true };
    }

    const { toolName } = input;
    if (SAFE_READONLY_WORLD_TOOLS.has(toolName)) return { allow: true };

    const mixedDecision = evaluateMixedWorldToolGuard(controller, trigger, input);
    if (mixedDecision) return mixedDecision;

    const policy =
      controller.getMemberToolPolicy?.(trigger.platform, trigger.botId) ?? "chat_only";
    if (policy === "inherit") {
      const ghRedirect = evaluateImGitHubCliGuard(input.toolName, input.args, {
        triggerTier: trigger.tier,
        ...(hasGitHubAccount !== undefined ? { hasGitHubAccount } : {}),
      });
      if (ghRedirect) {
        const blocked = evaluateTwoStepGhDecision(trigger, input.context.sessionId, ghRedirect);
        if (blocked) return blocked;
      }
      return { allow: true };
    }

    const lower = toolName.toLowerCase();
    const isExplicitlyDangerous =
      ALWAYS_DANGEROUS_UNTRUSTED_TOOLS.has(lower) ||
      /(bash|shell|exec|command|terminal|write|edit|delete|remove|patch|spawn)/i.test(lower);

    if (policy === "web_readonly") {
      if (
        isSafeReadOnlyWebTool(toolName, input.permission) ||
        isSafeReadOnlyWebExecCall(toolName, input.args)
      ) {
        return { allow: true };
      }
      const ghRedirect = evaluateImGitHubCliGuard(input.toolName, input.args, {
        triggerTier: trigger.tier,
        ...(hasGitHubAccount !== undefined ? { hasGitHubAccount } : {}),
      });
      const extraGhHint = ghRedirect?.kind === "read_redirect" ? ` ${ghRedirect.reason}` : "";
      return blockUntrustedTool(
        controller,
        trigger,
        input.context.sessionId,
        toolName,
        policy,
        `安全边界拦截：当前消息来自未授权的普通群成员，当前群友安全档位为「仅联网只读」，禁止读取本机工作区文件或执行任意终端命令（被拦截工具：${toolName}）。如需联网检索或读取公开网页，请仅使用只读联网工具，或单条只读命令 \`penguin tools search '<query>' --json\` / \`penguin tools fetch '<https://...>' --json\`；查询公开 GitHub 仓库请直接调用 \`world_call_action\`（github.repo.overview / github.pr.list / github.issue.list）。${extraGhHint}`.trim(),
      );
    }

    if (policy === "workspace_readonly") {
      if (
        (input.permission === "r" && !isExplicitlyDangerous) ||
        isSafeReadOnlyWebExecCall(toolName, input.args)
      ) {
        return { allow: true };
      }
      const ghRedirect = evaluateImGitHubCliGuard(input.toolName, input.args, {
        triggerTier: trigger.tier,
        ...(hasGitHubAccount !== undefined ? { hasGitHubAccount } : {}),
      });
      const extraGhHint = ghRedirect?.kind === "read_redirect" ? ` ${ghRedirect.reason}` : "";
      return blockUntrustedTool(
        controller,
        trigger,
        input.context.sessionId,
        toolName,
        policy,
        `安全边界拦截：当前消息来自未授权的普通群成员，当前群友安全档位为「仅允许只读查资料」，已禁止执行写入或任意命令行工具（${toolName}）。如需联网检索或抓取公开网页，请使用 \`penguin tools search '<query>' --json\` / \`penguin tools fetch '<https://...>' --json\`；查询公开 GitHub 仓库请直接调用 \`world_call_action\`。${extraGhHint}`.trim(),
      );
    }

    return blockUntrustedTool(
      controller,
      trigger,
      input.context.sessionId,
      toolName,
      policy,
      `安全边界拦截：当前消息来自未授权的普通群成员，当前群友安全档位为「纯聊天最安全」，已禁止访问本机文件、终端命令或外部工具（被拦截工具：${toolName}）。请仅基于对话上下文与已授权的群聊记录正常回答，并礼貌告知需要可信主人在电脑端操作。`,
    );
  };
}

export function isWorldPlatform(value: unknown): value is WorldPlatform {
  return (
    value === "qq" ||
    value === "feishu" ||
    value === "telegram" ||
    value === "discord" ||
    value === "wechat" ||
    value === "github"
  );
}

export function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

export const asOptBool = (val: unknown): boolean | undefined =>
  typeof val === "boolean" ? val : undefined;

export const parseOnMode = (val: unknown): WorldOnMode | undefined => {
  const s = asNonEmptyString(val);
  return s === "off" || s === "mention" || s === "all" ? s : undefined;
};

export const parseBackMode = (val: unknown): WorldBackMode | undefined => {
  const s = asNonEmptyString(val);
  return s === "off" || s === "reply" || s === "send" ? s : undefined;
};

export const parseEmitMode = (val: unknown): WorldEmitMode | undefined => {
  const s = asNonEmptyString(val);
  return s === "final" || s === "each" ? s : undefined;
};

export const parseOfflineCatchUpMode = (val: unknown): WorldOfflineCatchUpMode | undefined => {
  const s = asNonEmptyString(val);
  return s === "skip_to_now" || s === "digest_batch" || s === "replay_recent" ? s : undefined;
};

export const numProp = (description: string) => ({ type: "number" as const, description });

export const strProp = (description: string, enumValues?: readonly string[]) =>
  enumValues
    ? { type: "string" as const, enum: [...enumValues], description }
    : { type: "string" as const, description };

export const boolProp = (description: string) => ({ type: "boolean" as const, description });

export const objProp = (description: string) => ({ type: "object" as const, description });

export const resolveRequestedBy = (ctx: HostToolContext): string =>
  ctx.agentId ? `agent:${ctx.agentId}` : ctx.sessionId ? `session:${ctx.sessionId}` : "agent";

export function stripUndefined<T extends object>(obj: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out as T;
}

export function extractErrorInfo(err: unknown): { code: string; reason: string } {
  if (err && typeof err === "object") {
    const rec = err as { code?: unknown; message?: unknown };
    const code = typeof rec.code === "string" && rec.code ? rec.code : "world_operation_failed";
    const reason =
      typeof rec.message === "string" && rec.message
        ? rec.message
        : err instanceof Error
          ? err.message
          : String(err);
    return { code, reason };
  }
  return { code: "world_operation_failed", reason: String(err) };
}

function parseGitHubScopeFallback(
  scopeKey: string,
  parts: string[],
  botId: string,
): {
  platform: WorldPlatform;
  botId: string;
  chatKind: WorldChatKind;
  chatLabel: string;
  topicLabel?: string;
} | null {
  const ghParsed = parseGitHubScopePath(scopeKey);
  if (ghParsed) {
    const repoLabel = `${ghParsed.owner}/${ghParsed.repo}`;
    const chatLabel =
      ghParsed.resourceKind === "pr"
        ? `${repoLabel} #${ghParsed.number} (PR)`
        : ghParsed.resourceKind === "discussion"
          ? `${repoLabel} Discussion #${ghParsed.number}`
          : repoLabel;
    const topicLabel =
      ghParsed.resourceKind === "discussion"
        ? `Discussion #${ghParsed.number}`
        : `#${ghParsed.number}`;
    return { platform: "github", botId: ghParsed.botId, chatKind: "group", chatLabel, topicLabel };
  }
  if (parts[2] === "repo" && parts[3] && parts[4]) {
    const repoLabel = `${parts[3]}/${parts[4]}`;
    const isThreadKind =
      parts[5] === "issue" ||
      parts[5] === "pr" ||
      parts[5] === "discussion" ||
      parts[5] === "thread" ||
      parts[5] === "topic";
    const num =
      isThreadKind && parts[6]
        ? parts[5] === "discussion"
          ? `Discussion #${parts[6]}`
          : `#${parts[6]}`
        : undefined;
    return {
      platform: "github",
      botId,
      chatKind: "group",
      chatLabel: repoLabel,
      ...(num ? { topicLabel: num } : {}),
    };
  }
  if (
    parts[2] === "group" &&
    parts[3] &&
    parts[4] &&
    (parts[5] === "thread" || parts[5] === "topic") &&
    parts[6]
  ) {
    return {
      platform: "github",
      botId,
      chatKind: "group",
      chatLabel: `${parts[3]}/${parts[4]}`,
      topicLabel: `#${parts[6]}`,
    };
  }
  return null;
}

export function parseScopeFallback(scopeKey: string): {
  platform: WorldPlatform;
  botId: string;
  chatKind: WorldChatKind;
  chatLabel: string;
  topicLabel?: string;
} {
  const parts = scopeKey.split("/");
  const platform: WorldPlatform = isWorldPlatform(parts[0]) ? parts[0] : "qq";
  const botId = parts[1] || "default";
  if (platform === "github") {
    const gh = parseGitHubScopeFallback(scopeKey, parts, botId);
    if (gh) return gh;
  }
  const chatKind: WorldChatKind =
    parts[2] === "private" || parts[2] === "dm" ? "private" : "group";
  const chatId = parts[3] || scopeKey;
  const topicLabel =
    (parts[4] === "topic" || parts[4] === "thread") && parts[5] ? parts[5] : undefined;
  return {
    platform,
    botId,
    chatKind,
    chatLabel: `${PLATFORM_LABELS[platform]} ${chatKind === "private" ? "私聊" : "群聊"} ${chatId}`,
    ...(topicLabel ? { topicLabel } : {}),
  };
}

export interface ResolvedScopeTarget {
  scopeKey: string;
  platform: WorldPlatform;
  botId: string;
  chatKind: WorldChatKind;
  chatLabel: string;
  topicLabel?: string;
  primaryBinding?: WorldBindingRecord;
  scopeBindings: WorldBindingRecord[];
  discovered?: WorldDiscoveredScope;
}

export type ScopeResolution =
  | { ok: true; target: ResolvedScopeTarget }
  | {
      ok: false;
      code: string;
      reason: string;
      availableScopes: Array<{ scopeKey: string; chatLabel: string; platform: WorldPlatform }>;
    };

export function buildAvailableScopesList(
  bindings: readonly WorldBindingRecord[],
  discovered: readonly WorldDiscoveredScope[],
): Array<{ scopeKey: string; chatLabel: string; platform: WorldPlatform }> {
  const seen = new Map<string, { scopeKey: string; chatLabel: string; platform: WorldPlatform }>();
  for (const b of bindings) {
    if (!seen.has(b.scopeKey)) {
      seen.set(b.scopeKey, { scopeKey: b.scopeKey, chatLabel: b.chatLabel, platform: b.platform });
    }
  }
  for (const d of discovered) {
    if (!seen.has(d.scopeKey)) {
      seen.set(d.scopeKey, { scopeKey: d.scopeKey, chatLabel: d.chatLabel, platform: d.platform });
    }
  }
  return [...seen.values()];
}

export function materializeTarget(
  scopeKey: string,
  allBindings: readonly WorldBindingRecord[],
  discoveredList: readonly WorldDiscoveredScope[],
): ResolvedScopeTarget {
  const scopeBindings = allBindings.filter((b) => b.scopeKey === scopeKey);
  const primaryBinding = scopeBindings.find((b) => b.enabled) ?? scopeBindings[0];
  const discovered = discoveredList.find((d) => d.scopeKey === scopeKey);
  if (primaryBinding) {
    return {
      scopeKey,
      platform: primaryBinding.platform,
      botId: primaryBinding.botId,
      chatKind: primaryBinding.chatKind,
      chatLabel: primaryBinding.chatLabel,
      ...(primaryBinding.topicLabel ? { topicLabel: primaryBinding.topicLabel } : {}),
      primaryBinding,
      scopeBindings,
      ...(discovered ? { discovered } : {}),
    };
  }
  if (discovered) {
    return {
      scopeKey,
      platform: discovered.platform,
      botId: discovered.botId,
      chatKind: discovered.chatKind,
      chatLabel: discovered.chatLabel,
      ...(discovered.topicLabel ? { topicLabel: discovered.topicLabel } : {}),
      scopeBindings: [],
      discovered,
    };
  }
  const fallback = parseScopeFallback(scopeKey);
  return {
    scopeKey,
    platform: fallback.platform,
    botId: fallback.botId,
    chatKind: fallback.chatKind,
    chatLabel: fallback.chatLabel,
    ...(fallback.topicLabel ? { topicLabel: fallback.topicLabel } : {}),
    scopeBindings: [],
  };
}

export function matchLabel(
  chatLabel: string,
  topicLabel: string | undefined,
  needle: string,
  exact: boolean,
): boolean {
  const base = chatLabel.trim().toLowerCase();
  const combined = topicLabel ? `${base} / ${topicLabel.trim().toLowerCase()}` : base;
  if (exact) {
    return base === needle || combined === needle || topicLabel?.trim().toLowerCase() === needle;
  }
  return base.includes(needle) || combined.includes(needle);
}

export function resolveScopeTarget(
  opts: { scopeKey?: string; chatLabel?: string },
  worldState: WorldState,
  sessionId?: string,
): ScopeResolution {
  const allBindings = worldState.listBindings();
  const discovered = worldState.listDiscoveredScopes();
  const availableScopes = buildAvailableScopesList(allBindings, discovered);

  if (opts.scopeKey) {
    return { ok: true, target: materializeTarget(opts.scopeKey, allBindings, discovered) };
  }

  if (opts.chatLabel) {
    const needle = opts.chatLabel.trim().toLowerCase();
    const orderedBindings = [
      ...allBindings.filter((b) => sessionId && b.sessionId === sessionId && b.enabled),
      ...allBindings.filter((b) => sessionId && b.sessionId === sessionId && !b.enabled),
      ...allBindings.filter((b) => b.enabled && (!sessionId || b.sessionId !== sessionId)),
      ...allBindings.filter((b) => !b.enabled && (!sessionId || b.sessionId !== sessionId)),
    ];

    for (const exact of [true, false]) {
      const bindingHit = orderedBindings.find((b) =>
        matchLabel(b.chatLabel, b.topicLabel, needle, exact),
      );
      if (bindingHit) {
        return { ok: true, target: materializeTarget(bindingHit.scopeKey, allBindings, discovered) };
      }
      const discoveredHit = discovered.find((d) =>
        matchLabel(d.chatLabel, d.topicLabel, needle, exact),
      );
      if (discoveredHit) {
        return {
          ok: true,
          target: materializeTarget(discoveredHit.scopeKey, allBindings, discovered),
        };
      }
    }

    return {
      ok: false,
      code: "scope_not_found",
      reason: `未找到名称匹配「${opts.chatLabel}」的聊天空间，请先调用 world_list_scopes 查看可用空间。`,
      availableScopes,
    };
  }

  const autoBinding =
    (sessionId
      ? allBindings.find((b) => b.enabled && b.sessionId === sessionId) ??
        allBindings.find((b) => b.sessionId === sessionId)
      : undefined) ??
    allBindings.find((b) => b.enabled) ??
    allBindings[0];

  if (autoBinding) {
    return { ok: true, target: materializeTarget(autoBinding.scopeKey, allBindings, discovered) };
  }
  if (discovered.length > 0) {
    return { ok: true, target: materializeTarget(discovered[0]!.scopeKey, allBindings, discovered) };
  }

  return {
    ok: false,
    code: "no_scopes_available",
    reason: "当前还没有已关联或已发现的外部聊天空间，请先在 World 面板添加机器人并关联聊天。",
    availableScopes: [],
  };
}

export function* emitJsonResult(
  execCtx: ToolExecutionContext,
  payload: Record<string, unknown>,
  status: ToolResult["status"] = "completed",
): Generator<AmspRecord, ToolResult> {
  yield partialToolCallOutput({
    eventType: "delta",
    output: JSON.stringify(payload, null, 2),
    toolCallId: execCtx.toolCallId,
  });
  return { status };
}

/** Attaches a soft internal progress nudge when an active IM turn has been silent >= 40s. */
export function withSilentProgressNudge(
  controller: Pick<WorldAgentToolsController, "getSilentTurnNudge">,
  sessionId: string | undefined,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  const nudge = controller.getSilentTurnNudge?.(sessionId);
  return nudge ? { ...payload, _imProgressNudge: nudge } : payload;
}

export const failFatal = (
  execCtx: ToolExecutionContext,
  code: string,
  reason: string,
  extra?: Record<string, unknown>,
) => emitJsonResult(execCtx, { ok: false, ...extra, code, reason }, "fatal");

export const failCaught = (
  execCtx: ToolExecutionContext,
  err: unknown,
  extra?: Record<string, unknown>,
) => {
  const info = extractErrorInfo(err);
  return emitJsonResult(execCtx, { ok: false, ...extra, code: info.code, reason: info.reason });
};

export const denyUntrusted = (
  execCtx: ToolExecutionContext,
  triggerTier: string,
  reason: string,
  extra?: Record<string, unknown>,
) =>
  emitJsonResult(execCtx, {
    ok: false,
    ...extra,
    code: "untrusted_member_denied",
    triggerTier,
    reason,
  });

export const failUnresolvedScope = (
  execCtx: ToolExecutionContext,
  resolved: { code: string; reason: string; availableScopes: unknown },
) =>
  emitJsonResult(execCtx, {
    ok: false,
    code: resolved.code,
    reason: resolved.reason,
    availableScopes: resolved.availableScopes,
  });
