/**
 * Native `wext:` Extension Button Interaction Callback Router (C14).
 *
 * Parses inbound interactive button callbacks across Telegram (`callback_query`),
 * Discord (`INTERACTION_CREATE`), Feishu interactive card actions, and direct
 * `interaction.created` frames strictly matching `wext:<extName>:<buttonId>`.
 *
 * Routes directly to the target extension's `onEvent` hook (0 Token) without ever
 * shadowing built-in `wstop:`, `wapp:`, `wask:`, `wown:`, or `world_appr:` prefixes.
 *
 * Strict DAG: imports ONLY `node:crypto`, `../shared/vocabulary.js`, `../storage/index.js`,
 * `../transports/index.js`, `./extension-manager.js`, `./extension-pipeline.js`,
 * `./hook-filters.js`, and `./runtime-bridge.js`.
 */
import { randomUUID } from "node:crypto";
import type { WorldState } from "../storage/index.js";
import type { WorldTransportSupervisor } from "../transports/index.js";
import type {
  WorldActivityEntry,
  WorldBindingRecord,
  WorldChatKind,
  WorldEvent,
  WorldOutboundButton,
  WorldOutboxReceipt,
  WorldPlatform,
} from "../shared/vocabulary.js";
import type { WorldExtensionManager } from "./extension-manager.js";
import { buildRuntimeLogEntry, matchesExtensionScope } from "./extension-governance.js";
import {
  encodeWorldExtensionCallbackData,
  parseWextCallbackData,
  parseWorldExtensionButtonId,
} from "./extension-runtime-utils.js";
import {
  ackExtensionButtonOnPlatform,
  tryUpdateOriginButtonMessage,
  type ExtensionButtonTargetMeta,
} from "./extension-interactive-helpers.js";
import { mapReplyButtons } from "./extension-pipeline.js";
import {
  asNonEmptyString,
  asRecord,
  asStringId,
  buildPlatformSubScopeKey,
  extractBotId,
  firstString,
  isRecord,
  omitUndefined,
  parseScopeKey,
  safeActivityPreview,
  type ActivityRecordInput,
  type DeliverOutboundArgs,
  type WorldIngestRequest,
  type WorldIngestResult,
} from "./runtime-bridge.js";

export interface ParsedExtensionButtonInteraction {
  interactionId: string;
  extName: string;
  buttonId: string;
  callbackData: string;
  platform: WorldPlatform;
  botId: string;
  scopeKey: string;
  chatId: string;
  chatKind: WorldChatKind;
  threadId?: string;
  senderId?: string;
  senderLabel?: string;
  targetMessageId?: string;
  callbackQueryId?: string;
  interactionToken?: string;
  applicationId?: string;
  timestampMs: number;
}

export interface ExtensionButtonRouterHost {
  worldState: WorldState;
  extensionManager?: WorldExtensionManager;
  transportSupervisor?: WorldTransportSupervisor;
  now: () => number;
  isTrustedController: (platform: WorldPlatform, botId: string, senderId?: string) => boolean;
  recordActivity: (input: ActivityRecordInput) => WorldActivityEntry;
  deliverOutbound: (args: DeliverOutboundArgs) => Promise<WorldOutboxReceipt>;
  ackButtonInteraction?: (
    parsed: ExtensionButtonTargetMeta,
    opts?: { text?: string },
  ) => Promise<void> | void;
  updateOriginMessage?: (input: {
    parsed: ExtensionButtonTargetMeta;
    botId: string;
    text: string;
    markdown?: boolean;
    buttons?: WorldOutboundButton[][];
  }) => Promise<{ ok: boolean; messageId?: string; reason?: string }>;
  isDuplicateEvent?: (scopeKey: string, eventId: string) => boolean;
  rememberEvent?: (scopeKey: string, eventId: string) => void;
  bumpInbound?: (nowMs: number) => void;
}

export {
  encodeWorldExtensionCallbackData,
  parseWextCallbackData,
  parseWorldExtensionButtonId,
};

