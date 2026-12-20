/**
 * Core Platform & Consumer contract compatibility validation.
 *
 * Pure built-in contract checks without external runtime delegation.
 */

import type {
  WorldBackMode,
  WorldCompatibilityResult,
  WorldConsumerAcceptRule,
  WorldConsumerManifest,
  WorldOnMode,
  WorldPlatformManifest,
} from "../shared/vocabulary.js";
import { getConsumerManifest, getPlatformManifest } from "./manifests.js";

export interface BindingCompatibilityInput {
  platform: string;
  scopeKey?: string;
  chatKind?: string;
  resourceKind?: string;
  topicLabel?: string;
  on?: WorldOnMode;
  observe?: boolean;
  back?: WorldBackMode;
  eventType?: string;
  eventVersion?: number;
  requiredFields?: string[];
  hasParts?: boolean;
  consumer?: string;
}

/** Infers the resource kind from explicit fields or scopeKey segments (e.g. `board/b1/board/k1`). */
export function inferResourceKind(input: {
  resourceKind?: string;
  chatKind?: string;
  scopeKey?: string;
  platform?: string;
}): string {
  if (input.resourceKind && input.resourceKind.trim() !== "") {
    return input.resourceKind.trim().toLowerCase();
  }
  if (input.scopeKey) {
    const seg = input.scopeKey.split("/")[2]?.trim().toLowerCase();
    if (
      seg === "board" ||
      seg === "video" ||
      seg === "post" ||
      seg === "resource" ||
      seg === "repo"
    ) {
      return seg;
    }
    if (seg === "private" || seg === "dm") return "private";
    if (seg === "group") return "group";
  }
  if (input.platform === "board") return "board";
  if (input.platform === "github") return "repo";
  if (input.chatKind && input.chatKind.trim() !== "") {
    return input.chatKind.trim().toLowerCase();
  }
  return "group";
}

/** Returns the default platform reply/interaction validity window in milliseconds. */
export function defaultReplyTtlMs(platform: string, eventType: string): number {
  if (eventType === "interaction.created") {
    return platform === "discord" ? 15 * 60_000 : 5 * 60_000;
  }
  if (platform === "qq") return 5 * 60_000;
  if (platform === "wechat") return 10 * 60_000;
  return 60 * 60_000;
}

function makeIncompatibleResult(
  code: string,
  reason: string,
  warnings: string[],
  missingFields: string[] = [],
): WorldCompatibilityResult {
  return {
    status: "incompatible",
    code,
    reason,
    warnings,
    missingFields,
  };
}

function validateRequiredFields(params: {
  requiredFields: string[];
  eventType: string;
  consumerEventRule: WorldConsumerAcceptRule;
  optionalFields?: string[];
}): string[] {
  const { requiredFields, eventType, consumerEventRule, optionalFields } = params;
  if (requiredFields.length === 0) return [];
  const consumerFields = new Set(consumerEventRule.fields ?? ["text", "mentioned", "sender"]);
  const platformProvidedFields = new Set<string>([
    "text",
    "mentioned",
    "sender",
    ...(eventType === "interaction.created"
      ? ["interactionId", "approvalId", "decision", "viewVersion"]
      : []),
    ...(optionalFields ?? []),
  ]);
  return requiredFields.filter(
    (field) => !consumerFields.has(field) || !platformProvidedFields.has(field),
  );
}

function collectDegradationWarnings(params: {
  input: BindingCompatibilityInput;
  platformManifest: WorldPlatformManifest;
  consumerManifest: WorldConsumerManifest;
  kind: string;
  hasTopic: boolean;
  maxDepth: number;
  backMode: WorldBackMode;
  warnings: string[];
}): string {
  const {
    input,
    platformManifest,
    consumerManifest,
    kind,
    hasTopic,
    maxDepth,
    backMode,
    warnings,
  } = params;
  let degradedCode = "ok";

  if (input.hasParts && consumerManifest.supportsParts === false) {
    degradedCode = "parts_dropped";
    warnings.push("消费者仅解析纯文本正文，消息链中的结构化分段（parts）将被降级忽略。");
  }
  if (hasTopic && maxDepth < 2) {
    degradedCode = degradedCode === "ok" ? "topic_flattened" : degradedCode;
    warnings.push(
      `平台「${platformManifest.platform}」资源层级为扁平结构，子话题信息将按普通群聊兼容处理。`,
    );
  }
  if (input.platform === "qq" && kind === "group" && backMode === "send") {
    degradedCode = degradedCode === "ok" ? "qq_proactive_limited" : degradedCode;
    warnings.push("QQ 群聊受平台主动推送窗口限制，建议优先使用「回复原处 (reply)」并在时间窗口内响应。");
  }
  if (input.platform === "wechat" && backMode === "send") {
    degradedCode = degradedCode === "ok" ? "wechat_proactive_limited" : degradedCode;
    warnings.push("微信受互动窗口限制，独立主动发送可能被平台拦截，建议优先使用回复模式。");
  }
  if (kind === "group" && (input.on === "all" || input.observe)) {
    const groupObserveHint = getGroupObserveDegradation(input.platform);
    if (groupObserveHint) {
      degradedCode = degradedCode === "ok" ? groupObserveHint.code : degradedCode;
      warnings.push(groupObserveHint.warning);
    }
  }

  return degradedCode;
}

