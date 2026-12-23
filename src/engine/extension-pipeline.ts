/**
 * Engine Inbound Pipeline Helpers for World Extensions (C2/C3).
 *
 * Bridges `NormalizedFrame` -> `WorldEvent` and orchestrates Pre-Gate and Before-Agent
 * extension decisions cleanly so `lifecycle.ts` stays concise and strictly ≤ 850 lines.
 *
 * Strict DAG: imports ONLY `../shared/vocabulary.js`, `../capabilities/index.js`,
 * `./extension-manager.js`, `./extension-runtime-utils.js`, and `./runtime-bridge.js`.
 */
import { platformSupportsInteractiveButtons } from "../capabilities/index.js";
import type {
  WorldActivityEntry,
  WorldBindingRecord,
  WorldEvent,
  WorldExtensionMode,
  WorldExtensionReplyButton,
  WorldExtensionReplyFile,
  WorldOutboundButton,
  WorldOutboxReceipt,
  WorldPlatform,
  WorldSenderTrustTier,
} from "../shared/vocabulary.js";
import type { WorldExtensionManager } from "./extension-manager.js";
import { encodeWorldExtensionCallbackData } from "./extension-runtime-utils.js";
import {
  PLATFORM_LABELS,
  safeActivityPreview,
  type ActivityRecordInput,
  type DeliverOutboundArgs,
  type NormalizedFrame,
  type WorldIngestResult,
} from "./runtime-bridge.js";

export interface ExtensionPipelinePort {
  extensionManager?: WorldExtensionManager;
  now: () => number;
  isTrustedController: (platform: WorldPlatform, botId: string, senderId?: string) => boolean;
  recordActivity: (input: ActivityRecordInput) => WorldActivityEntry;
  deliverOutbound: (args: DeliverOutboundArgs) => Promise<WorldOutboxReceipt>;
}

export interface WorldRequestExtensionWriteApprovalInput {
  name: string;
  sourceCode: string;
  /** Write operation subtype for Level 2 directory packages. */
  writeKind?: "save_source" | "write_file" | "save_package";
  /** Target file path inside a directory package (`writeKind === "write_file"`). */
  relPath?: string;
  /** Additional package files (`writeKind === "save_package"`). */
  files?: Record<string, string>;
  /** Optional `manifest.json` object (`writeKind === "save_package"`). */
  manifest?: Record<string, unknown>;
  /** Optional `SKILL.md` body (`writeKind === "save_package"`). */
  skillMd?: string;
  /** Optional initial scope whitelist (e.g. community bundle soft-landing). */
  initialScopes?: string[];
  scopeKey?: string;
  title?: string;
  description?: string;
  mode?: WorldExtensionMode;
  enabled?: boolean;
  note?: string;
  requestedBy?: string;
  sessionId?: string;
}

export function mapReplyButtons(
  extName: string | undefined,
  buttons?: readonly WorldExtensionReplyButton[],
  platform?: WorldPlatform,
): WorldOutboundButton[][] | undefined {
  if (platform && !platformSupportsInteractiveButtons(platform)) return undefined;
  if (!Array.isArray(buttons) || buttons.length === 0) return undefined;
  const row: WorldOutboundButton[] = buttons
    .filter((b) => b && typeof b.id === "string" && typeof b.label === "string" && b.label.trim())
    .map((b) => ({
      label: b.label.trim(),
      callbackData: encodeWorldExtensionCallbackData(extName ?? "ext", b.id.trim()),
    }));
  return row.length > 0 ? [row] : undefined;
}

