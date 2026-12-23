/**
 * Side-Effect-Free Routing & Capability Explain evaluator.
 *
 * Pure simulation: zero DB writes, zero inbox writes, zero tasks, zero outbound sends.
 */

import {
  normalizeWorldControllers,
  normalizeWorldMemberToolPolicy,
  normalizeWorldTurnProgressMode,
  type WorldAccountRecord,
  type WorldBindingRecord,
  type WorldCompatibilityResult,
  type WorldConsumerManifest,
  type WorldEventKind,
  type WorldEventSubType,
  type WorldExplainAction,
  type WorldExplainMatch,
  type WorldExplainPipelineStep,
  type WorldExplainPreset,
  type WorldExplainRequest,
  type WorldExplainResponse,
  type WorldExtensionHookName,
  type WorldExtensionRecord,
  type WorldHookFilterDirection,
  type WorldHookFilterRule,
  type WorldMessagePart,
  type WorldPlatformManifest,
  type WorldRegisteredCommandInfo,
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
  filters?: readonly WorldHookFilterRule[];
  extensions?: readonly WorldExtensionRecord[];
  commands?: readonly WorldRegisteredCommandInfo[];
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

const BUILTIN_CONTROL_CMD_RE =
  /^\/(new|reset|stop|status|sessions|relay|help|approve|confirm|reject|bind|unbind)\b/i;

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
  const eventType =
    req.eventType ?? (req.eventKind === "interaction" ? "interaction.created" : "message.created");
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
    platform: ctx.platform, kind, eventType, version,
    mentioned: req.mentioned ?? (kind === "private" || eventType === "interaction.created"),
    text: req.text?.trim() || "测试预演消息", parts,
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
      name: "reply", available: false,
      reason: platformManifest.readOnly
        ? `平台「${platformManifest.platform}」为只读适配器，不包含原处回复动作。`
        : "当前资源类型不支持原处回复动作。",
    };
  }
  if (anyMatchedBinding && !anyMatchedAllowsReply) {
    return { name: "reply", available: false, reason: "命中的挂载规则均设置为「不自动发 (back=off)」，已关闭原处回复。", ttlMs };
  }
  return { name: "reply", available: true, reason: "可在原消息窗口内直接回复（过期后绝不静默降级为主动发送）。", ttlMs };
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
    const reason =
      scenario.platform === "qq"
        ? "QQ 群聊受主动推送窗口限制，默认不可无授权主动发送，请使用原处回复。"
        : scenario.platform === "board"
          ? "只读看板适配器不支持主动发送。"
          : `平台「${scenario.platform}」未声明独立主动发送能力。`;
    return { name: "send", available: false, reason };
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
    scenario, platformManifest, consumerManifest, targetScopeKey, hasParts,
    anyMatchedBinding, anyMatchedAllowsReply, anyMatchedAllowsSend, isHistoryRetained,
  } = params;
  const ttlMs = defaultReplyTtlMs(scenario.platform, scenario.eventType);
  const actions: WorldExplainAction[] = [
    buildReplyExplainAction(scenario, platformManifest, anyMatchedBinding, anyMatchedAllowsReply, ttlMs),
    buildSendExplainAction(scenario, platformManifest, anyMatchedAllowsSend),
  ];

  const supportsInteraction = platformManifest.supportedEvents.some(
    (e) => e.type === "interaction.created",
  );
  actions.push(
    scenario.eventType === "interaction.created"
      ? {
          name: "interaction.ack",
          available: supportsInteraction && consumerManifest.supportsInteractions !== false,
          reason: supportsInteraction
            ? "当前为交互事件，可使用幂等交互编号与视图版本号安全确认审批或回执。"
            : `平台「${scenario.platform}」不支持原生交互按钮回调，请使用文本回退指令（/confirm 或 /approve）。`,
          ...(supportsInteraction ? { ttlMs } : {}),
        }
      : {
          name: "interaction.ack",
          available: false,
          reason: "仅在按钮点击等交互事件（interaction.created）中可用；普通文本消息可使用 /confirm 回退。",
        },
  );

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
  const mk = (
    decision: WorldExplainMatch["decision"],
    code: string,
    reason: string,
  ): WorldExplainMatch => ({
    bindingName: b.name, sessionId: b.sessionId, decision, code, reason, compatibility: compat,
  });

  if (targetScopeKey && b.scopeKey !== targetScopeKey) {
    return mk("skipped", "scope_mismatch", `该挂载属于「${b.chatLabel}」，与本次预演选定的目标空间不一致。`);
  }
  if (!targetScopeKey && scenario.platform !== "board" && b.platform !== scenario.platform) {
    return mk("skipped", "platform_mismatch", `该挂载属于 ${b.platform} 平台，与本次预演平台（${scenario.platform}）不同。`);
  }
  if (compat.status === "incompatible") return mk("incompatible", compat.code, compat.reason);
  if (!b.enabled) return mk("skipped", "binding_disabled", "该挂载规则已暂停（开关未启用），不会接收消息。");
  if (b.on === "off") {
    return mk(
      "skipped",
      b.observe ? "observe_only" : "inbound_off",
      b.observe
        ? "规则设为「仅观察」模式：只静默记录上下文（若开启历史），不唤醒会话。"
        : "规则已关闭入站接收（on=off），跳过处理。",
    );
  }
  if (
    scenario.kind === "group" &&
    b.on === "mention" &&
    !scenario.mentioned &&
    scenario.eventType !== "interaction.created"
  ) {
    return mk("skipped", "not_mentioned", "当前规则为「被 @ 唤醒」，而本次模拟消息未提及机器人，因此跳过唤醒。");
  }

  const matchReason =
    scenario.eventType === "interaction.created"
      ? `交互事件命中「${b.chatLabel}」，将通过幂等与视图版本校验后执行审批或交互逻辑。`
      : hasParts
        ? `带 ${scenario.parts.length} 段结构化消息链（parts）命中「${b.chatLabel}」，将保留分段并唤醒会话。`
        : b.on === "all"
          ? `命中「${b.chatLabel}」的全量接收规则，将立即唤醒关联会话。`
          : `命中「${b.chatLabel}」的 @ 唤醒规则，将立即唤醒关联会话。`;
  return mk("matched", "ok", matchReason);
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
    const bindingName = `整号自动建会话 · ${acc.name}`;
    if (eventCompat.status === "incompatible") {
      matches.push({ bindingName, decision: "incompatible", code: eventCompat.code, reason: eventCompat.reason, compatibility: eventCompat });
      continue;
    }
    const qualifies =
      scenario.kind === "private" ||
      scenario.mentioned ||
      acc.defaultOn === "all" ||
      scenario.eventType === "interaction.created";
    if (!qualifies) {
      matches.push({
        bindingName,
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
      bindingName,
      decision: "matched",
      code: "auto_session",
      reason: `命中整号自动建会话规则（Agent：${acc.agentId}），真实消息到达时将自动创建独立会话并绑定。`,
      compatibility: eventCompat,
    });
  }
  return { matches, allowsReply, allowsSend };
}

