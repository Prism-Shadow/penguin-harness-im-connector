/**
 * Primary workspace state hook for `WorldWorkspacePanel`.
 * Coordinates periodic overview polling, host project/agent/session discovery,
 * setup wizard & unified inbox drawer state, filter drawer deep-linking,
 * approval state, turn cancellation, and CRUD handlers.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { toastError, toastSuccess } from "@prismshadow/penguin-ui";
import { navigate } from "@prismshadow/penguin-web-plugin";
import type {
  WorldOverviewResponse,
  WorldPlatform,
  WorldSessionGranularity,
} from "../../shared/vocabulary.js";
import {
  deleteDiscoveredWorldScope,
  getWorldOverview,
  listHostAgents,
  listHostProjects,
  listHostSessions,
  stopWorldScopeTurn,
} from "../api";
import { sendMessageToAiChat } from "../api-chat";
import { friendlyWorldError } from "../api-meta";
import { useWorldApprovals, useWorldMutations } from "./use-world-mutations";
import {
  consumePendingFocusScope,
  extractMergedSha,
  readGuideDismissed,
  resolveGitHubMergePermissionHint,
  resolveScopeKeyForSession,
  WORLD_FOCUS_SCOPE_EVENT,
  writeGuideDismissed,
} from "./workspace-helpers";

export { extractMergedSha, resolveGitHubMergePermissionHint };

/** Top-level workspace presentation mode (`simple` default vs `advanced` workbench). */
export type WorldViewMode = "simple" | "advanced";

/** Top-level tab views supported by `WorldWorkspacePanel`. */
export type WorldSubView = "tree" | "scripts" | "explain" | "bindings";

/** Optional scenario preset passed when opening the setup wizard modal. */
export interface WorldWizardPreset {
  platform?: WorldPlatform;
  granularity?: WorldSessionGranularity;
}

/** Input options for `useWorldWorkspace`. */
export interface UseWorldWorkspaceOptions {
  /** Active host chat session ID used as default binding target. */
  sessionId: string;
  /** Whether the World dock panel is currently visible (enables 3s polling). */
  active: boolean;
  /** Optional host project ID; auto-detected from host projects when omitted. */
  projectId?: string;
  /** Optional host agent ID; falls back to the first available host agent. */
  agentId?: string;
  /** Callback invoked with the pending local-approval count after each refresh. */
  onPendingApprovalsChange?: (count: number) => void;
}

function useWorldWorkspaceNav() {
  const [viewMode, setViewMode] = useState<WorldViewMode>("simple");
  const [subView, setSubViewState] = useState<WorldSubView>("tree");
  const [selectedScopeKey, setSelectedScopeKey] = useState<string | null>(null);
  const [pendingDraft, setPendingDraft] = useState<{ text: string; seq: number } | null>(null);
  const [guideDismissed, setGuideDismissed] = useState<boolean>(() => readGuideDismissed());
  const [wizardOpen, setWizardOpen] = useState(false);
  const [wizardPreset, setWizardPreset] = useState<WorldWizardPreset | null>(null);
  const [pendingDrawerTarget, setPendingDrawerTarget] = useState<{
    kind: "filter" | "extension";
    name: string;
  } | null>(null);

  const prefillChatDraft = useCallback((text: string) => {
    setPendingDraft((prev) => ({ text, seq: prev ? prev.seq + 1 : 1 }));
  }, []);

  const clearPendingDraft = useCallback(() => {
    setPendingDraft(null);
  }, []);

  const enterAdvancedView = useCallback(
    (targetSubView?: WorldSubView, scopeKey?: string | null) => {
      setPendingDraft(null);
      setViewMode("advanced");
      if (targetSubView) setSubViewState(targetSubView);
      if (scopeKey !== undefined) setSelectedScopeKey(scopeKey);
    },
    [],
  );

  const exitAdvancedView = useCallback(() => {
    setPendingDraft(null);
    setViewMode("simple");
  }, []);

  const openWizard = useCallback((preset?: WorldWizardPreset) => {
    setWizardPreset(preset ?? null);
    setWizardOpen(true);
  }, []);

  const closeWizard = useCallback(() => {
    setWizardOpen(false);
    setWizardPreset(null);
  }, []);

  const setSubView = useCallback(
    (next: WorldSubView | "wizard") => {
      if (next === "wizard") {
        openWizard();
        return;
      }
      setSubViewState(next);
    },
    [openWizard],
  );

  const openWorkbenchDrawer = useCallback((kind: "filter" | "extension", name?: string) => {
    const normalized = name?.trim() || null;
    setPendingDrawerTarget(normalized ? { kind, name: normalized } : null);
    setViewMode("advanced");
    setSubViewState("scripts");
  }, []);
  const openFilterDrawer = useCallback((name?: string) => openWorkbenchDrawer("filter", name), [openWorkbenchDrawer]);
  const openExtensionDrawer = useCallback((name?: string) => openWorkbenchDrawer("extension", name), [openWorkbenchDrawer]);

  const clearDrawerTarget = useCallback(() => setPendingDrawerTarget(null), []);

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

  return {
    viewMode,
    enterAdvancedView,
    exitAdvancedView,
    pendingDraft,
    prefillChatDraft,
    clearPendingDraft,
    subView,
    setSubView,
    selectedScopeKey,
    setSelectedScopeKey,
    guideDismissed,
    dismissGuide,
    toggleGuide,
    wizardOpen,
    setWizardOpen,
    wizardPreset,
    openWizard,
    closeWizard,
    activeFilterName: pendingDrawerTarget?.kind === "filter" ? pendingDrawerTarget.name : null,
    activeExtensionName: pendingDrawerTarget?.kind === "extension" ? pendingDrawerTarget.name : null,
    pendingDrawerFilterName: pendingDrawerTarget?.kind === "filter" ? pendingDrawerTarget.name : null,
    openFilterDrawer,
    openExtensionDrawer,
    clearActiveFilterName: clearDrawerTarget,
    clearActiveExtensionName: clearDrawerTarget,
    openSession,
  };
}

