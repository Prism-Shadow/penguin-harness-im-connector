/**
 * Compact Split-Pane Bot & Group Workbench ("我的机器人与群"):
 * Composes PendingOwners, Questions, Workers, Filters, BotTreeSection,
 * WorldBotFallbackCard, and `WorldScopeDetailCard`.
 */
import { useEffect, useMemo, useState } from "react";
import { Button, EmptyState, toastError, toastSuccess } from "@prismshadow/penguin-ui";
import type {
  WorldBotInfo,
  WorldDiagnosticResult,
  WorldOverviewResponse,
  WorldPendingOwnerClaim,
  WorldScopeNode,
} from "../../shared/vocabulary.js";
import {
  stopWorldScopeTurn,
  testWorldAccountConnection,
  type ClaimWorldFirstOwnerResponse,
  type CreateWorldAccountPayload,
  type CreateWorldBindingPayload,
  type PatchWorldBindingPayload,
  type UpsertWorldFilterInput,
} from "../api";
import { friendlyWorldError } from "../api-meta";
import { BotTreeSection } from "./BotTreeSection";
import { WorldBotFallbackCard } from "./WorldBotSettingsBar";
import { WorldFiltersPanel } from "./WorldFiltersPanel";
import { WorldPendingOwnersBanner } from "./WorldPendingOwnersBanner";
import { WorldPlaybookCards } from "./WorldPlaybookCards";
import { WorldQuestionsStrip } from "./WorldQuestionsStrip";
import { WorldScopeDetailCard } from "./scope-detail/WorldScopeDetailCard";
import {
  buildBotTree,
  buildDeliveriesByScope,
  buildScopeLabelMap,
  resolveActiveBot,
  WorldTreeToolbar,
} from "./WorldTreeToolbar";
import { WorldWorkerStrip } from "./WorldWorkerStrip";

/** Props for `WorldTreeView`. */
export interface WorldTreeViewProps {
  overview: WorldOverviewResponse;
  currentSessionId: string;
  availableSessions: ReadonlyArray<{ sessionId: string; title?: string | null }>;
  busy: boolean;
  onBindSession: (payload: CreateWorldBindingPayload) => Promise<void>;
  onPatchBinding?: (name: string, patch: PatchWorldBindingPayload) => Promise<void>;
  onCreateSessionAndBind: (scope: WorldScopeNode) => Promise<void>;
  onUpdateAccount?: (payload: CreateWorldAccountPayload) => Promise<void>;
  onSplitIndependent?: (
    scope: WorldScopeNode,
  ) => Promise<{ newSessionId?: string; summary?: string } | void>;
  onRequestCrossGroupShare?: (scope: WorldScopeNode, targetScopeKey?: string) => Promise<void>;
  onClaimFirstOwner?: (
    claim: WorldPendingOwnerClaim,
  ) => Promise<ClaimWorldFirstOwnerResponse | void>;
  onUpsertFilter?: (input: UpsertWorldFilterInput) => Promise<void>;
  onDeleteFilter?: (name: string) => Promise<void>;
  onSelectScopeKey?: (scopeKey: string | null) => void;
  onOpenSession?: (sessionId: string) => void;
  onRefresh: () => Promise<void>;
  onOpenWizard: () => void;
}

/** Renders the top status banners (owner claims, interactive questions, and running workers). */
function TreeStatusStrips({
  overview,
  scopeLabelByKey,
  busy,
  stoppingKey,
  onClaimFirstOwner,
  onStopTurn,
  onOpenSession,
  onRefresh,
}: {
  overview: WorldOverviewResponse;
  scopeLabelByKey: Map<string, string>;
  busy: boolean;
  stoppingKey: string | null;
  onClaimFirstOwner?: WorldTreeViewProps["onClaimFirstOwner"];
  onStopTurn: (scopeKey: string, sessionId?: string) => Promise<void>;
  onOpenSession?: (sessionId: string) => void;
  onRefresh: () => Promise<void>;
}) {
  return (
    <>
      <WorldPendingOwnersBanner
        pendingOwners={overview.pendingOwners ?? []}
        busy={busy}
        onClaimFirstOwner={onClaimFirstOwner}
        onOpenSession={onOpenSession}
        onRefresh={onRefresh}
      />
      <WorldQuestionsStrip
        questions={overview.questions ?? []}
        scopeLabelByKey={scopeLabelByKey}
        busy={busy}
        onRefresh={onRefresh}
      />
      <WorldWorkerStrip
        workers={overview.workers ?? []}
        activeWorkerCount={overview.runtime?.activeWorkerCount}
        maxConcurrentWorkers={overview.runtime?.maxConcurrentWorkers}
        queuedDispatchCount={overview.runtime?.queuedDispatchCount}
        busy={busy}
        stoppingKey={stoppingKey}
        onStopTurn={onStopTurn}
        onOpenSession={onOpenSession}
      />
    </>
  );
}