function matchesFilterScopePattern(ruleScopeKey: string, eventScopeKey: string): boolean {
  const rule = ruleScopeKey.trim();
  const event = eventScopeKey.trim();
  if (!rule || rule === "*") return true;
  if (rule === event) return true;
  if (rule.endsWith("*")) return event.startsWith(rule.slice(0, -1));
  return false;
}

function findMatchingExplainFilters(params: {
  filters: readonly WorldHookFilterRule[] | undefined;
  direction: WorldHookFilterDirection;
  scopeKey: string;
  matchedBindings: readonly WorldBindingRecord[];
}): WorldHookFilterRule[] {
  const { filters, direction, scopeKey, matchedBindings } = params;
  if (!filters || filters.length === 0) return [];
  const attachedNames = new Set<string>();
  const matchedBindingNames = new Set<string>();
  for (const b of matchedBindings) {
    matchedBindingNames.add(b.name);
    const attached = direction === "inbound" ? b.inboundFilter : b.outboundFilter;
    if (attached?.trim()) attachedNames.add(attached.trim());
  }
  const out: WorldHookFilterRule[] = [];
  for (const rule of filters) {
    if (!rule.enabled || rule.direction !== direction) continue;
    const bindingMatch =
      attachedNames.has(rule.name) ||
      (rule.bindingName ? matchedBindingNames.has(rule.bindingName) : false);
    const scopeMatch = !rule.bindingName && matchesFilterScopePattern(rule.scopeKey, scopeKey);
    if (bindingMatch || scopeMatch) out.push(rule);
  }
  return out;
}