function buildButtonScopeKey(
  platform: WorldPlatform,
  botId: string,
  chatKind: WorldChatKind,
  chatId: string,
  threadId?: string,
): string {
  if (platform === "telegram" || platform === "discord") {
    return (
      buildPlatformSubScopeKey(platform, botId, chatKind, chatId, threadId) ??
      `${platform}/${botId}/${chatKind}/${chatId}`
    );
  }
  return threadId
    ? `${platform}/${botId}/${chatKind}/${chatId}/topic/${threadId}`
    : `${platform}/${botId}/${chatKind}/${chatId}`;
}

function parseDirectExtensionButton(
  req: WorldIngestRequest,
  botId: string,
  nowMs: number,
): ParsedExtensionButtonInteraction | null {
  const { frame, platform } = req;
  const actionObj = isRecord(frame.action) ? frame.action : null;
  const parsedCb = parseWextCallbackData(
    firstString(
      frame.callbackData,
      frame.actionValue,
      frame.buttonId,
      frame.custom_id,
      frame.data,
      typeof frame.action === "string" ? frame.action : undefined,
      actionObj ? firstString(actionObj.callbackData, actionObj.value) : undefined,
    ),
  );
  if (!parsedCb) return null;

  const rawScopeKey = firstString(req.scopeKey, frame.scopeKey);
  const parsedScope = rawScopeKey ? parseScopeKey(rawScopeKey, platform, botId) : null;
  const chatKind: WorldChatKind =
    frame.chatKind === "private"
      ? "private"
      : frame.chatKind === "group"
        ? "group"
        : (parsedScope?.chatKind ?? "group");
  const chatId = firstString(asStringId(frame.chatId), parsedScope?.chatId) ?? "direct";
  const threadId = firstString(asStringId(frame.threadId), parsedScope?.threadId);
  const scopeKey = rawScopeKey ?? buildButtonScopeKey(platform, botId, chatKind, chatId, threadId);
  const senderId = firstString(asStringId(frame.senderId), asStringId(frame.operatorId));
  const timestampMs =
    typeof frame.timestampMs === "number" && Number.isFinite(frame.timestampMs)
      ? frame.timestampMs
      : nowMs;

  return omitUndefined<ParsedExtensionButtonInteraction>({
    interactionId: firstString(frame.interactionId, req.interactionId) ?? `ext_btn_${randomUUID().slice(0, 10)}`,
    extName: parsedCb.extName,
    buttonId: parsedCb.buttonId,
    callbackData: parsedCb.callbackData,
    platform,
    botId,
    scopeKey,
    chatId,
    chatKind,
    threadId,
    senderId,
    senderLabel: firstString(frame.senderLabel, frame.sender, senderId),
    targetMessageId: firstString(asStringId(frame.targetMessageId), asStringId(frame.messageId)),
    callbackQueryId: asStringId(frame.callbackQueryId),
    interactionToken: firstString(asNonEmptyString(frame.interactionToken), asNonEmptyString(frame.token)),
    applicationId: firstString(asStringId(frame.applicationId), asStringId(frame.application_id)),
    timestampMs,
  });
}

