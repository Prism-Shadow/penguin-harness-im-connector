/**
 * World Local Approvals Creation, Guarded Resolution & Side-Effect Executors.
 *
 * Responsibilities:
 * - Approval interaction parsers & natural-language intent detection
 * - Approval request creators (`cross_group_share`, `group_reopen`, `file_send`, `github_pr_merge`, natural)
 * - Guarded resolution (`resolveApprovalGuarded`) with optimistic view-version & idempotency checks
 * - Side-effect execution (`executeApproval`) and native IM button callback verification
 * - Re-exports native IM approval cards from `./approval-cards.js`
 *
 * ZERO imports from `controller.ts` or `questions.ts`.
 */
import path from "node:path";
import type { MessagingHistory, ResolveApprovalGuardedResult, WorldState } from "../storage/index.js";
import type {
  WorldTransportOutboundRequest,
  WorldTransportSupervisor,
} from "../transports/index.js";
import {
  parseGitHubScopePath,
  type WorldActivityEntry,
  type WorldApprovalDeliveryResult,
  type WorldApprovalEffect,
  type WorldApprovalRecord,
  type WorldBindingRecord,
  type WorldOutboxReceipt,
} from "../shared/vocabulary.js";
import { isTrustedController, listBotControllers } from "./account-settings.js";
import {
  dispatchNativeApprovalCard,
  maybeAutoDispatchApprovalCard,
  trackApprovalCardMessage,
  updateDispatchedApprovalCards,
  type TrackedApprovalCard,
  type WorldNativeApprovalCardResult,
} from "./approval-cards.js";
import {
  buildGitHubMergeConflictRebasePrompt,
  executeGitHubPrMerge,
} from "./approval-github-merge.js";
import {
  detectApprovalIntent,
  extractApprovalInteraction,
  type ParsedApprovalInteraction,
} from "./approval-parsers.js";
import {
  asNonEmptyString,
  firstString,
  omitUndefined,
  parseScopeKey,
  PLATFORM_LABELS,
  WorldControllerError,
  type ActivityRecordInput,
  type DeliverOutboundArgs,
  type NormalizedFrame,
  type WorldIngestRequest,
  type WorldIngestResult,
} from "./runtime-bridge.js";

export {
  buildGitHubMergeConflictRebasePrompt,
  detectApprovalIntent,
  dispatchNativeApprovalCard,
  extractApprovalInteraction,
  maybeAutoDispatchApprovalCard,
  updateDispatchedApprovalCards,
  type ParsedApprovalInteraction,
  type TrackedApprovalCard,
  type WorldNativeApprovalCardResult,
};

// ---- Public Types ----

export interface WorldRequestCrossGroupShareOptions {
  targetScopeKey?: string;
  requestedBy?: string;
}

export interface WorldRequestCrossGroupShareResult {
  approval: WorldApprovalRecord;
}

export interface WorldRequestGroupReopenOptions {
  reason?: string;
  requestedBy?: string;
}

export interface WorldRequestFileSendOptions {
  summary?: string;
  reason?: string;
  requestedBy?: string;
  filePath?: string;
  fileName?: string;
  mimeType?: string;
  fileKind?: "image" | "file" | "voice";
}

export interface WorldRequestGitHubPrMergeOptions {
  mergeMethod?: "merge" | "squash" | "rebase";
  commitTitle?: string;
  commitMessage?: string;
  sha?: string;
  reason?: string;
  requestedBy?: string;
}

export interface WorldApprovalRequestResult {
  approval: WorldApprovalRecord;
}

export type WorldResolveGuardedOutcome =
  | { status: "not_found" }
  | { status: "duplicate"; approval: WorldApprovalRecord; effect?: WorldApprovalEffect }
  | { status: "stale_view"; approval: WorldApprovalRecord; currentViewVersion: number; reason: string }
  | { status: "already_resolved"; approval: WorldApprovalRecord; reason: string }
  | { status: "accepted"; approval: WorldApprovalRecord; effect: WorldApprovalEffect };

// ---- Narrow Port ----

export interface ApprovalsPort {
  worldState: WorldState;
  messagingHistory: MessagingHistory;
  transportSupervisor: WorldTransportSupervisor;
  approvalCardMessages: Map<string, TrackedApprovalCard[]>;
  now: () => number;
  log: (line: string) => void;
  sync: () => void;
  recordActivity: (input: ActivityRecordInput) => WorldActivityEntry;
  createRotatedSession: (
    anchor: WorldBindingRecord,
    title: string,
    previousSessionId?: string,
  ) => Promise<{ sessionId: string }>;
  deliverOutbound: (args: DeliverOutboundArgs) => Promise<WorldOutboxReceipt>;
  bumpInbound: (nowMs: number) => void;
  dispatchWorkerRebase?: (args: {
    sessionId: string;
    scopeKey: string;
    prompt: string;
    owner: string;
    repo: string;
    prNumber: number;
    branch?: string;
  }) => Promise<boolean> | boolean;
  executeExtensionWrite?: (approval: WorldApprovalRecord) => Promise<WorldApprovalEffect>;
}

// ---- Internal Shared Helpers ----

