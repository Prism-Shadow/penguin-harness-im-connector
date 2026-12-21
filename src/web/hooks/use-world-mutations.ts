/**
 * Workspace mutation and approval-resolution hooks for `useWorldWorkspace`.
 * Keeps `use-world-workspace.ts` focused on overview polling and host context lookup
 * while providing unified busy-state, error-toast, and approval-conflict handling.
 */
import { useCallback, useState, type Dispatch, type SetStateAction } from "react";
import { toastError, toastSuccess } from "@prismshadow/penguin-ui";
import type {
  WorldApprovalEffect,
  WorldApprovalRecord,
  WorldOverviewResponse,
  WorldPendingOwnerClaim,
  WorldScopeNode,
} from "../../shared/vocabulary.js";
import {
  claimWorldFirstOwner,
  createHostSession,
  createWorldAccount,
  createWorldBinding,
  deleteWorldAccount,
  deleteWorldBinding,
  deleteWorldFilter,
  getHostSession,
  patchHostSession,
  patchWorldBinding,
  requestCrossGroupShare,
  resolveWorldApproval,
  splitScopeIndependent,
  upsertWorldFilter,
  type ClaimWorldFirstOwnerResponse,
  type CreateWorldAccountPayload,
  type CreateWorldBindingPayload,
  type PatchWorldBindingPayload,
  type UpsertWorldFilterInput,
} from "../api";
import { friendlyWorldError } from "../api-meta";
import type { ApprovalResolveMeta, ApprovedResultNotice } from "../components/WorldApprovalModal";
import { extractMergedSha, resolveGitHubMergePermissionHint } from "./workspace-helpers";

/** Dependencies required by `useWorldMutations` to run API mutations and sync UI state. */
export interface WorldMutationDeps {
  sessionId: string;
  resolvedProjectId?: string;
  scopedAgentId?: string;
  agents: Array<{ agentId: string; name?: string | null }>;
  setBusy: Dispatch<SetStateAction<boolean>>;
  setApprovalOpen: Dispatch<SetStateAction<boolean>>;
  setAvailableSessions: Dispatch<
    SetStateAction<Array<{ sessionId: string; title?: string | null }>>
  >;
  refresh: () => Promise<void>;
  refreshHostContext: () => Promise<void>;
}

/** Notifies sidebar relay marks that World bindings changed. */
function emitBindingsChanged(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event("world:bindings-changed"));
  }
}

/** Formats a claim sender's handle or ID for toast confirmation copy. */
function formatClaimSenderDisplay(claim: WorldPendingOwnerClaim): string {
  const label = claim.senderLabel?.trim();
  if (!label) return claim.senderId;
  return label.startsWith("@") ? label : `@${label}`;
}

/** Creates a new host session for a scope and binds it using capability-matched defaults. */
async function createAndBindScopeSession(
  scope: WorldScopeNode,
  projectId: string,
  agentId: string,
  currentSessionId: string,
): Promise<{ sessionId: string; title: string }> {
  const current = currentSessionId ? await getHostSession(currentSessionId).catch(() => null) : null;
  const modelPair =
    current?.session.provider && current?.session.modelId
      ? { provider: current.session.provider, modelId: current.session.modelId }
      : {};
  const created = await createHostSession(projectId, agentId, modelPair);
  const title = `${scope.platformLabel} · ${scope.chatLabel}${scope.topicLabel ? ` / ${scope.topicLabel}` : ""}`;
  await patchHostSession(created.session.sessionId, { title }).catch(() => {});
  await createWorldBinding({
    scopeKey: scope.scopeKey,
    sessionId: created.session.sessionId,
    botId: scope.botId,
    platform: scope.platform,
    chatKind: scope.chatKind,
    chatLabel: scope.chatLabel,
    ...(scope.topicLabel ? { topicLabel: scope.topicLabel } : {}),
    on: scope.capabilities.observeAll ? "all" : "mention",
    observe: false,
    back: scope.capabilities.proactiveSend ? "send" : "reply",
    emit: "final",
    split: false,
    markdown: true,
    retainHistory: scope.capabilities.localHistoryEnabled,
  });
  return { sessionId: created.session.sessionId, title };
}

