/**
 * World Scope Binding CRUD & Isolation Splitting (`manageScopeBinding`, `splitScopeToIndependentSession`).
 *
 * Extracted from `proactive-ops.ts` to keep binding lifecycle management and
 * cross-group isolation guardrails cleanly separated from Active Pull/Push operations.
 */
import { randomUUID } from "node:crypto";
import type {
  WorldApprovalRecord,
  WorldBindingRecord,
  WorldChatKind,
  WorldOfflineCatchUpMode,
} from "../shared/vocabulary.js";
import type { ProactiveOpsPort } from "./proactive-ops.js";
import {
  parseScopeKey,
  PLATFORM_LABELS,
  sanitizeSlug,
  WorldControllerError,
  type WorldManageBindingArgs,
  type WorldManageBindingResult,
  type WorldSplitIndependentResult,
} from "./runtime-bridge.js";

/** Splits a bound scope into its own fresh isolated session so future turns never share context. */
export async function splitScopeToIndependentSession(
  port: Pick<
    ProactiveOpsPort,
    "worldState" | "hasCreateSession" | "createRotatedSession" | "sync" | "recordActivity"
  >,
  scopeKey: string,
): Promise<WorldSplitIndependentResult> {
  const scopeBindings = port.worldState.listBindings().filter((b) => b.scopeKey === scopeKey);
  if (scopeBindings.length === 0) {
    throw new WorldControllerError(404, "world_scope_not_bound", "未找到该聊天的挂载记录，请先为它关联对话。");
  }
  const anchor = scopeBindings.find((b) => b.enabled) ?? scopeBindings[0]!;
  const previousSessionId = anchor.sessionId;
  const title = `${PLATFORM_LABELS[anchor.platform]} · ${anchor.chatLabel}${anchor.topicLabel ? ` / ${anchor.topicLabel}` : ""}`;

  const newSessionId = port.hasCreateSession()
    ? (await port.createRotatedSession(anchor, title, previousSessionId)).sessionId
    : `sess_indep_${randomUUID().slice(0, 10)}`;

  let updatedPrimary: WorldBindingRecord = { ...anchor, sessionId: newSessionId };
  for (const b of scopeBindings) {
    const patched = port.worldState.patchBinding(b.name, { sessionId: newSessionId });
    if (patched && b.name === anchor.name) updatedPrimary = patched;
  }
  port.sync();

  const summary = `已为「${anchor.chatLabel}」创建全新独立对话，后续发言将与其它群完全隔离（原对话记录已完整保留）。`;
  port.recordActivity({
    kind: "isolation",
    status: "ok",
    platform: anchor.platform,
    scopeKey: anchor.scopeKey,
    chatLabel: anchor.chatLabel,
    sessionId: newSessionId,
    summary: `「${anchor.chatLabel}」已拆分为专属独立对话（不串群）`,
    detail: `新会话 ${newSessionId}（原会话 ${previousSessionId} 已保留）`,
  });

  return { binding: updatedPrimary, newSessionId, previousSessionId, summary };
}