function findPreferredScopeBinding(
  allBindings: readonly WorldBindingRecord[],
  scopeKey: string,
): WorldBindingRecord | undefined {
  return (
    allBindings.find((b) => b.enabled && b.scopeKey === scopeKey) ??
    allBindings.find((b) => b.scopeKey === scopeKey)
  );
}

function formatGroupNotifyFailure(transportError: string | undefined, kind: "reopen" | "share"): string {
  if (/主动消息|主动在群聊内发言|proactive/i.test(transportError ?? "")) {
    return kind === "reopen"
      ? "该群未开启 QQ 群主动发言开关，未发送进群通知（新会话已生效，不影响在群里 @ 机器人正常聊天）"
      : "未开启 QQ 群主动发言开关，未发送进群通知（共享已生效，不影响在群里 @ 机器人正常聊天）";
  }
  return transportError ?? (kind === "reopen" ? "群通知未能实时送达（新会话已生效）" : "未能实时送达进群通知（共享已生效）");
}

// ---- Approval Request Creators ----

function recordAndNotifyApproval(
  port: ApprovalsPort,
  approval: WorldApprovalRecord,
  activity: Omit<ActivityRecordInput, "kind" | "status" | "detail">,
): WorldApprovalRecord {
  port.recordActivity({ kind: "approval", status: "warning", ...activity, detail: approval.summary });
  void maybeAutoDispatchApprovalCard(port, approval);
  return approval;
}

export function requestCrossGroupShare(
  port: ApprovalsPort,
  sourceScopeKey: string,
  opts: WorldRequestCrossGroupShareOptions = {},
): WorldRequestCrossGroupShareResult {
  const allBindings = port.worldState.listBindings();
  const sourceBinding = findPreferredScopeBinding(allBindings, sourceScopeKey);
  if (!sourceBinding) {
    throw new WorldControllerError(404, "world_scope_not_bound", "未找到该群聊的挂载记录，请先为它关联对话。");
  }
  if (sourceBinding.chatKind !== "group") {
    throw new WorldControllerError(400, "world_private_share_forbidden", "私聊会话严格隔离，不允许参与跨群共享。");
  }

  const explicitTargetKey = opts.targetScopeKey?.trim();
  let targetBinding: WorldBindingRecord | undefined;
  if (explicitTargetKey) {
    if (explicitTargetKey === sourceScopeKey) {
      throw new WorldControllerError(400, "world_same_scope_share", "源群与目标群不能是同一个群聊。");
    }
    targetBinding = findPreferredScopeBinding(allBindings, explicitTargetKey);
    if (!targetBinding) {
      throw new WorldControllerError(404, "world_target_scope_not_found", "未找到目标群聊的挂载记录，请先为目标群关联对话。");
    }
    if (targetBinding.chatKind !== "group") {
      throw new WorldControllerError(400, "world_private_share_forbidden", "目标聊天为私聊，私聊会话绝不参与跨群共享。");
    }
  } else {
    const otherGroups = allBindings.filter((b) => b.enabled && b.chatKind === "group" && b.scopeKey !== sourceScopeKey);
    targetBinding =
      otherGroups.find((b) => b.platform === sourceBinding.platform && b.botId === sourceBinding.botId) ?? otherGroups[0];
  }

  const approval = port.worldState.createApproval({
    kind: "cross_group_share",
    title: targetBinding ? `跨群共享会话授权：${sourceBinding.chatLabel} ↔ ${targetBinding.chatLabel}` : "跨群共享会话授权",
    summary: targetBinding
      ? `请求创建全新共享会话，让「${sourceBinding.chatLabel}」与「${targetBinding.chatLabel}」共享同一 AI 对话上下文。`
      : `请求为「${sourceBinding.chatLabel}」创建独立跨群共享会话。`,
    impact: targetBinding
      ? `批准后将创建全新共享会话，并将「${sourceBinding.chatLabel}」与「${targetBinding.chatLabel}」共同挂载至该会话，绝不触碰任何私聊会话。`
      : "批准后将创建独立跨群共享会话并完成群挂载，绝不触碰任何私聊会话。",
    sourceScopeKey: sourceBinding.scopeKey,
    ...(targetBinding ? { targetScopeKey: targetBinding.scopeKey } : {}),
    sessionId: sourceBinding.sessionId,
    requestedBy: opts.requestedBy?.trim() || "local_user",
    payload: {
      sourceBindingName: sourceBinding.name,
      ...(targetBinding ? { targetBindingName: targetBinding.name } : {}),
      platform: sourceBinding.platform,
      botId: sourceBinding.botId,
    },
  });
  recordAndNotifyApproval(port, approval, {
    platform: sourceBinding.platform,
    scopeKey: sourceBinding.scopeKey,
    chatLabel: sourceBinding.chatLabel,
    sessionId: sourceBinding.sessionId,
    summary: targetBinding
      ? `已发起跨群共享审批：「${sourceBinding.chatLabel}」↔「${targetBinding.chatLabel}」`
      : `已发起跨群共享审批：「${sourceBinding.chatLabel}」`,
  });
  return { approval };
}

