/**
 * Unified World Workspace Panel ("World 远程控制") — full-height flex shell:
 * Delegates state, polling, and API handlers to `useWorldWorkspace` and composes
 * `WorldWorkspaceHeader`, `WorldOnboardingEmpty`, `WorldTreeView`, `WorldFiltersPanel`,
 * `WorldExplainPanel`, `WorldBindingsView`, `WorldSetupWizard`, and `WorldInboxDrawer`.
 */
import { Notice, Skeleton } from "@prismshadow/penguin-ui";
import { useWorldWorkspace } from "../hooks/use-world-workspace";
import { WorldBindingsView } from "./bindings/WorldBindingsView";
import { partitionInboxItems } from "./inbox-helpers";
import { WorldExplainPanel } from "./WorldExplainPanel";
import { WorldFiltersPanel } from "./WorldFiltersPanel";
import { WorldInboxDrawer } from "./WorldInboxDrawer";
import { WorldOnboardingEmpty } from "./WorldOnboardingEmpty";
import { WorldSetupWizard } from "./wizard/WorldSetupWizard";
import { WorldTreeView, type WorldTreeViewProps } from "./WorldTreeView";
import { WorldWorkspaceHeader } from "./WorldWorkspaceHeader";

/** Props for `WorldWorkspacePanel`. */
export interface WorldWorkspacePanelProps {
  sessionId: string;
  active: boolean;
  projectId?: string;
  agentId?: string;
  onPendingApprovalsChange?: (count: number) => void;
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
    const treeProps: WorldTreeViewProps & {
      onDeleteDiscoveredScope?: (scopeKey: string) => Promise<void>;
    } = {
      overview: ws.overview,
      currentSessionId: sessionId,
      availableSessions: ws.availableSessions,
      busy: ws.busy,
      onBindSession: ws.handleCreateBinding,
      onPatchBinding: ws.handlePatchBinding,
      onCreateSessionAndBind: ws.handleCreateSessionAndBind,
      onUpdateAccount: ws.handleCreateAccount,
      onSplitIndependent: (scope) => ws.handleSplitIndependent(scope.scopeKey),
      onRequestCrossGroupShare: (scope, targetScopeKey) =>
        ws.handleRequestCrossGroupShare(scope.scopeKey, targetScopeKey),
      onClaimFirstOwner: ws.handleClaimFirstOwner,
      onUpsertFilter: ws.handleUpsertFilter,
      onDeleteFilter: ws.handleDeleteFilter,
      onDeleteDiscoveredScope: ws.handleDeleteDiscoveredScope,
      onSelectScopeKey: ws.setSelectedScopeKey,
      onOpenSession: ws.openSession,
      onRefresh: ws.refresh,
      onOpenWizard: ws.openWizard,
      onOpenFilterDrawer: ws.openFilterDrawer,
    };
    return <WorldTreeView {...treeProps} />;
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

/** Root dock panel shell for managing World platforms, scripts, routing traces, and unified inbox. */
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

  const { pendingCount: inboxPendingCount } = partitionInboxItems(ws.overview);
  const isFullHeightTree =
    ws.subView === "tree" &&
    ws.overview !== null &&
    (ws.overview.bots.length > 0 || ws.overview.accounts.length > 0);

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 p-3">
      <WorldWorkspaceHeader
        overview={ws.overview}
        selectedScopeKey={ws.selectedScopeKey}
        subView={ws.subView}
        inboxPendingCount={inboxPendingCount}
        onChangeSubView={ws.setSubView}
        onOpenInbox={ws.openInbox}
        onOpenWizard={() => ws.openWizard()}
      />

      {ws.loadError && (
        <div className="shrink-0">
          <Notice tone="danger">{ws.loadError}</Notice>
        </div>
      )}

      {ws.loading && ws.overview === null ? (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="space-y-2">
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-24 w-full" />
          </div>
        </div>
      ) : isFullHeightTree ? (
        <div className="flex min-h-0 flex-1 flex-col">
          <WorkspaceActiveSubView ws={ws} sessionId={sessionId} />
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto pb-6">
          <WorkspaceActiveSubView ws={ws} sessionId={sessionId} />
        </div>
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

      <WorldInboxDrawer
        open={ws.inboxOpen}
        overview={ws.overview}
        busy={ws.busy}
        resolvingApprovalId={ws.resolvingApprovalId}
        approvalConflict={ws.approvalConflict}
        lastApprovedResult={ws.lastApprovedResult}
        stoppingTurnKey={ws.stoppingTurnKey}
        onClose={ws.closeInbox}
        onRefresh={ws.refresh}
        onResolveApproval={ws.handleResolveApproval}
        onClearApprovalConflict={() => ws.setApprovalConflict(null)}
        onDismissApprovedResult={() => ws.setLastApprovedResult(null)}
        onClaimFirstOwner={ws.handleClaimFirstOwner}
        onStopTurn={ws.handleStopTurn}
        onOpenSession={ws.openSession}
      />
    </div>
  );
}
