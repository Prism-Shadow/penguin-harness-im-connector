/**
 * Selected Scope 4-Tab Detail Inspector Card (thin composition shell <= 260 lines):
 * Composes `ScopeQuickControls`, `WorldBotSettingsBar`, `ScopeCapabilitySection`,
 * `ScopeControllersSection`, and `ScopeSessionsAndHistoryTabs`.
 */
import { useState } from "react";
import { Badge, Segmented } from "@prismshadow/penguin-ui";
import type {
  WorldBotInfo,
  WorldDeliveryRecord,
  WorldDiagnosticResult,
  WorldOverviewResponse,
  WorldScopeNode,
} from "../../../shared/vocabulary.js";
import type {
  CreateWorldAccountPayload,
  CreateWorldBindingPayload,
  PatchWorldBindingPayload,
} from "../../api";
import { getGitHubResourceBadgeMeta } from "../../api-meta";
import { getPlatformBadgeMeta, resolveBotAccountName, WorldBotSettingsBar } from "../WorldBotSettingsBar";
import {
  formatGitHubScopeDisplay,
  formatIsolationBadge,
  formatScopeHeaderTitle,
  isScopePassThrough,
  PASS_THROUGH_TOOLTIP,
  resolveScopeIsolation,
} from "./scope-helpers";
import { ScopeCapabilitySection } from "./ScopeCapabilitySection";
import { ScopeControllersSection } from "./ScopeControllersSection";
import { ScopeQuickControls } from "./ScopeQuickControls";
import {
  ScopeDeliveriesTab,
  ScopeHistoryTab,
  ScopeSessionsTab,
} from "./ScopeSessionsAndHistoryTabs";
import { useScopeDetail } from "./use-scope-detail";

export {
  formatGitHubScopeDisplay,
  formatIsolationBadge,
  formatScopeHeaderTitle,
  isScopePassThrough,
  PASS_THROUGH_TOOLTIP,
  resolveScopeIsolation,
};

type InspectorTab = "overview" | "sessions" | "history" | "deliveries";

export interface WorldScopeDetailCardProps {
  selectedScope: WorldScopeNode;
  overview: WorldOverviewResponse;
  activeBot: WorldBotInfo | null;
  activeDiagnostic: WorldDiagnosticResult | null;
  testingActiveBot: boolean;
  currentSessionId: string;
  availableSessions: ReadonlyArray<{ sessionId: string; title?: string | null }>;
  selectedDeliveries: readonly WorldDeliveryRecord[];
  busy: boolean;
  stoppingKey: string | null;
  stopFeedback: { scopeKey: string; summary: string } | null;
  onDismissStopFeedback: () => void;
  onStopTurn: (scopeKey: string, sessionId?: string) => Promise<void>;
  onTestBot: (bot: WorldBotInfo) => Promise<void>;
  onBindSession: (payload: CreateWorldBindingPayload) => Promise<void>;
  onPatchBinding?: (name: string, patch: PatchWorldBindingPayload) => Promise<void>;
  onCreateSessionAndBind: (scope: WorldScopeNode) => Promise<void>;
  onUpdateAccount?: (payload: CreateWorldAccountPayload) => Promise<void>;
  onSplitIndependent?: (
    scope: WorldScopeNode,
  ) => Promise<{ newSessionId?: string; summary?: string } | void>;
  onRequestCrossGroupShare?: (scope: WorldScopeNode, targetScopeKey?: string) => Promise<void>;
  onOpenSession?: (sessionId: string) => void;
  onRefresh: () => Promise<void>;
}

