/**
 * Primary workspace state hook for `WorldWorkspacePanel`.
 * Coordinates periodic overview polling, host project/agent/session discovery,
 * setup wizard modal state, filter drawer deep-linking, approval state, and CRUD handlers.
 */
import { useCallback, useEffect, useState } from "react";
import { navigate } from "@prismshadow/penguin-web-plugin";
import type {
  WorldOverviewResponse,
  WorldPlatform,
  WorldSessionGranularity,
} from "../../shared/vocabulary.js";
import {
  getWorldOverview,
  listHostAgents,
  listHostProjects,
  listHostSessions,
} from "../api";
import { friendlyWorldError } from "../api-meta";
import { useWorldApprovals, useWorldMutations } from "./use-world-mutations";
import {
  extractMergedSha,
  readGuideDismissed,
  resolveGitHubMergePermissionHint,
  writeGuideDismissed,
} from "./workspace-helpers";

export { extractMergedSha, resolveGitHubMergePermissionHint };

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
  const [subView, setSubViewState] = useState<WorldSubView>("tree");
  const [selectedScopeKey, setSelectedScopeKey] = useState<string | null>(null);
  const [guideDismissed, setGuideDismissed] = useState<boolean>(() => readGuideDismissed());
  const [wizardOpen, setWizardOpen] = useState(false);
  const [wizardPreset, setWizardPreset] = useState<WorldWizardPreset | null>(null);
  const [activeFilterName, setActiveFilterName] = useState<string | null>(null);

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

  const openFilterDrawer = useCallback((name?: string) => {
    setActiveFilterName(name ?? null);
    setSubViewState("scripts");
  }, []);

  const clearActiveFilterName = useCallback(() => {
    setActiveFilterName(null);
  }, []);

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
    activeFilterName,
    openFilterDrawer,
    clearActiveFilterName,
    openSession,
  };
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
  const [availableSessions, setAvailableSessions] = useState<
    Array<{ sessionId: string; title?: string | null }>
  >([]);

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
    const timer =
      typeof window !== "undefined" ? window.setInterval(() => void refresh(), 3_000) : null;
    return () => {
      if (timer !== null && typeof window !== "undefined") window.clearInterval(timer);
    };
  }, [active, refresh]);

  useEffect(() => {
    void refreshHostContext();
  }, [refreshHostContext]);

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

  return {
    ...nav,
    overview,
    loading,
    loadError,
    busy,
    agents,
    defaultAgentId,
    availableSessions,
    refresh,
    ...approvals,
    ...mutations,
  };
}
