/**
 * Compact Split-Pane Bot & Group Workbench ("我的机器人与群"):
 * Composes PendingOwners, Questions, Workers, Filters, BotTreeSection,
 * WorldBotFallbackCard, and `WorldScopeDetailCard`.
 */
import { useEffect, useMemo, useState } from "react";
import { Button, EmptyState, toastError, toastSuccess } from "@prismshadow/penguin-ui";
import type {
  WorldBotInfo,
  WorldDeliveryRecord,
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
import {
  friendlyWorldError,
  getGitHubResourceBadgeMeta,
  WORLD_PLATFORM_META,
} from "../api-meta";
import { BotTreeSection, type BotTreeChatGroup } from "./BotTreeSection";
import { getPlatformBadgeMeta, WorldBotFallbackCard } from "./WorldBotSettingsBar";
import { WorldFiltersPanel } from "./WorldFiltersPanel";
import { WorldPendingOwnersBanner } from "./WorldPendingOwnersBanner";
import { WorldPlaybookCards } from "./WorldPlaybookCards";
import { WorldQuestionsStrip } from "./WorldQuestionsStrip";
import {
  formatGitHubScopeDisplay,
  formatScopeHeaderTitle,
} from "./scope-detail/scope-helpers";
import { WorldScopeDetailCard } from "./scope-detail/WorldScopeDetailCard";
import { WorldWorkerStrip } from "./WorldWorkerStrip";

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

export function WorldTreeView({
  overview,
  currentSessionId,
  availableSessions,
  busy,
  onBindSession,
  onPatchBinding,
  onCreateSessionAndBind,
  onUpdateAccount,
  onSplitIndependent,
  onRequestCrossGroupShare,
  onClaimFirstOwner,
  onUpsertFilter,
  onDeleteFilter,
  onSelectScopeKey,
  onOpenSession,
  onRefresh,
  onOpenWizard,
}: WorldTreeViewProps) {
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
  const [localDiagnostics, setLocalDiagnostics] = useState<Record<string, WorldDiagnosticResult>>(
    {},
  );
  const [stoppingKey, setStoppingKey] = useState<string | null>(null);
  const [stopFeedback, setStopFeedback] = useState<{ scopeKey: string; summary: string } | null>(
    null,
  );

  const selectedScope = useMemo(
    () => overview.scopes.find((s) => s.scopeKey === selectedScopeKey) ?? overview.scopes[0] ?? null,
    [overview.scopes, selectedScopeKey],
  );

  useEffect(() => {
    onSelectScopeKey?.(selectedScope?.scopeKey ?? null);
  }, [onSelectScopeKey, selectedScope?.scopeKey]);

  const activeBot: WorldBotInfo | null = useMemo(() => {
    if (selectedScope) {
      return (
        overview.bots.find(
          (b) => b.platform === selectedScope.platform && b.botId === selectedScope.botId,
        ) ?? null
      );
    }
    if (selectedBotKey) {
      return (
        overview.bots.find((b) => `${b.platform}:${b.botId}` === selectedBotKey) ??
        overview.bots[0] ??
        null
      );
    }
    return overview.bots[0] ?? null;
  }, [overview.bots, selectedBotKey, selectedScope]);

  const activeBotKey = activeBot ? `${activeBot.platform}:${activeBot.botId}` : null;
  const activeDiagnostic: WorldDiagnosticResult | null = activeBotKey
    ? (localDiagnostics[activeBotKey] ??
      overview.diagnosticsByBot?.[activeBotKey] ??
      activeBot?.lastDiagnostic ??
      null)
    : null;

  const deliveriesByScope = useMemo(() => {
    const map = new Map<string, WorldDeliveryRecord[]>();
    for (const d of overview.deliveries ?? []) {
      const list = map.get(d.scopeKey) ?? [];
      list.push(d);
      map.set(d.scopeKey, list);
    }
    return map;
  }, [overview.deliveries]);

  const scopeLabelByKey = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of overview.scopes) {
      map.set(
        s.scopeKey,
        `[${s.platformLabel}] ${s.chatLabel}${s.topicLabel ? ` / ${s.topicLabel}` : ""}`,
      );
    }
    for (const d of overview.discoveredScopes ?? []) {
      if (!map.has(d.scopeKey)) {
        const platLabel = WORLD_PLATFORM_META[d.platform]?.badgeLabel ?? d.platform;
        map.set(
          d.scopeKey,
          `[${platLabel}] ${d.chatLabel}${d.topicLabel ? ` / ${d.topicLabel}` : ""}`,
        );
      }
    }
    return map;
  }, [overview.discoveredScopes, overview.scopes]);

  const tree = useMemo(() => {
    return overview.bots.map((bot) => {
      const botScopes = overview.scopes.filter(
        (s) => s.platform === bot.platform && s.botId === bot.botId,
      );
      const chatMap = new Map<string, BotTreeChatGroup>();
      for (const s of botScopes) {
        const displayChatLabel =
          s.platform === "github" ? formatGitHubScopeDisplay(s).repoDisplay : s.chatLabel;
        const chatKey = `${bot.platform}:${bot.botId}:${s.chatKind}:${displayChatLabel}`;
        let group = chatMap.get(chatKey);
        if (!group) {
          group = {
            chatKey,
            chatLabel: displayChatLabel,
            chatKind: s.chatKind,
            platform: s.platform,
            scopes: [],
          };
          chatMap.set(chatKey, group);
        }
        group.scopes.push(s);
      }
      return { bot, chats: [...chatMap.values()] };
    });
  }, [overview.bots, overview.scopes]);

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
    const key = `${scopeKey}:${sessionId ?? ""}`;
    setStoppingKey(key);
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

  const strips = (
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
        onStopTurn={handleStopTurn}
        onOpenSession={onOpenSession}
      />
    </>
  );

  const hookFiltersSection = (
    <WorldFiltersPanel
      filters={overview.filters ?? []}
      bindings={overview.bindings}
      selectedScopeKey={selectedScope?.scopeKey ?? null}
      busy={busy}
      onUpsertFilter={onUpsertFilter}
      onDeleteFilter={onDeleteFilter}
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
        {hookFiltersSection}
        <WorldPlaybookCards />
      </div>
    );
  }

  return (
    <div className="space-y-2.5">
      {strips}

      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line/80 bg-surface-subtle/40 px-2.5 py-1.5">
        {treeCollapsed ? (
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            <span className="shrink-0 text-[11px] font-medium text-fg-subtle">当前查看：</span>
            {overview.scopes.length > 0 ? (
              <select
                aria-label="当前查看的群聊或私聊"
                value={selectedScope?.scopeKey ?? ""}
                onChange={(e) => setSelectedScopeKey(e.target.value)}
                className="h-7 min-w-[10rem] flex-1 rounded-control border border-line bg-surface px-2 text-xs text-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
              >
                {overview.scopes.map((s) => {
                  const ghBadge =
                    s.platform === "github" ? getGitHubResourceBadgeMeta(s.scopeKey) : null;
                  return (
                    <option key={s.scopeKey} value={s.scopeKey}>
                      [{getPlatformBadgeMeta(s.platform, s.platformLabel).label}]{" "}
                      {ghBadge ? `[${ghBadge.label}] ` : ""}
                      {formatScopeHeaderTitle(s)}
                      {s.discovered ? "（刚发现 · 待绑定）" : ""}
                    </option>
                  );
                })}
              </select>
            ) : (
              <select
                aria-label="当前查看的机器人"
                value={activeBotKey ?? ""}
                onChange={(e) => setSelectedBotKey(e.target.value)}
                className="h-7 min-w-[10rem] flex-1 rounded-control border border-line bg-surface px-2 text-xs text-fg"
              >
                {overview.bots.map((b) => (
                  <option key={`${b.platform}:${b.botId}`} value={`${b.platform}:${b.botId}`}>
                    [{b.platformLabel}] {b.label}
                  </option>
                ))}
              </select>
            )}
          </div>
        ) : (
          <span className="text-xs font-medium text-fg-subtle">
            全部机器人与群（{overview.bots.length} 个机器人 · {overview.scopes.length} 个对话空间）
          </span>
        )}

        <div className="flex items-center gap-1.5">
          <Button variant="secondary" size="sm" onClick={() => setTreeCollapsed((v) => !v)}>
            {treeCollapsed ? "展开全部机器人与群" : "收起列表，专心看详情"}
          </Button>
          <Button variant="secondary" size="sm" onClick={onOpenWizard}>
            + 添加机器人
          </Button>
        </div>
      </div>

      {!treeCollapsed && (
        <BotTreeSection
          tree={tree}
          overview={overview}
          expandedBots={expandedBots}
          expandedChats={expandedChats}
          localDiagnostics={localDiagnostics}
          deliveriesByScope={deliveriesByScope}
          selectedScopeKey={selectedScope?.scopeKey ?? null}
          onToggleBot={(bKey, nextOpen) => {
            setSelectedBotKey(bKey);
            setExpandedBots((p) => ({ ...p, [bKey]: nextOpen }));
          }}
          onToggleChat={(chatKey, nextOpen) =>
            setExpandedChats((p) => ({ ...p, [chatKey]: nextOpen }))
          }
          onSelectScope={setSelectedScopeKey}
        />
      )}

      {!selectedScope && activeBot && (
        <WorldBotFallbackCard
          bot={activeBot}
          accounts={overview.accounts}
          diagnostic={activeDiagnostic}
          testing={testingBotKey === activeBotKey}
          busy={busy}
          onUpdateAccount={onUpdateAccount}
          onOpenSession={onOpenSession}
          onRefresh={onRefresh}
          onTestBot={handleTestBot}
        />
      )}

      {selectedScope && (
        <WorldScopeDetailCard
          selectedScope={selectedScope}
          overview={overview}
          activeBot={activeBot}
          activeDiagnostic={activeDiagnostic}
          testingActiveBot={testingBotKey === activeBotKey}
          currentSessionId={currentSessionId}
          availableSessions={availableSessions}
          selectedDeliveries={deliveriesByScope.get(selectedScope.scopeKey) ?? []}
          busy={busy}
          stoppingKey={stoppingKey}
          stopFeedback={stopFeedback}
          onDismissStopFeedback={() => setStopFeedback(null)}
          onStopTurn={handleStopTurn}
          onTestBot={handleTestBot}
          onBindSession={onBindSession}
          onPatchBinding={onPatchBinding}
          onCreateSessionAndBind={onCreateSessionAndBind}
          onUpdateAccount={onUpdateAccount}
          onSplitIndependent={onSplitIndependent}
          onRequestCrossGroupShare={onRequestCrossGroupShare}
          onOpenSession={onOpenSession}
          onRefresh={onRefresh}
        />
      )}

      {hookFiltersSection}

      <WorldPlaybookCards
        scope={selectedScope}
        platform={selectedScope?.platform ?? activeBot?.platform}
      />
    </div>
  );
}
