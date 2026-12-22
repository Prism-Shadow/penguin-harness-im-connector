/**
 * Default Simple View (`WorldSimpleView`) for the World console:
 * Responsive master/detail SplitPane pairing a quiet bot & chat list with
 * plain-language actions, an editable AI chat composer, and clickable intents.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import {
  Button, Chevron, Count, Dot, EmptyState, EntityHeader, GlyphIcon, ICONS, ListRow,
  RuledSection, SearchInput, SplitPane, TextAction, toastError, toastSuccess,
} from "@prismshadow/penguin-ui";
import type {
  WorldBindingRecord, WorldBotInfo, WorldOverviewResponse, WorldScopeNode,
} from "../../shared/vocabulary.js";
import { testWorldAccountConnection, type CreateWorldBindingPayload, type PatchWorldBindingPayload } from "../api";
import { friendlyWorldError } from "../api-meta";
import { getPlatformBadgeMeta } from "./WorldBotSettingsBar";
import { WorldChatComposer } from "./WorldChatComposer";
import { WorldIntentIcon, WorldPlatformIcon, WorldReplyModeIcon, WorldScopeKindIcon } from "./WorldPlatformIcon";
import {
  buildBotIntents, buildFilteredSimpleBotGroups, buildOnboardDraft, buildScopeIntents,
  buildTogglePausePatch, findSimplePrimaryBinding, formatPlainBotStatus, formatPlainScopeStatus,
  formatSimpleScopeRowTitle, resolveActiveSimpleBot, resolveBotPrimarySessionId,
  resolveInitialSimpleScopeKey, resolveSelectedSimpleScope,
  type SimpleBotGroupData, type SimpleChatIntent, type SimpleIntentInspiration,
} from "./WorldSimpleIntents";
import { ProactiveSendDrawer } from "./scope-detail/ProactiveSendDrawer";
import { formatScopeHeaderTitle } from "./scope-detail/scope-helpers";
import { CurrentSessionScopesSection } from "./CurrentSessionScopesSection";
import { SimpleScopeCommandsRow } from "./extensions/SimpleScopeCommandsRow";
import { MultiSessionBindingRow } from "./MultiSessionBindingRow";
import { WorldUnboundSessionPane } from "./WorldUnboundSessionPane";
import { countBotBoundSessions } from "../hooks/workspace-helpers";

const NARROW_BREAKPOINT_PX = 680;
const DEFAULT_PANE_WIDTH_PX = 250;

export interface WorldSimpleViewProps {
  overview: WorldOverviewResponse;
  currentSessionId?: string;
  availableSessions?: ReadonlyArray<{ sessionId: string; title?: string | null }>;
  initialSelectedScopeKey?: string | null;
  busy: boolean;
  chatSending: boolean;
  externalDraft?: { text: string; seq: number } | null;
  lastSentNote?: string | null;
  lastSentSessionId?: string | null;
  onSendChat: (text: string) => Promise<boolean>;
  onBindSession?: (payload: CreateWorldBindingPayload) => Promise<void>;
  onPatchBinding?: (name: string, patch: PatchWorldBindingPayload) => Promise<void>;
  onSelectScopeKey?: (scopeKey: string | null) => void;
  onOpenSession?: (sessionId: string) => void;
  onOpenAdvanced: (targetSubView?: "tree" | "scripts" | "explain" | "bindings", scopeKey?: string | null) => void;
  onRefresh: () => Promise<void>;
}

function useContainerNarrow(ref: React.RefObject<HTMLDivElement | null>): boolean {
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const update = (w: number) => { if (w > 0) setNarrow(w < NARROW_BREAKPOINT_PX); };
    update(el.getBoundingClientRect().width);
    const ro = new ResizeObserver((entries) => { if (entries[0]) update(entries[0].contentRect.width); });
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return narrow;
}

function useSimpleViewState(props: WorldSimpleViewProps) {
  const { overview, externalDraft, onSendChat, onPatchBinding, onSelectScopeKey, onRefresh } = props;
  const [paneWidth, setPaneWidth] = useState(DEFAULT_PANE_WIDTH_PX);
  const [searchQuery, setSearchQuery] = useState("");
  const [mobileShowDetail, setMobileShowDetail] = useState(false);
  const [expandedBots, setExpandedBots] = useState<Record<string, boolean>>({});
  const [expandedUnbound, setExpandedUnbound] = useState<Record<string, boolean>>({});
  const [inspectBotMode, setInspectBotMode] = useState(() => overview.scopes.length === 0);
  const [showUnboundSession, setShowUnboundSession] = useState<boolean>(() => Boolean(props.currentSessionId && !props.initialSelectedScopeKey));
  const [selectedScopeKey, setSelectedScopeKey] = useState<string | null>(() => props.initialSelectedScopeKey ?? (props.currentSessionId ? null : resolveInitialSimpleScopeKey(overview)));
  useEffect(() => {
    if (props.initialSelectedScopeKey) {
      setSelectedScopeKey(props.initialSelectedScopeKey); setInspectBotMode(false); setShowUnboundSession(false);
    } else if (props.currentSessionId) {
      setSelectedScopeKey(null); setInspectBotMode(false); setShowUnboundSession(true);
    }
  }, [props.initialSelectedScopeKey, props.currentSessionId]);
  const [selectedBotKey, setSelectedBotKey] = useState<string | null>(() => (overview.bots[0] ? `${overview.bots[0].platform}:${overview.bots[0].botId}` : null));
  const [draft, setDraft] = useState("");
  const [activeInspirations, setActiveInspirations] = useState<readonly SimpleIntentInspiration[]>([]);
  const [focusToken, setFocusToken] = useState(0);
  const [togglingBinding, setTogglingBinding] = useState(false);
  const [testingBotKey, setTestingBotKey] = useState<string | null>(null);
  const [sendDrawerOpen, setSendDrawerOpen] = useState(false);
  useEffect(() => {
    if (!externalDraft || !externalDraft.seq) return;
    setDraft(externalDraft.text); setActiveInspirations([]); setFocusToken((n) => n + 1); setMobileShowDetail(true);
  }, [externalDraft?.seq, externalDraft?.text]);

  const selectedScope = useMemo(
    () => (showUnboundSession ? null : resolveSelectedSimpleScope(overview, inspectBotMode, selectedScopeKey)),
    [inspectBotMode, overview, selectedScopeKey, showUnboundSession],
  );
  const activeBot = useMemo(
    () => (showUnboundSession ? null : resolveActiveSimpleBot(overview.bots, selectedScope, selectedBotKey)),
    [overview.bots, selectedBotKey, selectedScope, showUnboundSession],
  );
  const activeBotKey = activeBot ? `${activeBot.platform}:${activeBot.botId}` : null;
  useEffect(() => {
    if (!showUnboundSession) onSelectScopeKey?.(selectedScope?.scopeKey ?? null);
  }, [onSelectScopeKey, selectedScope?.scopeKey, showUnboundSession]);

  const primaryBinding = selectedScope ? findSimplePrimaryBinding(overview.bindings, selectedScope.scopeKey, props.currentSessionId) : undefined;
  const filteredGroups = useMemo(() => buildFilteredSimpleBotGroups(overview, searchQuery), [overview, searchQuery]);
  const intents: SimpleChatIntent[] = useMemo(
    () => (selectedScope ? buildScopeIntents(selectedScope) : activeBot ? buildBotIntents(activeBot) : []),
    [activeBot, selectedScope],
  );

  const sendDraft = async () => {
    if (await onSendChat(draft)) { setDraft(""); setActiveInspirations([]); }
  };
  const fillIntent = (prompt: string, nextInspirations: readonly SimpleIntentInspiration[] = []) => {
    setDraft(prompt); setActiveInspirations(nextInspirations); setFocusToken((n) => n + 1);
  };
  const pickInspiration = (prompt: string) => { setDraft(prompt); setFocusToken((n) => n + 1); };
  const togglePause = async () => {
    if (!primaryBinding || !onPatchBinding) return;
    setTogglingBinding(true);
    try {
      const patch = buildTogglePausePatch(primaryBinding);
      await onPatchBinding(primaryBinding.name, patch);
      toastSuccess(patch.enabled ? "已恢复自动回复" : "已暂停自动回复");
    } catch (err) {
      toastError(friendlyWorldError(err, "更新回复状态失败，请稍后重试。"));
    } finally { setTogglingBinding(false); }
  };
  const testBot = async (bot: WorldBotInfo) => {
    const key = `${bot.platform}:${bot.botId}`;
    setTestingBotKey(key);
    try {
      const res = await testWorldAccountConnection({
        platform: bot.platform, botId: bot.botId, botLabel: bot.label,
        ...(bot.agentId ? { agentId: bot.agentId } : {}),
        ...(bot.hasCredentials ? { liveProbe: true } : {}),
      });
      if (res.ok) toastSuccess("连接正常");
      else toastError(res.fixHint || res.summary || "连接检测未通过");
      await onRefresh();
    } catch (err) {
      toastError(friendlyWorldError(err, "连接检测暂时不可用，请稍后重试。"));
    } finally { setTestingBotKey(null); }
  };

  return {
    paneWidth, setPaneWidth, searchQuery, setSearchQuery, mobileShowDetail, setMobileShowDetail,
    expandedBots, setExpandedBots, expandedUnbound, setExpandedUnbound,
    selectedScope, activeBot, activeBotKey, primaryBinding, filteredGroups, intents, showUnboundSession,
    draft, setDraft, activeInspirations, focusToken, togglingBinding, testingBotKey, sendDrawerOpen, setSendDrawerOpen,
    sendDraft, fillIntent, pickInspiration, togglePause, testBot,
    selectBot: (key: string) => {
      setShowUnboundSession(false); setSelectedBotKey(key); setInspectBotMode(true); setActiveInspirations([]); setMobileShowDetail(true);
    },
    selectScope: (key: string) => {
      setShowUnboundSession(false); setInspectBotMode(false); setSelectedScopeKey(key); setActiveInspirations([]); setMobileShowDetail(true);
    },
    selectUnbound: () => {
      setShowUnboundSession(true); setInspectBotMode(false); setSelectedScopeKey(null); setActiveInspirations([]); setMobileShowDetail(true);
    },
  };
}

type SimpleViewState = ReturnType<typeof useSimpleViewState>;

function SimpleScopeRow({ scope, primaryBinding, selected, onSelect }: {
  scope: WorldScopeNode; primaryBinding?: WorldBindingRecord; selected: boolean; onSelect: () => void;
}) {
  const title = formatSimpleScopeRowTitle(scope);
  const fullTitle = formatScopeHeaderTitle(scope);
  const status = formatPlainScopeStatus(scope, primaryBinding);
  return (
    <button
      type="button" onClick={onSelect} aria-current={selected ? "true" : undefined} title={`${fullTitle} · ${status.label}`}
      className={`flex w-full items-center gap-2 py-1.5 pl-6 pr-2.5 text-left transition-colors duration-150 ${
        selected ? "bg-surface-muted font-medium text-fg" : "text-fg hover:bg-surface-muted/60"
      }`}
    >
      <WorldScopeKindIcon scope={scope} size={13} className={selected ? "text-fg" : "text-fg-muted"} />
      <span className="min-w-0 flex-1 truncate text-sm">{title}</span>
      <WorldReplyModeIcon kind={status.modeKind} label={status.label} />
    </button>
  );
}

function SimpleBotGroup({ group, bindings, st, hasSearch }: {
  group: SimpleBotGroupData; bindings: readonly WorldBindingRecord[]; st: SimpleViewState; hasSearch: boolean;
}) {
  const { bot, botKey, enabledScopes, unboundScopes } = group;
  const botOpen = st.expandedBots[botKey] ?? true;
  const unboundOpen = hasSearch || Boolean(st.expandedUnbound[botKey]);
  const botSelected = st.selectedScope === null && st.activeBotKey === botKey;
  const botStatus = formatPlainBotStatus(bot);
  const totalCount = enabledScopes.length + unboundScopes.length;

  return (
    <div className="border-b border-line last:border-b-0">
      <div className={`flex items-center gap-1 px-2 py-2 transition-colors ${botSelected ? "bg-surface-muted" : "hover:bg-surface-muted/60"}`}>
        <button
          type="button" aria-label={botOpen ? `折叠 ${bot.label}` : `展开 ${bot.label}`} aria-expanded={botOpen}
          onClick={() => st.setExpandedBots((p) => ({ ...p, [botKey]: !botOpen }))}
          className="flex h-5 w-5 shrink-0 items-center justify-center rounded-sm text-fg-muted hover:text-fg"
        >
          <Chevron open={botOpen} size={12} />
        </button>
        <button
          type="button"
          onClick={() => st.selectBot(botKey)}
          title={`${bot.label} · ${botStatus.label}`}
          className="flex min-w-0 flex-1 items-center justify-between gap-2 text-left"
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <Dot tone={botStatus.tone} size="xs" pulse={botStatus.pulse} />
            <WorldPlatformIcon platform={bot.platform} size={15} />
            <span className="truncate text-xs font-semibold text-fg">{bot.label}</span>
          </span>
          <Count n={totalCount} />
        </button>
      </div>
      {botOpen && (
        <div className="border-t border-line-muted py-0.5">
          {enabledScopes.map((s) => (
            <SimpleScopeRow key={s.scopeKey} scope={s} primaryBinding={findSimplePrimaryBinding(bindings, s.scopeKey)} selected={st.selectedScope?.scopeKey === s.scopeKey} onSelect={() => st.selectScope(s.scopeKey)} />
          ))}
          {unboundScopes.length > 0 && (
            <div className="mt-0.5">
              <button
                type="button" aria-expanded={unboundOpen}
                onClick={() => st.setExpandedUnbound((p) => ({ ...p, [botKey]: !p[botKey] }))}
                className="flex w-full items-center gap-1.5 py-1.5 pl-6 pr-2.5 text-left text-xs text-fg-muted hover:bg-surface-muted/60 hover:text-fg"
              >
                <Chevron open={unboundOpen} size={11} />
                <span>未启用的群聊 ({unboundScopes.length})</span>
              </button>
              {unboundOpen && unboundScopes.map((s) => (
                <SimpleScopeRow key={s.scopeKey} scope={s} primaryBinding={findSimplePrimaryBinding(bindings, s.scopeKey)} selected={st.selectedScope?.scopeKey === s.scopeKey} onSelect={() => st.selectScope(s.scopeKey)} />
              ))}
            </div>
          )}
          {totalCount === 0 && <div className="px-6 py-2 text-xs text-fg-muted">拉进群聊后会自动出现在这里</div>}
        </div>
      )}
    </div>
  );
}

function SimpleDetailActions({ props, st }: { props: WorldSimpleViewProps; st: SimpleViewState }) {
  if (st.selectedScope) {
    const primarySessionId = st.selectedScope.boundSessionIds[0];
    const isPaused = st.primaryBinding ? !st.primaryBinding.enabled || st.primaryBinding.on === "off" : false;
    return (
      <div className="flex flex-wrap items-center gap-2 border-b border-line-muted pb-4">
        {primarySessionId && props.onOpenSession && (
          <Button variant="secondary" size="sm" onClick={() => props.onOpenSession!(primarySessionId)}>
            <GlyphIcon d={ICONS.externalLink} size={13} /><span>打开对话</span>
          </Button>
        )}
        {st.primaryBinding && props.onPatchBinding && (
          <Button variant="secondary" size="sm" disabled={props.busy || st.togglingBinding} onClick={() => void st.togglePause()}>
            <GlyphIcon d={isPaused ? ICONS.play : ICONS.pause} size={13} /><span>{isPaused ? "恢复回复" : "暂停回复"}</span>
          </Button>
        )}
        <Button variant="secondary" size="sm" onClick={() => st.setSendDrawerOpen(true)}>
          <GlyphIcon d={ICONS.image} size={13} /><span>发消息 / 传图</span>
        </Button>
      </div>
    );
  }
  if (!st.activeBot) return null;
  const botSessionId = resolveBotPrimarySessionId(st.activeBot, props.overview.scopes);
  const testing = st.testingBotKey !== null && st.testingBotKey === st.activeBotKey;
  return (
    <div className="flex flex-wrap items-center gap-2 border-b border-line-muted pb-4">
      <Button variant="secondary" size="sm" disabled={testing} onClick={() => void st.testBot(st.activeBot!)}>
        <GlyphIcon d={ICONS.refresh} size={13} /><span>{testing ? "检测中…" : "检测连接"}</span>
      </Button>
      {botSessionId && props.onOpenSession && (
        <Button variant="secondary" size="sm" onClick={() => props.onOpenSession!(botSessionId)}>
          <GlyphIcon d={ICONS.externalLink} size={13} /><span>打开对话</span>
        </Button>
      )}
    </div>
  );
}

function SimpleRightPane({ props, st, isNarrow }: {
  props: WorldSimpleViewProps; st: SimpleViewState; isNarrow: boolean;
}) {
  const scopeStatus = st.selectedScope ? formatPlainScopeStatus(st.selectedScope, st.primaryBinding) : null;
  const botStatus = st.activeBot ? formatPlainBotStatus(st.activeBot) : null;
  const headerName = st.selectedScope ? formatScopeHeaderTitle(st.selectedScope) : (st.activeBot?.label ?? "");
  const headerPlatformKind = st.selectedScope?.platform ?? st.activeBot?.platform;
  const headerPlatform = st.selectedScope
    ? getPlatformBadgeMeta(st.selectedScope.platform, st.selectedScope.platformLabel).label
    : st.activeBot ? getPlatformBadgeMeta(st.activeBot.platform, st.activeBot.platformLabel).label : "";
  const botBoundCount = !st.selectedScope && st.activeBot ? countBotBoundSessions(st.activeBot, props.overview) : 0;
  const headerMeta = scopeStatus ? (
    <><Dot tone={scopeStatus.tone} /><span>{headerPlatform} · {scopeStatus.label}</span></>
  ) : botStatus ? (
    <><Dot tone={botStatus.tone} pulse={botStatus.pulse} /><span>{headerPlatform} · {botStatus.label}{botBoundCount > 0 ? ` · 全局配置（影响 ${botBoundCount} 个对话）` : ""}</span></>
  ) : undefined;

  return (
    <div className="h-full min-h-0 min-w-0 flex-1 overflow-y-auto px-4 py-3">
      <div className="flex min-h-full flex-col gap-4">
        {isNarrow && (
          <div className="border-b border-line pb-2 text-xs">
            <TextAction onClick={() => st.setMobileShowDetail(false)}>← 返回列表</TextAction>
          </div>
        )}
        {headerName && (
          <EntityHeader media={headerPlatformKind ? <WorldPlatformIcon platform={headerPlatformKind} size={24} showTitle={false} /> : undefined} name={headerName} level={2} meta={headerMeta} />
        )}
        <SimpleDetailActions props={props} st={st} />
        {st.selectedScope && (
          <>
            <MultiSessionBindingRow scope={st.selectedScope} bindings={props.overview.bindings} currentSessionId={props.currentSessionId} availableSessions={props.availableSessions} onOpenSession={props.onOpenSession} />
            <SimpleScopeCommandsRow scopeKey={st.selectedScope.scopeKey} commands={props.overview.commands} onViewExtensions={() => props.onOpenAdvanced("scripts", st.selectedScope!.scopeKey)} />
          </>
        )}
        <RuledSection title="跟 AI 说一声" level={2}>
          <WorldChatComposer
            draft={st.draft} onDraftChange={st.setDraft} focusToken={st.focusToken}
            inspirations={st.activeInspirations} onPickInspiration={st.pickInspiration}
            sending={props.chatSending} lastSentNote={props.lastSentNote}
            lastSentSessionId={props.lastSentSessionId} onOpenSession={props.onOpenSession}
            onSend={st.sendDraft}
          />
      {st.intents.length > 0 && (
        <div className="mt-3 divide-y divide-line-muted border-t border-line-muted">
          {st.intents.map((item) => (
            <ListRow
              key={item.id} leading={<WorldIntentIcon icon={item.icon} size={15} />}
              title={item.title} description={item.example} meta="填入"
              onClick={() => st.fillIntent(item.prompt, item.inspirations)}
            />
          ))}
        </div>
      )}
        </RuledSection>
        <div className="mt-auto border-t border-line pt-3 text-xs">
          <TextAction onClick={() => props.onOpenAdvanced("tree", st.selectedScope?.scopeKey ?? null)}>
            查看底层配置与链路排查 →
          </TextAction>
        </div>
      </div>
    </div>
  );
}

export function WorldSimpleView(props: WorldSimpleViewProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const isNarrow = useContainerNarrow(containerRef);
  const st = useSimpleViewState(props);

  if (props.overview.bots.length === 0) {
    return (
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 py-4">
        <EmptyState
          title="还没有接入任何机器人"
          description="直接告诉 AI 你想接入哪个平台，它会一步步带你完成配置。"
          action={<Button variant="primary" size="sm" onClick={() => st.fillIntent(buildOnboardDraft())}>让 AI 带我接入</Button>}
        />
        <RuledSection title="跟 AI 说一声" level={2}>
          <WorldChatComposer
            draft={st.draft} onDraftChange={st.setDraft} focusToken={st.focusToken}
            sending={props.chatSending} lastSentNote={props.lastSentNote}
            lastSentSessionId={props.lastSentSessionId} onOpenSession={props.onOpenSession}
            onSend={st.sendDraft}
          />
        </RuledSection>
      </div>
    );
  }

  const hasSearch = Boolean(st.searchQuery.trim());
  const leftPane = (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden">
      <div className="shrink-0 border-b border-line p-2">
        <SearchInput
          variant="panel" size="sm" icon value={st.searchQuery} onChange={st.setSearchQuery}
          placeholder="搜索机器人或群聊…" aria-label="搜索机器人或群聊"
        />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <CurrentSessionScopesSection
          overview={props.overview} currentSessionId={props.currentSessionId}
          selectedScopeKey={st.selectedScope?.scopeKey ?? null} showingUnbound={st.showUnboundSession}
          searchQuery={st.searchQuery} variant="simple" onSelectScope={st.selectScope} onSelectUnbound={st.selectUnbound}
        />
        {st.filteredGroups.length === 0 ? (
          <div className="p-4 text-center text-xs text-fg-muted">没有匹配的机器人或群聊</div>
        ) : (
          st.filteredGroups.map((group) => (
            <SimpleBotGroup key={group.botKey} group={group} bindings={props.overview.bindings} st={st} hasSearch={hasSearch} />
          ))
        )}
      </div>
    </div>
  );
  const rightPane = st.showUnboundSession && props.currentSessionId ? (
    <WorldUnboundSessionPane
      overview={props.overview} currentSessionId={props.currentSessionId} isNarrow={isNarrow}
      draft={st.draft} onDraftChange={st.setDraft} focusToken={st.focusToken}
      inspirations={st.activeInspirations} onPickInspiration={st.pickInspiration}
      onFillIntent={st.fillIntent} onSendDraft={st.sendDraft} chatSending={props.chatSending}
      lastSentNote={props.lastSentNote} lastSentSessionId={props.lastSentSessionId}
      onOpenSession={props.onOpenSession} onBindSession={props.onBindSession}
      onSelectBoundScope={st.selectScope} onBackToList={() => st.setMobileShowDetail(false)}
      onOpenAdvanced={() => props.onOpenAdvanced("tree", null)}
    />
  ) : <SimpleRightPane props={props} st={st} isNarrow={isNarrow} />;

  return (
    <div ref={containerRef} className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {isNarrow ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden border-t border-line">
          {st.mobileShowDetail ? rightPane : leftPane}
        </div>
      ) : (
        <div className="flex min-h-0 w-full flex-1 overflow-hidden border-t border-line">
          <SplitPane
            size={st.paneWidth} min={220} max={360} onResize={st.setPaneWidth}
            label="调整列表宽度" first={leftPane} second={rightPane} className="h-full w-full min-h-0"
          />
        </div>
      )}
      {st.selectedScope && (
        <ProactiveSendDrawer open={st.sendDrawerOpen} scope={st.selectedScope} onClose={() => st.setSendDrawerOpen(false)} onSent={props.onRefresh} />
      )}
    </div>
  );
}