function parseTelegramExtensionButton(
  req: WorldIngestRequest,
  cq: Record<string, unknown>,
  botId: string,
  nowMs: number,
): ParsedExtensionButtonInteraction | null {
  const parsedCb = parseWextCallbackData(cq.data);
  if (!parsedCb) return null;

  const from = asRecord(cq.from);
  const msg = asRecord(cq.message);
  const chat = asRecord(msg.chat);
  const parsedScope = req.scopeKey ? parseScopeKey(req.scopeKey, "telegram", botId) : null;
  const senderId = asStringId(from.id);
  const chatKind: WorldChatKind =
    chat.type === "private"
      ? "private"
      : chat.type
        ? "group"
        : (parsedScope?.chatKind ?? "group");
  const chatId = asStringId(chat.id) ?? parsedScope?.chatId ?? "0";
  const threadId = asStringId(msg.message_thread_id) ?? parsedScope?.threadId;
  const callbackQueryId = asStringId(cq.id);
  const scopeKey =
    req.scopeKey ??
    buildPlatformSubScopeKey("telegram", botId, chatKind, chatId, threadId) ??
    `telegram/${botId}/${chatKind}/${chatId}`;

  return omitUndefined<ParsedExtensionButtonInteraction>({
    interactionId: callbackQueryId ?? asNonEmptyString(req.interactionId) ?? `tg_ext_${randomUUID().slice(0, 10)}`,
    extName: parsedCb.extName,
    buttonId: parsedCb.buttonId,
    callbackData: parsedCb.callbackData,
    platform: "telegram",
    botId,
    scopeKey,
    chatId,
    chatKind,
    threadId,
    senderId,
    senderLabel: firstString(from.first_name, from.username, senderId),
    targetMessageId: asStringId(msg.message_id),
    callbackQueryId,
    timestampMs: nowMs,
  });
}

function parseDiscordExtensionButton(
  req: WorldIngestRequest,
  botId: string,
  nowMs: number,
): ParsedExtensionButtonInteraction | null {
  const { frame } = req;
  const d = isRecord(frame.d) ? frame.d : frame;
  const data = asRecord(d.data);
  const parsedCb = parseWextCallbackData(data.custom_id);
  if (!parsedCb) return null;

  const actor = isRecord(d.member) && isRecord(d.member.user) ? d.member.user : asRecord(d.user);
  const parsedScope = req.scopeKey ? parseScopeKey(req.scopeKey, "discord", botId) : null;
  const senderId = asStringId(actor.id);
  const chatKind: WorldChatKind =
    d.guild_id != null ? "group" : (parsedScope?.chatKind ?? "private");
  const chatId = asStringId(d.channel_id) ?? parsedScope?.chatId ?? "0";
  const threadId = asStringId(d.thread_id) ?? parsedScope?.threadId;
  const msg = asRecord(d.message);
  const scopeKey =
    req.scopeKey ??
    buildPlatformSubScopeKey("discord", botId, chatKind, chatId, threadId) ??
    `discord/${botId}/${chatKind}/${chatId}`;

  return omitUndefined<ParsedExtensionButtonInteraction>({
    interactionId: firstString(asStringId(d.id), req.interactionId) ?? `dc_ext_${randomUUID().slice(0, 10)}`,
    extName: parsedCb.extName,
    buttonId: parsedCb.buttonId,
    callbackData: parsedCb.callbackData,
    platform: "discord",
    botId,
    scopeKey,
    chatId,
    chatKind,
    threadId,
    senderId,
    senderLabel: firstString(actor.global_name, actor.username, senderId),
    targetMessageId: asStringId(msg.id),
    interactionToken: firstString(asNonEmptyString(d.token), asNonEmptyString(frame.interactionToken)),
    applicationId: firstString(asStringId(d.application_id), asStringId(frame.applicationId)),
    timestampMs: nowMs,
  });
}

