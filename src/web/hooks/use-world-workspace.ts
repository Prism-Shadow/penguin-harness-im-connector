/**
 * State, polling, host project/agent/session lookup, navigation, and mutation handlers
 * extracted from `WorldWorkspacePanel` so the panel remains a thin layout shell.
 */
import { useCallback, useEffect, useState } from "react";
import { toastError, toastSuccess } from "@prismshadow/penguin-ui";
import { navigate } from "@prismshadow/penguin-web-plugin";
import type {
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
  getWorldOverview,
  listHostAgents,
  listHostProjects,
  listHostSessions,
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
import {
  extractMergedSha,
  readGuideDismissed,
  resolveGitHubMergePermissionHint,
  writeGuideDismissed,
} from "./workspace-helpers";

export { extractMergedSha, resolveGitHubMergePermissionHint };

export type WorldSubView = "tree" | "bindings" | "explain" | "wizard";

export interface UseWorldWorkspaceOptions {
  sessionId: string;
  active: boolean;
  projectId?: string;
  agentId?: string;
  onPendingApprovalsChange?: (count: number) => void;
}

export function useWorldWorkspace({
  sessionId,
  active,
  projectId: scopedProjectId,
  agentId: scopedAgentId,
  onPendingApprovalsChange,
}: UseWorldWorkspaceOptions) {
  const [subView, setSubView] = useState<WorldSubView>("tree");
  const [selectedScopeKey, setSelectedScopeKey] = useState<string | null>(null);
  const [overview, setOverview] = useState<WorldOverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [guideDismissed, setGuideDismissed] = useState<boolean>(() => readGuideDismissed());
  const [approvalOpen, setApprovalOpen] = useState(false);
  const [approvalConflict, setApprovalConflict] = useState<string | null>(null);
  const [resolvingApprovalId, setResolvingApprovalId] = useState<string | null>(null);
  const [lastApprovedResult, setLastApprovedResult] = useState<ApprovedResultNotice | null>(null);

  const [resolvedProjectId, setResolvedProjectId] = useState<string | undefined>(scopedProjectId);
  const [agents, setAgents] = useState<Array<{ agentId: string; name?: string | null }>>([]);
  const [availableSessions, setAvailableSessions] = useState<
    Array<{ sessionId: string; title?: string | null }>
  >([]);

  const defaultAgentId = scopedAgentId || agents[0]?.agentId || "default_agent";

  const openSession = useCallback((targetSessionId: string) => {
    if (!targetSessionId) return;
    try {
      navigate(`/chat/${encodeURIComponent(targetSessionId)}`);
    } catch {
      // Non-fatal in test/unmounted contexts.
    }
  }, []);

  const dismissGuide = useCallback(() => {
    setGuideDismissed(true);
    writeGuideDismissed(true);
  }, []);

  const toggleGuide = useCallback(() => {
    setGuideDismissed((prev) => {
      const next = !prev;
      writeGuideDismissed(next);
      return next;
    });
  }, []);

  const refresh = useCallback(async () => {
    try {
      const data = await getWorldOverview();
      setOverview(data);
      setLoadError(null);
      const pending = data.approvals.filter((a) => a.status === "pending").length;
      onPendingApprovalsChange?.(pending);
    } catch (err) {
      setLoadError(friendlyWorldError(err, "暂时无法读取机器人状态，请稍后重试。"));
    } finally {
      setLoading(false);
    }
  }, [onPendingApprovalsChange]);

  const refreshHostContext = useCallback(async () => {
    try {
      let pid = scopedProjectId;
      if (!pid) {
        const projRes = await listHostProjects();
        pid = projRes.projects[0]?.projectId;
      }
      if (!pid) return;
      setResolvedProjectId(pid);

      const agentsRes = await listHostAgents(pid);
      const nextAgents = Array.isArray(agentsRes.agents) ? agentsRes.agents : [];
      setAgents(nextAgents);

      const aid = scopedAgentId || nextAgents[0]?.agentId;
      if (!aid) return;
      const sessRes = await listHostSessions(pid, aid, 20);
      setAvailableSessions(
        (sessRes.sessions ?? []).map((s) => ({ sessionId: s.sessionId, title: s.title })),
      );
    } catch {
      // Non-blocking: the current session option always remains available.
    }
  }, [scopedAgentId, scopedProjectId]);

  useEffect(() => {
    void refresh();
    if (!active) return;
    const timer =
      typeof window !== "undefined" ? window.setInterval(() => void refresh(), 3_000) : null;
    return () => {
      if (timer !== null && typeof window !== "undefined") window.clearInterval(timer);
    };
  }, [active, refresh]);

  useEffect(() => {
    void refreshHostContext();
  }, [refreshHostContext]);

  const handleCreateBinding = async (payload: CreateWorldBindingPayload) => {
    setBusy(true);
    try {
      const res = await createWorldBinding(payload);
      if (res.compatibility?.status === "degraded") {
        toastSuccess(`已绑定到对话（提醒：${res.compatibility.reason}）`);
      } else {
        toastSuccess("已绑定到目标对话");
      }
      await refresh();
    } catch (err) {
      toastError(friendlyWorldError(err, "绑定对话失败，请检查配置后重试。"));
    } finally {
      setBusy(false);
    }
  };

  const handlePatchBinding = async (name: string, patch: PatchWorldBindingPayload) => {
    setBusy(true);
    try {
      await patchWorldBinding(name, patch);
      await refresh();
    } catch (err) {
      toastError(friendlyWorldError(err, "更新回复规则失败，请稍后重试。"));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteBinding = async (name: string) => {
    setBusy(true);
    try {
      await deleteWorldBinding(name);
      toastSuccess("已取消该群的对话绑定");
      await refresh();
    } catch (err) {
      toastError(friendlyWorldError(err, "取消绑定失败，请稍后重试。"));
    } finally {
      setBusy(false);
    }
  };

  const handleCreateAccount = async (payload: CreateWorldAccountPayload) => {
    setBusy(true);
    try {
      await createWorldAccount(payload);
      toastSuccess("已保存机器人配置");
      await refresh();
    } catch (err) {
      toastError(friendlyWorldError(err, "保存机器人失败，请稍后重试。"));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteAccount = async (name: string) => {
    setBusy(true);
    try {
      await deleteWorldAccount(name);
      toastSuccess("已移除机器人配置");
      await refresh();
    } catch (err) {
      toastError(friendlyWorldError(err, "移除机器人失败，请稍后重试。"));
    } finally {
      setBusy(false);
    }
  };

  const handleUpsertFilter = async (input: UpsertWorldFilterInput) => {
    setBusy(true);
    try {
      await upsertWorldFilter(input);
      toastSuccess(
        input.kind === "debounce"
          ? "已开启防连发合批规则"
          : input.direction === "outbound"
            ? `已保存被动发送脚本「${input.name}」`
            : `已保存被动接收脚本「${input.name}」`,
      );
      await refresh();
    } catch (err) {
      toastError(friendlyWorldError(err, "保存过滤规则失败，请稍后重试。"));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteFilter = async (name: string) => {
    setBusy(true);
    try {
      await deleteWorldFilter(name);
      toastSuccess(`已移除过滤规则「${name}」`);
      await refresh();
    } catch (err) {
      toastError(friendlyWorldError(err, "移除过滤规则失败，请稍后重试。"));
    } finally {
      setBusy(false);
    }
  };

  const handleSplitIndependent = async (
    scopeKey: string,
  ): Promise<{ newSessionId?: string; summary?: string } | void> => {
    setBusy(true);
    try {
      const res = await splitScopeIndependent(scopeKey);
      toastSuccess(res.summary || "已为该群拆出独立对话，不再与其他群共享上下文");
      await Promise.all([refresh(), refreshHostContext()]);
      return { newSessionId: res.newSessionId, summary: res.summary };
    } catch (err) {
      toastError(friendlyWorldError(err, "拆成独立对话失败，请稍后重试。"));
    } finally {
      setBusy(false);
    }
  };

  const handleRequestCrossGroupShare = async (
    scopeKey: string,
    targetScopeKey?: string,
  ): Promise<void> => {
    setBusy(true);
    try {
      await requestCrossGroupShare(scopeKey, targetScopeKey);
      await refresh();
      setApprovalOpen(true);
      toastSuccess("已发起跨群共享审批，请在弹窗中确认");
    } catch (err) {
      toastError(friendlyWorldError(err, "发起跨群共享审批失败，请稍后重试。"));
    } finally {
      setBusy(false);
    }
  };

  const handleClaimFirstOwner = async (
    claim: WorldPendingOwnerClaim,
  ): Promise<ClaimWorldFirstOwnerResponse> => {
    setBusy(true);
    try {
      const res = await claimWorldFirstOwner({
        platform: claim.platform,
        botId: claim.botId,
        senderId: claim.senderId,
        ...(claim.senderLabel ? { label: claim.senderLabel } : {}),
        bindPrivateChat: true,
      });
      const senderDisplay = claim.senderLabel?.trim()
        ? claim.senderLabel.trim().startsWith("@")
          ? claim.senderLabel.trim()
          : `@${claim.senderLabel.trim()}`
        : claim.senderId;
      toastSuccess(
        res.summary ||
          res.message ||
          `已确认「${senderDisplay}」为「${claim.botLabel}」的可信主人并自动开启私聊`,
      );
      await Promise.all([refresh(), refreshHostContext()]);
      return res;
    } catch (err) {
      toastError(friendlyWorldError(err, "确认认主失败，请稍后重试。"));
      throw err;
    } finally {
      setBusy(false);
    }
  };

  const handleCreateSessionAndBind = async (scope: WorldScopeNode) => {
    const projectId = resolvedProjectId;
    const agentId = scopedAgentId || agents[0]?.agentId;
    if (!projectId || !agentId) {
      toastError("请先选择一个项目与智能体，再新建专属对话。");
      return;
    }
    setBusy(true);
    try {
      const current = sessionId ? await getHostSession(sessionId).catch(() => null) : null;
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
      setAvailableSessions((prev) => [
        { sessionId: created.session.sessionId, title },
        ...prev.filter((s) => s.sessionId !== created.session.sessionId),
      ]);
      toastSuccess("已为该群新建专属对话并完成绑定");
      await refresh();
    } catch (err) {
      const raw = err instanceof Error ? err.message : "";
      if (/default model|modelId|provider/i.test(raw)) {
        toastError("当前项目尚未配置默认模型，请先在项目设置或对话中选择模型后再新建。");
      } else {
        toastError(friendlyWorldError(err, "新建专属对话失败，请稍后重试。"));
      }
    } finally {
      setBusy(false);
    }
  };

  const handleResolveApproval = async (
    id: string,
    decision: "approve" | "reject",
    meta?: ApprovalResolveMeta,
  ) => {
    setResolvingApprovalId(id);
    setApprovalConflict(null);
    const matchingApproval = overview?.approvals.find((a) => a.id === id);
    try {
      const { approval, effect, duplicate } = await resolveWorldApproval(id, decision, {
        ...(meta?.note ? { note: meta.note } : {}),
        ...(meta?.viewVersion !== undefined ? { viewVersion: meta.viewVersion } : {}),
        ...(meta?.interactionId ? { interactionId: meta.interactionId } : {}),
      });
      if (duplicate) {
        toastSuccess("该操作已经处理过，无需重复执行");
      } else if (decision === "approve") {
        const effectiveKind = effect?.kind ?? approval?.kind ?? matchingApproval?.kind;
        const applied = effect ? effect.applied !== false : true;
        const title = approval?.title ?? matchingApproval?.title ?? "本机审批操作";
        const summary =
          effect?.summary ||
          (effect?.newSessionId
            ? "已为该群切换至全新对话，原聊天记录已安全保留。"
            : "已按你的确认执行完成。");
        const mergedSha = applied ? extractMergedSha(effect) : undefined;
        const permissionHint = resolveGitHubMergePermissionHint(effectiveKind, applied, summary);
        setLastApprovedResult({
          ...(effectiveKind ? { kind: effectiveKind } : {}),
          applied,
          title,
          summary,
          ...(mergedSha ? { mergedSha } : {}),
          ...(permissionHint ? { permissionHint } : {}),
          ...(effect?.newSessionId ? { newSessionId: effect.newSessionId } : {}),
          ...(effect?.deliveryResults && effect.deliveryResults.length > 0
            ? { deliveryResults: effect.deliveryResults }
            : {}),
        });
        if (!applied) toastError(summary);
        else toastSuccess(effect?.newSessionId ? "已批准并生成新对话" : summary);
      } else {
        toastSuccess("已拒绝该操作");
      }
      await Promise.all([refresh(), refreshHostContext()]);
    } catch (err) {
      const code = (err as { code?: string; status?: number } | null)?.code;
      const status = (err as { status?: number } | null)?.status;
      if (status === 409 || code === "stale_view" || code === "already_resolved") {
        setApprovalConflict(
          friendlyWorldError(
            err,
            code === "stale_view"
              ? "审批视图已过期，请刷新查看最新状态。"
              : "该审批请求已由其他会话处理完成，请刷新查看最新状态。",
          ),
        );
      } else {
        const errMsg = friendlyWorldError(err, "处理审批失败，请稍后重试。");
        if (decision === "approve" && matchingApproval?.kind === "github_pr_merge") {
          const rawMessage = err instanceof Error && err.message ? err.message : errMsg;
          const permissionHint = resolveGitHubMergePermissionHint(
            "github_pr_merge",
            false,
            rawMessage,
          );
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
    } finally {
      setResolvingApprovalId(null);
    }
  };

  return {
    subView,
    setSubView,
    selectedScopeKey,
    setSelectedScopeKey,
    overview,
    loading,
    loadError,
    busy,
    guideDismissed,
    dismissGuide,
    toggleGuide,
    approvalOpen,
    setApprovalOpen,
    approvalConflict,
    setApprovalConflict,
    resolvingApprovalId,
    lastApprovedResult,
    setLastApprovedResult,
    agents,
    defaultAgentId,
    availableSessions,
    openSession,
    refresh,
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
    handleCreateSessionAndBind,
    handleResolveApproval,
  };
}