export function WorldScopeDetailCard({
  selectedScope,
  overview,
  activeBot,
  activeDiagnostic,
  testingActiveBot,
  currentSessionId,
  availableSessions,
  selectedDeliveries,
  busy,
  stoppingKey,
  stopFeedback,
  onDismissStopFeedback,
  onStopTurn,
  onTestBot,
  onBindSession,
  onPatchBinding,
  onCreateSessionAndBind,
  onUpdateAccount,
  onSplitIndependent,
  onRequestCrossGroupShare,
  onOpenSession,
  onRefresh,
}: WorldScopeDetailCardProps) {
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("overview");
  const detail = useScopeDetail({
    selectedScope,
    overview,
    currentSessionId,
    availableSessions,
    onBindSession,
    onSplitIndependent,
    onRefresh,
  });

  const historyCount = detail.historyData?.count ?? selectedScope.capabilities.localHistoryCount ?? 0;
  const scopePlatformBadge = getPlatformBadgeMeta(
    selectedScope.platform,
    selectedScope.platformLabel,
  );
  const ghBadge =
    selectedScope.platform === "github"
      ? getGitHubResourceBadgeMeta(selectedScope.scopeKey)
      : null;
  const isoBadge = formatIsolationBadge(detail.selectedIsolation);

  return (
    <div className="space-y-2.5 rounded-xl border border-line bg-surface p-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge tone={scopePlatformBadge.tone} size="sm">
              {scopePlatformBadge.label}
            </Badge>
            {ghBadge && (
              <Badge tone={ghBadge.tone} size="sm">
                {ghBadge.label}
              </Badge>
            )}
            <span className="min-w-0 break-words text-sm font-medium text-fg">
              {formatScopeHeaderTitle(selectedScope)}
            </span>
            {selectedScope.discovered && (
              <Badge tone="attention" variant="solid" size="sm">
                刚发现 · 待绑定
              </Badge>
            )}
            {isoBadge && (
              <Badge tone={isoBadge.tone} size="sm">
                {isoBadge.text}
              </Badge>
            )}
            {detail.selectedPassThrough && (
              <span title={PASS_THROUGH_TOOLTIP}>
                <Badge tone="info" size="sm">
                  🎯 精确直通 (Pass-Through)
                </Badge>
              </span>
            )}
          </div>
          <div className="mt-0.5 text-[11px] text-fg-muted">{selectedScope.hint}</div>
        </div>
        <Badge
          tone={selectedScope.boundSessionIds.length > 0 ? "success" : "attention"}
          size="sm"
        >
          {selectedScope.boundSessionIds.length > 0
            ? `已绑定 ${selectedScope.boundSessionIds.length} 个对话`
            : "暂未绑定对话"}
        </Badge>
      </div>

      <ScopeQuickControls
        selectedScope={selectedScope}
        primaryBinding={detail.selectedScopeBindings[0]}
        attachedFilters={detail.attachedScopeFilters}
        relayCandidates={detail.relayCandidates}
        currentSessionId={currentSessionId}
        busy={busy}
        stoppingKey={stoppingKey}
        stopFeedback={stopFeedback}
        onDismissStopFeedback={onDismissStopFeedback}
        onStopTurn={onStopTurn}
        onPatchBinding={onPatchBinding}
        onCreateSessionAndBind={onCreateSessionAndBind}
        onAttachExisting={detail.handleAttachExisting}
        onOpenSession={onOpenSession}
        onRefresh={onRefresh}
      />

      <div className="min-w-0 overflow-x-auto">
        <Segmented<InspectorTab>
          cols={4}
          value={inspectorTab}
          onChange={setInspectorTab}
          options={[
            { value: "overview", label: "概览与连接", shortLabel: "概览" },
            {
              value: "sessions",
              label: `关联对话 (${selectedScope.boundSessionIds.length})`,
              shortLabel: `对话(${selectedScope.boundSessionIds.length})`,
            },
            {
              value: "history",
              label: `本机记录 (${historyCount})`,
              shortLabel: `记录(${historyCount})`,
            },
            {
              value: "deliveries",
              label: `投递状态 (${selectedDeliveries.length})`,
              shortLabel: `投递(${selectedDeliveries.length})`,
            },
          ]}
        />
      </div>

      {inspectorTab === "overview" && (
        <div className="space-y-2.5">
          {activeBot && (
            <WorldBotSettingsBar
              bot={activeBot}
              accounts={overview.accounts}
              busy={busy}
              showTransportStrip
              onUpdateAccount={onUpdateAccount}
              onOpenSession={onOpenSession}
              onRefresh={onRefresh}
            />
          )}
          <ScopeCapabilitySection
            selectedScope={selectedScope}
            historyCount={historyCount}
            selectedPassThrough={detail.selectedPassThrough}
            selectedCursors={detail.selectedCursors}
            activeBot={activeBot}
            activeDiagnostic={activeDiagnostic}
            testingActiveBot={testingActiveBot}
            onTestBot={onTestBot}
          />
          {activeBot && (
            <ScopeControllersSection
              bot={activeBot}
              accountName={resolveBotAccountName(activeBot, overview.accounts)}
              onRefresh={onRefresh}
            />
          )}
        </div>
      )}

      {inspectorTab === "sessions" && (
        <ScopeSessionsTab
          selectedScope={selectedScope}
          selectedIsolation={detail.selectedIsolation}
          currentSessionId={currentSessionId}
          availableSessions={availableSessions}
          sessionTitleById={detail.sessionTitleById}
          peerScopes={detail.peerScopes}
          targetSessionId={detail.targetSessionId}
          onTargetSessionChange={detail.setTargetSessionId}
          shareTargetKey={detail.shareTargetKey}
          onShareTargetChange={detail.setShareTargetKey}
          splitFeedback={detail.splitFeedback}
          busy={busy}
          onSplitSelected={detail.handleSplitSelected}
          onRequestCrossGroupShare={onRequestCrossGroupShare}
          onAttachExisting={detail.handleAttachExisting}
          onCreateSessionAndBind={onCreateSessionAndBind}
          onOpenSession={onOpenSession}
        />
      )}

      {inspectorTab === "history" && (
        <ScopeHistoryTab
          selectedScope={selectedScope}
          historyData={detail.historyData}
          historyLoading={detail.historyLoading}
          historyBusy={detail.historyBusy}
          onToggleHistory={detail.toggleHistory}
          onPurge={detail.handlePurge}
        />
      )}

      {inspectorTab === "deliveries" && <ScopeDeliveriesTab deliveries={selectedDeliveries} />}
    </div>
  );
}
