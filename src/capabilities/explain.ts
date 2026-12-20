/**
 * Side-Effect-Free Routing & Capability Explain evaluator.
 *
 * Pure simulation: zero DB writes, zero inbox writes, zero tasks, zero outbound sends.
 */

import type {
  WorldAccountRecord,
  WorldBindingRecord,
  WorldCompatibilityResult,
  WorldConsumerManifest,
  WorldExplainAction,
  WorldExplainMatch,
  WorldExplainPreset,
  WorldExplainRequest,
  WorldExplainResponse,
  WorldMessagePart,
  WorldPlatformManifest,
} from "../shared/vocabulary.js";
import { getConsumerManifest, getPlatformManifest } from "./manifests.js";
import {
  checkBindingCompatibility,
  defaultReplyTtlMs,
  inferResourceKind,
} from "./compatibility-core.js";

export interface ExplainEvaluationContext {
  bindings: readonly WorldBindingRecord[];
  accounts: readonly WorldAccountRecord[];
  isHistoryRetained: (scopeKey: string) => boolean;
}

interface ResolvedScenario {
  platform: string;
  kind: string;
  eventType: "message.created" | "interaction.created";
  version: number;
  mentioned: boolean;
  text: string;
  parts: WorldMessagePart[];
  topicLabel?: string;
  interactionId?: string;
  action?: string;
}

interface ScenarioDefaults {
  platform: string;
  kind: string;
  topic?: string;
}

type PresetScenarioBuilder = (req: WorldExplainRequest, ctx: ScenarioDefaults) => ResolvedScenario;

const PRESET_SCENARIO_BUILDERS: Record<WorldExplainPreset, PresetScenarioBuilder> = {
  plain_group: (req, ctx) => ({
    platform: ctx.platform,
    kind: "group",
    eventType: "message.created",
    version: ctx.topic ? 2 : 1,
    mentioned: req.mentioned ?? false,
    text: req.text?.trim() || "大家好，今天版本准备得怎么样？",
    parts: req.parts ?? [],
    ...(ctx.topic ? { topicLabel: ctx.topic } : {}),
  }),
  mention_group: (req, ctx) => ({
    platform: ctx.platform,
    kind: "group",
    eventType: "message.created",
    version: ctx.topic ? 2 : 1,
    mentioned: req.mentioned ?? true,
    text: req.text?.trim() || "请帮我汇总今天的发布进展",
    parts: req.parts ?? [],
    ...(ctx.topic ? { topicLabel: ctx.topic } : {}),
  }),
  rich_parts: (req, ctx) => {
    const text = req.text?.trim() || "请核对发版清单并通知测试群";
    const parts: WorldMessagePart[] =
      req.parts && req.parts.length > 0
        ? req.parts
        : [{ type: "mention", target: "bot" }, { type: "text", text }];
    return {
      platform: ctx.platform,
      kind: "group",
      eventType: "message.created",
      version: ctx.topic ? 2 : 1,
      mentioned: req.mentioned ?? true,
      text,
      parts,
      ...(ctx.topic ? { topicLabel: ctx.topic } : {}),
    };
  },
  channel_button: (req, ctx) => ({
    platform: ctx.platform,
    kind: "group",
    eventType: "interaction.created",
    version: 2,
    mentioned: true,
    text: req.text?.trim() || "点击交互按钮：批准执行",
    parts: req.parts ?? [],
    interactionId: req.interactionId ?? "int_preview_channel_btn",
    action: req.action ?? "button.confirm",
  }),
  topic_button: (req, ctx) => ({
    platform: ctx.platform,
    kind: "group",
    eventType: "interaction.created",
    version: 2,
    mentioned: true,
    text: req.text?.trim() || "话题内点击交互按钮：批准执行",
    parts: req.parts ?? [],
    topicLabel: ctx.topic || "发布话题",
    interactionId: req.interactionId ?? "int_preview_topic_btn",
    action: req.action ?? "button.confirm",
  }),
  board_event: (req) => ({
    platform: "board",
    kind: "board",
    eventType: "message.created",
    version: 2,
    mentioned: false,
    text: req.text?.trim() || "看板卡片 #42 状态变更为已发布",
    parts: req.parts ?? [],
  }),
};