export function requestGroupReopenApproval(
  port: ApprovalsPort,
  scopeKey: string,
  opts: WorldRequestGroupReopenOptions = {},
): WorldApprovalRequestResult {
  const binding = findPreferredScopeBinding(port.worldState.listBindings(), scopeKey);
  if (!binding) {
    throw new WorldControllerError(404, "world_scope_not_bound", "未找到该群聊的挂载记录，请先为它关联对话。");
  }
  if (binding.chatKind !== "group") {
    throw new WorldControllerError(400, "world_private_reopen_no_approval", "私聊会话无需群聊重开审批，可直接重开对话。");
  }

  const parsed = parseScopeKey(binding.scopeKey, binding.platform, binding.botId, binding.chatKind);
  const reason = opts.reason?.trim();
  const approval = port.worldState.createApproval({
    kind: "group_reopen",
    title: `单群重开会话授权：${binding.chatLabel}`,
    summary: reason ? `「${binding.chatLabel}」请求重开新会话：${reason}` : `请求为「${binding.chatLabel}」创建全新会话并切换挂载。`,
    impact: `批准后将为「${binding.chatLabel}」创建全新 Penguin 会话并切换挂载，原有会话与历史记录将完整保留。`,
    sourceScopeKey: binding.scopeKey,
    sessionId: binding.sessionId,
    requestedBy: opts.requestedBy?.trim() || "local_user",
    payload: {
      bindingName: binding.name,
      platform: binding.platform,
      botId: binding.botId,
      chatId: parsed.chatId,
      ...(parsed.threadId ? { threadId: parsed.threadId } : {}),
      ...(reason ? { reason } : {}),
    },
  });
  recordAndNotifyApproval(port, approval, {
    platform: binding.platform,
    scopeKey: binding.scopeKey,
    chatLabel: binding.chatLabel,
    sessionId: binding.sessionId,
    summary: `已发起单群重开审批：「${binding.chatLabel}」`,
  });
  return { approval };
}

export function requestFileSendApproval(
  port: ApprovalsPort,
  scopeKey: string,
  opts: WorldRequestFileSendOptions = {},
): WorldApprovalRequestResult {
  const binding = findPreferredScopeBinding(port.worldState.listBindings(), scopeKey);
  if (!binding) {
    throw new WorldControllerError(404, "world_scope_not_bound", "未找到该空间的挂载记录，请先为它关联对话。");
  }

  const parsed = parseScopeKey(binding.scopeKey, binding.platform, binding.botId, binding.chatKind);
  const summaryText = opts.summary?.trim();
  const reasonText = opts.reason?.trim();
  const detailText = summaryText && reasonText ? `${summaryText}（${reasonText}）` : summaryText || reasonText;
  const approval = port.worldState.createApproval({
    kind: "file_send",
    title: `外部文件发送确认：${binding.chatLabel}`,
    summary: detailText ? `请求向「${binding.chatLabel}」发送文件或资料：${detailText}` : `请求向「${binding.chatLabel}」发送文件或资料。`,
    impact: `批准后将向「${binding.chatLabel}」投递本次确认的文件或资料；拒绝则不会向外部发送任何内容。`,
    sourceScopeKey: binding.scopeKey,
    targetScopeKey: binding.scopeKey,
    sessionId: binding.sessionId,
    requestedBy: opts.requestedBy?.trim() || "local_user",
    payload: {
      bindingName: binding.name,
      platform: binding.platform,
      botId: binding.botId,
      chatId: parsed.chatId,
      ...(parsed.threadId ? { threadId: parsed.threadId } : {}),
      ...(summaryText ? { requestText: summaryText } : reasonText ? { requestText: reasonText } : {}),
      ...(reasonText ? { reason: reasonText } : {}),
      ...(opts.filePath?.trim() ? { filePath: opts.filePath.trim() } : {}),
      ...(opts.fileName?.trim() ? { fileName: opts.fileName.trim() } : {}),
      ...(opts.mimeType?.trim() ? { mimeType: opts.mimeType.trim() } : {}),
      ...(opts.fileKind ? { fileKind: opts.fileKind } : {}),
    },
  });
  recordAndNotifyApproval(port, approval, {
    platform: binding.platform,
    scopeKey: binding.scopeKey,
    chatLabel: binding.chatLabel,
    sessionId: binding.sessionId,
    summary: `已发起文件发送审批：「${binding.chatLabel}」`,
  });
  return { approval };
}