/** Builds the user-facing toast message for a saved hook filter rule. */
function filterSaveSuccessMessage(input: UpsertWorldFilterInput): string {
  if (input.kind === "debounce") return "已开启防连发合批规则";
  if (input.direction === "outbound") return `已保存被动发送脚本「${input.name}」`;
  return `已保存被动接收脚本「${input.name}」`;
}

/** Creates a session-creation + binding handler with model-configuration error hints. */
function makeCreateSessionAndBindHandler(deps: WorldMutationDeps) {
  return async (scope: WorldScopeNode) => {
    const agentId = deps.scopedAgentId || deps.agents[0]?.agentId;
    if (!deps.resolvedProjectId || !agentId) {
      toastError("请先选择一个项目与智能体，再新建专属对话。");
      return;
    }
    deps.setBusy(true);
    try {
      const { sessionId: newId, title } = await createAndBindScopeSession(
        scope,
        deps.resolvedProjectId,
        agentId,
        deps.sessionId,
      );
      deps.setAvailableSessions((prev) => [
        { sessionId: newId, title },
        ...prev.filter((s) => s.sessionId !== newId),
      ]);
      toastSuccess("已为该群新建专属对话并完成绑定");
      await deps.refresh();
    } catch (err) {
      const raw = err instanceof Error ? err.message : "";
      const fallback = /default model|modelId|provider/i.test(raw)
        ? "当前项目尚未配置默认模型，请先在项目设置或对话中选择模型后再新建。"
        : friendlyWorldError(err, "新建专属对话失败，请稍后重试。");
      toastError(fallback);
    } finally {
      deps.setBusy(false);
    }
  };
}

/**
 * Provides all workspace CRUD mutation handlers (bindings, accounts, filters,
 * cross-group sharing, owner claims, and one-click session creation).
 */