function resolveExplainScenario(
  req: WorldExplainRequest,
  targetBinding?: WorldBindingRecord,
): ResolvedScenario {
  const ctx: ScenarioDefaults = {
    platform: req.platform ?? targetBinding?.platform ?? "discord",
    kind: req.chatKind ?? targetBinding?.chatKind ?? "group",
    topic: req.topicLabel ?? targetBinding?.topicLabel,
  };
  if (req.preset && req.preset in PRESET_SCENARIO_BUILDERS) {
    return PRESET_SCENARIO_BUILDERS[req.preset](req, ctx);
  }

  const eventType = req.eventType ?? "message.created";
  const parts = Array.isArray(req.parts) ? req.parts : [];
  const kind = inferResourceKind({
    chatKind: ctx.kind,
    scopeKey: req.scopeKey,
    platform: ctx.platform,
  });
  const version =
    req.eventVersion ??
    (eventType === "interaction.created" || ctx.topic || kind === "board" ? 2 : 1);

  return {
    platform: ctx.platform,
    kind,
    eventType,
    version,
    mentioned: req.mentioned ?? (kind === "private" || eventType === "interaction.created"),
    text: req.text?.trim() || "测试预演消息",
    parts,
    ...(ctx.topic ? { topicLabel: ctx.topic } : {}),
    ...(req.interactionId ? { interactionId: req.interactionId } : {}),
    ...(req.action ? { action: req.action } : {}),
  };
}

function buildReplyExplainAction(
  scenario: ResolvedScenario,
  platformManifest: WorldPlatformManifest,
  anyMatchedBinding: boolean,
  anyMatchedAllowsReply: boolean,
  ttlMs: number,
): WorldExplainAction {
  const canReplyPlatform =
    !platformManifest.readOnly &&
    (platformManifest.requiredActions.includes("reply") ||
      platformManifest.optionalActions.includes("reply")) &&
    scenario.kind !== "board";
  if (!canReplyPlatform) {
    return {
      name: "reply",
      available: false,
      reason: platformManifest.readOnly
        ? `平台「${platformManifest.platform}」为只读适配器，不包含原处回复动作。`
        : "当前资源类型不支持原处回复动作。",
    };
  }
  if (anyMatchedBinding && !anyMatchedAllowsReply) {
    return {
      name: "reply",
      available: false,
      reason: "命中的挂载规则均设置为「不自动发 (back=off)」，已关闭原处回复。",
      ttlMs,
    };
  }
  return {
    name: "reply",
    available: true,
    reason: "可在原消息窗口内直接回复（过期后绝不静默降级为主动发送）。",
    ttlMs,
  };
}

function buildSendExplainAction(
  scenario: ResolvedScenario,
  platformManifest: WorldPlatformManifest,
  anyMatchedAllowsSend: boolean,
): WorldExplainAction {
  const platformSupportsSend =
    !platformManifest.readOnly &&
    (platformManifest.optionalActions.includes("send") ||
      platformManifest.requiredActions.includes("send"));
  if (!platformSupportsSend) {
    return {
      name: "send",
      available: false,
      reason:
        scenario.platform === "qq"
          ? "QQ 群聊受主动推送窗口限制，默认不可无授权主动发送，请使用原处回复。"
          : scenario.platform === "board"
            ? "只读看板适配器不支持主动发送。"
            : `平台「${scenario.platform}」未声明独立主动发送能力。`,
    };
  }
  return {
    name: "send",
    available: true,
    reason: anyMatchedAllowsSend
      ? "平台与当前挂载均允许独立主动发送（需在发送前通过目标与账号指纹核对）。"
      : "平台支持主动发送（若原处回复过期，仍需独立授权或切换至独立输出模式）。",
  };
}