function parseFeishuExtensionButton(
  req: WorldIngestRequest,
  botId: string,
  nowMs: number,
): ParsedExtensionButtonInteraction | null {
  const { frame } = req;
  const header = asRecord(frame.header);
  const event = isRecord(frame.event) ? frame.event : frame;
  const action = asRecord(event.action);
  const rawActionVal = action.value;
  const valueObj = isRecord(rawActionVal) ? rawActionVal : {};
  const metadata = asRecord(frame.metadata);
  const rawCb =
    typeof rawActionVal === "string"
      ? rawActionVal
      : firstString(valueObj.callbackData, valueObj.value, valueObj.data, metadata.callbackData);
  const parsedCb = parseWextCallbackData(rawCb);
  if (!parsedCb) return null;

  const operator = asRecord(event.operator);
  const context = asRecord(event.context);
  const senderId = firstString(operator.open_id, operator.user_id, event.open_id, frame.senderId);
  const rawScopeKey = firstString(req.scopeKey, valueObj.scopeKey);
  const parsedScope = rawScopeKey ? parseScopeKey(rawScopeKey, "feishu", botId) : null;
  const chatKind: WorldChatKind =
    valueObj.chatKind === "private"
      ? "private"
      : valueObj.chatKind === "group"
        ? "group"
        : (parsedScope?.chatKind ?? "group");
  const chatId =
    firstString(
      context.open_chat_id,
      event.open_chat_id,
      event.chat_id,
      valueObj.chatId,
      parsedScope?.chatId,
    ) ?? "0";
  const threadId = firstString(valueObj.threadId, parsedScope?.threadId);
  const scopeKey = rawScopeKey ?? buildButtonScopeKey("feishu", botId, chatKind, chatId, threadId);
  const targetMessageId = firstString(
    context.open_message_id,
    event.open_message_id,
    valueObj.messageId,
  );

  return omitUndefined<ParsedExtensionButtonInteraction>({
    interactionId:
      firstString(header.event_id, valueObj.interactionId, event.token, req.interactionId, targetMessageId) ??
      `fs_ext_${randomUUID().slice(0, 10)}`,
    extName: parsedCb.extName,
    buttonId: parsedCb.buttonId,
    callbackData: parsedCb.callbackData,
    platform: "feishu",
    botId,
    scopeKey,
    chatId,
    chatKind,
    threadId,
    senderId,
    senderLabel: firstString(operator.name, operator.open_id, operator.user_id, senderId),
    targetMessageId,
    interactionToken: asNonEmptyString(event.token),
    timestampMs: nowMs,
  });
}

/**
 * Extracts a strictly `wext:<extName>:<buttonId>` button interaction from direct,
 * Telegram `callback_query`, Discord `INTERACTION_CREATE`, or Feishu card action frames.
 */
export function extractExtensionButtonInteraction(
  req: WorldIngestRequest,
  nowMs = Date.now(),
): ParsedExtensionButtonInteraction | null {
  const { frame, platform } = req;
  const botId = extractBotId(req);

  if (frame.type === "interaction.created") {
    const direct = parseDirectExtensionButton(req, botId, nowMs);
    if (direct) return direct;
  }
  if (platform === "telegram" && isRecord(frame.callback_query)) {
    return parseTelegramExtensionButton(req, frame.callback_query, botId, nowMs);
  }
  if (platform === "discord" && asNonEmptyString(frame.t) === "INTERACTION_CREATE") {
    return parseDiscordExtensionButton(req, botId, nowMs);
  }
  if (platform === "feishu") {
    return parseFeishuExtensionButton(req, botId, nowMs);
  }
  return null;
}

