/**
 * Unified World Workspace Panel ("World 远程控制") — clean thin layout shell:
 * Delegates state, polling, and API handlers to `useWorldWorkspace` and composes
 * `WorldWorkspaceHeader`, `WorldOnboardingEmpty`, `WorldTreeView`, `WorldFiltersPanel`,
 * `WorldExplainPanel`, `WorldBindingsView`, `WorldSetupWizard`, and `WorldApprovalModal`.
 */
import { Button, Notice, Skeleton } from "@prismshadow/penguin-ui";
import type { WorldApprovalRecord } from "../../shared/vocabulary.js";
import { useWorldWorkspace, type WorldSubView } from "../hooks/use-world-workspace";
import { WorldApprovalModal } from "./WorldApprovalModal";
import { WorldBindingsView } from "./bindings/WorldBindingsView";
import { WorldExplainPanel } from "./WorldExplainPanel";
import { WorldFiltersPanel } from "./WorldFiltersPanel";
import { WorldOnboardingEmpty } from "./WorldOnboardingEmpty";
import { WorldSetupWizard } from "./wizard/WorldSetupWizard";
import { WorldTreeView } from "./WorldTreeView";
import { WorldWorkspaceHeader } from "./WorldWorkspaceHeader";

/** Props for `WorldWorkspacePanel`. */
export interface WorldWorkspacePanelProps {
  sessionId: string;
  active: boolean;
  projectId?: string;
  agentId?: string;
  onPendingApprovalsChange?: (count: number) => void;
}

/** Renders concise factual notices for pending approvals, owner claims, and open questions. */
function WorkspaceAlertsStrip({
  subView,
  pendingApprovals,
  pendingOwnersCount,
  pendingQuestionsCount,
  onOpenApprovalModal,
  onSwitchToTree,
}: {
  subView: WorldSubView;
  pendingApprovals: readonly WorldApprovalRecord[];
  pendingOwnersCount: number;
  pendingQuestionsCount: number;
  onOpenApprovalModal: () => void;
  onSwitchToTree: () => void;
}) {
  return (
    <>
      {pendingApprovals.length > 0 && (
        <Notice tone="attention">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>{pendingApprovals.length} 项待本机审批</span>
            <Button variant="primary" size="sm" onClick={onOpenApprovalModal}>
              查看审批
            </Button>
          </div>
        </Notice>
      )}

      {subView !== "tree" && pendingOwnersCount > 0 && (
        <Notice tone="attention">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>{pendingOwnersCount} 条待确认认主请求</span>
            <Button variant="secondary" size="sm" onClick={onSwitchToTree}>
              去处理
            </Button>
          </div>
        </Notice>
      )}

      {subView !== "tree" && pendingQuestionsCount > 0 && (
        <Notice tone="attention">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>{pendingQuestionsCount} 个待回答提问</span>
            <Button variant="secondary" size="sm" onClick={onSwitchToTree}>
              去回答
            </Button>
          </div>
        </Notice>
      )}
    </>
  );
}

/** Renders the active World sub-view (Onboarding, Space Tree, Scripts, Explain, or Bindings). */
function WorkspaceActiveSubView({
  ws,
  sessionId,
}: {
  ws: ReturnType<typeof useWorldWorkspace>;
  sessionId: string;
}) {
  if (!ws.overview) return null;

  if (
    ws.subView === "tree" &&
    ws.overview.bots.length === 0 &&
    ws.overview.accounts.length === 0
  ) {
    return (
      <WorldOnboardingEmpty
        overview={ws.overview}
        onStartScenario={(preset) => ws.openWizard(preset)}
      />
    );
  }

  if (ws.subView === "tree") {
    return (
      <WorldTreeView
        overview={ws.overview}
        currentSessionId={sessionId}
        availableSessions={ws.availableSessions}
        busy={ws.busy}
        onBindSession={ws.handleCreateBinding}
        onPatchBinding={ws.handlePatchBinding}
        onCreateSessionAndBind={ws.handleCreateSessionAndBind}
        onUpdateAccount={ws.handleCreateAccount}
        onSplitIndependent={(scope) => ws.handleSplitIndependent(scope.scopeKey)}
        onRequestCrossGroupShare={(scope, targetScopeKey) =>
          ws.handleRequestCrossGroupShare(scope.scopeKey, targetScopeKey)
        }
        onClaimFirstOwner={ws.handleClaimFirstOwner}
        onUpsertFilter={ws.handleUpsertFilter}
        onDeleteFilter={ws.handleDeleteFilter}
        onSelectScopeKey={ws.setSelectedScopeKey}
        onOpenSession={ws.openSession}
        onRefresh={ws.refresh}
        onOpenWizard={ws.openWizard}
        onOpenFilterDrawer={ws.openFilterDrawer}
      />
    );
  }

  if (ws.subView === "scripts") {
    return (
      <WorldFiltersPanel
        overview={ws.overview}
        filters={ws.overview.filters ?? []}
        busy={ws.busy}
        initialEditRuleName={ws.activeFilterName}
        onConsumeInitialEdit={ws.clearActiveFilterName}
        onUpsertFilter={ws.handleUpsertFilter}
        onDeleteFilter={ws.handleDeleteFilter}
        onRefresh={ws.refresh}
      />
    );
  }

  if (ws.subView === "explain") {
    return (
      <WorldExplainPanel
        overview={ws.overview}
        onOpenFilterDrawer={ws.openFilterDrawer}
      />
    );
  }

  return (
    <WorldBindingsView
      overview={ws.overview}
      sessionId={sessionId}
      availableSessions={ws.availableSessions}
      agents={ws.agents}
      defaultAgentId={ws.defaultAgentId}
      busy={ws.busy}
      onCreateBinding={ws.handleCreateBinding}
      onPatchBinding={ws.handlePatchBinding}
      onDeleteBinding={ws.handleDeleteBinding}
      onCreateAccount={ws.handleCreateAccount}
      onDeleteAccount={ws.handleDeleteAccount}
      onSplitIndependent={ws.handleSplitIndependent}
      onOpenSession={ws.openSession}
    />
  );
}