export function requestGitHubPrMerge(
  port: ApprovalsPort,
  scopeKey: string,
  opts: WorldRequestGitHubPrMergeOptions = {},
): WorldApprovalRequestResult {
  const trimmedScope = scopeKey.trim();
  const ghParsed = parseGitHubScopePath(trimmedScope);
  if (!ghParsed || ghParsed.resourceKind === "discussion") {
    throw new WorldControllerError(
      400,
      "invalid_github_pr_scope",
      "合并 GitHub PR 审批需要有效的 GitHub PR 空间路径（例如 github/<botId>/repo/<owner>/<repo>/pr/<num>）。",
    );
  }
  const binding = findPreferredScopeBinding(port.worldState.listBindings(), trimmedScope);
  const mergeMethod: "merge" | "squash" | "rebase" =
    opts.mergeMethod === "squash" || opts.mergeMethod === "rebase" ? opts.mergeMethod : "merge";
  const commitTitle = opts.commitTitle?.trim();
  const commitMessage = opts.commitMessage?.trim();
  const sha = opts.sha?.trim();
  const reason = opts.reason?.trim();
  const prLabel = `${ghParsed.owner}/${ghParsed.repo} #${ghParsed.number}`;

  const approval = port.worldState.createApproval({
    kind: "github_pr_merge",
    title: `合并 GitHub PR：${prLabel}`,
    summary: reason ? `请求使用 ${mergeMethod} 方式合并 PR ${prLabel}：${reason}` : `请求使用 ${mergeMethod} 方式合并 PR ${prLabel}。`,
    impact: `批准后将调用 GitHub API（${mergeMethod}）将 ${prLabel} 合并至目标分支；若 GitHub App 未开通 Contents: Read & Write 权限，将返回明确权限提示。`,
    sourceScopeKey: trimmedScope,
    targetScopeKey: trimmedScope,
    ...(binding?.sessionId ? { sessionId: binding.sessionId } : {}),
    requestedBy: opts.requestedBy?.trim() || "local_user",
    payload: {
      platform: "github",
      botId: ghParsed.botId,
      owner: ghParsed.owner,
      repo: ghParsed.repo,
      prNumber: ghParsed.number,
      mergeMethod,
      ...(commitTitle ? { commitTitle } : {}),
      ...(commitMessage ? { commitMessage } : {}),
      ...(sha ? { sha } : {}),
      ...(reason ? { reason } : {}),
      ...(binding ? { bindingName: binding.name } : {}),
    },
  });
  recordAndNotifyApproval(port, approval, {
    platform: "github",
    scopeKey: trimmedScope,
    chatLabel: binding?.chatLabel ?? `${prLabel} (PR)`,
    ...(binding?.sessionId ? { sessionId: binding.sessionId } : {}),
    summary: `已发起 GitHub PR 合并审批：${prLabel}（${mergeMethod}）`,
  });
  return { approval };
}

export function createNaturalApproval(
  port: ApprovalsPort,
  kind: "group_reopen" | "cross_group_share" | "file_send",
  binding: WorldBindingRecord,
  frame: NormalizedFrame,
): WorldApprovalRecord {
  const preview = frame.text.slice(0, 140) || "（控制指令）";
  const requestedBy = frame.senderLabel || frame.senderId;
  const commonPayload = {
    platform: binding.platform,
    botId: binding.botId,
    chatId: frame.chatId,
    ...(frame.threadId ? { threadId: frame.threadId } : {}),
    eventId: frame.eventId,
  };

  let approval: WorldApprovalRecord;
  if (kind === "group_reopen") {
    approval = port.worldState.createApproval({
      kind: "group_reopen",
      title: "单群重开会话授权",
      summary: `「${binding.chatLabel}」收到重开新会话请求：${preview}`,
      impact: `批准后将为「${binding.chatLabel}」创建全新 Penguin 会话并切换挂载，原有会话与历史记录将完整保留。`,
      sourceScopeKey: binding.scopeKey,
      sessionId: binding.sessionId,
      requestedBy,
      payload: { bindingName: binding.name, ...commonPayload },
    });
  } else if (kind === "cross_group_share") {
    const otherGroups = port.worldState
      .listBindings()
      .filter((b) => b.enabled && b.chatKind === "group" && b.scopeKey !== binding.scopeKey);
    const targetBinding =
      otherGroups.find((b) => frame.text.includes(b.chatLabel)) ??
      otherGroups.find((b) => b.platform === binding.platform && b.botId === binding.botId) ??
      otherGroups[0];
    approval = port.worldState.createApproval({
      kind: "cross_group_share",
      title: "跨群共享会话授权",
      summary: `「${binding.chatLabel}」发起跨群共享请求：${preview}`,
      impact: targetBinding
        ? `批准后将创建全新共享会话，并将「${binding.chatLabel}」与「${targetBinding.chatLabel}」共同挂载至该会话，绝不触碰任何私聊会话。`
        : "批准后将创建独立跨群共享会话并完成群挂载，绝不触碰任何私聊会话。",
      sourceScopeKey: binding.scopeKey,
      ...(targetBinding ? { targetScopeKey: targetBinding.scopeKey } : {}),
      sessionId: binding.sessionId,
      requestedBy,
      payload: {
        sourceBindingName: binding.name,
        ...(targetBinding ? { targetBindingName: targetBinding.name } : {}),
        ...commonPayload,
      },
    });
  } else {
    approval = port.worldState.createApproval({
      kind: "file_send",
      title: "外部群聊文件发送确认",
      summary: `「${binding.chatLabel}」请求向外部群聊发送文件或资料：${preview}`,
      impact: `批准后将向「${binding.chatLabel}」投递本次确认的文件或资料摘要；拒绝则不会向外部发送任何内容。`,
      sourceScopeKey: binding.scopeKey,
      targetScopeKey: binding.scopeKey,
      sessionId: binding.sessionId,
      requestedBy,
      payload: { bindingName: binding.name, ...commonPayload, requestText: preview },
    });
  }

  return recordAndNotifyApproval(port, approval, {
    platform: binding.platform,
    scopeKey: binding.scopeKey,
    chatLabel: binding.chatLabel,
    sessionId: binding.sessionId,
    summary: `触发本机审批：${approval.kindLabel}（${binding.chatLabel}）`,
  });
}