function useWorldChatActions({
  sessionId,
  resolvedProjectId,
  defaultAgentId,
  onNavigateSession,
  onClearPendingDraft,
}: {
  sessionId: string;
  resolvedProjectId?: string;
  defaultAgentId: string;
  onNavigateSession: (sessionId: string) => void;
  onClearPendingDraft: () => void;
}) {
  const [chatSending, setChatSending] = useState(false);
  const [lastChatSent, setLastChatSent] = useState<{ note: string; sessionId: string } | null>(
    null,
  );

  const handleSendChatPrompt = useCallback(
    async (rawText: string): Promise<boolean> => {
      const text = rawText.trim();
      if (!text) return false;
      setChatSending(true);
      try {
        const res = await sendMessageToAiChat({
          sessionId: sessionId || undefined,
          text,
          projectId: resolvedProjectId,
          agentId: defaultAgentId,
          onNavigateSession,
        });
        onClearPendingDraft();
        setLastChatSent({
          note: res.queued ? "已排队发给 AI" : "已发给当前对话",
          sessionId: res.sessionId,
        });
        toastSuccess(
          res.createdNewSession
            ? "已新建对话并发送给 AI"
            : res.queued
              ? "已排队发送给 AI"
              : "已发送给 AI",
        );
        return true;
      } catch (err) {
        toastError(friendlyWorldError(err, "发送给 AI 失败，请稍后重试。"));
        return false;
      } finally {
        setChatSending(false);
      }
    },
    [defaultAgentId, onClearPendingDraft, onNavigateSession, resolvedProjectId, sessionId],
  );

  return { chatSending, lastChatSent, handleSendChatPrompt };
}

function useWorldRuntimeActions(
  refresh: () => Promise<void>,
  setBusy: (value: boolean) => void,
) {
  const [stoppingTurnKey, setStoppingTurnKey] = useState<string | null>(null);

  const handleStopTurn = useCallback(
    async (scopeKey: string, targetSessionId?: string) => {
      const stopKey = `${scopeKey}:${targetSessionId ?? ""}`;
      setStoppingTurnKey(stopKey);
      try {
        const res = await stopWorldScopeTurn(scopeKey, targetSessionId);
        toastSuccess(
          res.summary || (res.aborted ? "已停止当前轮任务。" : "当前没有正在运行的任务。"),
        );
        await refresh();
      } catch (err) {
        toastError(friendlyWorldError(err, "停止当前轮失败，请稍后重试。"));
      } finally {
        setStoppingTurnKey(null);
      }
    },
    [refresh],
  );

  const handleDeleteDiscoveredScope = useCallback(
    async (scopeKey: string) => {
      setBusy(true);
      try {
        await deleteDiscoveredWorldScope(scopeKey);
        toastSuccess("已移除未绑定发现空间");
        await refresh();
      } catch (err) {
        toastError(friendlyWorldError(err, "移除发现空间失败，请稍后重试。"));
      } finally {
        setBusy(false);
      }
    },
    [refresh, setBusy],
  );

  return { stoppingTurnKey, handleStopTurn, handleDeleteDiscoveredScope };
}

