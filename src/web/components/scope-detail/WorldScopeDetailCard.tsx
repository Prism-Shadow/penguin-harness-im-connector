/**
 * Selected Scope 3-Section RuledSection Inspector:
 * - Header: Penguin native `EntityHeader` (name + Dot + platform/state + openSession button)
 * - Section 1 · `RuledSection("即刻操作")` (Active Push / Pull / Relay / Stop)
 * - Section 2 · `RuledSection("自动接发")` (Passive routing rules via SettingsGroup)
 * - Section 3 · `CollapsibleSection("能力与安全", defaultOpen={false})`
 *   (Platform capability Table + Trusted controllers + Quick playbooks)
 */
import { useState } from "react";
import {
  Button,
  CollapsibleSection,
  Dot,
  Drawer,
  EntityHeader,
  GlyphIcon,
  ICONS,
} from "@prismshadow/penguin-ui";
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
import { getPlatformBadgeMeta, resolveBotAccountName } from "../WorldBotSettingsBar";
import { MultiSessionBindingRow } from "../MultiSessionBindingRow";
import { WorldPlatformIcon } from "../WorldPlatformIcon";
import { WorldPlaybookCards } from "../WorldPlaybookCards";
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
  onOpenFilterDrawer?: (filterName?: string) => void;
  onPrefillComposer?: (prompt: string) => void;
  onOpenSession?: (sessionId: string) => void;
  onRefresh: () => Promise<void>;
}

function resolveScopeHeaderMeta(
  scope: WorldScopeNode,
  isPassThrough: boolean,
  primaryOn?: string,
): { dotTone: "success" | "info" | "attention" | "neutral"; stateText: string } {
  if (scope.discovered || scope.boundSessionIds.length === 0) {
    return { dotTone: "attention", stateText: "未绑定" };
  }
  if (isPassThrough) {
    return { dotTone: "info", stateText: "直通 Worker" };
  }
  if (primaryOn === "off") {
    return { dotTone: "neutral", stateText: "静默" };
  }
  if (primaryOn === "all" || (!primaryOn && scope.capabilities.observeAll)) {
    return { dotTone: "success", stateText: "全量" };
  }
  return { dotTone: "success", stateText: "仅 @" };
}

function ScopeHeaderActions({
  activeBot,
  testingActiveBot,
  primarySessionId,
  onTestBot,
  onOpenSession,
}: {
  activeBot: WorldBotInfo | null;
  testingActiveBot: boolean;
  primarySessionId?: string;
  onTestBot: (bot: WorldBotInfo) => Promise<void>;
  onOpenSession?: (sessionId: string) => void;
}) {
  return (
    <>
      {activeBot && (
        <Button
          variant="secondary"
          size="sm"
          disabled={testingActiveBot}
          onClick={() => void onTestBot(activeBot)}
        >
          <GlyphIcon d={ICONS.refresh} size={13} />
          <span>{testingActiveBot ? "检测中…" : "检测连接"}</span>
        </Button>
      )}
      {primarySessionId && onOpenSession && (
        <Button variant="secondary" size="sm" onClick={() => onOpenSession(primarySessionId)}>
          <GlyphIcon d={ICONS.externalLink} size={13} />
          <span>打开对话</span>
        </Button>
      )}
    </>
  );
}

function ScopeDetailDrawers({
  props,
  detail,
  historyDrawerOpen,
  sessionsDrawerOpen,
  onCloseHistory,
  onCloseSessions,
}: {
  props: WorldScopeDetailCardProps;
  detail: ReturnType<typeof useScopeDetail>;
  historyDrawerOpen: boolean;
  sessionsDrawerOpen: boolean;
  onCloseHistory: () => void;
  onCloseSessions: () => void;
}) {
  return (
    <>
      <Drawer
        open={historyDrawerOpen}
        side="right"
        title="历史与投递"
        onClose={onCloseHistory}
        widthClass="max-w-md"
      >
        <div className="space-y-6 p-4">
          <ScopeHistoryTab
            selectedScope={props.selectedScope}
            historyData={detail.historyData}
            historyLoading={detail.historyLoading}
            historyBusy={detail.historyBusy}
            onToggleHistory={detail.toggleHistory}
            onPurge={detail.handlePurge}
          />
          <ScopeDeliveriesTab deliveries={props.selectedDeliveries} />
        </div>
      </Drawer>

      <Drawer
        open={sessionsDrawerOpen}
        side="right"
        title="关联对话与共享"
        onClose={onCloseSessions}
        widthClass="max-w-md"
      >
        <div className="p-4">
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
        </div>
      </Drawer>
    </>
  );
}