function checkCrossGroupBindingGuard(
  port: ProactiveOpsPort,
  allBindings: WorldBindingRecord[],
  args: WorldManageBindingArgs,
  targetScopeKey: string,
  targetSessionId: string,
  targetChatKind: WorldChatKind,
): WorldManageBindingResult | null {
  const otherBound = allBindings.find(
    (b) => b.enabled && b.sessionId === targetSessionId && b.scopeKey !== targetScopeKey,
  );
  if (!otherBound) return null;

  if (otherBound.chatKind === "private" || targetChatKind === "private") {
    return {
      ok: false,
      operation: args.operation,
      code: "private_session_isolated",
      reason: "私聊会话严格隔离，不允许与其他群聊共享同一 AI 会话上下文。",
    };
  }

  const targetAlreadyBound = allBindings.some((b) => b.scopeKey === targetScopeKey);
  let approval: WorldApprovalRecord;
  if (targetAlreadyBound) {
    ({ approval } = port.requestCrossGroupShare(otherBound.scopeKey, {
      targetScopeKey,
      requestedBy: args.requestedBy?.trim() || "agent",
    }));
  } else {
    const parsedTarget = parseScopeKey(targetScopeKey, otherBound.platform, otherBound.botId, targetChatKind);
    const targetLabel = args.chatLabel?.trim() || parsedTarget.chatId;
    approval = port.worldState.createApproval({
      kind: "cross_group_share",
      title: `跨群共享会话授权：${otherBound.chatLabel} ↔ ${targetLabel}`,
      summary: `请求将「${targetLabel}」接入已绑定「${otherBound.chatLabel}」的 AI 会话，涉及跨群共享上下文。`,
      impact: "批准后将创建独立共享会话并同步相关群挂载，绝不触碰任何私聊会话。",
      sourceScopeKey: otherBound.scopeKey,
      targetScopeKey,
      sessionId: otherBound.sessionId,
      requestedBy: args.requestedBy?.trim() || "agent",
      payload: {
        sourceBindingName: otherBound.name,
        platform: parsedTarget.platform,
        botId: parsedTarget.botId,
      },
    });
    port.recordActivity({
      kind: "approval",
      status: "warning",
      platform: otherBound.platform,
      scopeKey: otherBound.scopeKey,
      chatLabel: otherBound.chatLabel,
      sessionId: otherBound.sessionId,
      summary: `已自动拦截跨群绑定并发起本机审批：「${otherBound.chatLabel}」↔「${targetLabel}」`,
      detail: approval.summary,
    });
    void port.maybeAutoDispatchApprovalCard(approval);
  }

  return {
    ok: false,
    operation: args.operation,
    requiresApproval: true,
    approval,
    code: "cross_group_approval_required",
    reason: "该操作涉及跨群共享上下文，已自动发起本机审批，请在「本机审批」中确认。",
  };
}

function handleBindingStateToggle(
  port: ProactiveOpsPort,
  allBindings: WorldBindingRecord[],
  args: WorldManageBindingArgs,
  existing: WorldBindingRecord | undefined,
): WorldManageBindingResult {
  const op = args.operation;
  if (!existing) {
    return {
      ok: false,
      operation: op,
      code: "binding_not_found",
      reason: "未找到对应的空间挂载规则，请先调用 world_list_scopes 确认绑定名称或空间标识。",
    };
  }
  if (op === "resume") {
    const blocked = checkCrossGroupBindingGuard(port, allBindings, args, existing.scopeKey, existing.sessionId, existing.chatKind);
    if (blocked) return blocked;
    const updated = port.worldState.patchBinding(existing.name, { enabled: true });
    port.sync();
    const summary = `已恢复「${existing.chatLabel}」的挂载规则（${existing.name}）。`;
    port.recordActivity({ kind: "isolation", status: "ok", platform: existing.platform, scopeKey: existing.scopeKey, chatLabel: existing.chatLabel, sessionId: existing.sessionId, summary });
    return { ok: true, operation: op, binding: updated, summary };
  }
  if (op === "pause") {
    const updated = port.worldState.patchBinding(existing.name, { enabled: false });
    port.sync();
    const summary = `已暂停「${existing.chatLabel}」的挂载规则（${existing.name}）。`;
    port.recordActivity({ kind: "isolation", status: "info", platform: existing.platform, scopeKey: existing.scopeKey, chatLabel: existing.chatLabel, sessionId: existing.sessionId, summary });
    return { ok: true, operation: op, binding: updated, summary };
  }
  const deleted = port.worldState.deleteBinding(existing.name);
  const remaining = port.worldState.listBindings().filter((b) => b.scopeKey === existing.scopeKey);
  if (remaining.length === 0 && existing.retainHistory) {
    port.messagingHistory.setPolicy(existing.scopeKey, { retain: false });
  }
  port.sync();
  const summary = `已移除「${existing.chatLabel}」的挂载规则（${existing.name}）。`;
  port.recordActivity({ kind: "isolation", status: "info", platform: existing.platform, scopeKey: existing.scopeKey, chatLabel: existing.chatLabel, sessionId: existing.sessionId, summary });
  return { ok: true, operation: op, binding: deleted, summary };
}