/** Converts a Layer 0 `NormalizedFrame` into a `WorldEvent` envelope for extension hooks. */
export function buildWorldEventFromFrame(args: {
  normalized: NormalizedFrame;
  scopeKey: string;
  botId: string;
  chatLabel?: string;
  topicLabel?: string;
  senderTrustTier: WorldSenderTrustTier;
}): WorldEvent {
  const { normalized, scopeKey, botId, chatLabel, topicLabel, senderTrustTier } = args;
  const rawMeta = normalized.metadata;
  const rawKind = rawMeta?.eventKind;
  const kind: WorldEvent["kind"] =
    rawKind === "notice" || rawKind === "reaction" || rawKind === "interaction" || rawKind === "schedule"
      ? rawKind
      : "message";
  const rawSubType = rawMeta?.eventSubType;
  const subType: WorldEvent["subType"] =
    typeof rawSubType === "string"
      ? (rawSubType as WorldEvent["subType"])
      : kind === "message"
        ? "text"
        : undefined;

  return {
    kind,
    ...(subType ? { subType } : {}),
    eventId: normalized.eventId,
    platform: normalized.platform,
    botId,
    scopeKey,
    chatId: normalized.chatId,
    chatKind: normalized.chatKind,
    ...(chatLabel ?? normalized.chatLabel ? { chatLabel: chatLabel ?? normalized.chatLabel } : {}),
    ...(topicLabel ?? normalized.topicLabel ? { topicLabel: topicLabel ?? normalized.topicLabel } : {}),
    ...(normalized.threadId ? { threadId: normalized.threadId } : {}),
    ...(normalized.senderId ? { senderId: normalized.senderId } : {}),
    ...(normalized.senderLabel ? { senderLabel: normalized.senderLabel } : {}),
    senderTrustTier,
    mentioned: normalized.mentioned,
    text: normalized.text,
    ...(normalized.historyAttachments.length > 0 ? { attachments: normalized.historyAttachments } : {}),
    ...(typeof rawMeta?.reactionEmoji === "string" ? { reactionEmoji: rawMeta.reactionEmoji } : {}),
    ...(normalized.replyToMessageId ? { targetMessageId: normalized.replyToMessageId } : {}),
    timestamp: new Date(normalized.timestampMs).toISOString(),
    ...(rawMeta ? { rawMeta } : {}),
  };
}

/**
 * Dispatches a normalized non-message event (`notice` / `reaction`) through `onEvent`
 * pre-gate hooks (0 Token on `reply` / `drop`, silent ignore when unhandled).
 */