function describeTrustTierSummary(
  senderId: string | undefined,
  account: WorldAccountRecord | undefined,
): string {
  const controllers = account ? normalizeWorldControllers(account.config.controllers) : [];
  if (senderId && controllers.some((c) => c.senderId === senderId)) {
    return `发送者 ${senderId} 命中可信控制者（trusted_controller）`;
  }
  if (senderId) return `发送者 ${senderId} 为普通成员（untrusted_member）`;
  return controllers.length > 0
    ? `已配置 ${controllers.length} 位可信控制者（未指定 senderId，按普通成员预演）`
    : "未指定 senderId（默认按普通成员沙箱策略预演）";
}

function isExtensionActive(ext: WorldExtensionRecord): boolean {
  return ext.enabled && ext.status !== "tripped" && ext.status !== "disabled";
}

function parseLeadingSlashVerb(text: string): string | null {
  const m = /^\/([^\s/@]+)(?:@[^\s]+)?(?:\s|$)/.exec(text.trim());
  return m?.[1] ? m[1].trim() : null;
}

type SlashCommandMatch =
  | { kind: "extension"; verb: string; extensionName: string; title?: string }
  | { kind: "builtin"; verb: string };

function matchSlashCommandTarget(
  text: string,
  scopeKey: string,
  ctx: ExplainEvaluationContext,
): SlashCommandMatch | null {
  const rawVerb = parseLeadingSlashVerb(text);
  if (!rawVerb) return null;
  const verbLower = rawVerb.toLowerCase();
  const extByName = new Map((ctx.extensions ?? []).map((e) => [e.name, e]));

  for (const cmd of ctx.commands ?? []) {
    if (cmd.source !== "extension" || !cmd.extensionName) continue;
    if (!matchesFilterScopePattern(cmd.scopeKey, scopeKey)) continue;
    const hit =
      cmd.name.toLowerCase() === verbLower ||
      cmd.aliases.some((a) => a.toLowerCase() === verbLower);
    if (!hit) continue;
    const ext = extByName.get(cmd.extensionName);
    if (ext && !isExtensionActive(ext)) continue;
    return { kind: "extension", verb: rawVerb, extensionName: cmd.extensionName, title: ext?.title };
  }

  for (const ext of ctx.extensions ?? []) {
    if (!isExtensionActive(ext) || !matchesFilterScopePattern(ext.scopeKey, scopeKey)) continue;
    const hit = (ext.manifest.commands ?? []).some(
      (c) =>
        c.name.toLowerCase() === verbLower ||
        (c.aliases ?? []).some((a) => a.toLowerCase() === verbLower),
    );
    if (hit) return { kind: "extension", verb: rawVerb, extensionName: ext.name, title: ext.title };
  }

  const builtinInRegistry = (ctx.commands ?? []).some(
    (c) =>
      c.source === "builtin" &&
      matchesFilterScopePattern(c.scopeKey, scopeKey) &&
      (c.name.toLowerCase() === verbLower || c.aliases.some((a) => a.toLowerCase() === verbLower)),
  );
  if (builtinInRegistry || BUILTIN_CONTROL_CMD_RE.test(text.trim())) {
    return { kind: "builtin", verb: rawVerb };
  }
  return null;
}

function formatNonMessageEventLabel(
  eventKind: WorldEventKind,
  eventSubType?: WorldEventSubType,
): string {
  const code = eventSubType ? `${eventKind}/${eventSubType}` : eventKind;
  if (eventKind === "schedule") return `定时触发 (${code})`;
  if (eventKind === "interaction") {
    return eventSubType === "button" ? `扩展交互按钮 (${code})` : `交互回调 (${code})`;
  }
  if (eventKind === "reaction") {
    return eventSubType === "reaction_remove" ? `取消表情回应 (${code})` : `表情回应 (${code})`;
  }
  if (eventSubType === "member_join") return `入群通知 (${code})`;
  if (eventSubType === "member_leave") return `退群通知 (${code})`;
  if (eventSubType === "message_recall") return `消息撤回 (${code})`;
  if (eventSubType === "message_edit") return `消息编辑 (${code})`;
  return `系统通知 (${code})`;
}