function useScopeSelectionSync(
  overview: WorldOverviewResponse | null,
  sessionId: string,
  setSelectedScopeKey: (scopeKey: string | null) => void,
) {
  const lastSyncedSessionRef = useRef<string | null>(null);
  useEffect(() => {
    if (!overview) return;
    const pendingFocus = consumePendingFocusScope();
    if (pendingFocus) {
      lastSyncedSessionRef.current = sessionId;
      const valid =
        pendingFocus.scopeKey && overview.scopes.some((s) => s.scopeKey === pendingFocus.scopeKey)
          ? pendingFocus.scopeKey
          : null;
      setSelectedScopeKey(valid);
      return;
    }
    if (!sessionId || lastSyncedSessionRef.current === sessionId) return;
    lastSyncedSessionRef.current = sessionId;
    // Bound session → auto-select its scope; unbound session → clear selection so Simple View
    // shows the dedicated "当前对话未绑定远程控制" guide instead of an unrelated scope.
    setSelectedScopeKey(resolveScopeKeyForSession(overview, sessionId));
  }, [overview, sessionId, setSelectedScopeKey]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onFocus = (ev: Event) => {
      const target = (ev as CustomEvent<string | null>).detail;
      consumePendingFocusScope();
      setSelectedScopeKey(typeof target === "string" && target.trim() ? target.trim() : null);
    };
    window.addEventListener(WORLD_FOCUS_SCOPE_EVENT, onFocus);
    return () => window.removeEventListener(WORLD_FOCUS_SCOPE_EVENT, onFocus);
  }, [setSelectedScopeKey]);
}

/**
 * Loads and polls `/api/world/overview`, resolves available host agents/sessions,
 * and returns state + mutation callbacks for the World workspace UI.
 */
export function useWorldWorkspace({
  sessionId,
  active,
  projectId: scopedProjectId,
  agentId: scopedAgentId,
  onPendingApprovalsChange,
}: UseWorldWorkspaceOptions) {
  const nav = useWorldWorkspaceNav();
  const [overview, setOverview] = useState<WorldOverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [resolvedProjectId, setResolvedProjectId] = useState<string | undefined>(scopedProjectId);
  const [agents, setAgents] = useState<Array<{ agentId: string; name?: string | null }>>([]);
  const [availableSessions, setAvailableSessions] = useState<Array<{ sessionId: string; title?: string | null }>>([]);

  const defaultAgentId = scopedAgentId || agents[0]?.agentId || "default_agent";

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
    const timer = typeof window !== "undefined" ? window.setInterval(() => void refresh(), 3_000) : null;
    return () => {
      if (timer !== null && typeof window !== "undefined") window.clearInterval(timer);
    };
  }, [active, refresh]);

  useEffect(() => {
    void refreshHostContext();
  }, [refreshHostContext]);

  useScopeSelectionSync(overview, sessionId, nav.setSelectedScopeKey);

  const approvals = useWorldApprovals(overview, refresh, refreshHostContext);
  const mutations = useWorldMutations({
    sessionId,
    resolvedProjectId,
    scopedAgentId,
    agents,
    setBusy,
    setApprovalOpen: approvals.setApprovalOpen,
    setAvailableSessions,
    refresh,
    refreshHostContext,
  });
  const runtimeActions = useWorldRuntimeActions(refresh, setBusy);
  const chatActions = useWorldChatActions({
    sessionId,
    resolvedProjectId,
    defaultAgentId,
    onNavigateSession: nav.openSession,
    onClearPendingDraft: nav.clearPendingDraft,
  });

  const inboxOpen = approvals.approvalOpen;
  const openInbox = useCallback(() => approvals.setApprovalOpen(true), [approvals.setApprovalOpen]);
  const closeInbox = useCallback(() => approvals.setApprovalOpen(false), [approvals.setApprovalOpen]);

  return {
    ...nav,
    selectedScopeKey: nav.selectedScopeKey ?? resolveScopeKeyForSession(overview, sessionId),
    overview,
    loading,
    loadError,
    busy,
    agents,
    defaultAgentId,
    availableSessions,
    refresh,
    inboxOpen,
    openInbox,
    closeInbox,
    approvalModalOpen: inboxOpen,
    ...runtimeActions,
    ...chatActions,
    ...approvals,
    ...mutations,
  };
}