function buildExplainActions(params: {
  scenario: ResolvedScenario;
  platformManifest: WorldPlatformManifest;
  consumerManifest: WorldConsumerManifest;
  targetScopeKey?: string;
  hasParts: boolean;
  anyMatchedBinding: boolean;
  anyMatchedAllowsReply: boolean;
  anyMatchedAllowsSend: boolean;
  isHistoryRetained: (scopeKey: string) => boolean;
}): WorldExplainAction[] {
  const {
    scenario,
    platformManifest,
    consumerManifest,
    targetScopeKey,
    hasParts,
    anyMatchedBinding,
    anyMatchedAllowsReply,
    anyMatchedAllowsSend,
    isHistoryRetained,
  } = params;

  const ttlMs = defaultReplyTtlMs(scenario.platform, scenario.eventType);
  const actions: WorldExplainAction[] = [
    buildReplyExplainAction(scenario, platformManifest, anyMatchedBinding, anyMatchedAllowsReply, ttlMs),
    buildSendExplainAction(scenario, platformManifest, anyMatchedAllowsSend),
  ];

  const platformSupportsInteraction = platformManifest.supportedEvents.some(
    (e) => e.type === "interaction.created",
  );
  if (scenario.eventType === "interaction.created") {
    actions.push({
      name: "interaction.ack",
      available: platformSupportsInteraction && consumerManifest.supportsInteractions !== false,
      reason: platformSupportsInteraction
        ? "当前为交互事件，可使用幂等交互编号与视图版本号安全确认审批或回执。"
        : `平台「${scenario.platform}」不支持原生交互按钮回调，请使用文本回退指令（/confirm 或 /approve）。`,
      ...(platformSupportsInteraction ? { ttlMs } : {}),
    });
  } else {
    actions.push({
      name: "interaction.ack",
      available: false,
      reason: "仅在按钮点击等交互事件（interaction.created）中可用；普通文本消息可使用 /confirm 回退。",
    });
  }

  const supportsReaction = platformManifest.platformSpecificActions.includes("reaction.add");
  actions.push({
    name: "reaction.add",
    available: supportsReaction && scenario.eventType === "message.created",
    reason: !supportsReaction
      ? `平台「${scenario.platform}」未声明表情回应（reaction.add）专有能力。`
      : scenario.eventType !== "message.created"
        ? "表情回应仅适用于消息事件（message.created）。"
        : "平台支持对原消息添加表情回应（如已读/完成标记）。",
  });

  const scopeRetained = targetScopeKey ? isHistoryRetained(targetScopeKey) : false;
  actions.push({
    name: "history.read",
    available: scopeRetained,
    reason: scopeRetained
      ? "目标空间已授权开启本机局部历史，可安全查询最近本地记录。"
      : targetScopeKey
        ? "目标空间未开启本机局部历史授权（默认关闭），无法读取本地历史。"
        : "未指定具体空间或目标空间未开启本机局部历史授权。",
  });

  if (hasParts) {
    actions.push({
      name: "parts.preserve",
      available: consumerManifest.supportsParts !== false,
      reason:
        consumerManifest.supportsParts !== false
          ? `消息链包含 ${scenario.parts.length} 个分段，消费者将完整保留提及与分段顺序。`
          : "当前消费者不支持结构化 parts，消息链将降级为纯文本。",
    });
  }

  return actions;
}

