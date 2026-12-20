/**
 * Unified World Workspace Panel ("World 远程控制") — clean thin layout shell (<= 200 lines):
 * Delegates state, polling, and API handlers to `useWorldWorkspace` and composes
 * `WorldWorkspaceHeader`, `WorldTreeView`, `WorldBindingsView`, `WorldExplainPanel`,
 * `WorldSetupWizard`, and `WorldApprovalModal`.
 */
import { Badge, Button, Notice, Segmented, Skeleton } from "@prismshadow/penguin-ui";
import { useWorldWorkspace, type WorldSubView } from "../hooks/use-world-workspace";
import { WorldApprovalModal } from "./WorldApprovalModal";
import { WorldBindingsView } from "./bindings/WorldBindingsView";
import { WorldExplainPanel } from "./WorldExplainPanel";
import { WorldSetupWizard } from "./wizard/WorldSetupWizard";
import { WorldTreeView } from "./WorldTreeView";
import { WorldWorkspaceHeader } from "./WorldWorkspaceHeader";

export interface WorldWorkspacePanelProps {
  sessionId: string;
  active: boolean;
  projectId?: string;
  agentId?: string;
  onPendingApprovalsChange?: (count: number) => void;
}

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
    <div className="space-y-2.5 p-2.5">
      <WorldWorkspaceHeader
        overview={ws.overview}
        selectedScopeKey={ws.selectedScopeKey}
        guideDismissed={ws.guideDismissed}
        onDismissGuide={ws.dismissGuide}
        onToggleGuide={ws.toggleGuide}
      />

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-[260px] flex-1 overflow-x-auto">
          <Segmented<WorldSubView>
            cols={4}
            value={ws.subView}
            onChange={ws.setSubView}
            options={[
              { value: "tree", label: "我的机器人与群", shortLabel: "机器人与群" },
              { value: "bindings", label: "回复规则", shortLabel: "规则" },
              { value: "explain", label: "模拟试跑", shortLabel: "试跑" },
              { value: "wizard", label: "添加机器人", shortLabel: "添加" },
            ]}
          />
        </div>
        <Button
          variant={pendingApprovals.length > 0 ? "primary" : "secondary"}
          size="sm"
          onClick={() => ws.setApprovalOpen(true)}
        >
          <span>本机审批</span>
          {pendingApprovals.length > 0 && (
            <Badge tone="attention" variant="solid" size="sm">
              {pendingApprovals.length}
            </Badge>
          )}
        </Button>
      </div>

      {pendingApprovals.length > 0 && (
        <Notice tone="attention">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <span>
                有 {pendingApprovals.length} 项敏感操作（跨群共享 / 重开对话 / 发送文件 / 合并 GitHub PR）正等待你点确认。
              </span>
              {pendingApprovals.some((a) => a.kind === "github_pr_merge") && (
                <Badge tone="danger" size="sm">
                  合并 GitHub PR
                </Badge>
              )}
            </div>
            <Button variant="primary" size="sm" onClick={() => ws.setApprovalOpen(true)}>
              立即审核
            </Button>
          </div>
        </Notice>
      )}

      {ws.subView !== "tree" && pendingOwners.length > 0 && (
        <Notice tone="attention">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>
              👋 收到 {pendingOwners.length} 位用户的首次打招呼，正等待你确认设为本机可信主人并开启私聊。
            </span>
            <Button variant="primary" size="sm" onClick={() => ws.setSubView("tree")}>
              前往认主
            </Button>
          </div>
        </Notice>
      )}

      {ws.subView !== "tree" && pendingQuestions.length > 0 && (
        <Notice tone="attention">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>❓ 有 {pendingQuestions.length} 个待确认提问正等待你点选回答。</span>
            <Button variant="primary" size="sm" onClick={() => ws.setSubView("tree")}>
              前往回答
            </Button>
          </div>
        </Notice>
      )}

      {ws.loadError && <Notice tone="danger">{ws.loadError}</Notice>}

      {ws.loading && ws.overview === null ? (
        <div className="space-y-2">
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-24 w-full" />
        </div>
      ) : ws.overview !== null ? (
        <>
          {ws.subView === "tree" && (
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
              onOpenWizard={() => ws.setSubView("wizard")}
            />
          )}

          {ws.subView === "bindings" && (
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
          )}

          {ws.subView === "explain" && <WorldExplainPanel overview={ws.overview} />}

          {ws.subView === "wizard" && (
            <WorldSetupWizard
              overview={ws.overview}
              sessionId={sessionId}
              agents={ws.agents}
              defaultAgentId={ws.defaultAgentId}
              busy={ws.busy}
              onCreateAccount={ws.handleCreateAccount}
              onCreateInitialBinding={ws.handleCreateBinding}
              onDone={() => ws.setSubView("tree")}
            />
          )}
        </>
      ) : null}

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
  );
}