function parseExplainWextAction(
  req: WorldExplainRequest,
  scenario: ResolvedScenario,
): { extName: string; buttonId: string; callbackData: string } | null {
  for (const raw of [req.action, scenario.action, req.text]) {
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    if (!trimmed.startsWith("wext:")) continue;
    const rest = trimmed.slice(5);
    const sep = rest.indexOf(":");
    if (sep <= 0) continue;
    const extName = rest.slice(0, sep).trim();
    const buttonId = rest.slice(sep + 1).trim();
    if (extName && buttonId) return { extName, buttonId, callbackData: trimmed };
  }
  return null;
}

function findMatchingEventExtensions(
  eventKind: WorldEventKind,
  scopeKey: string,
  ctx: ExplainEvaluationContext,
): WorldExtensionRecord[] {
  const hook: WorldExtensionHookName = eventKind === "schedule" ? "onSchedule" : "onEvent";
  return (ctx.extensions ?? []).filter(
    (ext) =>
      isExtensionActive(ext) &&
      ext.manifest.hooks.includes(hook) &&
      matchesFilterScopePattern(ext.scopeKey, scopeKey),
  );
}

function makeShortCircuitSteps(args: {
  ingestFact: string;
  identityFact: string;
  controlState: WorldExplainPipelineStep["state"];
  controlFact: string;
  extensionName?: string;
  skipFact: string;
  outboundFact: string;
  deliverState: WorldExplainPipelineStep["state"];
  deliverFact: string;
}): WorldExplainPipelineStep[] {
  return [
    { key: "ingest", title: "收到平台事件", state: "done", fact: args.ingestFact },
    { key: "identity", title: "识别身份与来源", state: "done", fact: args.identityFact },
    {
      key: "fast_path",
      title: "控制指令与交互快通道",
      state: args.controlState,
      fact: args.controlFact,
      ...(args.extensionName ? { extensionName: args.extensionName } : {}),
    },
    { key: "inbound_gate", title: "入站规则与过滤脚本", state: "pending", fact: args.skipFact },
    { key: "fifo_queue", title: "会话串行排队", state: "pending", fact: args.skipFact },
    { key: "execute_guard", title: "模型执行与工具守卫", state: "pending", fact: args.skipFact },
    { key: "outbound_gate", title: "出站把关（NO_REPLY 与脚本）", state: "pending", fact: args.outboundFact },
    { key: "deliver", title: "sendChecked 复核送达", state: args.deliverState, fact: args.deliverFact },
  ];
}