/**
 * Resolves an inbound natural-language approval intent (`group_reopen` / `cross_group_share` / `file_send`),
 * automatically approving & executing it when triggered by an authorized `trusted_controller` and global
 * `trustedAutoApprove` mode is enabled (always leaving a full audit record in `world_approvals`).
 */
export async function processNaturalApprovalIntent(
  port: ApprovalsPort,
  args: {
    approvalKind: "group_reopen" | "cross_group_share" | "file_send";
    binding: WorldBindingRecord;
    frame: NormalizedFrame;
    scopeKey: string;
    isAuthorizedReopen: boolean;
    isTrustedSender: boolean;
  },
): Promise<{ approval: WorldApprovalRecord; replyText: string; autoApproved: boolean }> {
  const { approvalKind, binding, frame, scopeKey, isAuthorizedReopen, isTrustedSender } = args;
  const existingPending = port.worldState
    .listApprovals("pending")
    .find((a) => a.kind === approvalKind && a.sourceScopeKey === scopeKey);
  const approval = existingPending ?? createNaturalApproval(port, approvalKind, binding, frame);

  const canAutoApprove =
    isTrustedSender && port.worldState.getGlobalSettings().trustedAutoApprove === true;
  if (canAutoApprove) {
    const resolved = await resolveApprovalGuarded(port, approval.id, {
      decision: "approved",
      resolvedBy: "auto:trusted_controller",
      note: "可信管理员自动过审批模式已开启",
      viewVersion: approval.viewVersion ?? 1,
    });
    if (resolved.status === "accepted") {
      return {
        approval: resolved.approval,
        replyText: `✅ 已按可信管理员自动过审批模式执行（${approval.kindLabel}）：${resolved.effect.summary}`,
        autoApproved: true,
      };
    }
  }

  const replyText =
    approvalKind === "group_reopen" && !isAuthorizedReopen
      ? existingPending
        ? "权限不足：普通群成员无法直接重开群会话。当前已有待确认的单群重开申请，请等待获授权的主人在电脑端「本机审批」或私聊确认。"
        : "权限不足：你当前不是获授权的可信主人，无法直接重开群会话。该请求已提交至电脑端「本机审批」，需由获授权的主人确认后才会生效。"
      : `该操作（${approval.kindLabel}）需要获授权的主人确认，已提交至 Penguin「本机审批」等待处理（也可由可信主人私聊机器人回复 /confirm 确认）。`;
  return { approval, replyText, autoApproved: false };
}

// ---- Approval Guarded Resolution & Side-Effect Executors ----

async function executeGroupReopen(
  port: ApprovalsPort,
  approval: WorldApprovalRecord,
  allBindings: WorldBindingRecord[],
): Promise<WorldApprovalEffect> {
  const bindingName = asNonEmptyString(approval.payload.bindingName);
  const targets = allBindings.filter(
    (b) => (bindingName && b.name === bindingName) || (approval.sourceScopeKey && b.scopeKey === approval.sourceScopeKey),
  );
  const anchor = targets[0];
  if (!anchor) {
    return { applied: false, kind: "group_reopen", summary: "已批准，但未找到对应的群挂载记录。" };
  }
  const created = await port.createRotatedSession(
    anchor,
    `${PLATFORM_LABELS[anchor.platform]} · ${anchor.chatLabel}${anchor.topicLabel ? ` / ${anchor.topicLabel}` : ""}`,
    approval.sessionId,
  );
  const updatedBindings: string[] = [];
  for (const b of targets) {
    port.worldState.patchBinding(b.name, { sessionId: created.sessionId });
    updatedBindings.push(b.name);
  }
  port.sync();
  const parsed = parseScopeKey(anchor.scopeKey, anchor.platform, anchor.botId, anchor.chatKind);
  const receipt = await port.deliverOutbound({
    binding: { ...anchor, sessionId: created.sessionId },
    chatId: parsed.chatId,
    threadId: parsed.threadId,
    text: "主人已批准单群重开授权，已自动切换至全新会话（原会话记录已保留）。",
    markdown: anchor.markdown,
  });
  const deliveredOk = receipt.transportDelivered !== false;
  const failReason = !deliveredOk ? formatGroupNotifyFailure(receipt.transportError, "reopen") : undefined;
  return {
    applied: true,
    kind: "group_reopen",
    summary: deliveredOk
      ? "已批准并自动切换至新会话（原会话已保留）。"
      : `已批准并切换至新会话（原会话已保留）；但「${anchor.chatLabel}」${failReason}。`,
    newSessionId: created.sessionId,
    updatedBindings,
    receiptId: receipt.id,
    deliveryResults: [
      {
        scopeKey: anchor.scopeKey,
        chatLabel: anchor.chatLabel,
        delivered: deliveredOk,
        ...(failReason ? { reason: failReason } : {}),
        receiptId: receipt.id,
      },
    ],
  };
}

