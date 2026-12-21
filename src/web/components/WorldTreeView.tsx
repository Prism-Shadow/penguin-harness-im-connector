/**
 * Responsive SplitPane Spaces Workbench ("空间"):
 * - Top hairline alert strips ONLY when active (pending owners, questions, workers)
 * - Wide (>= 680px): Penguin native SplitPane (left tree + right 3-section inspector)
 * - Narrow (< 680px): Single-column master/detail toggle with "← 返回空间列表"
 */
import { useEffect, useMemo, useRef, useState } from "react";
import {
  Button,
  EmptyState,
  SplitPane,
  TextAction,
  toastError,
  toastSuccess,
} from "@prismshadow/penguin-ui";
import type {
  WorldBotInfo,
  WorldDiagnosticResult,
  WorldOverviewResponse,
  WorldPendingOwnerClaim,
  WorldPlatform,
  WorldScopeNode,
  WorldSessionGranularity,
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
import { WorldPendingOwnersBanner } from "./WorldPendingOwnersBanner";
import { WorldQuestionsStrip } from "./WorldQuestionsStrip";
import { WorldScopeDetailCard } from "./scope-detail/WorldScopeDetailCard";
import {
  buildBotTree,
  buildDeliveriesByScope,
  buildScopeLabelMap,
  filterBotTree,
  resolveActiveBot,
  WorldTreeToolbar,
} from "./WorldTreeToolbar";
import { WorldWorkerStrip } from "./WorldWorkerStrip";

const NARROW_BREAKPOINT_PX = 680;
const DEFAULT_PANE_WIDTH_PX = 250;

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
  onOpenFilterDrawer?: (filterName?: string) => void;
  onPrefillComposer?: (prompt: string) => void;
  onSelectScopeKey?: (scopeKey: string | null) => void;
  onOpenSession?: (sessionId: string) => void;
  onRefresh: () => Promise<void>;
  onOpenWizard: (preset?: {
    platform?: WorldPlatform;
    granularity?: WorldSessionGranularity;
  }) => void;
}

function useContainerNarrow(ref: React.RefObject<HTMLDivElement | null>): boolean {
  const [narrow, setNarrow] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const update = (width: number) => {
      if (width > 0) setNarrow(width < NARROW_BREAKPOINT_PX);
    };
    update(el.getBoundingClientRect().width);
    const ro = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) update(entry.contentRect.width);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);

  return narrow;
}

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

function useWorldTreeState(
  overview: WorldOverviewResponse,
  onSelectScopeKey: ((scopeKey: string | null) => void) | undefined,
  onRefresh: () => Promise<void>,
) {
  const [paneWidth, setPaneWidth] = useState(DEFAULT_PANE_WIDTH_PX);
  const [searchQuery, setSearchQuery] = useState("");
  const [mobileShowDetail, setMobileShowDetail] = useState(false);
  const [expandedBots, setExpandedBots] = useState<Record<string, boolean>>({});
  const [expandedChats, setExpandedChats] = useState<Record<string, boolean>>({});
  const [inspectBotMode, setInspectBotMode] = useState(false);
  const [selectedScopeKey, setSelectedScopeKey] = useState<string | null>(
    overview.scopes[0]?.scopeKey ?? null,
  );
  const [selectedBotKey, setSelectedBotKey] = useState<string | null>(
    overview.bots[0] ? `${overview.bots[0].platform}:${overview.bots[0].botId}` : null,
  );
  const [testingBotKey, setTestingBotKey] = useState<string | null>(null);
  const [localDiagnostics, setLocalDiagnostics] = useState<Record<string, WorldDiagnosticResult>>(
    {},
  );
  const [stoppingKey, setStoppingKey] = useState<string | null>(null);
  const [stopFeedback, setStopFeedback] = useState<{ scopeKey: string; summary: string } | null>(
    null,
  );

  const selectedScope = useMemo(() => {
    if (inspectBotMode) return null;
    return overview.scopes.find((s) => s.scopeKey === selectedScopeKey) ?? overview.scopes[0] ?? null;
  }, [inspectBotMode, overview.scopes, selectedScopeKey]);

  useEffect(() => {
    onSelectScopeKey?.(selectedScope?.scopeKey ?? null);
  }, [onSelectScopeKey, selectedScope?.scopeKey]);

  const activeBot = useMemo(
    () => resolveActiveBot(overview.bots, selectedScope, selectedBotKey),
    [overview.bots, selectedBotKey, selectedScope],
  );
  const activeBotKey = activeBot ? `${activeBot.platform}:${activeBot.botId}` : null;
  const activeDiagnostic: WorldDiagnosticResult | null = activeBotKey
    ? (localDiagnostics[activeBotKey] ??
      overview.diagnosticsByBot?.[activeBotKey] ??
      activeBot?.lastDiagnostic ??
      null)
    : null;

  const deliveriesByScope = useMemo(
    () => buildDeliveriesByScope(overview.deliveries ?? []),
    [overview.deliveries],
  );
  const scopeLabelByKey = useMemo(() => buildScopeLabelMap(overview), [overview]);
  const fullTree = useMemo(() => buildBotTree(overview), [overview]);
  const filteredTree = useMemo(
    () => filterBotTree(fullTree, searchQuery),
    [fullTree, searchQuery],
  );

  const handleSelectScope = (scopeKey: string) => {
    setInspectBotMode(false);
    setSelectedScopeKey(scopeKey);
    setMobileShowDetail(true);
  };

  const handleSelectBot = (botKey: string) => {
    setSelectedBotKey(botKey);
    setInspectBotMode(true);
    setMobileShowDetail(true);
  };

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
      if (res.ok) toastSuccess("连接检测通过");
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
    paneWidth,
    setPaneWidth,
    searchQuery,
    setSearchQuery,
    mobileShowDetail,
    setMobileShowDetail,
    expandedBots,
    setExpandedBots,
    expandedChats,
    setExpandedChats,
    selectedScope,
    activeBot,
    activeBotKey,
    activeDiagnostic,
    testingBotKey,
    localDiagnostics,
    stoppingKey,
    stopFeedback,
    setStopFeedback,
    deliveriesByScope,
    scopeLabelByKey,
    filteredTree,
    handleSelectScope,
    handleSelectBot,
    handleTestBot,
    handleStopTurn,
  };
}