function buildStandardMessageSteps(params: {
  scenario: ResolvedScenario;
  scopeDisplay: string;
  effectiveScopeKey: string;
  identityFact: string;
  isInteraction: boolean;
  anyMatched: boolean;
  anyIncompatible: boolean;
  matchedResults: readonly WorldExplainMatch[];
  matches: readonly WorldExplainMatch[];
  matchedBindings: readonly WorldBindingRecord[];
  primaryBinding?: WorldBindingRecord;
  matchedAccount?: WorldAccountRecord;
  actions: readonly WorldExplainAction[];
  platformManifest: WorldPlatformManifest;
  eventCompat: WorldCompatibilityResult;
  ctx: ExplainEvaluationContext;
}): WorldExplainPipelineStep[] {
  const {
    scenario, scopeDisplay, effectiveScopeKey, identityFact, isInteraction,
    anyMatched, anyIncompatible, matchedResults, matches, matchedBindings,
    primaryBinding, matchedAccount, actions, platformManifest, eventCompat, ctx,
  } = params;
  const filterBindings = matchedBindings.length > 0 ? matchedBindings : primaryBinding ? [primaryBinding] : [];
  const inboundFilters = findMatchingExplainFilters({
    filters: ctx.filters, direction: "inbound", scopeKey: effectiveScopeKey, matchedBindings: filterBindings,
  });
  const outboundFilters = findMatchingExplainFilters({
    filters: ctx.filters, direction: "outbound", scopeKey: effectiveScopeKey, matchedBindings: filterBindings,
  });
  const firstMatch = matchedResults[0] ?? matches[0];
  const stoppedAtInbound = !anyMatched;
  const inboundNames = inboundFilters.map((f) => f.name);
  const inboundFact = anyMatched
    ? `命中唤醒规则「${firstMatch?.bindingName ?? "自动会话"}」${inboundNames.length > 0 ? `；入站过滤脚本：${inboundNames.join("、")}` : "；无额外入站过滤脚本"}`
    : `未唤醒会话（${firstMatch?.code ?? "skipped"}）：${firstMatch?.reason ?? "事件被跳过"}${inboundNames.length > 0 ? `；入站过滤脚本：${inboundNames.join("、")}` : ""}`;
  const matchedSessionId = matchedResults.find((m) => m.sessionId)?.sessionId;
  const isAutoSession = matchedResults.some((m) => m.code === "auto_session");
  const fifoFact = stoppedAtInbound
    ? "入站未放行，跳过会话串行排队"
    : matchedSessionId
      ? `按目标会话 ${matchedSessionId} 进入 FIFO 串行队列`
      : isAutoSession
        ? "由整号 autoSession 创建/复用目标会话并进入 FIFO 串行队列"
        : "按目标会话进入 FIFO 串行队列";

  const memberPolicy = normalizeWorldMemberToolPolicy(matchedAccount?.config?.memberToolPolicy);
  const progressMode = normalizeWorldTurnProgressMode(
    matchedAccount?.turnProgressMode ?? matchedAccount?.config?.turnProgressMode,
  );
  const backMode = primaryBinding?.back ?? matchedAccount?.defaultBack ?? (platformManifest.readOnly ? "off" : "reply");
  const outboundNames = outboundFilters.map((f) => f.name);
  const replyAction = actions.find((a) => a.name === "reply");
  const sendAction = actions.find((a) => a.name === "send");
  const compatStatus = firstMatch?.compatibility?.status ?? eventCompat.status;
  const ttlText = replyAction?.ttlMs ? `${Math.round(replyAction.ttlMs / 1000)}s 回复窗口` : "无回复窗口";
  const deliverBlocked =
    anyIncompatible ||
    compatStatus === "incompatible" ||
    (!stoppedAtInbound && !replyAction?.available && !sendAction?.available);

  return [
    { key: "ingest", title: "收到平台事件", state: "done", fact: `平台 ${scenario.platform} · 空间 ${scopeDisplay} · 事件 ${scenario.eventType} (v${scenario.version})` },
    { key: "identity", title: "识别身份与来源", state: "done", fact: identityFact },
    {
      key: "fast_path", title: "控制指令与交互快通道", state: "done",
      fact: isInteraction
        ? `命中交互快通道（interaction.created${scenario.action ? ` · ${scenario.action}` : ""}）`
        : "常规消息路径，进入入站规则与过滤脚本链路",
    },
    {
      key: "inbound_gate", title: "入站规则与过滤脚本", state: stoppedAtInbound ? "stopped" : "done", fact: inboundFact,
      ...(firstMatch?.reason ? { detail: firstMatch.reason } : {}),
      ...(inboundFilters[0]?.name ? { filterName: inboundFilters[0].name } : {}),
    },
    { key: "fifo_queue", title: "会话串行排队", state: stoppedAtInbound ? "pending" : "done", fact: fifoFact },
    { key: "execute_guard", title: "模型执行与工具守卫", state: stoppedAtInbound ? "pending" : "done", fact: `untrusted_member 沙箱策略：${memberPolicy} · 进度反馈模式：${progressMode}` },
    {
      key: "outbound_gate", title: "出站把关（NO_REPLY 与脚本）", state: stoppedAtInbound ? "pending" : "done",
      fact: `回传模式 back=${backMode} · ${outboundNames.length > 0 ? `出站脚本：${outboundNames.join("、")}` : "无出站脚本"} · 异常 fail-closed 保护`,
      ...(outboundFilters[0]?.name ? { filterName: outboundFilters[0].name } : {}),
    },
    {
      key: "deliver", title: "sendChecked 复核送达", state: deliverBlocked ? "failed" : stoppedAtInbound ? "pending" : "done",
      fact: `兼容性 ${compatStatus} · ${ttlText} · 原渠道目标 ${effectiveScopeKey}`,
      ...(deliverBlocked && (firstMatch?.reason || replyAction?.reason) ? { detail: firstMatch?.reason ?? replyAction?.reason } : {}),
    },
  ];
}