function getGroupObserveDegradation(
  platform: string,
): { code: string; warning: string } | null {
  switch (platform) {
    case "qq":
      return {
        code: "qq_mention_only",
        warning: "QQ 群聊默认仅推送 @ 消息，全量观察需确认平台已开通对应权限。",
      };
    case "telegram":
      return {
        code: "telegram_privacy_hint",
        warning: "Telegram 群聊全量接收需在 @BotFather 关闭群组隐私模式（/setprivacy → Disable）。",
      };
    case "discord":
      return {
        code: "discord_intent_hint",
        warning: "Discord 频道全量接收需确保已在开发者后台开启 Message Content Intent。",
      };
    default:
      return null;
  }
}

/**
 * Evaluates Platform & Consumer compatibility for a binding or simulated event
 * using built-in platform and consumer manifests.
 */
export function checkBindingCompatibility(
  input: BindingCompatibilityInput,
): WorldCompatibilityResult {
  const platformManifest = getPlatformManifest(input.platform);
  const consumerManifest = getConsumerManifest(input.consumer);
  const kind = inferResourceKind(input);
  const eventType = input.eventType ?? "message.created";
  const hasTopic = Boolean(
    input.topicLabel ||
      (input.scopeKey &&
        (input.scopeKey.includes("/topic/") ||
          input.scopeKey.includes("/thread/") ||
          input.scopeKey.includes("/issue/") ||
          input.scopeKey.includes("/pr/") ||
          input.scopeKey.includes("/discussion/"))),
  );
  const eventVersion =
    input.eventVersion ??
    (eventType === "interaction.created" || hasTopic || kind === "board" ? 2 : 1);
  const requiredFields = Array.isArray(input.requiredFields)
    ? input.requiredFields.filter((f): f is string => typeof f === "string" && f.trim() !== "")
    : [];
  const warnings: string[] = [];

  const consumerKindRules = consumerManifest.accepts.filter(
    (r) => r.kind === "*" || r.kind === kind,
  );
  if (consumerKindRules.length === 0) {
    return makeIncompatibleResult(
      "invalid_kind",
      `消费者「${consumerManifest.consumer}」不支持资源类型「${kind}」（仅支持私聊/群聊消息空间），无法挂载。`,
      warnings,
    );
  }

  const platformKindRule = platformManifest.supportedResources.find((r) => r.kind === kind);
  if (!platformKindRule) {
    return makeIncompatibleResult(
      "invalid_kind",
      `平台适配器「${platformManifest.platform}」未声明支持资源类型「${kind}」。`,
      warnings,
    );
  }

  const platformEvent = platformManifest.supportedEvents.find((e) => e.type === eventType);
  if (!platformEvent) {
    return makeIncompatibleResult(
      "unsupported_event",
      `平台「${platformManifest.platform}」不支持事件类型「${eventType}」。`,
      warnings,
    );
  }

  const consumerEventRule =
    consumerKindRules.find(
      (r) =>
        r.eventType === eventType &&
        (Array.isArray(r.versions) ? r.versions.includes(eventVersion) : true),
    ) ?? consumerKindRules.find((r) => r.eventType === eventType);
  if (
    !consumerEventRule ||
    (eventType === "interaction.created" && consumerManifest.supportsInteractions === false)
  ) {
    return makeIncompatibleResult(
      "unsupported_event",
      `消费者「${consumerManifest.consumer}」不支持事件类型「${eventType}」。`,
      warnings,
    );
  }

  if (!consumerEventRule.versions.includes(eventVersion)) {
    return makeIncompatibleResult(
      "unsupported_version",
      `消费者「${consumerManifest.consumer}」不支持事件「${eventType}」v${eventVersion}。`,
      warnings,
    );
  }

  const backMode = input.back ?? "reply";
  if (platformManifest.readOnly && backMode !== "off") {
    return makeIncompatibleResult(
      "readonly_platform",
      `平台「${platformManifest.platform}」为只读适配器（无写动作），仅支持「不自动发 (back=off)」。`,
      warnings,
    );
  }

  const missingFields = validateRequiredFields({
    requiredFields,
    eventType,
    consumerEventRule,
    optionalFields: platformEvent.optionalFields,
  });
  if (missingFields.length > 0) {
    return makeIncompatibleResult(
      "missing_required_field",
      `绑定规则依赖必填字段（${missingFields.join("、")}），但当前平台或消费者无法提供。`,
      warnings,
      missingFields,
    );
  }

  const degradedCode = collectDegradationWarnings({
    input,
    platformManifest,
    consumerManifest,
    kind,
    hasTopic,
    maxDepth: platformKindRule.maxDepth,
    backMode,
    warnings,
  });

  if (warnings.length > 0) {
    return {
      status: "degraded",
      code: degradedCode,
      reason: warnings[0]!,
      warnings,
      missingFields: [],
    };
  }

  return {
    status: "compatible",
    code: "ok",
    reason: "平台能力与消费者契约完全兼容。",
    warnings: [],
    missingFields: [],
  };
}