export function useWorldMutations(deps: WorldMutationDeps) {
  const { setBusy, setApprovalOpen, refresh, refreshHostContext } = deps;
  const runBusy = useCallback(
    async <T,>(action: () => Promise<T>, fallbackError: string, rethrow = false): Promise<T | void> => {
      setBusy(true);
      try {
        return await action();
      } catch (err) {
        toastError(friendlyWorldError(err, fallbackError));
        if (rethrow) throw err;
      } finally {
        setBusy(false);
      }
    },
    [setBusy],
  );

  const handleCreateBinding = (payload: CreateWorldBindingPayload) =>
    runBusy(async () => {
      const res = await createWorldBinding(payload);
      toastSuccess(
        res.compatibility?.status === "degraded"
          ? `已绑定到对话（提醒：${res.compatibility.reason}）`
          : "已绑定到目标对话",
      );
      await refresh();
      emitBindingsChanged();
    }, "绑定对话失败，请检查配置后重试。");

  const handlePatchBinding = (name: string, patch: PatchWorldBindingPayload) =>
    runBusy(async () => {
      await patchWorldBinding(name, patch);
      await refresh();
      emitBindingsChanged();
    }, "更新回复规则失败，请稍后重试。");

  const handleDeleteBinding = (name: string) =>
    runBusy(async () => {
      await deleteWorldBinding(name);
      toastSuccess("已取消该群的对话绑定");
      await refresh();
      emitBindingsChanged();
    }, "取消绑定失败，请稍后重试。");

  const handleCreateAccount = (payload: CreateWorldAccountPayload) =>
    runBusy(async () => {
      await createWorldAccount(payload);
      toastSuccess("已保存机器人配置");
      await refresh();
    }, "保存机器人失败，请稍后重试。");

  const handleDeleteAccount = (name: string) =>
    runBusy(async () => {
      await deleteWorldAccount(name);
      toastSuccess("已移除机器人配置");
      await refresh();
    }, "移除机器人失败，请稍后重试。");

  const handleUpsertFilter = (input: UpsertWorldFilterInput) =>
    runBusy(async () => {
      await upsertWorldFilter(input);
      toastSuccess(filterSaveSuccessMessage(input));
      await refresh();
    }, "保存过滤规则失败，请稍后重试。");

  const handleDeleteFilter = (name: string) =>
    runBusy(async () => {
      await deleteWorldFilter(name);
      toastSuccess(`已移除过滤规则「${name}」`);
      await refresh();
    }, "移除过滤规则失败，请稍后重试。");

  const handleSplitIndependent = (scopeKey: string) =>
    runBusy(async () => {
      const res = await splitScopeIndependent(scopeKey);
      toastSuccess(res.summary || "已为该群拆出独立对话，不再与其他群共享上下文");
      await Promise.all([refresh(), refreshHostContext()]);
      return { newSessionId: res.newSessionId, summary: res.summary };
    }, "拆成独立对话失败，请稍后重试。");

  const handleRequestCrossGroupShare = (scopeKey: string, targetScopeKey?: string) =>
    runBusy(async () => {
      await requestCrossGroupShare(scopeKey, targetScopeKey);
      await refresh();
      setApprovalOpen(true);
      toastSuccess("已发起跨群共享审批，请在弹窗中确认");
    }, "发起跨群共享审批失败，请稍后重试。");

  const handleClaimFirstOwner = async (
    claim: WorldPendingOwnerClaim,
  ): Promise<ClaimWorldFirstOwnerResponse> =>
    (await runBusy(
      async () => {
        const res = await claimWorldFirstOwner({
          platform: claim.platform,
          botId: claim.botId,
          senderId: claim.senderId,
          ...(claim.senderLabel ? { label: claim.senderLabel } : {}),
          bindPrivateChat: true,
        });
        toastSuccess(
          res.summary ||
            res.message ||
            `已确认「${formatClaimSenderDisplay(claim)}」为「${claim.botLabel}」的可信主人并自动开启私聊`,
        );
        await Promise.all([refresh(), refreshHostContext()]);
        return res;
      },
      "确认认主失败，请稍后重试。",
      true,
    )) as ClaimWorldFirstOwnerResponse;

  return {
    handleCreateBinding,
    handlePatchBinding,
    handleDeleteBinding,
    handleCreateAccount,
    handleDeleteAccount,
    handleUpsertFilter,
    handleDeleteFilter,
    handleSplitIndependent,
    handleRequestCrossGroupShare,
    handleClaimFirstOwner,
    handleCreateSessionAndBind: makeCreateSessionAndBindHandler(deps),
  };
}

/** Builds a structured post-approval result notice for the workspace banner. */
function buildApprovedNotice(
  approval: WorldApprovalRecord | undefined,
  effect: WorldApprovalEffect | undefined,
  matchingApproval: WorldApprovalRecord | undefined,
): { notice: ApprovedResultNotice; applied: boolean; summary: string; hasNewSession: boolean } {
  const effectiveKind = effect?.kind ?? approval?.kind ?? matchingApproval?.kind;
  const applied = effect ? effect.applied !== false : true;
  const title = approval?.title ?? matchingApproval?.title ?? "本机审批操作";
  const defaultSummary = effect?.newSessionId
    ? "已为该群切换至全新对话，原聊天记录已安全保留。"
    : "已按你的确认执行完成。";
  const summary = effect?.summary || defaultSummary;
  const mergedSha = applied ? extractMergedSha(effect) : undefined;
  const permissionHint = resolveGitHubMergePermissionHint(effectiveKind, applied, summary);
  const deliveryResults =
    effect?.deliveryResults && effect.deliveryResults.length > 0 ? effect.deliveryResults : undefined;

  return {
    applied,
    summary,
    hasNewSession: Boolean(effect?.newSessionId),
    notice: {
      ...(effectiveKind ? { kind: effectiveKind } : {}),
      applied,
      title,
      summary,
      ...(mergedSha ? { mergedSha } : {}),
      ...(permissionHint ? { permissionHint } : {}),
      ...(effect?.newSessionId ? { newSessionId: effect.newSessionId } : {}),
      ...(deliveryResults ? { deliveryResults } : {}),
    },
  };
}