export function WorldTreeView(props: WorldTreeViewProps) {
  const { overview, currentSessionId, availableSessions, busy, onRefresh, onOpenWizard } = props;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const isNarrow = useContainerNarrow(containerRef);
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

  if (overview.bots.length === 0) {
    return (
      <div className="space-y-4">
        {strips}
        <EmptyState
          title="还没有接入任何机器人"
          description="添加 QQ、微信、飞书、Telegram、Discord 或 GitHub 机器人后，空间会自动出现在这里。"
          action={
            <Button variant="primary" size="sm" onClick={() => onOpenWizard()}>
              + 添加第一个机器人
            </Button>
          }
        />
      </div>
    );
  }

  const treeColumn = (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <WorldTreeToolbar
        query={st.searchQuery}
        onQueryChange={st.setSearchQuery}
        onOpenWizard={onOpenWizard}
      />
      <div className="min-h-0 flex-1 overflow-y-auto">
        {st.filteredTree.length === 0 ? (
          <div className="p-4 text-center text-xs text-fg-muted">没有匹配的空间</div>
        ) : (
          <BotTreeSection
            tree={st.filteredTree}
            overview={overview}
            expandedBots={st.expandedBots}
            expandedChats={st.expandedChats}
            localDiagnostics={st.localDiagnostics}
            deliveriesByScope={st.deliveriesByScope}
            selectedScopeKey={st.selectedScope?.scopeKey ?? null}
            selectedBotKey={st.activeBotKey}
            onToggleBot={(bKey, nextOpen) =>
              st.setExpandedBots((p) => ({ ...p, [bKey]: nextOpen }))
            }
            onSelectBot={st.handleSelectBot}
            onToggleChat={(chatKey, nextOpen) =>
              st.setExpandedChats((p) => ({ ...p, [chatKey]: nextOpen }))
            }
            onSelectScope={st.handleSelectScope}
          />
        )}
      </div>
    </div>
  );

  const detailContent = st.selectedScope ? (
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
      onOpenFilterDrawer={props.onOpenFilterDrawer}
      onPrefillComposer={props.onPrefillComposer}
      onOpenSession={props.onOpenSession}
      onRefresh={onRefresh}
    />
  ) : st.activeBot ? (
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
  ) : null;

  const detailRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (detailRef.current) detailRef.current.scrollTop = 0;
  }, [st.selectedScope?.scopeKey, st.activeBotKey]);

  const detailColumn = (
    <div ref={detailRef} className="h-full min-h-0 min-w-0 flex-1 overflow-y-auto px-4 py-3">
      {isNarrow && (
        <div className="mb-3 border-b border-line pb-2 text-xs">
          <TextAction onClick={() => st.setMobileShowDetail(false)}>← 返回空间列表</TextAction>
        </div>
      )}
      {detailContent}
    </div>
  );

  return (
    <div ref={containerRef} className="flex min-h-0 flex-1 flex-col gap-3">
      {strips}
      {isNarrow ? (
        <div className="min-h-[380px] flex-1 border-t border-line">
          {st.mobileShowDetail && detailContent ? detailColumn : treeColumn}
        </div>
      ) : (
        <div
          style={{ height: "clamp(360px, 56vh, 560px)" }}
          className="flex min-h-0 w-full overflow-hidden border-t border-line"
        >
          <SplitPane
            size={st.paneWidth}
            min={220}
            max={360}
            onResize={st.setPaneWidth}
            label="调整空间树宽度"
            first={treeColumn}
            second={detailColumn}
            className="h-full w-full min-h-0"
          />
        </div>
      )}
    </div>
  );
}
