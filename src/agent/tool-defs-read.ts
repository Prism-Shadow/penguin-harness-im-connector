/**
 * Read-only & query World Agent Tools:
 * - world_list_scopes
 * - world_inspect_capabilities
 * - world_read_history
 * - world_explain_routing
 * - plus guide / cursor / workerStatus tools composed from `./tool-defs-status.ts`
 *
 * Strict DAG rule: MUST NOT import `./index.js` or `./tool-defs-write.js`.
 */
import type { BuiltinTool, HostToolContext } from "@prismshadow/penguin-core";
import { computeScopeIsolation } from "../capabilities/index.js";
import type {
  WorldAccountRecord,
  WorldBindingRecord,
  WorldExplainPreset,
  WorldExplainRequest,
  WorldPlatform,
  WorldRuntimeReceiverInfo,
  WorldScopeCapabilities,
  WorldScopeMessagesResponse,
} from "../shared/vocabulary.js";
import {
  asNonEmptyString,
  emitJsonResult,
  failUnresolvedScope,
  isWorldPlatform,
  PLATFORM_LABELS,
  resolveScopeTarget,
  UNRETAINED_HISTORY_NOTICE,
  VALID_EXPLAIN_PRESETS,
  withSilentProgressNudge,
  type WorldAgentToolsDeps,
} from "./tool-guard.js";
import {
  buildCursorTool,
  buildGuideTool,
  buildWorkerStatusTool,
} from "./tool-defs-status.js";

export interface ReadWorldAgentTools {
  listScopesTool: BuiltinTool;
  inspectCapabilitiesTool: BuiltinTool;
  readHistoryTool: BuiltinTool;
  explainRoutingTool: BuiltinTool;
  guideTool: BuiltinTool;
  cursorTool: BuiltinTool;
  workerStatusTool: BuiltinTool;
}

function collectBotSummaries(
  accounts: readonly WorldAccountRecord[],
  receivers: readonly WorldRuntimeReceiverInfo[],
  platformFilter?: WorldPlatform,
): Record<string, unknown>[] {
  const receiverByBot = new Map(receivers.map((r) => [`${r.platform}:${r.botId}`, r]));
  const botMap = new Map<string, Record<string, unknown>>();

  for (const acc of accounts) {
    if (platformFilter && acc.platform !== platformFilter) continue;
    const key = `${acc.platform}:${acc.botId}`;
    const receiver = receiverByBot.get(key);
    botMap.set(key, {
      name: acc.name,
      platform: acc.platform,
      platformLabel: PLATFORM_LABELS[acc.platform],
      botId: acc.botId,
      botLabel: acc.botLabel,
      agentId: acc.agentId,
      autoSession: acc.autoSession,
      defaultOn: acc.defaultOn,
      defaultBack: acc.defaultBack,
      retainHistory: acc.retainHistory,
      enabled: acc.enabled,
      online: Boolean(receiver),
      ...(receiver
        ? { mode: receiver.mode, connection: receiver.connection, scopeCount: receiver.scopeCount }
        : {}),
    });
  }
  for (const receiver of receivers) {
    if (platformFilter && receiver.platform !== platformFilter) continue;
    const key = `${receiver.platform}:${receiver.botId}`;
    if (!botMap.has(key)) {
      botMap.set(key, {
        platform: receiver.platform,
        platformLabel: PLATFORM_LABELS[receiver.platform],
        botId: receiver.botId,
        botLabel: `${PLATFORM_LABELS[receiver.platform]} Bot (${receiver.botId})`,
        enabled: true,
        online: true,
        mode: receiver.mode,
        connection: receiver.connection,
        scopeCount: receiver.scopeCount,
      });
    }
  }
  return [...botMap.values()];
}