/** Handles approval resolution errors, distinguishing 409 conflicts from GitHub merge permission failures. */
function reportApprovalError(
  err: unknown,
  decision: "approve" | "reject",
  matchingApproval: WorldApprovalRecord | undefined,
  setApprovalConflict: Dispatch<SetStateAction<string | null>>,
  setLastApprovedResult: Dispatch<SetStateAction<ApprovedResultNotice | null>>,
): void {
  const errObj = err as { code?: string; status?: number } | null;
  const code = errObj?.code;
  const status = errObj?.status;
  if (status === 409 || code === "stale_view" || code === "already_resolved") {
    const defaultMsg =
      code === "stale_view"
        ? "审批视图已过期，请刷新查看最新状态。"
        : "该审批请求已由其他会话处理完成，请刷新查看最新状态。";
    setApprovalConflict(friendlyWorldError(err, defaultMsg));
    return;
  }

  const errMsg = friendlyWorldError(err, "处理审批失败，请稍后重试。");
  if (decision === "approve" && matchingApproval?.kind === "github_pr_merge") {
    const rawMessage = err instanceof Error && err.message ? err.message : errMsg;
    const permissionHint = resolveGitHubMergePermissionHint("github_pr_merge", false, rawMessage);
    setLastApprovedResult({
      kind: "github_pr_merge",
      applied: false,
      title: matchingApproval.title || "合并 GitHub PR",
      summary: rawMessage,
      ...(permissionHint ? { permissionHint } : {}),
    });
  }
  toastError(errMsg);
}

/** Manages approval modal state, conflict messages, and approve/reject resolution requests. */
export function useWorldApprovals(
  overview: WorldOverviewResponse | null,
  refresh: () => Promise<void>,
  refreshHostContext: () => Promise<void>,
) {
  const [approvalOpen, setApprovalOpen] = useState(false);
  const [approvalConflict, setApprovalConflict] = useState<string | null>(null);
  const [resolvingApprovalId, setResolvingApprovalId] = useState<string | null>(null);
  const [lastApprovedResult, setLastApprovedResult] = useState<ApprovedResultNotice | null>(null);

  const handleResolveApproval = async (
    id: string,
    decision: "approve" | "reject",
    meta?: ApprovalResolveMeta,
  ) => {
    setResolvingApprovalId(id);
    setApprovalConflict(null);
    const matchingApproval = overview?.approvals.find((a) => a.id === id);
    try {
      const opts = {
        ...(meta?.note ? { note: meta.note } : {}),
        ...(meta?.viewVersion !== undefined ? { viewVersion: meta.viewVersion } : {}),
        ...(meta?.interactionId ? { interactionId: meta.interactionId } : {}),
      };
      const { approval, effect, duplicate } = await resolveWorldApproval(id, decision, opts);
      if (duplicate) {
        toastSuccess("该操作已经处理过，无需重复执行");
      } else if (decision === "approve") {
        const built = buildApprovedNotice(approval, effect, matchingApproval);
        setLastApprovedResult(built.notice);
        if (!built.applied) toastError(built.summary);
        else toastSuccess(built.hasNewSession ? "已批准并生成新对话" : built.summary);
      } else {
        toastSuccess("已拒绝该操作");
      }
      await Promise.all([refresh(), refreshHostContext()]);
    } catch (err) {
      reportApprovalError(err, decision, matchingApproval, setApprovalConflict, setLastApprovedResult);
    } finally {
      setResolvingApprovalId(null);
    }
  };

  return {
    approvalOpen,
    setApprovalOpen,
    approvalConflict,
    setApprovalConflict,
    resolvingApprovalId,
    lastApprovedResult,
    setLastApprovedResult,
    handleResolveApproval,
  };
}