/** Root dock panel shell for managing World platforms, scripts, routing traces, and approvals. */
export function WorldWorkspacePanel({
  sessionId,
  active,
  projectId,
  agentId,
  onPendingApprovalsChange,
}: WorldWorkspacePanelProps) {
  const ws = useWorldWorkspace({
    sessionId,
    active,
    projectId,
    agentId,
    onPendingApprovalsChange,
  });

  const pendingApprovals = (ws.overview?.approvals ?? []).filter((a) => a.status === "pending");
  const pendingOwners = ws.overview?.pendingOwners ?? [];
  const pendingQuestions = (ws.overview?.questions ?? []).filter((q) => q.status === "pending");

  return (
    <div className="h-full min-h-0 flex-1 overflow-y-auto p-3">
      <div className="space-y-4 pb-6">
        <WorldWorkspaceHeader
          overview={ws.overview}
          selectedScopeKey={ws.selectedScopeKey}
          subView={ws.subView}
          pendingApprovalCount={pendingApprovals.length}
          onChangeSubView={ws.setSubView}
          onOpenApprovals={() => ws.setApprovalOpen(true)}
          onOpenWizard={() => ws.openWizard()}
        />

        <WorkspaceAlertsStrip
          subView={ws.subView}
          pendingApprovals={pendingApprovals}
          pendingOwnersCount={pendingOwners.length}
          pendingQuestionsCount={pendingQuestions.length}
          onOpenApprovalModal={() => ws.setApprovalOpen(true)}
          onSwitchToTree={() => ws.setSubView("tree")}
        />

        {ws.loadError && <Notice tone="danger">{ws.loadError}</Notice>}

        {ws.loading && ws.overview === null ? (
          <div className="space-y-2">
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-24 w-full" />
          </div>
        ) : (
          <WorkspaceActiveSubView ws={ws} sessionId={sessionId} />
        )}

        <WorldSetupWizard
          open={ws.wizardOpen}
          onClose={ws.closeWizard}
          overview={ws.overview ?? undefined}
          sessionId={sessionId}
          agents={ws.agents}
          defaultAgentId={ws.defaultAgentId}
          busy={ws.busy}
          initialPlatform={ws.wizardPreset?.platform}
          initialGranularity={ws.wizardPreset?.granularity}
          onCreateAccount={ws.handleCreateAccount}
          onCreateInitialBinding={ws.handleCreateBinding}
          onDone={ws.closeWizard}
        />

        <WorldApprovalModal
          open={ws.approvalOpen}
          approvals={ws.overview?.approvals ?? []}
          busyId={ws.resolvingApprovalId}
          conflictBanner={ws.approvalConflict}
          lastApprovedResult={ws.lastApprovedResult}
          onDismissApprovedResult={() => ws.setLastApprovedResult(null)}
          onOpenSession={ws.openSession}
          onClearConflict={() => ws.setApprovalConflict(null)}
          onRefresh={ws.refresh}
          onClose={() => ws.setApprovalOpen(false)}
          onResolve={ws.handleResolveApproval}
        />
      </div>
    </div>
  );
}