function buildBoundScopeSummary(
  scopeKey: string,
  scopeBindings: readonly WorldBindingRecord[],
  allBindings: readonly WorldBindingRecord[],
  deps: WorldAgentToolsDeps,
  sessionId?: string,
) {
  const primary = scopeBindings.find((b) => b.enabled) ?? scopeBindings[0]!;
  const boundSessionIds = [...new Set(scopeBindings.map((b) => b.sessionId))];
  const boundToCurrentSession = Boolean(sessionId && boundSessionIds.includes(sessionId));
  const policy = deps.messagingHistory.getPolicy(scopeKey);
  return {
    scopeKey,
    platform: primary.platform,
    platformLabel: PLATFORM_LABELS[primary.platform],
    botId: primary.botId,
    chatKind: primary.chatKind,
    chatLabel: primary.chatLabel,
    ...(primary.topicLabel ? { topicLabel: primary.topicLabel } : {}),
    boundToCurrentSession,
    boundSessionIds,
    localHistoryEnabled: policy.retain || scopeBindings.some((b) => b.retainHistory),
    localHistoryCount: deps.messagingHistory.countScope(scopeKey),
    isolation: computeScopeIsolation(scopeKey, allBindings),
    bindings: scopeBindings.map((b) => ({
      name: b.name,
      sessionId: b.sessionId,
      enabled: b.enabled,
      on: b.on,
      observe: b.observe,
      back: b.back,
      emit: b.emit,
      split: b.split,
      markdown: b.markdown,
      retainHistory: b.retainHistory,
      ...(b.inboundFilter ? { inboundFilter: b.inboundFilter } : {}),
      ...(b.outboundFilter ? { outboundFilter: b.outboundFilter } : {}),
    })),
  };
}