async function executeCrossGroupShare(
  port: ApprovalsPort,
  approval: WorldApprovalRecord,
  allBindings: WorldBindingRecord[],
): Promise<WorldApprovalEffect> {
  const sourceBindings = allBindings.filter(
    (b) =>
      b.chatKind === "group" &&
      ((approval.sourceScopeKey && b.scopeKey === approval.sourceScopeKey) ||
        (typeof approval.payload.sourceBindingName === "string" && b.name === approval.payload.sourceBindingName)),
  );
  const targetBindings = allBindings.filter(
    (b) =>
      b.chatKind === "group" &&
      ((approval.targetScopeKey && b.scopeKey === approval.targetScopeKey) ||
        (typeof approval.payload.targetBindingName === "string" && b.name === approval.payload.targetBindingName)),
  );
  const combined = new Map<string, WorldBindingRecord>();
  for (const b of [...sourceBindings, ...targetBindings]) {
    if (b.chatKind === "group") combined.set(b.name, b);
  }
  const anchor = sourceBindings[0] ?? targetBindings[0];
  if (!anchor) {
    return { applied: false, kind: "cross_group_share", summary: "已批准，但未找到可参与共享的群挂载记录。" };
  }
  const srcLabel = sourceBindings[0]?.chatLabel ?? "源群";
  const tgtLabel = targetBindings[0]?.chatLabel ?? "目标群";
  const created = await port.createRotatedSession(anchor, `跨群共享 · ${srcLabel} ↔ ${tgtLabel}`, approval.sessionId);
  const updatedBindings: string[] = [];
  for (const b of combined.values()) {
    port.worldState.patchBinding(b.name, { sessionId: created.sessionId });
    updatedBindings.push(b.name);
  }
  port.sync();

  let lastReceiptId: string | undefined;
  const deliveryResults: WorldApprovalDeliveryResult[] = [];
  for (const b of combined.values()) {
    const parsed = parseScopeKey(b.scopeKey, b.platform, b.botId, b.chatKind);
    const r = await port.deliverOutbound({
      binding: { ...b, sessionId: created.sessionId },
      chatId: parsed.chatId,
      threadId: parsed.threadId,
      text: `主人已批准跨群共享，本群已挂载至新的共享会话（${srcLabel} ↔ ${tgtLabel}）。`,
      markdown: b.markdown,
    });
    lastReceiptId = r.id;
    const ok = r.transportDelivered !== false;
    const failReason = !ok ? formatGroupNotifyFailure(r.transportError, "share") : undefined;
    deliveryResults.push({
      scopeKey: b.scopeKey,
      chatLabel: b.chatLabel,
      delivered: ok,
      ...(failReason ? { reason: failReason } : {}),
      receiptId: r.id,
    });
  }
  const deliveredNames = deliveryResults.filter((d) => d.delivered).map((d) => `「${d.chatLabel}」`);
  const failedItems = deliveryResults.filter((d) => !d.delivered);
  const summaryText =
    failedItems.length === 0
      ? "已批准并创建全新共享会话，相关群挂载已同步切换（未触碰任何私聊）。"
      : `跨群共享已生效（未触碰任何私聊）：${deliveredNames.length > 0 ? `已通知${deliveredNames.join("、")}；` : ""}${failedItems
          .map((f) => `「${f.chatLabel}」${f.reason ?? "未发送进群通知"}`)
          .join("；")}。`;

  port.recordActivity({
    kind: "isolation",
    status: failedItems.length > 0 ? "warning" : "ok",
    platform: anchor.platform,
    scopeKey: anchor.scopeKey,
    chatLabel: `${srcLabel} ↔ ${tgtLabel}`,
    sessionId: created.sessionId,
    summary: `已启用跨群共享上下文：「${srcLabel}」↔「${tgtLabel}」`,
    detail: failedItems.length > 0 ? `${summaryText}（共享会话 ${created.sessionId}）` : `共享会话 ${created.sessionId}（绝不触碰任何私聊）`,
  });
  return {
    applied: true,
    kind: "cross_group_share",
    summary: summaryText,
    newSessionId: created.sessionId,
    updatedBindings,
    ...(lastReceiptId ? { receiptId: lastReceiptId } : {}),
    deliveryResults,
  };
}

function inferApprovalFileKind(
  payload: Record<string, unknown>,
  fileName: string | undefined,
  filePath: string | undefined,
): "image" | "file" | "voice" {
  const rawKind = firstString(payload.fileKind, payload.kind);
  if (rawKind === "image" || rawKind === "voice" || rawKind === "file") return rawKind;
  const target = fileName ?? filePath ?? "";
  if (/\.(png|jpe?g|gif|webp|bmp)$/i.test(target)) return "image";
  if (/\.(ogg|opus|mp3|wav|amr|m4a)$/i.test(target)) return "voice";
  return "file";
}