/** Hook managing tree selection, expansion state, bot connectivity probes, and turn cancellation. */
function useWorldTreeState(
  overview: WorldOverviewResponse,
  onSelectScopeKey: ((scopeKey: string | null) => void) | undefined,
  onRefresh: () => Promise<void>,
) {
  const [treeCollapsed, setTreeCollapsed] = useState(false);
  const [expandedBots, setExpandedBots] = useState<Record<string, boolean>>({});
  const [expandedChats, setExpandedChats] = useState<Record<string, boolean>>({});
  const [selectedScopeKey, setSelectedScopeKey] = useState<string | null>(
    overview.scopes[0]?.scopeKey ?? null,
  );
  const [selectedBotKey, setSelectedBotKey] = useState<string | null>(
    overview.bots[0] ? `${overview.bots[0].platform}:${overview.bots[0].botId}` : null,
  );
  const [testingBotKey, setTestingBotKey] = useState<string | null>(null);
  const [localDiagnostics, setLocalDiagnostics] = useState<Record<string, WorldDiagnosticResult>>({});
  const [stoppingKey, setStoppingKey] = useState<string | null>(null);
  const [stopFeedback, setStopFeedback] = useState<{ scopeKey: string; summary: string } | null>(null);

  const selectedScope = useMemo(
    () => overview.scopes.find((s) => s.scopeKey === selectedScopeKey) ?? overview.scopes[0] ?? null,
    [overview.scopes, selectedScopeKey],
  );

  useEffect(() => {
    onSelectScopeKey?.(selectedScope?.scopeKey ?? null);
  }, [onSelectScopeKey, selectedScope?.scopeKey]);

  const activeBot = useMemo(
    () => resolveActiveBot(overview.bots, selectedScope, selectedBotKey),
    [overview.bots, selectedBotKey, selectedScope],
  );
  const activeBotKey = activeBot ? `${activeBot.platform}:${activeBot.botId}` : null;
  const activeDiagnostic: WorldDiagnosticResult | null = activeBotKey
    ? (localDiagnostics[activeBotKey] ?? overview.diagnosticsByBot?.[activeBotKey] ?? activeBot?.lastDiagnostic ?? null)
    : null;

  const deliveriesByScope = useMemo(
    () => buildDeliveriesByScope(overview.deliveries ?? []),
    [overview.deliveries],
  );
  const scopeLabelByKey = useMemo(() => buildScopeLabelMap(overview), [overview]);
  const tree = useMemo(() => buildBotTree(overview), [overview]);

  const handleTestBot = async (bot: WorldBotInfo) => {
    const key = `${bot.platform}:${bot.botId}`;
    setTestingBotKey(key);
    try {
      const res = await testWorldAccountConnection({
        platform: bot.platform,
        botId: bot.botId,
        botLabel: bot.label,
        ...(bot.agentId ? { agentId: bot.agentId } : {}),
        ...(bot.hasCredentials ? { liveProbe: true } : {}),
      });
      setLocalDiagnostics((prev) => ({ ...prev, [key]: res }));
      if (res.ok) toastSuccess("连接检测通过，机器人状态正常");
      else toastError(res.fixHint || res.summary);
      await onRefresh();
    } catch (err) {
      toastError(friendlyWorldError(err, "连接检测暂时不可用，请稍后重试。"));
    } finally {
      setTestingBotKey(null);
    }
  };

  const handleStopTurn = async (scopeKey: string, sessionId?: string) => {
    setStoppingKey(`${scopeKey}:${sessionId ?? ""}`);
    try {
      const res = await stopWorldScopeTurn(scopeKey, sessionId);
      const summary =
        res.summary || (res.aborted ? "已停止当前轮任务。" : "当前没有正在运行的任务。");
      setStopFeedback({ scopeKey, summary });
      toastSuccess(summary);
      await onRefresh();
    } catch (err) {
      toastError(friendlyWorldError(err, "停止当前轮失败，请稍后重试。"));
    } finally {
      setStoppingKey(null);
    }
  };

  return {
    treeCollapsed, setTreeCollapsed, expandedBots, setExpandedBots, expandedChats, setExpandedChats,
    selectedScope, setSelectedScopeKey, setSelectedBotKey, activeBot, activeBotKey,
    activeDiagnostic, testingBotKey, localDiagnostics, stoppingKey, stopFeedback, setStopFeedback,
    deliveriesByScope, scopeLabelByKey, tree, handleTestBot, handleStopTurn,
  };
}

/**
 * Primary bot & scope workbench view: displays live runtime strips, a collapsible
 * 3-level bot/group/topic tree, the selected scope's detail card, hook filters, and playbooks.
 */