function evaluateSingleBindingMatch(params: {
  binding: WorldBindingRecord;
  scenario: ResolvedScenario;
  targetScopeKey?: string;
  hasParts: boolean;
  consumer?: string;
}): WorldExplainMatch {
  const { binding: b, scenario, targetScopeKey, hasParts, consumer } = params;
  const compat = checkBindingCompatibility({
    platform: scenario.platform,
    scopeKey: targetScopeKey ?? b.scopeKey,
    resourceKind: scenario.kind,
    topicLabel: scenario.topicLabel ?? b.topicLabel,
    on: b.on,
    observe: b.observe,
    back: b.back,
    eventType: scenario.eventType,
    eventVersion: scenario.version,
    hasParts,
    consumer,
  });

  if (targetScopeKey && b.scopeKey !== targetScopeKey) {
    return {
      bindingName: b.name,
      sessionId: b.sessionId,
      decision: "skipped",
      code: "scope_mismatch",
      reason: `该挂载属于「${b.chatLabel}」，与本次预演选定的目标空间不一致。`,
      compatibility: compat,
    };
  }
  if (!targetScopeKey && scenario.platform !== "board" && b.platform !== scenario.platform) {
    return {
      bindingName: b.name,
      sessionId: b.sessionId,
      decision: "skipped",
      code: "platform_mismatch",
      reason: `该挂载属于 ${b.platform} 平台，与本次预演平台（${scenario.platform}）不同。`,
      compatibility: compat,
    };
  }
  if (compat.status === "incompatible") {
    return {
      bindingName: b.name,
      sessionId: b.sessionId,
      decision: "incompatible",
      code: compat.code,
      reason: compat.reason,
      compatibility: compat,
    };
  }
  if (!b.enabled) {
    return {
      bindingName: b.name,
      sessionId: b.sessionId,
      decision: "skipped",
      code: "binding_disabled",
      reason: "该挂载规则已暂停（开关未启用），不会接收消息。",
      compatibility: compat,
    };
  }
  if (b.on === "off") {
    return {
      bindingName: b.name,
      sessionId: b.sessionId,
      decision: "skipped",
      code: b.observe ? "observe_only" : "inbound_off",
      reason: b.observe
        ? "规则设为「仅观察」模式：只静默记录上下文（若开启历史），不唤醒会话。"
        : "规则已关闭入站接收（on=off），跳过处理。",
      compatibility: compat,
    };
  }
  if (
    scenario.kind === "group" &&
    b.on === "mention" &&
    !scenario.mentioned &&
    scenario.eventType !== "interaction.created"
  ) {
    return {
      bindingName: b.name,
      sessionId: b.sessionId,
      decision: "skipped",
      code: "not_mentioned",
      reason: "当前规则为「被 @ 唤醒」，而本次模拟消息未提及机器人，因此跳过唤醒。",
      compatibility: compat,
    };
  }

  const matchReason =
    scenario.eventType === "interaction.created"
      ? `交互事件命中「${b.chatLabel}」，将通过幂等与视图版本校验后执行审批或交互逻辑。`
      : hasParts
        ? `带 ${scenario.parts.length} 段结构化消息链（parts）命中「${b.chatLabel}」，将保留分段并唤醒会话。`
        : b.on === "all"
          ? `命中「${b.chatLabel}」的全量接收规则，将立即唤醒关联会话。`
          : `命中「${b.chatLabel}」的 @ 唤醒规则，将立即唤醒关联会话。`;

  return {
    bindingName: b.name,
    sessionId: b.sessionId,
    decision: "matched",
    code: "ok",
    reason: matchReason,
    compatibility: compat,
  };
}

function evaluateAutoSessionAccountMatches(params: {
  accounts: readonly WorldAccountRecord[];
  scenario: ResolvedScenario;
  eventCompat: WorldCompatibilityResult;
}): { matches: WorldExplainMatch[]; allowsReply: boolean; allowsSend: boolean } {
  const { accounts, scenario, eventCompat } = params;
  const matches: WorldExplainMatch[] = [];
  let allowsReply = false;
  let allowsSend = false;

  for (const acc of accounts) {
    if (!acc.enabled || !acc.autoSession) continue;
    if (scenario.platform !== "board" && acc.platform !== scenario.platform) continue;

    if (eventCompat.status === "incompatible") {
      matches.push({
        bindingName: `整号自动建会话 · ${acc.name}`,
        decision: "incompatible",
        code: eventCompat.code,
        reason: eventCompat.reason,
        compatibility: eventCompat,
      });
      continue;
    }

    const qualifies =
      scenario.kind === "private" ||
      scenario.mentioned ||
      acc.defaultOn === "all" ||
      scenario.eventType === "interaction.created";
    if (!qualifies) {
      matches.push({
        bindingName: `整号自动建会话 · ${acc.name}`,
        decision: "skipped",
        code: "not_mentioned",
        reason: `整号规则（Agent：${acc.agentId}）默认仅在私聊或被 @ 时自动建会话，本次未提及机器人。`,
        compatibility: eventCompat,
      });
      continue;
    }

    allowsReply = acc.defaultBack !== "off";
    allowsSend = acc.defaultBack === "send";
    matches.push({
      bindingName: `整号自动建会话 · ${acc.name}`,
      decision: "matched",
      code: "auto_session",
      reason: `命中整号自动建会话规则（Agent：${acc.agentId}），真实消息到达时将自动创建独立会话并绑定。`,
      compatibility: eventCompat,
    });
  }

  return { matches, allowsReply, allowsSend };
}