export async function runNonMessageExtensionEvent(
  host: ExtensionPipelinePort,
  args: {
    event: WorldEvent;
    bindings: WorldBindingRecord[];
    nowMs: number;
  },
): Promise<WorldIngestResult> {
  const { event, bindings, nowMs } = args;
  const manager = host.extensionManager;
  if (!manager) {
    return { outcome: "ignored", reason: "non_message_event_unhandled", scopeKey: event.scopeKey, eventId: event.eventId };
  }
  const primary = bindings[0];
  const botId = primary?.botId ?? event.botId;
  const isTrusted = event.senderId ? host.isTrustedController(event.platform, botId, event.senderId) : false;
  const enrichedEvent: WorldEvent = {
    ...event,
    botId,
    ...(primary?.chatLabel && !event.chatLabel ? { chatLabel: primary.chatLabel } : {}),
    senderTrustTier: isTrusted ? "trusted_controller" : "untrusted_member",
  };
  const dispatch = await manager.dispatchPreGateEvent(enrichedEvent);
  if (!dispatch.handled || dispatch.decision.action === "next") {
    return { outcome: "ignored", reason: "non_message_event_unhandled", scopeKey: event.scopeKey, eventId: event.eventId };
  }
  if (dispatch.decision.action === "reply") {
    const nowIso = new Date(nowMs).toISOString();
    const deliveryBinding: WorldBindingRecord = primary ?? {
      name: `extension:${event.platform}:${botId}`,
      scopeKey: event.scopeKey,
      sessionId: "world_extension",
      botId,
      platform: event.platform,
      chatKind: event.chatKind,
      chatLabel: event.chatLabel || event.chatId,
      on: "all",
      observe: false,
      back: "reply",
      emit: "final",
      split: false,
      markdown: true,
      retainHistory: false,
      enabled: true,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    const attachments =
      dispatch.decision.files?.length && dispatch.extName
        ? manager.resolveReplyAttachments(dispatch.extName, dispatch.decision.files)
        : undefined;
    const buttons = mapReplyButtons(dispatch.extName, dispatch.decision.buttons, event.platform);
    const receipt = await host.deliverOutbound({
      binding: deliveryBinding,
      chatId: event.chatId,
      ...(event.threadId ? { threadId: event.threadId } : {}),
      ...(dispatch.decision.replyToOrigin === true && event.targetMessageId
        ? { replyToMessageId: event.targetMessageId }
        : {}),
      text: dispatch.decision.text,
      markdown: dispatch.decision.markdown ?? deliveryBinding.markdown,
      ...(attachments && attachments.length > 0 ? { attachments } : {}),
      ...(buttons ? { buttons } : {}),
      activitySummary: `扩展「${dispatch.extName ?? "extension"}」响应 ${event.subType ?? event.kind} 事件（零 Token）`,
    });
    host.recordActivity({
      kind: "extension",
      status: "ok",
      platform: event.platform,
      scopeKey: event.scopeKey,
      chatLabel: deliveryBinding.chatLabel,
      ...(primary?.sessionId ? { sessionId: primary.sessionId } : {}),
      summary: `扩展「${dispatch.extName ?? "extension"}」已处理 ${event.subType ?? event.kind} 事件（零 Token）`,
      ...(safeActivityPreview(dispatch.decision.text) ? { detail: safeActivityPreview(dispatch.decision.text) } : {}),
    });
    return {
      outcome: "observed",
      reason: "extension_event_reply",
      scopeKey: event.scopeKey,
      eventId: event.eventId,
      ...(primary?.sessionId ? { sessionId: primary.sessionId } : {}),
      receipts: [receipt],
    };
  }
  return {
    outcome: "ignored",
    reason: dispatch.decision.action === "drop" ? "extension_event_drop" : "non_message_event_unhandled",
    scopeKey: event.scopeKey,
    eventId: event.eventId,
  };
}

/** Builds a minimal synthetic binding so Layer 0 can deliver extension replies on unbound scopes. */
export function buildSyntheticExtensionBinding(
  scopeKey: string,
  normalized: NormalizedFrame,
  nowMs: number,
  tag = "extension",
): WorldBindingRecord {
  const nowIso = new Date(nowMs).toISOString();
  return {
    name: `${tag}:${normalized.platform}:${normalized.botId}`,
    scopeKey,
    sessionId: `world_${tag}`,
    botId: normalized.botId,
    platform: normalized.platform,
    chatKind: normalized.chatKind,
    chatLabel: normalized.chatLabel || normalized.chatId,
    ...(normalized.topicLabel ? { topicLabel: normalized.topicLabel } : {}),
    on: "all",
    observe: false,
    back: "reply",
    emit: "final",
    split: false,
    markdown: true,
    retainHistory: false,
    enabled: true,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

export interface ExtensionPreGateOutcome {
  earlyResult?: WorldIngestResult;
  effectiveNormalized: NormalizedFrame;
  handoffPrompt?: string;
}

async function deliverPreGateReplyOutcome(
  host: ExtensionPipelinePort,
  args: {
    scopeKey: string;
    normalized: NormalizedFrame;
    primary?: WorldBindingRecord;
    nowMs: number;
    text: string;
    markdown?: boolean;
    replyToOrigin?: boolean;
    files?: WorldExtensionReplyFile[];
    buttons?: WorldExtensionReplyButton[];
    reason?: string;
    extName?: string;
    commandName?: string;
    permissionDenied?: boolean;
  },
): Promise<ExtensionPreGateOutcome> {
  const { scopeKey, normalized, primary, nowMs } = args;
  const deliveryBinding = primary ?? buildSyntheticExtensionBinding(scopeKey, normalized, nowMs);
  const attachments =
    args.files?.length && args.extName && host.extensionManager
      ? host.extensionManager.resolveReplyAttachments(args.extName, args.files)
      : undefined;
  const buttons = mapReplyButtons(args.extName, args.buttons, normalized.platform);
  const receipt = await host.deliverOutbound({
    binding: deliveryBinding,
    chatId: normalized.chatId,
    threadId: normalized.threadId,
    ...(args.replyToOrigin !== false ? { replyToMessageId: normalized.eventId } : {}),
    text: args.text,
    markdown: args.markdown ?? deliveryBinding.markdown,
    ...(attachments && attachments.length > 0 ? { attachments } : {}),
    ...(buttons ? { buttons } : {}),
    activitySummary: args.commandName
      ? `扩展「${args.extName ?? "extension"}」零 Token 响应 /${args.commandName}`
      : `扩展「${args.extName ?? "extension"}」零 Token 自动回复`,
  });
  host.recordActivity({
    kind: "extension",
    status: args.permissionDenied ? "warning" : "ok",
    platform: normalized.platform,
    scopeKey,
    chatLabel: deliveryBinding.chatLabel,
    ...(primary?.sessionId ? { sessionId: primary.sessionId } : {}),
    summary: args.commandName
      ? `扩展「${args.extName ?? "extension"}」已处理 /${args.commandName}（零 Token）`
      : `扩展「${args.extName ?? "extension"}」已直接回复消息（零 Token）`,
    ...(safeActivityPreview(args.text) ? { detail: safeActivityPreview(args.text) } : {}),
  });
  return {
    effectiveNormalized: normalized,
    earlyResult: {
      outcome: args.permissionDenied ? "denied" : "observed",
      reason: args.permissionDenied ? (args.reason ?? "extension_command_denied") : "extension_reply",
      scopeKey,
      eventId: normalized.eventId,
      ...(primary?.sessionId ? { sessionId: primary.sessionId } : {}),
      receipts: [receipt],
    },
  };
}

/**
 * Runs Stage 1-2 extension Pre-Gate (waitNextMessage -> extension command -> onEvent)
 * BEFORE `discover_only` and `mention` gates. Zero-Token on `reply` / `drop`!
 */
export async function runExtensionPreGate(
  host: ExtensionPipelinePort,
  args: {
    scopeKey: string;
    normalized: NormalizedFrame;
    bindings: WorldBindingRecord[];
    nowMs: number;
  },
): Promise<ExtensionPreGateOutcome> {
  const { scopeKey, normalized, bindings, nowMs } = args;
  const manager = host.extensionManager;
  if (!manager) return { effectiveNormalized: normalized };

  const primary = bindings[0];
  const botId = primary?.botId ?? normalized.botId;
  const isTrusted = host.isTrustedController(normalized.platform, botId, normalized.senderId);
  const worldEvent = buildWorldEventFromFrame({
    normalized,
    scopeKey,
    botId,
    ...(primary?.chatLabel ? { chatLabel: primary.chatLabel } : {}),
    ...(primary?.topicLabel ? { topicLabel: primary.topicLabel } : {}),
    senderTrustTier: isTrusted ? "trusted_controller" : "untrusted_member",
  });

  const dispatch = await manager.dispatchPreGateEvent(worldEvent);

  if (dispatch.isBuiltinCommand) {
    if (bindings.length === 0 && /^\/help(?:@[A-Za-z0-9_.-]+)?(?:\s|$)/i.test(normalized.text.trim())) {
      const synthetic = buildSyntheticExtensionBinding(scopeKey, normalized, nowMs, "help");
      const receipt = await host.deliverOutbound({
        binding: synthetic,
        chatId: normalized.chatId,
        threadId: normalized.threadId,
        replyToMessageId: normalized.eventId,
        text: manager.formatHelpMessage(scopeKey),
        markdown: true,
        activitySummary: `已响应 /help 指令（${synthetic.chatLabel}）`,
      });
      return {
        effectiveNormalized: normalized,
        earlyResult: { outcome: "observed", reason: "im_help_command", scopeKey, eventId: normalized.eventId, receipts: [receipt] },
      };
    }
    return { effectiveNormalized: normalized };
  }

  if (dispatch.waiterConsumed) {
    host.recordActivity({
      kind: "extension",
      status: "ok",
      platform: normalized.platform,
      scopeKey,
      chatLabel: primary?.chatLabel ?? normalized.chatLabel,
      summary: "扩展多轮交互（waitNextMessage）已接收用户后续输入（零 Token）",
      ...(safeActivityPreview(normalized.text) ? { detail: safeActivityPreview(normalized.text) } : {}),
    });
    return {
      effectiveNormalized: normalized,
      earlyResult: { outcome: "observed", reason: "extension_waiter_consumed", scopeKey, eventId: normalized.eventId },
    };
  }

  if (!dispatch.handled || dispatch.decision.action === "next") {
    return { effectiveNormalized: normalized };
  }

  const decision = dispatch.decision;
  if (decision.action === "reply") {
    return await deliverPreGateReplyOutcome(host, {
      scopeKey,
      normalized,
      ...(primary ? { primary } : {}),
      nowMs,
      text: decision.text,
      ...(decision.markdown !== undefined ? { markdown: decision.markdown } : {}),
      ...(decision.replyToOrigin !== undefined ? { replyToOrigin: decision.replyToOrigin } : {}),
      ...(decision.files?.length ? { files: decision.files } : {}),
      ...(decision.buttons?.length ? { buttons: decision.buttons } : {}),
      ...(decision.reason ? { reason: decision.reason } : {}),
      ...(dispatch.extName ? { extName: dispatch.extName } : {}),
      ...(dispatch.commandName ? { commandName: dispatch.commandName } : {}),
      ...(dispatch.permissionDenied ? { permissionDenied: true } : {}),
    });
  }

  if (decision.action === "drop") {
    host.recordActivity({
      kind: "extension",
      status: "info",
      platform: normalized.platform,
      scopeKey,
      chatLabel: primary?.chatLabel ?? normalized.chatLabel,
      summary: `扩展「${dispatch.extName ?? "extension"}」已丢弃该消息（零 Token）`,
      ...(decision.reason ? { detail: decision.reason } : {}),
    });
    return {
      effectiveNormalized: normalized,
      earlyResult: { outcome: "ignored", reason: decision.reason ?? "extension_drop", scopeKey, eventId: normalized.eventId },
    };
  }

  if (decision.action === "handoff") {
    host.recordActivity({
      kind: "extension",
      status: "ok",
      platform: normalized.platform,
      scopeKey,
      chatLabel: primary?.chatLabel ?? normalized.chatLabel,
      ...(primary?.sessionId ? { sessionId: primary.sessionId } : {}),
      summary: `扩展「${dispatch.extName ?? "extension"}」已将消息转交 AI Agent 处理`,
      ...(safeActivityPreview(decision.prompt) ? { detail: safeActivityPreview(decision.prompt) } : {}),
    });
    return {
      effectiveNormalized: { ...normalized, text: decision.prompt, mentioned: true },
      handoffPrompt: decision.prompt,
    };
  }

  if (decision.action === "modify") {
    return { effectiveNormalized: { ...normalized, text: decision.textOverride } };
  }

  return { effectiveNormalized: normalized };
}

/** Runs Stage 3 extension `onBeforeAgent` hook right before Session Agent dispatch. */
export async function runExtensionBeforeAgent(
  host: ExtensionPipelinePort,
  args: {
    scopeKey: string;
    normalized: NormalizedFrame;
    activePrimary: WorldBindingRecord;
  },
): Promise<{ earlyResult?: WorldIngestResult; effectiveNormalized: NormalizedFrame }> {
  const { scopeKey, normalized, activePrimary } = args;
  const manager = host.extensionManager;
  if (!manager) return { effectiveNormalized: normalized };

  const isTrusted = host.isTrustedController(
    activePrimary.platform,
    activePrimary.botId,
    normalized.senderId,
  );
  const worldEvent = buildWorldEventFromFrame({
    normalized,
    scopeKey,
    botId: activePrimary.botId,
    chatLabel: activePrimary.chatLabel,
    ...(activePrimary.topicLabel ? { topicLabel: activePrimary.topicLabel } : {}),
    senderTrustTier: isTrusted ? "trusted_controller" : "untrusted_member",
  });

  const stage = await manager.dispatchBeforeAgent(worldEvent);
  if (!stage.handled || stage.decision.action === "next") {
    return { effectiveNormalized: normalized };
  }

  const decision = stage.decision;
  if (decision.action === "reply") {
    const attachments =
      decision.files?.length && stage.extName
        ? manager.resolveReplyAttachments(stage.extName, decision.files)
        : undefined;
    const buttons = mapReplyButtons(stage.extName, decision.buttons, activePrimary.platform);
    const receipt = await host.deliverOutbound({
      binding: activePrimary,
      chatId: normalized.chatId,
      threadId: normalized.threadId,
      ...(decision.replyToOrigin !== false ? { replyToMessageId: normalized.eventId } : {}),
      text: decision.text,
      markdown: decision.markdown ?? activePrimary.markdown,
      ...(attachments && attachments.length > 0 ? { attachments } : {}),
      ...(buttons ? { buttons } : {}),
      activitySummary: `扩展「${stage.extName ?? "extension"}」在 Agent 前置阶段直接回复`,
    });
    host.recordActivity({
      kind: "extension",
      status: "ok",
      platform: normalized.platform,
      scopeKey,
      chatLabel: activePrimary.chatLabel,
      sessionId: activePrimary.sessionId,
      summary: `扩展「${stage.extName ?? "extension"}」onBeforeAgent 直接回复（零 Token）`,
      ...(safeActivityPreview(decision.text) ? { detail: safeActivityPreview(decision.text) } : {}),
    });
    return {
      effectiveNormalized: normalized,
      earlyResult: {
        outcome: "observed",
        reason: "extension_reply",
        scopeKey,
        eventId: normalized.eventId,
        sessionId: activePrimary.sessionId,
        receipts: [receipt],
      },
    };
  }

  if (decision.action === "drop") {
    host.recordActivity({
      kind: "extension",
      status: "info",
      platform: normalized.platform,
      scopeKey,
      chatLabel: activePrimary.chatLabel,
      sessionId: activePrimary.sessionId,
      summary: `扩展「${stage.extName ?? "extension"}」onBeforeAgent 已拦截消息`,
      ...(decision.reason ? { detail: decision.reason } : {}),
    });
    return {
      effectiveNormalized: normalized,
      earlyResult: {
        outcome: "ignored",
        reason: decision.reason ?? "extension_drop",
        scopeKey,
        eventId: normalized.eventId,
      },
    };
  }

  if (decision.action === "modify") {
    return { effectiveNormalized: { ...normalized, text: decision.textOverride } };
  }
  if (decision.action === "handoff") {
    return { effectiveNormalized: { ...normalized, text: decision.prompt } };
  }
  return { effectiveNormalized: normalized };
}

/** Creates an `extension_write` approval record for human-in-the-loop extension code writes. */
export function buildExtWriteApprovalInput(
  input: WorldRequestExtensionWriteApprovalInput,
): {
  kind: "extension_write";
  title: string;
  summary: string;
  impact: string;
  sourceScopeKey?: string;
  sessionId?: string;
  requestedBy: string;
  payload: Record<string, unknown>;
} {
  const safeName = input.name.trim();
  const safeTitle = input.title?.trim() || safeName;
  const modeLabel = input.mode === "restricted" ? "受限模式（禁止外网）" : "标准模式";
  const scopeLabel = input.scopeKey?.trim() || "*";
  const writeKind = input.writeKind ?? "save_source";
  const relPath = input.relPath?.trim();
  const fileCount =
    writeKind === "save_package"
      ? 1 + Object.keys(input.files ?? {}).length + (input.manifest ? 1 : 0) + (input.skillMd !== undefined ? 1 : 0)
      : 1;
  const summary =
    writeKind === "write_file" && relPath
      ? `请求修改目录扩展「${safeName}」内的文件 ${relPath} 并按需热加载（范围 ${scopeLabel}，${modeLabel}）。`
      : writeKind === "save_package"
        ? `请求将目录扩展包「${safeName}/」（${fileCount} 个文件）写入本地受控目录并热加载（范围 ${scopeLabel}，${modeLabel}）。`
        : `请求将扩展「${safeName}」源码写入本地受控目录并热加载（范围 ${scopeLabel}，${modeLabel}）。`;
  const impact =
    writeKind === "write_file" && relPath
      ? `批准后将校验并更新目录扩展「${safeName}/${relPath}」，若为代码或 manifest 将立即热加载；拒绝则不会写入任何文件。`
      : writeKind === "save_package"
        ? `批准后将执行校验、写入目录扩展包「${safeName}/」并在常驻扩展 Worker 中热加载；拒绝则不会写入任何代码。`
        : `批准后将执行语法校验、保存 ${safeName}.mjs 并在常驻扩展 Worker 中热加载；拒绝则不会写入任何代码。`;
  return {
    kind: "extension_write",
    title: `写入扩展插件代码：${safeTitle}`,
    summary,
    impact,
    ...(scopeLabel !== "*" ? { sourceScopeKey: scopeLabel } : {}),
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    requestedBy: input.requestedBy?.trim() || "agent",
    payload: {
      name: safeName,
      sourceCode: input.sourceCode,
      ...(writeKind !== "save_source" ? { writeKind } : {}),
      ...(relPath ? { relPath } : {}),
      ...(input.files ? { files: input.files } : {}),
      ...(input.manifest ? { manifest: input.manifest } : {}),
      ...(input.skillMd !== undefined ? { skillMd: input.skillMd } : {}),
      ...(input.initialScopes !== undefined ? { initialScopes: input.initialScopes } : {}),
      scopeKey: scopeLabel,
      ...(input.title ? { title: input.title } : {}),
      ...(input.description ? { description: input.description } : {}),
      ...(input.mode ? { mode: input.mode } : {}),
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      ...(input.note ? { note: input.note } : {}),
    },
  };
}

export function formatPlatformLabelForExtension(platform: WorldPlatform): string {
  return PLATFORM_LABELS[platform] ?? platform;
}