function handleBindingUpdate(
  port: ProactiveOpsPort,
  allBindings: WorldBindingRecord[],
  args: WorldManageBindingArgs,
  existing: WorldBindingRecord | undefined,
): WorldManageBindingResult {
  if (!existing) {
    return { ok: false, operation: args.operation, code: "binding_not_found", reason: "未找到要更新的挂载规则，请先确认 scopeKey 或 bindingName。" };
  }
  const nextSessionId = args.sessionId?.trim() || existing.sessionId;
  const blocked = checkCrossGroupBindingGuard(port, allBindings, args, existing.scopeKey, nextSessionId, existing.chatKind);
  if (blocked) return blocked;

  const nextOn = args.on ?? existing.on;
  const nextObserve = args.observe ?? existing.observe;
  const nextBack = args.back ?? existing.back;
  const compat = port.checkCompatibility({
    platform: existing.platform,
    scopeKey: existing.scopeKey,
    chatKind: existing.chatKind,
    topicLabel: args.topicLabel ?? existing.topicLabel,
    on: nextOn,
    observe: nextObserve,
    back: nextBack,
  });
  if (compat.status === "incompatible") {
    return { ok: false, operation: args.operation, code: compat.code, reason: compat.reason };
  }

  const updated = port.worldState.patchBinding(existing.name, {
    ...(args.sessionId?.trim() ? { sessionId: args.sessionId.trim() } : {}),
    ...(args.chatLabel?.trim() ? { chatLabel: args.chatLabel.trim() } : {}),
    ...(args.topicLabel !== undefined ? { topicLabel: args.topicLabel.trim() || null } : {}),
    ...(args.on !== undefined ? { on: args.on } : {}),
    ...(args.observe !== undefined ? { observe: args.observe } : {}),
    ...(args.back !== undefined ? { back: args.back } : {}),
    ...(args.emit !== undefined ? { emit: args.emit } : {}),
    ...(args.split !== undefined ? { split: args.split } : {}),
    ...(args.markdown !== undefined ? { markdown: args.markdown } : {}),
    ...(args.retainHistory !== undefined ? { retainHistory: args.retainHistory } : {}),
    ...(args.allowProactiveTool !== undefined ? { allowProactiveTool: args.allowProactiveTool } : {}),
    ...(args.syncDesktopOutput !== undefined ? { syncDesktopOutput: args.syncDesktopOutput } : {}),
    ...(args.inboundFilter !== undefined ? { inboundFilter: args.inboundFilter } : {}),
    ...(args.outboundFilter !== undefined ? { outboundFilter: args.outboundFilter } : {}),
    ...((args as { offlineCatchUp?: WorldOfflineCatchUpMode | null }).offlineCatchUp !== undefined
      ? { offlineCatchUp: (args as { offlineCatchUp?: WorldOfflineCatchUpMode | null }).offlineCatchUp }
      : {}),
  });
  if (args.retainHistory !== undefined) {
    port.messagingHistory.setPolicy(existing.scopeKey, { retain: args.retainHistory });
  }
  port.sync();
  const summary = `已更新「${updated?.chatLabel ?? existing.chatLabel}」的挂载规则（on=${updated?.on ?? nextOn}, back=${updated?.back ?? nextBack}, retainHistory=${String(updated?.retainHistory ?? existing.retainHistory)}）。`;
  port.recordActivity({
    kind: "isolation",
    status: "ok",
    platform: existing.platform,
    scopeKey: existing.scopeKey,
    chatLabel: updated?.chatLabel ?? existing.chatLabel,
    sessionId: updated?.sessionId ?? existing.sessionId,
    summary,
  });
  return { ok: true, operation: args.operation, binding: updated, summary };
}

