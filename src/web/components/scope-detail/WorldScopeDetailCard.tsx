/**
 * Selected Scope 4-Tab Detail Inspector Card (thin composition shell):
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
  WorldScopeIsolationInfo,
  WorldScopeNode,
} from "../../../shared/vocabulary.js";
import type {
  CreateWorldAccountPayload,
  CreateWorldBindingPayload,
  PatchWorldBindingPayload,
} from "../../api";
import { getGitHubResourceBadgeMeta } from "../../api-meta";
import {
  getPlatformBadgeMeta,
  resolveBotAccountName,
  WorldBotSettingsBar,
} from "../WorldBotSettingsBar";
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

/** Props for `WorldScopeDetailCard`. */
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

/** Header strip displaying platform, GitHub resource, isolation, pass-through, and binding count badges. */
function ScopeDetailHeader({
  selectedScope,
  selectedIsolation,
  selectedPassThrough,
}: {
  selectedScope: WorldScopeNode;
  selectedIsolation: WorldScopeIsolationInfo;
  selectedPassThrough: boolean;
}) {
  const scopePlatformBadge = getPlatformBadgeMeta(
    selectedScope.platform,
    selectedScope.platformLabel,
  );
  const ghBadge =
    selectedScope.platform === "github"
      ? getGitHubResourceBadgeMeta(selectedScope.scopeKey)
      : null;
  const isoBadge = formatIsolationBadge(selectedIsolation);

  return (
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
          {selectedPassThrough && (
            <span title={PASS_THROUGH_TOOLTIP}>
              <Badge tone="info" size="sm">
                🎯 精确直通 (Pass-Through)
              </Badge>
            </span>
          )}
        </div>
        <div className="mt-0.5 text-[11px] text-fg-muted">{selectedScope.hint}</div>
      </div>
      <Badge tone={selectedScope.boundSessionIds.length > 0 ? "success" : "attention"} size="sm">
        {selectedScope.boundSessionIds.length > 0
          ? `已绑定 ${selectedScope.boundSessionIds.length} 个对话`
          : "暂未绑定对话"}
      </Badge>
    </div>
  );
}

/** Renders the active inspector tab body (overview, sessions, history, or deliveries). */
function ScopeDetailActiveTab({
  inspectorTab,
  props,
  detail,
  historyCount,
}: {
  inspectorTab: InspectorTab;
  props: WorldScopeDetailCardProps;
  detail: ReturnType<typeof useScopeDetail>;
  historyCount: number;
}) {
  if (inspectorTab === "overview") {
    return (
      <div className="space-y-2.5">
        {props.activeBot && (
          <WorldBotSettingsBar
            bot={props.activeBot}
            accounts={props.overview.accounts}
            busy={props.busy}
            showTransportStrip
            onUpdateAccount={props.onUpdateAccount}
            onOpenSession={props.onOpenSession}
            onRefresh={props.onRefresh}
          />
        )}
        <ScopeCapabilitySection
          selectedScope={props.selectedScope}
          historyCount={historyCount}
          selectedPassThrough={detail.selectedPassThrough}
          selectedCursors={detail.selectedCursors}
          activeBot={props.activeBot}
          activeDiagnostic={props.activeDiagnostic}
          testingActiveBot={props.testingActiveBot}
          onTestBot={props.onTestBot}
        />
        {props.activeBot && (
          <ScopeControllersSection
            bot={props.activeBot}
            accountName={resolveBotAccountName(props.activeBot, props.overview.accounts)}
            onRefresh={props.onRefresh}
          />
        )}
      </div>
    );
  }
  if (inspectorTab === "sessions") {
    return (
      <ScopeSessionsTab
        selectedScope={props.selectedScope}
        selectedIsolation={detail.selectedIsolation}
        currentSessionId={props.currentSessionId}
        availableSessions={props.availableSessions}
        sessionTitleById={detail.sessionTitleById}
        peerScopes={detail.peerScopes}
        targetSessionId={detail.targetSessionId}
        onTargetSessionChange={detail.setTargetSessionId}
        shareTargetKey={detail.shareTargetKey}
        onShareTargetChange={detail.setShareTargetKey}
        splitFeedback={detail.splitFeedback}
        busy={props.busy}
        onSplitSelected={detail.handleSplitSelected}
        onRequestCrossGroupShare={props.onRequestCrossGroupShare}
        onAttachExisting={detail.handleAttachExisting}
        onCreateSessionAndBind={props.onCreateSessionAndBind}
        onOpenSession={props.onOpenSession}
      />
    );
  }
  if (inspectorTab === "history") {
    return (
      <ScopeHistoryTab
        selectedScope={props.selectedScope}
        historyData={detail.historyData}
        historyLoading={detail.historyLoading}
        historyBusy={detail.historyBusy}
        onToggleHistory={detail.toggleHistory}
        onPurge={detail.handlePurge}
      />
    );
  }
  return <ScopeDeliveriesTab deliveries={props.selectedDeliveries} />;
}

/** 4-tab inspector card for the currently selected chat or GitHub repository scope. */
export function WorldScopeDetailCard(props: WorldScopeDetailCardProps) {
  const { selectedScope, currentSessionId, selectedDeliveries, busy } = props;
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("overview");
  const detail = useScopeDetail({
    selectedScope,
    overview: props.overview,
    currentSessionId,
    availableSessions: props.availableSessions,
    onBindSession: props.onBindSession,
    onSplitIndependent: props.onSplitIndependent,
    onRefresh: props.onRefresh,
  });

  const historyCount = detail.historyData?.count ?? selectedScope.capabilities.localHistoryCount ?? 0;

  return (
    <div className="space-y-2.5 rounded-xl border border-line bg-surface p-3">
      <ScopeDetailHeader
        selectedScope={selectedScope}
        selectedIsolation={detail.selectedIsolation}
        selectedPassThrough={detail.selectedPassThrough}
      />

      <ScopeQuickControls
        selectedScope={selectedScope}
        primaryBinding={detail.selectedScopeBindings[0]}
        attachedFilters={detail.attachedScopeFilters}
        relayCandidates={detail.relayCandidates}
        currentSessionId={currentSessionId}
        busy={busy}
        stoppingKey={props.stoppingKey}
        stopFeedback={props.stopFeedback}
        onDismissStopFeedback={props.onDismissStopFeedback}
        onStopTurn={props.onStopTurn}
        onPatchBinding={props.onPatchBinding}
        onCreateSessionAndBind={props.onCreateSessionAndBind}
        onAttachExisting={detail.handleAttachExisting}
        onOpenSession={props.onOpenSession}
        onRefresh={props.onRefresh}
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

      <ScopeDetailActiveTab
        inspectorTab={inspectorTab}
        props={props}
        detail={detail}
        historyCount={historyCount}
      />
    </div>
  );
}