/**
 * Side-Effect-Free Routing & Capability Explain.
 * Pure evaluation: zero DB writes, zero inbox writes, zero tasks, zero outbound sends.
 */
export function evaluateExplain(
  req: WorldExplainRequest,
  ctx: ExplainEvaluationContext,
): WorldExplainResponse {
  const targetScopeKey = req.scopeKey?.trim() || undefined;
  const targetBinding = targetScopeKey
    ? ctx.bindings.find((b) => b.scopeKey === targetScopeKey)
    : undefined;
  const scenario = resolveExplainScenario(req, targetBinding);
  const platformManifest = getPlatformManifest(scenario.platform);
  const consumerManifest = getConsumerManifest(req.consumer);
  const hasParts = scenario.parts.length > 0;

  const matches: WorldExplainMatch[] = [];
  let anyMatchedBinding = false;
  let anyMatchedAllowsReply = false;
  let anyMatchedAllowsSend = false;

  for (const binding of ctx.bindings) {
    const match = evaluateSingleBindingMatch({
      binding,
      scenario,
      targetScopeKey,
      hasParts,
      consumer: req.consumer,
    });
    matches.push(match);
    if (match.decision === "matched") {
      anyMatchedBinding = true;
      if (binding.back !== "off") anyMatchedAllowsReply = true;
      if (binding.back === "send") anyMatchedAllowsSend = true;
    }
  }

  const eventCompat = checkBindingCompatibility({
    platform: scenario.platform,
    scopeKey: targetScopeKey,
    resourceKind: scenario.kind,
    topicLabel: scenario.topicLabel,
    back: platformManifest.readOnly ? "off" : "reply",
    eventType: scenario.eventType,
    eventVersion: scenario.version,
    hasParts,
    consumer: req.consumer,
  });

  if (!anyMatchedBinding) {
    const auto = evaluateAutoSessionAccountMatches({
      accounts: ctx.accounts,
      scenario,
      eventCompat,
    });
    matches.push(...auto.matches);
    if (auto.allowsReply) anyMatchedAllowsReply = true;
    if (auto.allowsSend) anyMatchedAllowsSend = true;
  }

  if (matches.length === 0) {
    matches.push(
      eventCompat.status === "incompatible"
        ? {
            bindingName: "默认 IM 消费者校验",
            decision: "incompatible",
            code: eventCompat.code,
            reason: eventCompat.reason,
            compatibility: eventCompat,
          }
        : {
            bindingName: "当前空间暂无挂载",
            decision: "skipped",
            code: "unbound",
            reason: "当前没有匹配的空间挂载或整号自动建会话规则，真实事件到达时会被安全忽略。",
            compatibility: eventCompat,
          },
    );
  }

  const actions = buildExplainActions({
    scenario,
    platformManifest,
    consumerManifest,
    targetScopeKey,
    hasParts,
    anyMatchedBinding,
    anyMatchedAllowsReply,
    anyMatchedAllowsSend,
    isHistoryRetained: ctx.isHistoryRetained,
  });

  return {
    sideEffects: false,
    eventSummary: {
      type: scenario.eventType,
      version: scenario.version,
      kind: scenario.kind,
      mentioned: scenario.mentioned,
      hasParts,
      ...(hasParts ? { partsCount: scenario.parts.length } : {}),
      ...(scenario.interactionId ? { interactionId: scenario.interactionId } : {}),
      platform: scenario.platform,
      ...(targetScopeKey ? { scopeKey: targetScopeKey } : {}),
      textPreview: scenario.text.slice(0, 120),
    },
    matches,
    actions,
  };
}