export function WorldTreeView(props: WorldTreeViewProps) {
  const { overview, currentSessionId, availableSessions, busy, onRefresh, onOpenWizard } = props;
  const st = useWorldTreeState(overview, props.onSelectScopeKey, onRefresh);

  const strips = (
    <TreeStatusStrips
      overview={overview}
      scopeLabelByKey={st.scopeLabelByKey}
      busy={busy}
      stoppingKey={st.stoppingKey}
      onClaimFirstOwner={props.onClaimFirstOwner}
      onStopTurn={st.handleStopTurn}
      onOpenSession={props.onOpenSession}
      onRefresh={onRefresh}
    />
  );

  const filtersPanel = (
    <WorldFiltersPanel
      filters={overview.filters ?? []}
      bindings={overview.bindings}
      selectedScopeKey={st.selectedScope?.scopeKey ?? null}
      busy={busy}
      onUpsertFilter={props.onUpsertFilter}
      onDeleteFilter={props.onDeleteFilter}
      onRefresh={onRefresh}
    />
  );

  if (overview.bots.length === 0) {
    return (
      <div className="space-y-3">
        {strips}
        <EmptyState
          title="还没有添加任何聊天机器人"
          description="点下方按钮，按 3 步引导接入 QQ、微信、飞书、Telegram、Discord 或 GitHub，完全不用敲命令。"
          action={
            <Button variant="primary" size="sm" onClick={onOpenWizard}>
              + 添加第一个机器人
            </Button>
          }
        />
        {filtersPanel}
        <WorldPlaybookCards />
      </div>
    );
  }

  return (
    <div className="space-y-2.5">
      {strips}

      <WorldTreeToolbar
        overview={overview}
        treeCollapsed={st.treeCollapsed}
        selectedScope={st.selectedScope}
        activeBotKey={st.activeBotKey}
        onSelectScopeKey={st.setSelectedScopeKey}
        onSelectBotKey={st.setSelectedBotKey}
        onToggleCollapse={() => st.setTreeCollapsed((v) => !v)}
        onOpenWizard={onOpenWizard}
      />

      {!st.treeCollapsed && (
        <BotTreeSection
          tree={st.tree}
          overview={overview}
          expandedBots={st.expandedBots}
          expandedChats={st.expandedChats}
          localDiagnostics={st.localDiagnostics}
          deliveriesByScope={st.deliveriesByScope}
          selectedScopeKey={st.selectedScope?.scopeKey ?? null}
          onToggleBot={(bKey, nextOpen) => {
            st.setSelectedBotKey(bKey);
            st.setExpandedBots((p) => ({ ...p, [bKey]: nextOpen }));
          }}
          onToggleChat={(chatKey, nextOpen) =>
            st.setExpandedChats((p) => ({ ...p, [chatKey]: nextOpen }))
          }
          onSelectScope={st.setSelectedScopeKey}
        />
      )}

      {!st.selectedScope && st.activeBot && (
        <WorldBotFallbackCard
          bot={st.activeBot}
          accounts={overview.accounts}
          diagnostic={st.activeDiagnostic}
          testing={st.testingBotKey === st.activeBotKey}
          busy={busy}
          onUpdateAccount={props.onUpdateAccount}
          onOpenSession={props.onOpenSession}
          onRefresh={onRefresh}
          onTestBot={st.handleTestBot}
        />
      )}

      {st.selectedScope && (
        <WorldScopeDetailCard
          selectedScope={st.selectedScope}
          overview={overview}
          activeBot={st.activeBot}
          activeDiagnostic={st.activeDiagnostic}
          testingActiveBot={st.testingBotKey === st.activeBotKey}
          currentSessionId={currentSessionId}
          availableSessions={availableSessions}
          selectedDeliveries={st.deliveriesByScope.get(st.selectedScope.scopeKey) ?? []}
          busy={busy}
          stoppingKey={st.stoppingKey}
          stopFeedback={st.stopFeedback}
          onDismissStopFeedback={() => st.setStopFeedback(null)}
          onStopTurn={st.handleStopTurn}
          onTestBot={st.handleTestBot}
          onBindSession={props.onBindSession}
          onPatchBinding={props.onPatchBinding}
          onCreateSessionAndBind={props.onCreateSessionAndBind}
          onUpdateAccount={props.onUpdateAccount}
          onSplitIndependent={props.onSplitIndependent}
          onRequestCrossGroupShare={props.onRequestCrossGroupShare}
          onOpenSession={props.onOpenSession}
          onRefresh={onRefresh}
        />
      )}

      {filtersPanel}

      <WorldPlaybookCards
        scope={st.selectedScope}
        platform={st.selectedScope?.platform ?? st.activeBot?.platform}
      />
    </div>
  );
}