function buildExplainPipelineSteps(params: {
  req: WorldExplainRequest;
  scenario: ResolvedScenario;
  targetScopeKey?: string;
  targetBinding?: WorldBindingRecord;
  matches: readonly WorldExplainMatch[];
  actions: readonly WorldExplainAction[];
  platformManifest: WorldPlatformManifest;
  eventCompat: WorldCompatibilityResult;
  ctx: ExplainEvaluationContext;
}): WorldExplainPipelineStep[] {
  const { req, scenario, targetScopeKey, targetBinding, matches, actions, platformManifest, eventCompat, ctx } = params;
  const matchedResults = matches.filter((m) => m.decision === "matched");
  const anyMatched = matchedResults.length > 0;
  const anyIncompatible = !anyMatched && matches.some((m) => m.decision === "incompatible");
  const matchedBindings = ctx.bindings.filter((b) => matchedResults.some((m) => m.bindingName === b.name));
  const primaryBinding = matchedBindings[0] ?? targetBinding;
  const scopeDisplay = targetScopeKey ?? primaryBinding?.scopeKey ?? "未指定";
  const effectiveScopeKey = targetScopeKey ?? primaryBinding?.scopeKey ?? `${scenario.platform}/*`;
  const matchedAccount = ctx.accounts.find((a) =>
    primaryBinding ? a.platform === primaryBinding.platform && a.botId === primaryBinding.botId : a.enabled && a.platform === scenario.platform,
  );
  const identityFact = `会话类型 ${scenario.kind} · 来源 ${effectiveScopeKey} · ${describeTrustTierSummary(req.senderId, matchedAccount)}`;

  const wextTarget = parseExplainWextAction(req, scenario);
  if (wextTarget || req.eventKind === "interaction") {
    const matchedExts = findMatchingEventExtensions("interaction", effectiveScopeKey, ctx);
    const targetExt = wextTarget ? matchedExts.find((e) => e.name === wextTarget.extName) : matchedExts[0];
    const label = wextTarget
      ? `扩展交互按钮 (${wextTarget.callbackData})`
      : formatNonMessageEventLabel("interaction", req.eventSubType ?? "button");
    const controlFact = targetExt
      ? wextTarget
        ? `命中扩展「${targetExt.title}」onEvent 按钮回调（${wextTarget.buttonId}，0 Token 直达路由）`
        : `命中扩展「${targetExt.title}」（0 Token 扩展按钮交互处理）${matchedExts.length > 1 ? ` 等 ${matchedExts.length} 个扩展` : ""}`
      : wextTarget
        ? `扩展按钮目标「${wextTarget.extName}」不可用或未声明 onEvent，已安全忽略（0 Token）`
        : "无扩展订阅此类交互按钮事件，已静默忽略（0 Token）";
    return makeShortCircuitSteps({
      ingestFact: `平台 ${scenario.platform} · 空间 ${scopeDisplay} · ${label}`,
      identityFact,
      controlState: targetExt ? "done" : "stopped",
      controlFact,
      extensionName: targetExt?.name,
      skipFact: targetExt ? "已被第 3 步 0 Token 扩展按钮交互短路，跳过大模型队列" : "扩展按钮事件未命中可用扩展，已在第 3 步安全忽略",
      outboundFact: targetExt ? "扩展按钮回复直通送达" : "无出站消息，跳过出站把关",
      deliverState: !targetExt ? "pending" : platformManifest.readOnly ? "failed" : "done",
      deliverFact: !targetExt
        ? "无可用目标扩展，无需送达"
        : platformManifest.readOnly
          ? `只读平台 ${scenario.platform} 不支持出站送达`
          : `经 Layer 0 sendChecked 原路送达 · 目标 ${effectiveScopeKey}`,
    });
  }

  if (req.eventKind === "notice" || req.eventKind === "reaction" || req.eventKind === "schedule") {
    const label = formatNonMessageEventLabel(req.eventKind, req.eventSubType);
    const matchedExts = findMatchingEventExtensions(req.eventKind, effectiveScopeKey, ctx);
    const primaryExt = matchedExts[0];
    return makeShortCircuitSteps({
      ingestFact: `平台 ${scenario.platform} · 空间 ${scopeDisplay} · ${label}`,
      identityFact,
      controlState: primaryExt ? "done" : "stopped",
      controlFact: primaryExt
        ? `命中扩展「${primaryExt.title}」（0 Token 事件处理）${matchedExts.length > 1 ? ` 等 ${matchedExts.length} 个扩展` : ""}`
        : "无扩展订阅此类非消息事件，已静默忽略（0 Token）",
      extensionName: primaryExt?.name,
      skipFact: primaryExt ? "已被第 3 步 0 Token 事件处理短路，跳过大模型队列" : "非消息事件已被第 3 步静默忽略，跳过后续链路",
      outboundFact: primaryExt ? "扩展事件回复直通送达" : "无出站消息，跳过出站把关",
      deliverState: !primaryExt ? "pending" : platformManifest.readOnly ? "failed" : "done",
      deliverFact: !primaryExt
        ? "无扩展订阅，无需送达"
        : platformManifest.readOnly
          ? `只读平台 ${scenario.platform} 不支持出站送达`
          : `经 Layer 0 sendChecked 原路送达 · 目标 ${effectiveScopeKey}`,
    });
  }

  const isInteraction = scenario.eventType === "interaction.created";
  const slashHit = !isInteraction ? matchSlashCommandTarget(scenario.text, effectiveScopeKey, ctx) : null;
  if (slashHit) {
    return makeShortCircuitSteps({
      ingestFact: `平台 ${scenario.platform} · 空间 ${scopeDisplay} · 事件 ${scenario.eventType} (v${scenario.version})`,
      identityFact,
      controlState: "done",
      controlFact:
        slashHit.kind === "extension"
          ? `命中扩展指令 /${slashHit.verb}（${slashHit.extensionName}），0 Token 就地回复短路`
          : `命中 Layer 0 控制指令 /${slashHit.verb}，0 Token 就地回复短路`,
      extensionName: slashHit.kind === "extension" ? slashHit.extensionName : undefined,
      skipFact: "已被第 3 步 0 Token 短路，跳过大模型队列",
      outboundFact: "指令就地回复直通送达",
      deliverState: platformManifest.readOnly ? "failed" : "done",
      deliverFact: platformManifest.readOnly
        ? `只读平台 ${scenario.platform} 不支持原路回复`
        : `经 Layer 0 sendChecked 原路送达 · 原渠道目标 ${effectiveScopeKey}`,
    });
  }

  return buildStandardMessageSteps({
    scenario, scopeDisplay, effectiveScopeKey, identityFact, isInteraction,
    anyMatched, anyIncompatible, matchedResults, matches, matchedBindings,
    primaryBinding, matchedAccount, actions, platformManifest, eventCompat, ctx,
  });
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
      binding, scenario, targetScopeKey, hasParts, consumer: req.consumer,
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
    const auto = evaluateAutoSessionAccountMatches({ accounts: ctx.accounts, scenario, eventCompat });
    matches.push(...auto.matches);
    if (auto.allowsReply) anyMatchedAllowsReply = true;
    if (auto.allowsSend) anyMatchedAllowsSend = true;
  }

  if (matches.length === 0) {
    matches.push(
      eventCompat.status === "incompatible"
        ? { bindingName: "默认 IM 消费者校验", decision: "incompatible", code: eventCompat.code, reason: eventCompat.reason, compatibility: eventCompat }
        : { bindingName: "当前空间暂无挂载", decision: "skipped", code: "unbound", reason: "当前没有匹配的空间挂载或整号自动建会话规则，真实事件到达时会被安全忽略。", compatibility: eventCompat },
    );
  }

  const actions = buildExplainActions({
    scenario, platformManifest, consumerManifest, targetScopeKey, hasParts,
    anyMatchedBinding, anyMatchedAllowsReply, anyMatchedAllowsSend,
    isHistoryRetained: ctx.isHistoryRetained,
  });

  const pipelineSteps = buildExplainPipelineSteps({
    req, scenario, targetScopeKey, targetBinding, matches, actions, platformManifest, eventCompat, ctx,
  });

  const isNonMsg =
    req.eventKind === "notice" ||
    req.eventKind === "reaction" ||
    req.eventKind === "schedule" ||
    req.eventKind === "interaction";

  return {
    sideEffects: false,
    eventSummary: {
      type: isNonMsg ? (req.eventSubType ? `${req.eventKind}/${req.eventSubType}` : req.eventKind!) : scenario.eventType,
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
    pipelineSteps,
  };
}