function buildButtonDeliveryBinding(
  parsed: ParsedExtensionButtonInteraction,
  botId: string,
  nowMs: number,
  primary?: WorldBindingRecord,
): WorldBindingRecord {
  if (primary) return primary;
  const nowIso = new Date(nowMs).toISOString();
  return {
    name: `extension:${parsed.platform}:${botId}`,
    scopeKey: parsed.scopeKey,
    sessionId: "world_extension",
    botId,
    platform: parsed.platform,
    chatKind: parsed.chatKind,
    chatLabel: parsed.chatId,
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

function ackButtonCallback(
  host: ExtensionButtonRouterHost,
  parsed: ParsedExtensionButtonInteraction,
  botId: string,
  text?: string,
): void {
  ackExtensionButtonOnPlatform({
    ...(host.transportSupervisor ? { transportSupervisor: host.transportSupervisor } : {}),
    ...(host.ackButtonInteraction ? { ackButtonInteraction: host.ackButtonInteraction } : {}),
    parsed,
    botId,
    ...(text ? { text } : {}),
  });
}

function resolveTargetButtonExtension(
  host: ExtensionButtonRouterHost,
  parsed: ParsedExtensionButtonInteraction,
): { ext: NonNullable<ReturnType<WorldExtensionManager["findExtension"]>>; manager: WorldExtensionManager } | { early: WorldIngestResult } {
  const { scopeKey } = parsed;
  const manager = host.extensionManager;
  if (!manager) {
    host.recordActivity({
      kind: "extension",
      status: "warning",
      platform: parsed.platform,
      scopeKey,
      summary: `扩展按钮「${parsed.extName}:${parsed.buttonId}」目标不可用（扩展运行时未启用）`,
    });
    return {
      early: { outcome: "ignored", reason: "extension_button_target_unavailable", scopeKey, eventId: parsed.interactionId },
    };
  }

  const ext = manager.findExtension(parsed.extName);
  const available = Boolean(
    ext &&
      ext.enabled &&
      ext.status !== "tripped" &&
      ext.status !== "disabled" &&
      ext.manifest.hooks.includes("onEvent"),
  );
  if (!ext || !available) {
    host.recordActivity({
      kind: "extension",
      status: "warning",
      platform: parsed.platform,
      scopeKey,
      summary: `扩展按钮「${parsed.extName}:${parsed.buttonId}」目标扩展不可用或未声明 onEvent`,
    });
    ackButtonCallback(host, parsed, parsed.botId, "该按钮对应的扩展暂不可用");
    return {
      early: { outcome: "ignored", reason: "extension_button_target_unavailable", scopeKey, eventId: parsed.interactionId },
    };
  }

  if (!matchesExtensionScope(ext, scopeKey)) {
    host.recordActivity({
      kind: "extension",
      status: "warning",
      platform: parsed.platform,
      scopeKey,
      summary: `扩展「${ext.name}」作用域（${ext.scopeKey}）不匹配按钮来源空间`,
    });
    ackButtonCallback(host, parsed, parsed.botId, "当前空间未启用该扩展");
    return {
      early: { outcome: "ignored", reason: "extension_button_scope_mismatch", scopeKey, eventId: parsed.interactionId },
    };
  }
  return { ext, manager };
}

async function deliverExtensionButtonDecision(
  host: ExtensionButtonRouterHost,
  args: {
    manager: WorldExtensionManager;
    extName: string;
    parsed: ParsedExtensionButtonInteraction;
    botId: string;
    nowMs: number;
    primary?: WorldBindingRecord;
    decision: Awaited<ReturnType<ReturnType<WorldExtensionManager["getHost"]>["invoke"]>>["decision"];
  },
): Promise<WorldIngestResult> {
  const { manager, extName, parsed, botId, nowMs, primary, decision } = args;
  const { scopeKey } = parsed;

  if (decision.action === "reply") {
    const deliveryBinding = buildButtonDeliveryBinding(parsed, botId, nowMs, primary);
    const attachments = decision.files?.length ? manager.resolveReplyAttachments(extName, decision.files) : undefined;
    const buttons = mapReplyButtons(extName, decision.buttons, parsed.platform);
    const markdown = decision.markdown ?? deliveryBinding.markdown;

    if (decision.updateOrigin === true && parsed.targetMessageId) {
      const updated = await tryUpdateOriginButtonMessage({
        ...(host.transportSupervisor ? { transportSupervisor: host.transportSupervisor } : {}),
        ...(host.updateOriginMessage ? { updateOriginMessage: host.updateOriginMessage } : {}),
        parsed,
        botId,
        text: decision.text,
        markdown,
        ...(buttons ? { buttons } : {}),
      });
      if (updated.ok) {
        const editReceipt: WorldOutboxReceipt = {
          id: `out_edit_${randomUUID().slice(0, 10)}`,
          scopeKey,
          platform: parsed.platform,
          botId,
          chatId: parsed.chatId,
          ...(parsed.threadId ? { threadId: parsed.threadId } : {}),
          sessionId: deliveryBinding.sessionId,
          text: decision.text,
          markdown,
          deliveredAt: new Date(host.now()).toISOString(),
          remoteMessageId: updated.messageId ?? parsed.targetMessageId,
          transportDelivered: true,
        };
        const receipts: WorldOutboxReceipt[] = [editReceipt];
        if (attachments && attachments.length > 0) {
          const names = attachments.map((a) => a.fileName || "附件").join("、");
          const attReceipt = await host.deliverOutbound({
            binding: deliveryBinding,
            chatId: parsed.chatId,
            ...(parsed.threadId ? { threadId: parsed.threadId } : {}),
            replyToMessageId: parsed.targetMessageId,
            text: `📎 ${names}`,
            markdown: false,
            attachments,
            activitySummary: `扩展「${extName}」附带发送按钮产物附件（零 Token）`,
          });
          receipts.push(attReceipt);
        }
        host.recordActivity({
          kind: "extension",
          status: "ok",
          platform: parsed.platform,
          scopeKey,
          chatLabel: deliveryBinding.chatLabel,
          ...(primary?.sessionId ? { sessionId: primary.sessionId } : {}),
          summary: `扩展「${extName}」已原地更新按钮消息（零 Token）`,
          ...(safeActivityPreview(decision.text) ? { detail: safeActivityPreview(decision.text) } : {}),
        });
        return {
          outcome: "observed",
          reason: "extension_button_updated",
          scopeKey,
          eventId: parsed.interactionId,
          ...(primary?.sessionId ? { sessionId: primary.sessionId } : {}),
          receipts,
        };
      }
    }

    const receipt = await host.deliverOutbound({
      binding: deliveryBinding,
      chatId: parsed.chatId,
      ...(parsed.threadId ? { threadId: parsed.threadId } : {}),
      ...(decision.replyToOrigin === true && parsed.targetMessageId ? { replyToMessageId: parsed.targetMessageId } : {}),
      text: decision.text,
      markdown,
      ...(attachments && attachments.length > 0 ? { attachments } : {}),
      ...(buttons ? { buttons } : {}),
      activitySummary: `扩展「${extName}」响应按钮点击（零 Token）`,
    });
    host.recordActivity({
      kind: "extension",
      status: "ok",
      platform: parsed.platform,
      scopeKey,
      chatLabel: deliveryBinding.chatLabel,
      ...(primary?.sessionId ? { sessionId: primary.sessionId } : {}),
      summary: `扩展「${extName}」响应按钮点击（零 Token）`,
      ...(safeActivityPreview(decision.text) ? { detail: safeActivityPreview(decision.text) } : {}),
    });
    return {
      outcome: "observed",
      reason: "extension_button_reply",
      scopeKey,
      eventId: parsed.interactionId,
      ...(primary?.sessionId ? { sessionId: primary.sessionId } : {}),
      receipts: [receipt],
    };
  }

  host.recordActivity({
    kind: "extension",
    status: "info",
    platform: parsed.platform,
    scopeKey,
    ...(primary?.chatLabel ? { chatLabel: primary.chatLabel } : {}),
    ...(primary?.sessionId ? { sessionId: primary.sessionId } : {}),
    summary: `扩展「${extName}」已处理按钮点击（${parsed.buttonId}，零 Token）`,
    ...("reason" in decision && typeof decision.reason === "string" ? { detail: decision.reason } : {}),
  });
  return {
    outcome: "observed",
    reason: "extension_button_handled",
    scopeKey,
    eventId: parsed.interactionId,
    ...(primary?.sessionId ? { sessionId: primary.sessionId } : {}),
  };
}

/**
 * Directly invokes the targeted extension's `onEvent` hook for a `wext:` button click
 * (0 Token, isolated from all other extensions and LLM Session queues).
 */
export async function runExtensionButtonInteraction(
  host: ExtensionButtonRouterHost,
  args: { parsed: ParsedExtensionButtonInteraction; nowMs?: number },
): Promise<WorldIngestResult> {
  const { parsed } = args;
  const nowMs = args.nowMs ?? host.now();
  const { scopeKey } = parsed;

  const resolved = resolveTargetButtonExtension(host, parsed);
  if ("early" in resolved) return resolved.early;
  const { ext, manager } = resolved;

  if (host.isDuplicateEvent?.(scopeKey, parsed.interactionId)) {
    return { outcome: "duplicate", duplicate: true, scopeKey, eventId: parsed.interactionId };
  }
  host.rememberEvent?.(scopeKey, parsed.interactionId);
  host.bumpInbound?.(nowMs);

  const primary = host.worldState.listBindings().find((b) => b.enabled && b.scopeKey === scopeKey);
  const botId = primary?.botId ?? parsed.botId;
  const isTrusted = parsed.senderId ? host.isTrustedController(parsed.platform, botId, parsed.senderId) : false;

  // Immediate best-effort non-blocking platform ACK so buttons never spin or time out.
  ackButtonCallback(host, parsed, botId);

  const event: WorldEvent = {
    kind: "interaction",
    subType: "button",
    eventId: parsed.interactionId,
    platform: parsed.platform,
    botId,
    scopeKey,
    chatId: parsed.chatId,
    chatKind: parsed.chatKind,
    ...(primary?.chatLabel ? { chatLabel: primary.chatLabel } : {}),
    ...(primary?.topicLabel ? { topicLabel: primary.topicLabel } : {}),
    ...(parsed.threadId ? { threadId: parsed.threadId } : {}),
    ...(parsed.senderId ? { senderId: parsed.senderId } : {}),
    ...(parsed.senderLabel ? { senderLabel: parsed.senderLabel } : {}),
    senderTrustTier: isTrusted ? "trusted_controller" : "untrusted_member",
    mentioned: true,
    ...(parsed.targetMessageId ? { targetMessageId: parsed.targetMessageId } : {}),
    timestamp: new Date(nowMs).toISOString(),
    rawMeta: {
      buttonId: parsed.buttonId,
      callbackData: parsed.callbackData,
      interactionId: parsed.interactionId,
      ...(parsed.targetMessageId ? { messageId: parsed.targetMessageId } : {}),
    },
  };

  let invokeRes;
  const invokeStartedAt = Date.now();
  try {
    invokeRes = await manager.getHostForMode(ext.mode).invoke({
      name: ext.name,
      hook: "onEvent",
      payload: event,
      mode: ext.mode,
      scopeKey,
      filePath: ext.filePath,
    });
    host.worldState.appendExtensionLog(
      buildRuntimeLogEntry({
        extName: ext.name,
        hook: "onEvent",
        scopeKey,
        nowMs: host.now(),
        durationMs: invokeRes.durationMs,
        sessionRuns: invokeRes.sessionRuns ?? 0,
        decision: invokeRes.decision,
        ...(invokeRes.repliedText !== undefined ? { repliedText: invokeRes.repliedText } : {}),
        ...(invokeRes.handoffPrompt !== undefined ? { handoffPrompt: invokeRes.handoffPrompt } : {}),
        logs: invokeRes.logs,
      }),
    );
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const errSessions = (err as { sessionRuns?: number } | null)?.sessionRuns ?? 0;
    host.worldState.appendExtensionLog(
      buildRuntimeLogEntry({
        extName: ext.name,
        hook: "onEvent",
        scopeKey,
        nowMs: host.now(),
        durationMs: Math.max(0, Date.now() - invokeStartedAt),
        sessionRuns: errSessions,
        error: errMsg,
      }),
    );
    host.recordActivity({
      kind: "extension",
      status: "warning",
      platform: parsed.platform,
      scopeKey,
      ...(primary?.chatLabel ? { chatLabel: primary.chatLabel } : {}),
      ...(primary?.sessionId ? { sessionId: primary.sessionId } : {}),
      summary: `扩展「${ext.name}」处理按钮点击（${parsed.buttonId}）异常`,
      detail: errMsg.slice(0, 240),
    });
    return { outcome: "ignored", reason: "extension_button_error", scopeKey, eventId: parsed.interactionId };
  }

  return await deliverExtensionButtonDecision(host, {
    manager,
    extName: ext.name,
    parsed,
    botId,
    nowMs,
    ...(primary ? { primary } : {}),
    decision: invokeRes.decision,
  });
}