function handleBindingCreate(
  port: ProactiveOpsPort,
  allBindings: WorldBindingRecord[],
  args: WorldManageBindingArgs,
  explicitScope: string | undefined,
  explicitName: string | undefined,
): WorldManageBindingResult {
  if (!explicitScope) {
    return { ok: false, operation: "upsert", code: "missing_scope_key", reason: "新建挂载规则必须提供 scopeKey。" };
  }
  const targetSessionId = args.sessionId?.trim();
  if (!targetSessionId) {
    return { ok: false, operation: "upsert", code: "missing_session_id", reason: "新建挂载规则必须指定目标 sessionId。" };
  }

  const discovered = port.worldState.listDiscoveredScopes().find((d) => d.scopeKey === explicitScope);
  const parsed = parseScopeKey(
    explicitScope,
    discovered?.platform ?? "qq",
    discovered?.botId ?? "default",
    discovered?.chatKind ?? "group",
  );
  const chatKind = discovered?.chatKind ?? parsed.chatKind;
  const blocked = checkCrossGroupBindingGuard(port, allBindings, args, explicitScope, targetSessionId, chatKind);
  if (blocked) return blocked;

  const onMode = args.on ?? "mention";
  const observe = args.observe ?? false;
  const backMode = args.back ?? "reply";
  const retainHistory = args.retainHistory ?? false;
  const chatLabel =
    args.chatLabel?.trim() ||
    discovered?.chatLabel ||
    `${PLATFORM_LABELS[parsed.platform]} ${chatKind === "private" ? "私聊" : "群聊"} ${parsed.chatId}`;
  const topicLabel = args.topicLabel?.trim() || discovered?.topicLabel;

  const compat = port.checkCompatibility({
    platform: parsed.platform,
    scopeKey: explicitScope,
    chatKind,
    ...(topicLabel ? { topicLabel } : {}),
    on: onMode,
    observe,
    back: backMode,
  });
  if (compat.status === "incompatible") {
    return { ok: false, operation: "upsert", code: compat.code, reason: compat.reason };
  }

  const name = explicitName
    ? sanitizeSlug(explicitName)
    : sanitizeSlug(`${parsed.platform}-${parsed.chatId.slice(-8)}-${targetSessionId.slice(-6)}`);
  const created = port.worldState.upsertBinding({
    name,
    scopeKey: explicitScope,
    sessionId: targetSessionId,
    botId: discovered?.botId ?? parsed.botId,
    platform: discovered?.platform ?? parsed.platform,
    chatKind,
    chatLabel,
    ...(topicLabel ? { topicLabel } : {}),
    on: onMode,
    observe,
    back: backMode,
    emit: args.emit ?? "final",
    split: args.split ?? false,
    markdown: args.markdown ?? true,
    retainHistory,
    ...(args.allowProactiveTool !== undefined ? { allowProactiveTool: args.allowProactiveTool } : {}),
    ...(args.syncDesktopOutput !== undefined ? { syncDesktopOutput: args.syncDesktopOutput } : {}),
    ...(args.inboundFilter ? { inboundFilter: args.inboundFilter } : {}),
    ...(args.outboundFilter ? { outboundFilter: args.outboundFilter } : {}),
    ...((args as { offlineCatchUp?: WorldOfflineCatchUpMode }).offlineCatchUp
      ? { offlineCatchUp: (args as { offlineCatchUp?: WorldOfflineCatchUpMode }).offlineCatchUp }
      : {}),
    enabled: true,
  });
  port.worldState.deleteDiscoveredScope(explicitScope);
  port.messagingHistory.setPolicy(explicitScope, { retain: retainHistory });
  port.sync();

  const summary = `已为「${created.chatLabel}」创建独立挂载规则（${created.name}）。`;
  port.recordActivity({
    kind: "isolation",
    status: "ok",
    platform: created.platform,
    scopeKey: created.scopeKey,
    chatLabel: created.chatLabel,
    sessionId: created.sessionId,
    summary,
  });
  return { ok: true, operation: "upsert", binding: created, summary };
}

/** Manages scope bindings (upsert/update/pause/resume/remove) with cross-group approval guardrails. */
export function manageScopeBinding(
  port: ProactiveOpsPort,
  args: WorldManageBindingArgs,
): WorldManageBindingResult {
  const allBindings = port.worldState.listBindings();
  const explicitName = args.bindingName?.trim();
  const explicitScope = args.scopeKey?.trim();
  const existing =
    (explicitName ? allBindings.find((b) => b.name === explicitName) : undefined) ??
    (explicitScope
      ? (args.sessionId
          ? allBindings.find((b) => b.scopeKey === explicitScope && b.sessionId === args.sessionId && b.enabled) ??
            allBindings.find((b) => b.scopeKey === explicitScope && b.sessionId === args.sessionId)
          : undefined) ??
        allBindings.find((b) => b.scopeKey === explicitScope && b.enabled) ??
        allBindings.find((b) => b.scopeKey === explicitScope)
      : undefined);

  if (args.operation === "pause" || args.operation === "resume" || args.operation === "remove") {
    return handleBindingStateToggle(port, allBindings, args, existing);
  }
  if (args.operation === "update" || (args.operation === "upsert" && existing)) {
    return handleBindingUpdate(port, allBindings, args, existing);
  }
  return handleBindingCreate(port, allBindings, args, explicitScope, explicitName);
}