async function executeFileSendApproval(
  port: ApprovalsPort,
  approval: WorldApprovalRecord,
  allBindings: WorldBindingRecord[],
): Promise<WorldApprovalEffect> {
  const scopeKey = approval.targetScopeKey ?? approval.sourceScopeKey;
  const binding =
    allBindings.find((b) => b.scopeKey === scopeKey) ??
    allBindings.find((b) => b.name === approval.payload.bindingName);
  if (!binding && !scopeKey) {
    return { applied: false, kind: "file_send", summary: "已批准，但缺少目标群信息，未发送文件。" };
  }
  const effectiveScopeKey = binding?.scopeKey ?? scopeKey!;
  const parsed = parseScopeKey(
    effectiveScopeKey,
    binding?.platform ?? "qq",
    binding?.botId ?? "default",
    binding?.chatKind ?? "group",
  );
  const filePath = asNonEmptyString(approval.payload.filePath);
  const fileName = asNonEmptyString(approval.payload.fileName) ?? (filePath ? path.basename(filePath) : undefined);
  const fileKind = inferApprovalFileKind(approval.payload, fileName, filePath);
  const mimeType = asNonEmptyString(approval.payload.mimeType);
  const outboundAttachments: WorldTransportOutboundRequest["attachments"] = filePath
    ? [omitUndefined({ kind: fileKind, filePath, fileName, mimeType })]
    : undefined;
  const fileNote = fileName ?? asNonEmptyString(approval.payload.requestText) ?? approval.title;
  const nowIso = new Date(port.now()).toISOString();
  const effectiveBinding: WorldBindingRecord = binding ?? {
    name: "approved-file-send",
    scopeKey: effectiveScopeKey,
    sessionId: approval.sessionId ?? "approved",
    botId: parsed.botId,
    platform: parsed.platform,
    chatKind: parsed.chatKind,
    chatLabel: parsed.chatId,
    on: "mention",
    observe: false,
    back: "send",
    emit: "final",
    split: false,
    markdown: true,
    retainHistory: port.messagingHistory.getPolicy(effectiveScopeKey).retain,
    enabled: true,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  const receipt = await port.deliverOutbound(
    omitUndefined<DeliverOutboundArgs>({
      binding: effectiveBinding,
      chatId: parsed.chatId,
      threadId: parsed.threadId,
      text: `主人已批准文件发送请求，已投递：${fileNote}`,
      markdown: binding?.markdown ?? true,
      attachments: outboundAttachments,
      activitySummary: outboundAttachments
        ? `已批准并上传文件至 ${PLATFORM_LABELS[effectiveBinding.platform]}「${effectiveBinding.chatLabel}」：${fileNote}`
        : undefined,
    }),
  );
  const uploaded = Boolean(receipt.transportDelivered && receipt.attachments?.length);
  return {
    applied: true,
    kind: "file_send",
    summary: uploaded ? `已批准并完成外部群聊文件上传与投递（${fileNote}）。` : "已批准并完成外部群聊文件投递。",
    receiptId: receipt.id,
  };
}

/** Executes the approved side effect (`group_reopen`, `cross_group_share`, `github_pr_merge`, or `file_send`). */
export async function executeApproval(
  port: ApprovalsPort,
  approval: WorldApprovalRecord,
): Promise<WorldApprovalEffect> {
  if (approval.status !== "approved") {
    return { applied: false, kind: approval.kind, summary: "已拒绝该请求，未执行外部操作。" };
  }
  const allBindings = port.worldState.listBindings();
  if (approval.kind === "group_reopen") return executeGroupReopen(port, approval, allBindings);
  if (approval.kind === "cross_group_share") return executeCrossGroupShare(port, approval, allBindings);
  if (approval.kind === "github_pr_merge") return executeGitHubPrMerge(port, approval, allBindings);
  if (approval.kind === "extension_write") {
    return port.executeExtensionWrite
      ? await port.executeExtensionWrite(approval)
      : { applied: false, kind: "extension_write", summary: "当前运行时未启用扩展写入执行器。" };
  }
  return executeFileSendApproval(port, approval, allBindings);
}

/** Resolves an approval with view-version & interaction idempotency guard, then executes side effects. */
export async function resolveApprovalGuarded(
  port: ApprovalsPort,
  id: string,
  input: { decision: "approved" | "rejected"; resolvedBy: string; note?: string; viewVersion?: number; interactionId?: string },
): Promise<WorldResolveGuardedOutcome> {
  const guarded: ResolveApprovalGuardedResult = port.worldState.resolveApprovalGuarded(id, input);
  if (guarded.status === "not_found") return { status: "not_found" };
  if (guarded.status === "duplicate") {
    return { status: "duplicate", approval: guarded.approval, ...(guarded.cachedEffect ? { effect: guarded.cachedEffect } : {}) };
  }
  if (guarded.status === "stale_view" || guarded.status === "already_resolved") return guarded;

  const effect = await executeApproval(port, guarded.approval);
  if (input.interactionId) {
    port.worldState.recordInteractionReceipt(input.interactionId, guarded.approval.id, input.decision, effect);
  }
  port.recordActivity({
    kind: "approval",
    status: guarded.approval.status === "approved" ? "ok" : "info",
    ...(guarded.approval.sourceScopeKey ? { scopeKey: guarded.approval.sourceScopeKey } : {}),
    ...(effect.newSessionId ?? guarded.approval.sessionId ? { sessionId: effect.newSessionId ?? guarded.approval.sessionId } : {}),
    summary: `审批已${guarded.approval.status === "approved" ? "批准" : "拒绝"}：${guarded.approval.title}`,
    detail: effect.summary,
  });
  await updateDispatchedApprovalCards(port, guarded.approval, effect);
  return { status: "accepted", approval: guarded.approval, effect };
}

function guardNativeApprovalButton(
  port: ApprovalsPort,
  req: WorldIngestRequest,
  interaction: ParsedApprovalInteraction,
  existingApproval: WorldApprovalRecord | null,
  fallbackScope: string,
): WorldIngestResult | null {
  if (!interaction.isNativeButton) return null;
  const checkBotId =
    firstString(interaction.botId, req.botId, existingApproval?.payload.botId, fallbackScope.split("/")[1]) ?? "default";
  const senderId = interaction.senderId?.trim();
  const controllers = listBotControllers(port.worldState, req.platform, checkBotId);
  const isTrusted = senderId ? isTrustedController(port.worldState, req.platform, checkBotId, senderId) : false;
  const isDmOwner =
    interaction.chatKind === "private" &&
    Boolean(senderId) &&
    controllers.length === 0 &&
    port.worldState.listBindings().some(
      (b) =>
        b.enabled &&
        b.platform === req.platform &&
        b.botId === checkBotId &&
        b.chatKind === "private" &&
        parseScopeKey(b.scopeKey, b.platform, b.botId, "private").chatId === senderId,
    );
  if (isTrusted || isDmOwner) return null;

  const denyMsg = "权限不足：仅获授权的可信主人或私聊主人可点击审批按钮，该审批仍保持待确认状态。";
  port.recordActivity({
    kind: "approval",
    status: "warning",
    platform: req.platform,
    scopeKey: fallbackScope,
    summary: `已拦截未授权审批按钮点击（${interaction.resolvedBy}）`,
    detail: denyMsg,
  });
  if (req.platform === "telegram" && interaction.callbackQueryId && port.transportSupervisor.getTransport("telegram", checkBotId)) {
    void port.transportSupervisor
      .callAction("telegram", checkBotId, omitUndefined({
        scopeKey: fallbackScope, chatId: interaction.chatId ?? "0", chatKind: interaction.chatKind ?? ("group" as const),
        threadId: interaction.threadId, action: "telegram.callback.answer",
        args: { callbackQueryId: interaction.callbackQueryId, text: denyMsg, showAlert: true },
      }))
      .catch(() => {});
  }
  return omitUndefined<WorldIngestResult>({
    outcome: "denied", reason: denyMsg, scopeKey: fallbackScope,
    eventId: interaction.interactionId, approval: existingApproval ?? undefined,
  });
}

function buildApprovalIngestResult(
  port: ApprovalsPort,
  outcome: WorldResolveGuardedOutcome,
  interaction: ParsedApprovalInteraction,
  scopeKey: string,
  nowMs: number,
): WorldIngestResult {
  if (outcome.status === "not_found") {
    return { outcome: "conflict", conflictCode: "not_found", reason: "未找到对应的审批请求。", scopeKey, eventId: interaction.interactionId };
  }
  if (outcome.status === "duplicate") {
    return omitUndefined<WorldIngestResult>({
      outcome: "duplicate", duplicate: true, reason: "重复交互已幂等返回上次处理结果，未重复执行副作用。",
      scopeKey, eventId: interaction.interactionId, approval: outcome.approval, effect: outcome.effect,
    });
  }
  if (outcome.status === "stale_view" || outcome.status === "already_resolved") {
    return { outcome: "conflict", conflictCode: outcome.status, reason: outcome.reason, scopeKey, eventId: interaction.interactionId, approval: outcome.approval };
  }
  port.bumpInbound(nowMs);
  return { outcome: "approval_resolved", scopeKey, eventId: interaction.interactionId, approval: outcome.approval, effect: outcome.effect };
}

/** Handles inbound Telegram/Discord/Feishu approval button clicks with strict trusted-owner checks. */
export async function handleApprovalInteractionFrame(
  port: ApprovalsPort,
  req: WorldIngestRequest,
  interaction: ParsedApprovalInteraction,
  nowMs: number,
): Promise<WorldIngestResult> {
  const existingApproval = port.worldState.findApproval(interaction.approvalId);
  const fallbackScope = interaction.scopeKey ?? existingApproval?.sourceScopeKey ?? `${req.platform}/${req.botId ?? "default"}`;
  const denied = guardNativeApprovalButton(port, req, interaction, existingApproval, fallbackScope);
  if (denied) return denied;

  if ((req.platform === "telegram" || req.platform === "discord") && interaction.cardMessageId && interaction.chatId) {
    trackApprovalCardMessage(port.approvalCardMessages, interaction.approvalId, omitUndefined({
      platform: req.platform, botId: interaction.botId ?? req.botId ?? "default", scopeKey: fallbackScope,
      chatKind: interaction.chatKind ?? ("private" as const), chatId: interaction.chatId,
      threadId: interaction.threadId, messageId: interaction.cardMessageId,
    }));
  }

  const outcome = await resolveApprovalGuarded(port, interaction.approvalId, omitUndefined({
    decision: interaction.decision, resolvedBy: interaction.resolvedBy, note: interaction.note,
    viewVersion: interaction.viewVersion, interactionId: interaction.interactionId,
  }));
  const resolvedFallbackScope =
    interaction.scopeKey ??
    (outcome.status !== "not_found" ? outcome.approval.sourceScopeKey : undefined) ??
    `${req.platform}/${req.botId ?? "default"}`;
  return buildApprovalIngestResult(port, outcome, interaction, resolvedFallbackScope, nowMs);
}