/** Builds the `world_list_scopes` read-only inventory tool. */
export function buildListScopesTool(deps: WorldAgentToolsDeps, ctx: HostToolContext): BuiltinTool {
  const { worldState, controller } = deps;
  return {
    name: "world_list_scopes",
    definition: {
      name: "world_list_scopes",
      permission: "r",
      description:
        "列出已配置的外部聊天机器人、已关联的群聊/私聊/话题空间（高亮绑定到当前会话的空间）、新发现的未绑定空间，以及每个空间的上下文隔离状态（独立/共享/未绑定）。绝不返回任何明文密钥。\n" +
        "List connected/configured World IM bots, bound chat scopes (highlighting scopes bound to the current session), newly discovered unbound scopes, and each scope's isolation status (independent/shared/unbound). Never returns raw secrets.",
      parameters: {
        type: "object",
        properties: {
          platform: {
            type: "string",
            enum: ["qq", "feishu", "telegram", "discord", "wechat", "github"],
            description: "Optional platform filter / 可选按平台筛选",
          },
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const platformFilter = isWorldPlatform(args["platform"]) ? args["platform"] : undefined;
      const runtime = controller.status();
      const allAccounts = worldState.listAccounts();
      const allBindings = worldState.listBindings();
      const allDiscovered = worldState.listDiscoveredScopes();
      const bots = collectBotSummaries(allAccounts, runtime.activeReceivers, platformFilter);

      const bindingsByScope = new Map<string, WorldBindingRecord[]>();
      for (const b of allBindings) {
        if (platformFilter && b.platform !== platformFilter) continue;
        const list = bindingsByScope.get(b.scopeKey) ?? [];
        list.push(b);
        bindingsByScope.set(b.scopeKey, list);
      }

      const boundScopes = [...bindingsByScope.entries()]
        .map(([scopeKey, scopeBindings]) =>
          buildBoundScopeSummary(scopeKey, scopeBindings, allBindings, deps, ctx.sessionId),
        )
        .sort((a, b) => Number(b.boundToCurrentSession) - Number(a.boundToCurrentSession));

      const discoveredScopes = allDiscovered
        .filter((d) => !bindingsByScope.has(d.scopeKey))
        .filter((d) => !platformFilter || d.platform === platformFilter)
        .map((d) => ({
          scopeKey: d.scopeKey,
          platform: d.platform,
          platformLabel: PLATFORM_LABELS[d.platform],
          botId: d.botId,
          chatKind: d.chatKind,
          chatLabel: d.chatLabel,
          ...(d.topicLabel ? { topicLabel: d.topicLabel } : {}),
          messageCount: d.messageCount,
          lastSeenAt: d.lastSeenAt,
          whitelistHint: d.whitelistHint,
          isolation: computeScopeIsolation(d.scopeKey, allBindings),
        }));

      const currentSessionScopes = boundScopes
        .filter((s) => s.boundToCurrentSession)
        .map((s) => s.scopeKey);

      return yield* emitJsonResult(execCtx, {
        ok: true,
        currentSessionId: ctx.sessionId ?? null,
        currentSessionScopes,
        runtime: {
          online: runtime.online,
          activeReceiverCount: runtime.activeReceivers.length,
          bindingCount: runtime.bindingCount,
          accountCount: runtime.accountCount,
        },
        bots,
        boundScopes,
        discoveredScopes,
      });
    },
  };
}

function summarizeLocalRules(binding: WorldBindingRecord) {
  return {
    wakeupRule:
      binding.on === "all"
        ? "每句都回"
        : binding.on === "off" || binding.observe
          ? "仅旁听（不插嘴）"
          : "被 @ 才回复",
    inboundReplyRule:
      binding.back === "off"
        ? "不自动发回"
        : binding.back === "send"
          ? "发新消息到群里"
          : "引用原消息回复",
    allowProactiveTool: binding.allowProactiveTool !== false,
    syncDesktopOutput: binding.syncDesktopOutput === true,
    retainHistory: binding.retainHistory,
    ...(binding.inboundFilter ? { inboundFilter: binding.inboundFilter } : {}),
    ...(binding.outboundFilter ? { outboundFilter: binding.outboundFilter } : {}),
  };
}

/** Builds the `world_inspect_capabilities` live capability matrix inspection tool. */
export function buildInspectCapabilitiesTool(
  deps: WorldAgentToolsDeps,
  ctx: HostToolContext,
): BuiltinTool {
  const { worldState, messagingHistory, controller } = deps;
  return {
    name: "world_inspect_capabilities",
    definition: {
      name: "world_inspect_capabilities",
      permission: "r",
      description:
        "检查指定聊天空间（或自动匹配当前会话关联空间）的实时能力矩阵（allowed 可用 / locked 未开通 / unsupported 平台不支持、白话原因、unlockHint 开通方式、回复时间窗 ttlMs）、隔离状态和平台提示。\n" +
        "Inspect the live dynamic capability matrix (allowed/locked/unsupported, plain-Chinese reasons, unlockHint, reply window ttlMs), isolation state, and platform hint for a scope (auto-resolving the current session's bound scope if omitted).",
      parameters: {
        type: "object",
        properties: {
          scopeKey: {
            type: "string",
            description: "Target scopeKey (optional; auto-resolves from current session if omitted)",
          },
          chatLabel: {
            type: "string",
            description: "Target chat/group name to match (optional)",
          },
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const resolved = resolveScopeTarget(
        { scopeKey: asNonEmptyString(args["scopeKey"]), chatLabel: asNonEmptyString(args["chatLabel"]) },
        worldState,
        ctx.sessionId,
      );
      if (!resolved.ok) return yield* failUnresolvedScope(execCtx, resolved);

      const { target } = resolved;
      const allBindings = worldState.listBindings();
      const historyPolicy = messagingHistory.getPolicy(target.scopeKey);
      const localHistoryCount = messagingHistory.countScope(target.scopeKey);
      const binding = target.primaryBinding;

      const capabilities: WorldScopeCapabilities = {
        mentionOnly: binding ? binding.on === "mention" : true,
        observeAll: binding ? binding.on === "all" || binding.observe : false,
        proactiveSend: binding ? binding.enabled && binding.back === "send" : false,
        localHistoryEnabled: historyPolicy.retain || binding?.retainHistory === true,
        localHistoryCount,
      };

      const livePerms = controller.getScopePlatformPermissions?.(target.scopeKey);
      const capabilityMatrix = controller.buildScopeCapabilityMatrix({
        platform: target.platform,
        chatKind: target.chatKind,
        ...(target.topicLabel ? { topicLabel: target.topicLabel } : {}),
        capabilities,
        ...(binding ? { binding } : {}),
        ...(livePerms ? { platformPermissions: livePerms } : {}),
      });
      const guide = controller.getSetupGuides()[target.platform];

      return yield* emitJsonResult(execCtx, {
        ok: true,
        scopeKey: target.scopeKey,
        platform: target.platform,
        platformLabel: PLATFORM_LABELS[target.platform],
        botId: target.botId,
        chatKind: target.chatKind,
        chatLabel: target.chatLabel,
        ...(target.topicLabel ? { topicLabel: target.topicLabel } : {}),
        boundToCurrentSession: Boolean(
          ctx.sessionId && target.scopeBindings.some((b) => b.sessionId === ctx.sessionId),
        ),
        binding: binding
          ? {
              name: binding.name,
              sessionId: binding.sessionId,
              enabled: binding.enabled,
              on: binding.on,
              observe: binding.observe,
              back: binding.back,
              emit: binding.emit,
              split: binding.split,
              markdown: binding.markdown,
              retainHistory: binding.retainHistory,
              allowProactiveTool: binding.allowProactiveTool !== false,
              syncDesktopOutput: binding.syncDesktopOutput === true,
              ...(binding.inboundFilter ? { inboundFilter: binding.inboundFilter } : {}),
              ...(binding.outboundFilter ? { outboundFilter: binding.outboundFilter } : {}),
            }
          : null,
        ...(livePerms ? { platformPermissions: livePerms } : {}),
        localRules: binding ? summarizeLocalRules(binding) : null,
        isolation: computeScopeIsolation(target.scopeKey, allBindings),
        capabilities,
        capabilityMatrix,
        platformHint: guide
          ? {
              displayName: guide.displayName,
              friendlyHint: guide.friendlyHint,
              capabilitiesSummary: guide.capabilitiesSummary,
            }
          : { displayName: PLATFORM_LABELS[target.platform], friendlyHint: "", capabilitiesSummary: [] },
      });
    },
  };
}

function compactHistoryMessagesForTool(
  messages: WorldScopeMessagesResponse["messages"],
): Array<Record<string, unknown>> {
  return messages.map((m) => ({
    id: m.id,
    eventId: m.eventId,
    senderId: m.senderId,
    ...(m.senderLabel ? { senderLabel: m.senderLabel } : {}),
    direction: m.direction,
    body: m.body,
    ...(m.attachments && m.attachments.length > 0 ? { attachments: m.attachments } : {}),
    createdAtMs: m.createdAtMs,
  }));
}

function formatControllerHistoryPayload(
  scopeKey: string,
  chatLabel: string,
  targetPlatform: string,
  queried: WorldScopeMessagesResponse,
): Record<string, unknown> {
  const latestSeq =
    typeof queried.latestSeq === "number" && Number.isFinite(queried.latestSeq)
      ? queried.latestSeq
      : queried.messages.reduce((max, m) => Math.max(max, m.id), 0);
  const platform = queried.messages[0]?.platform ?? targetPlatform;
  const compactMessages = compactHistoryMessagesForTool(queried.messages);
  if (queried.source === "remote") {
    return {
      ok: true,
      source: "remote",
      sourceLabel: queried.sourceLabel ?? "平台远端历史",
      coverage: queried.coverage,
      complete: queried.complete,
      scopeKey,
      ...(platform ? { platform } : {}),
      chatLabel,
      retained: true,
      count: queried.count,
      latestSeq,
      returned: compactMessages.length,
      messages: compactMessages,
      ...(queried.notice ? { notice: queried.notice } : {}),
    };
  }
  const remoteErrExtra = queried.remoteErrorCode
    ? {
        remoteFetchFailed: true,
        remoteErrorCode: queried.remoteErrorCode,
        ...(queried.remoteErrorMessage ? { remoteErrorMessage: queried.remoteErrorMessage } : {}),
      }
    : {};
  if (!queried.retained) {
    const noteText = queried.notice || UNRETAINED_HISTORY_NOTICE;
    return {
      ok: true,
      source: "local_db",
      sourceLabel: queried.sourceLabel ?? "未开启记录",
      coverage: "partial",
      complete: false,
      scopeKey,
      chatLabel,
      retained: false,
      count: 0,
      latestSeq,
      messages: [],
      message: noteText,
      note: noteText,
      ...(queried.notice ? { notice: queried.notice } : {}),
      ...remoteErrExtra,
    };
  }
  return {
    ok: true,
    source: "local_db",
    sourceLabel: queried.sourceLabel ?? "本机局部记录",
    coverage: "partial",
    complete: false,
    scopeKey,
    ...(platform ? { platform } : {}),
    chatLabel,
    retained: true,
    count: queried.count,
    latestSeq,
    returned: compactMessages.length,
    messages: compactMessages,
    ...(queried.notice ? { notice: queried.notice, note: queried.notice } : {}),
    ...remoteErrExtra,
  };
}

/** Builds the `world_read_history` Active Pull message history tool. */
export function buildReadHistoryTool(deps: WorldAgentToolsDeps, ctx: HostToolContext): BuiltinTool {
  const { worldState, messagingHistory, controller } = deps;
  return {
    name: "world_read_history",
    definition: {
      name: "world_read_history",
      permission: "r",
      description:
        "【① 主动接收 / Active Pull（与 Binding 解耦）】按需读取任意指定聊天空间（不要求该空间已建立 Session 绑定，且不受被动入站过滤脚本影响）的平台远端历史或已授权本机记录，支持按单调 seq 增量拉取（sinceSeq / beforeSeq）并返回最新序号 latestSeq。如果该空间未开启本机聊天记录且无远端接口，会明确返回 retained: false，此时严禁编造历史内容；如果返回包含 remoteFetchFailed / remoteErrorCode / remoteErrorMessage，必须向用户如实转述远端拉取失败的真实原因（如目标已删除 404/NOT_FOUND、缺少平台权限 403、机器人离线等），严禁猜测平台不支持远端拉取或误导用户开启本机记录。\n" +
        "Active Pull (decoupled from Session Binding and unaffected by passive inbound filters): read authorized local or remote message history for any target scope (default limit 20, max 100) with monotonic sequence cursor pagination (sinceSeq / beforeSeq) and latestSeq. If remoteFetchFailed is true, report remoteErrorCode/remoteErrorMessage verbatim instead of claiming remote history is unsupported.",
      parameters: {
        type: "object",
        properties: {
          scopeKey: {
            type: "string",
            description: "Target scopeKey (optional; auto-resolves from current session if omitted)",
          },
          chatLabel: {
            type: "string",
            description: "Target chat/group name to match (optional)",
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 100,
            description: "Maximum number of recent messages to return (default 20, max 100)",
          },
          sinceSeq: {
            type: "integer",
            minimum: 0,
            description:
              "Optional exclusive lower-bound local message sequence ID (returns messages with id > sinceSeq in ascending order) / 增量起始游标 seq（返回 id > sinceSeq 的消息）",
          },
          beforeSeq: {
            type: "integer",
            minimum: 1,
            description:
              "Optional exclusive upper-bound local message sequence ID (returns messages with id < beforeSeq) / 向上翻页截止游标 seq（返回 id < beforeSeq 的消息）",
          },
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const resolved = resolveScopeTarget(
        { scopeKey: asNonEmptyString(args["scopeKey"]), chatLabel: asNonEmptyString(args["chatLabel"]) },
        worldState,
        ctx.sessionId,
      );
      if (!resolved.ok) return yield* failUnresolvedScope(execCtx, resolved);

      const rawLimit = args["limit"];
      const limit =
        typeof rawLimit === "number" && Number.isFinite(rawLimit)
          ? Math.max(1, Math.min(100, Math.floor(rawLimit)))
          : 20;
      const rawSinceSeq = args["sinceSeq"];
      const sinceSeq =
        typeof rawSinceSeq === "number" && Number.isFinite(rawSinceSeq)
          ? Math.max(0, Math.floor(rawSinceSeq))
          : undefined;
      const rawBeforeSeq = args["beforeSeq"];
      const beforeSeq =
        typeof rawBeforeSeq === "number" && Number.isFinite(rawBeforeSeq)
          ? Math.max(1, Math.floor(rawBeforeSeq))
          : undefined;

      const queryOpts = {
        limit,
        ...(sinceSeq !== undefined ? { sinceSeq } : {}),
        ...(beforeSeq !== undefined ? { beforeSeq } : {}),
      };

      const { target } = resolved;
      const historyReader = controller.getScopeHistory ?? controller.readScopeHistory;
      if (historyReader) {
        const queried = await historyReader.call(controller, target.scopeKey, queryOpts);
        return yield* emitJsonResult(
          execCtx,
          withSilentProgressNudge(
            controller,
            ctx.sessionId,
            formatControllerHistoryPayload(target.scopeKey, target.chatLabel, target.platform, queried),
          ),
        );
      }

      const queried = messagingHistory.query(target.scopeKey, queryOpts);
      const latestSeq =
        typeof queried.latestSeq === "number" && Number.isFinite(queried.latestSeq)
          ? queried.latestSeq
          : 0;
      if (!queried.retained) {
        return yield* emitJsonResult(execCtx, {
          ok: true,
          source: "local_db",
          coverage: "partial",
          complete: false,
          scopeKey: target.scopeKey,
          chatLabel: target.chatLabel,
          retained: false,
          count: 0,
          latestSeq,
          messages: [],
          message: UNRETAINED_HISTORY_NOTICE,
          note: UNRETAINED_HISTORY_NOTICE,
        });
      }
      const compactFallbackMessages = compactHistoryMessagesForTool(queried.messages);
      return yield* emitJsonResult(execCtx, {
        ok: true,
        source: "local_db",
        coverage: "partial",
        complete: false,
        scopeKey: target.scopeKey,
        platform: target.platform,
        chatLabel: target.chatLabel,
        retained: true,
        count: queried.count,
        latestSeq,
        returned: compactFallbackMessages.length,
        messages: compactFallbackMessages,
      });
    },
  };
}

/** Builds the `world_explain_routing` zero-side-effect explain simulation tool. */
export function buildExplainRoutingTool(
  deps: WorldAgentToolsDeps,
  ctx: HostToolContext,
): BuiltinTool {
  const { worldState, controller } = deps;
  return {
    name: "world_explain_routing",
    definition: {
      name: "world_explain_routing",
      permission: "r",
      description:
        "零副作用模拟解释一条外部平台消息或预设场景将如何匹配当前挂载规则、兼容性检查与可用动作（不会触发真实回复或写入）。\n" +
        "Run a zero-side-effect routing and capability explain simulation for a preset or custom scope/platform/text/mention event.",
      parameters: {
        type: "object",
        properties: {
          preset: {
            type: "string",
            enum: [
              "plain_group",
              "mention_group",
              "rich_parts",
              "channel_button",
              "topic_button",
              "board_event",
            ],
            description: "Built-in simulation preset (optional)",
          },
          scopeKey: {
            type: "string",
            description: "Target scopeKey to simulate against (optional)",
          },
          chatLabel: {
            type: "string",
            description: "Target chat/group name to resolve scopeKey (optional)",
          },
          platform: {
            type: "string",
            enum: ["qq", "feishu", "telegram", "discord", "wechat", "github", "board"],
            description: "Platform to simulate (optional)",
          },
          text: {
            type: "string",
            description: "Simulated message text (optional)",
          },
          mentioned: {
            type: "boolean",
            description: "Whether the bot was @-mentioned (optional)",
          },
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const rawPreset = asNonEmptyString(args["preset"]);
      const preset =
        rawPreset && VALID_EXPLAIN_PRESETS.has(rawPreset as WorldExplainPreset)
          ? (rawPreset as WorldExplainPreset)
          : undefined;
      const explicitScopeKey = asNonEmptyString(args["scopeKey"]);
      const explicitChatLabel = asNonEmptyString(args["chatLabel"]);
      const rawPlatform = asNonEmptyString(args["platform"]);
      const platform: WorldPlatform | "board" | undefined =
        rawPlatform === "board" ? "board" : isWorldPlatform(rawPlatform) ? rawPlatform : undefined;
      const text = typeof args["text"] === "string" ? args["text"] : undefined;
      const mentioned = typeof args["mentioned"] === "boolean" ? args["mentioned"] : undefined;

      let scopeKey = explicitScopeKey;
      let resolvedPlatform: WorldPlatform | "board" | undefined = platform;
      if (!scopeKey && explicitChatLabel) {
        const res = resolveScopeTarget({ chatLabel: explicitChatLabel }, worldState, ctx.sessionId);
        if (!res.ok) return yield* failUnresolvedScope(execCtx, res);
        scopeKey = res.target.scopeKey;
        resolvedPlatform = resolvedPlatform ?? res.target.platform;
      } else if (!scopeKey && !preset && !resolvedPlatform) {
        const res = resolveScopeTarget({}, worldState, ctx.sessionId);
        if (res.ok) {
          scopeKey = res.target.scopeKey;
          resolvedPlatform = res.target.platform;
        }
      }

      const req: WorldExplainRequest = {
        ...(preset ? { preset } : {}),
        ...(scopeKey ? { scopeKey } : {}),
        ...(resolvedPlatform ? { platform: resolvedPlatform } : {}),
        ...(text !== undefined ? { text } : {}),
        ...(mentioned !== undefined ? { mentioned } : {}),
      };

      const explanation = controller.explainEvent(req);
      return yield* emitJsonResult(execCtx, { ok: true, ...explanation });
    },
  };
}

/** Composes all 7 read-side World Agent tools. */
export function createReadWorldAgentTools(
  deps: WorldAgentToolsDeps,
  ctx: HostToolContext,
): ReadWorldAgentTools {
  return {
    listScopesTool: buildListScopesTool(deps, ctx),
    inspectCapabilitiesTool: buildInspectCapabilitiesTool(deps, ctx),
    readHistoryTool: buildReadHistoryTool(deps, ctx),
    explainRoutingTool: buildExplainRoutingTool(deps, ctx),
    guideTool: buildGuideTool(),
    cursorTool: buildCursorTool(deps, ctx),
    workerStatusTool: buildWorkerStatusTool(deps),
  };
}