export function WorldScopeDetailCard(props: WorldScopeDetailCardProps) {
  const { selectedScope, currentSessionId, busy } = props;
  const [historyDrawerOpen, setHistoryDrawerOpen] = useState(false);
  const [sessionsDrawerOpen, setSessionsDrawerOpen] = useState(false);

  const detail = useScopeDetail({
    selectedScope,
    overview: props.overview,
    currentSessionId,
    availableSessions: props.availableSessions,
    onBindSession: props.onBindSession,
    onSplitIndependent: props.onSplitIndependent,
    onRefresh: props.onRefresh,
  });

  const primaryBinding =
    (currentSessionId
      ? detail.selectedScopeBindings.find((b) => b.sessionId === currentSessionId && b.enabled) ??
        detail.selectedScopeBindings.find((b) => b.sessionId === currentSessionId)
      : undefined) ?? detail.selectedScopeBindings[0];
  const historyCount =
    detail.historyData?.count ?? selectedScope.capabilities.localHistoryCount ?? 0;
  const platformLabel = getPlatformBadgeMeta(
    selectedScope.platform,
    selectedScope.platformLabel,
  ).label;
  const headerState = resolveScopeHeaderMeta(
    selectedScope,
    detail.selectedPassThrough,
    primaryBinding?.on,
  );
  const primarySessionId = primaryBinding?.sessionId ?? selectedScope.boundSessionIds[0];
  const primarySessionLabel = primarySessionId
    ? (detail.sessionTitleById.get(primarySessionId) ??
      (primarySessionId === currentSessionId
        ? "当前对话"
        : `对话 ${primarySessionId.slice(0, 10)}`))
    : undefined;

  const matrix = selectedScope.capabilityMatrix ?? [];
  const enabledCapCount = matrix.filter((c) => c.status === "allowed").length;
  const controllerCount = props.activeBot?.controllers?.length ?? 0;
  const secMetaParts: string[] = [];
  if (matrix.length > 0) secMetaParts.push(`${enabledCapCount}/${matrix.length} 项可用`);
  secMetaParts.push(`${controllerCount} 位主人`);

  const hasHeaderActions = Boolean(props.activeBot || (primarySessionId && props.onOpenSession));

  return (
    <div className="space-y-6">
      <EntityHeader
        media={<WorldPlatformIcon platform={selectedScope.platform} size={26} showTitle={false} />}
        name={formatScopeHeaderTitle(selectedScope)}
        level={2}
        meta={
          <>
            <Dot tone={headerState.dotTone} />
            <span>
              {platformLabel} · {headerState.stateText}
            </span>
          </>
        }
        actions={
          hasHeaderActions ? (
            <ScopeHeaderActions
              activeBot={props.activeBot}
              testingActiveBot={props.testingActiveBot}
              primarySessionId={primarySessionId}
              onTestBot={props.onTestBot}
              onOpenSession={props.onOpenSession}
            />
          ) : undefined
        }
      />

      <MultiSessionBindingRow
        scope={selectedScope}
        bindings={props.overview.bindings}
        currentSessionId={currentSessionId}
        availableSessions={props.availableSessions}
        onOpenSession={props.onOpenSession}
      />

      <ScopeQuickControls
        selectedScope={selectedScope}
        primaryBinding={primaryBinding}
        attachedFilters={detail.attachedScopeFilters}
        isolation={detail.selectedIsolation}
        sessionLabel={primarySessionLabel}
        historyCount={historyCount}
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
        onSplitIndependent={
          props.onSplitIndependent ? () => void detail.handleSplitSelected(selectedScope) : undefined
        }
        onOpenFilterDrawer={props.onOpenFilterDrawer}
        onOpenHistoryDrawer={() => setHistoryDrawerOpen(true)}
        onOpenSessionsDrawer={() => setSessionsDrawerOpen(true)}
        onOpenSession={props.onOpenSession}
        onRefresh={props.onRefresh}
      />

      <CollapsibleSection
        leading={<GlyphIcon d={ICONS.shieldCheck} size={14} className="text-fg-muted" />}
        title="能力与安全"
        meta={secMetaParts.join(" · ")}
        defaultOpen={false}
      >
        <div className="space-y-6 p-3.5">
          <ScopeCapabilitySection
            selectedScope={selectedScope}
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

          <WorldPlaybookCards
            scope={selectedScope}
            platform={selectedScope.platform}
            onPrefillComposer={props.onPrefillComposer}
          />
        </div>
      </CollapsibleSection>

      <ScopeDetailDrawers
        props={props}
        detail={detail}
        historyDrawerOpen={historyDrawerOpen}
        sessionsDrawerOpen={sessionsDrawerOpen}
        onCloseHistory={() => setHistoryDrawerOpen(false)}
        onCloseSessions={() => setSessionsDrawerOpen(false)}
      />
    </div>
  );
}
