/**
 * Sidebar session-list contribution (`SessionListModule.rowActions`) for `@penguinharness/world`:
 * - Adds the "远程控制" / "Remote control" entry right after "重命名对话" in every session's
 *   context menu (1:1 replacement of the retired built-in messaging binding entry).
 * - Renders the quiet paper-plane relay mark (`kind: "relay"`) on every session row currently
 *   bound to an active external IM scope, backed by a lightweight shared overview cache.
 */
import { useCallback, useEffect, useState } from "react";
import {
  Button,
  Dot,
  EmptyState,
  GlyphIcon,
  ICONS,
  ListRow,
  Modal,
  RuledSection,
  SearchInput,
  Switch,
  TextAction,
  toastError,
  toastSuccess,
} from "@prismshadow/penguin-ui";
import {
  currentDockScope,
  navigate,
  openPanel,
  webLocale,
  type SessionRowActionContribution,
  type SessionRowSessionInfo,
} from "@prismshadow/penguin-web-plugin";
import type {
  WorldBindingRecord,
  WorldOverviewResponse,
  WorldScopeNode,
} from "../shared/vocabulary.js";
import {
  createWorldBinding,
  deleteWorldBinding,
  getWorldOverview,
  patchWorldBinding,
} from "./api";
import { friendlyWorldError } from "./api-meta";
import { WorldPlatformIcon } from "./components/WorldPlatformIcon";
import {
  focusWorldPanelScope,
  queueOpenWorldDockForSession,
  selectRecommendedUnboundScopes,
} from "./hooks/workspace-helpers";

const RELAY_EVENT = "world:bindings-changed";
const CACHE_TTL_MS = 15_000;

let cachedLabels = new Map<string, string>();
let lastFetchedAt = 0;
let inFlight: Promise<void> | null = null;
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const fn of listeners) fn();
}

/** Triggers an immediate refresh of sidebar paper-plane relay marks. */
export function notifyWorldBindingsChanged(): void {
  lastFetchedAt = 0;
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(RELAY_EVENT));
  }
  void refreshRelayCache(true);
}

function buildRelayLabelMap(overview: WorldOverviewResponse): Map<string, string> {
  const bySession = new Map<string, WorldBindingRecord[]>();
  for (const binding of overview.bindings ?? []) {
    if (!binding.enabled || binding.on === "off") continue;
    const list = bySession.get(binding.sessionId) ?? [];
    list.push(binding);
    bySession.set(binding.sessionId, list);
  }
  const labels = new Map<string, string>();
  const isEn = webLocale() === "en";
  for (const [sessionId, list] of bySession) {
    const first = list[0];
    if (!first) continue;
    const platformLabel = first.platform.toUpperCase();
    const scopeName = first.chatLabel || first.scopeKey;
    const suffix = list.length > 1 ? (isEn ? ` +${list.length - 1}` : ` 等 ${list.length} 处`) : "";
    labels.set(
      sessionId,
      isEn
        ? `Remote control: ${platformLabel} · ${scopeName}${suffix}`
        : `远程控制：${scopeName}${suffix}`,
    );
  }
  return labels;
}

async function refreshRelayCache(force = false): Promise<void> {
  if (!force && Date.now() - lastFetchedAt < CACHE_TTL_MS) return;
  if (inFlight) return inFlight;
  inFlight = getWorldOverview()
    .then((overview) => {
      cachedLabels = buildRelayLabelMap(overview);
      lastFetchedAt = Date.now();
      notifyListeners();
    })
    .catch(() => {
      // Non-fatal when server plugin is restarting or unauthenticated.
    })
    .finally(() => {
      inFlight = null;
    });
  return inFlight;
}

/** React hook consumed by `SessionListModule` to draw paper-plane marks on bound sessions. */
export function useWorldSessionRelayMark(): (session: SessionRowSessionInfo) => string | null {
  const [, setTick] = useState(0);

  useEffect(() => {
    const bump = () => setTick((n) => n + 1);
    listeners.add(bump);
    const onExternal = () => void refreshRelayCache(true);
    if (typeof window !== "undefined") {
      window.addEventListener(RELAY_EVENT, onExternal);
    }
    void refreshRelayCache(false);
    return () => {
      listeners.delete(bump);
      if (typeof window !== "undefined") {
        window.removeEventListener(RELAY_EVENT, onExternal);
      }
    };
  }, []);

  return useCallback(
    (session: SessionRowSessionInfo) => cachedLabels.get(session.sessionId) ?? null,
    [],
  );
}

function bindingModeLabel(binding: WorldBindingRecord): string {
  if (!binding.enabled || binding.on === "off") return "已暂停";
  return binding.on === "all" ? "自动回复" : "仅 @ 回复";
}

/** Focused modal opened from a sidebar session row's "远程控制" context-menu item. */
export function WorldSessionBindingDialog({
  session,
  onClose,
}: {
  session: SessionRowSessionInfo;
  onClose: () => void;
}) {
  const [overview, setOverview] = useState<WorldOverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [showAllUnbound, setShowAllUnbound] = useState(false);
  const [unboundQuery, setUnboundQuery] = useState("");

  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const data = await getWorldOverview();
      setOverview(data);
      cachedLabels = buildRelayLabelMap(data);
      lastFetchedAt = Date.now();
      notifyListeners();
    } catch (err) {
      if (!silent) toastError(friendlyWorldError(err, "加载远程控制状态失败"));
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(false);
    if (typeof window === "undefined") return;
    const timer = window.setInterval(() => void load(true), 3_000);
    return () => window.clearInterval(timer);
  }, [load]);

  const bound = (overview?.bindings ?? []).filter((b) => b.sessionId === session.sessionId);
  const allRecommended = selectRecommendedUnboundScopes(overview);
  const availableScopes = showAllUnbound
    ? selectRecommendedUnboundScopes(overview, unboundQuery)
    : allRecommended.slice(0, 3);

  const handleToggle = async (binding: WorldBindingRecord, enabled: boolean) => {
    setBusyKey(binding.name);
    try {
      await patchWorldBinding(binding.name, { enabled, on: enabled ? (binding.on === "off" ? "mention" : binding.on) : "off" });
      toastSuccess(enabled ? "已恢复自动回复" : "已暂停此会话的远程控制");
      await load();
    } catch (err) {
      toastError(friendlyWorldError(err, "更新绑定状态失败"));
    } finally {
      setBusyKey(null);
    }
  };

  const handleUnbind = async (binding: WorldBindingRecord) => {
    setBusyKey(binding.name);
    try {
      await deleteWorldBinding(binding.name);
      toastSuccess(`已解除「${binding.chatLabel || binding.scopeKey}」的绑定`);
      await load();
    } catch (err) {
      toastError(friendlyWorldError(err, "解除绑定失败"));
    } finally {
      setBusyKey(null);
    }
  };

  const handleQuickBind = async (scope: WorldScopeNode) => {
    setBusyKey(scope.scopeKey);
    try {
      await createWorldBinding({
        scopeKey: scope.scopeKey,
        sessionId: session.sessionId,
        botId: scope.botId,
        platform: scope.platform,
        chatKind: scope.chatKind,
        chatLabel: scope.chatLabel,
        ...(scope.topicLabel ? { topicLabel: scope.topicLabel } : {}),
        on: scope.capabilities.observeAll ? "all" : "mention",
        observe: false,
        back: scope.capabilities.proactiveSend ? "send" : "reply",
        emit: "final",
        split: false,
        markdown: true,
        retainHistory: scope.capabilities.localHistoryEnabled,
      });
      toastSuccess(`已绑定「${scope.chatLabel}」到当前对话`);
      await load();
    } catch (err) {
      toastError(friendlyWorldError(err, "绑定失败"));
    } finally {
      setBusyKey(null);
    }
  };

  const handleOpenFullPanel = (targetScopeKey?: string) => {
    const focusKey = targetScopeKey ?? bound[0]?.scopeKey ?? null;
    try {
      const activeScope = currentDockScope();
      if (activeScope === session.sessionId) {
        focusWorldPanelScope(focusKey);
        openPanel("world");
      } else {
        // Defer `openPanel("world")` until `DockScope` switches to `session.sessionId`,
        // preventing opening on the outgoing session or collapsing the incoming dock.
        queueOpenWorldDockForSession(session.sessionId, focusKey);
        navigate(`/chat/${encodeURIComponent(session.sessionId)}`);
      }
    } catch {
      // Non-fatal in isolated test environments.
    }
    onClose();
  };

  const isEn = webLocale() === "en";
  const dialogTitle = isEn ? "Remote control" : "远程控制";

  return (
    <Modal
      open
      onClose={onClose}
      title={dialogTitle}
      widthClass="sm:max-w-lg"
      footer={
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Button variant="primary" size="sm" onClick={() => handleOpenFullPanel()}>
            <GlyphIcon d={ICONS.paperPlane} size={13} />
            <span>{isEn ? "Open Remote control panel" : "打开完整远程控制面板"}</span>
          </Button>
          <Button variant="secondary" size="sm" onClick={onClose}>
            {isEn ? "Close" : "关闭"}
          </Button>
        </div>
      }
    >
      <div className="space-y-4">
        <RuledSection
          title={isEn ? "Bound channels" : "当前对话已绑定"}
          count={bound.length}
          level={3}
        >
          {loading ? (
            <div className="py-4 text-xs text-fg-muted">{isEn ? "Loading…" : "加载中…"}</div>
          ) : bound.length === 0 ? (
            <EmptyState
              title={isEn ? "Not connected yet" : "尚未绑定外部群聊或私聊"}
              description={
                isEn
                  ? "Pick a discovered chat below or open the full panel to connect a platform via AI."
                  : "可从下方一键绑定已发现的群聊，或打开完整面板让 AI 带你接入新平台。"
              }
            />
          ) : (
            <div>
              {bound.map((b) => {
                const active = b.enabled && b.on !== "off";
                return (
                  <ListRow
                    key={b.name}
                    leading={<WorldPlatformIcon platform={b.platform} size={16} />}
                    title={b.chatLabel || b.scopeKey}
                    description={b.topicLabel || undefined}
                    onClick={() => handleOpenFullPanel(b.scopeKey)}
                    meta={
                      <span className="inline-flex items-center gap-1.5">
                        <Dot tone={active ? "success" : "neutral"} size="xs" />
                        <span>{bindingModeLabel(b)}</span>
                      </span>
                    }
                    trailing={
                      <div className="flex items-center gap-2">
                        <Switch
                          aria-label={`切换 ${b.chatLabel || b.scopeKey}`}
                          checked={active}
                          disabled={busyKey === b.name}
                          onChange={(next) => void handleToggle(b, next)}
                        />
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={busyKey === b.name}
                          onClick={() => void handleUnbind(b)}
                        >
                          解绑
                        </Button>
                      </div>
                    }
                  />
                );
              })}
            </div>
          )}
        </RuledSection>

        {!loading && allRecommended.length > 0 && (
          <RuledSection
            title={isEn ? "Bind a discovered chat" : "快速绑定已发现的群聊"}
            count={allRecommended.length}
            level={3}
            actions={
              allRecommended.length > 3 ? (
                <TextAction
                  onClick={() => {
                    setShowAllUnbound((prev) => !prev);
                    if (showAllUnbound) setUnboundQuery("");
                  }}
                >
                  {showAllUnbound ? "收起" : `展开全部 (${allRecommended.length})`}
                </TextAction>
              ) : undefined
            }
          >
            {showAllUnbound && (
              <div className="mb-2">
                <SearchInput
                  variant="panel"
                  size="sm"
                  icon
                  value={unboundQuery}
                  onChange={setUnboundQuery}
                  placeholder="搜索未绑定群聊或平台…"
                  aria-label="搜索未绑定群聊"
                />
              </div>
            )}
            <div className="max-h-52 overflow-y-auto">
              {availableScopes.length === 0 ? (
                <div className="py-3 text-center text-xs text-fg-muted">没有匹配的未绑定群聊</div>
              ) : (
                availableScopes.map((scope) => (
                  <ListRow
                    key={scope.scopeKey}
                    leading={<WorldPlatformIcon platform={scope.platform} size={15} />}
                    title={scope.topicLabel ? `${scope.chatLabel} / ${scope.topicLabel}` : scope.chatLabel}
                    meta={scope.platformLabel}
                    trailing={
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={busyKey === scope.scopeKey}
                        onClick={() => void handleQuickBind(scope)}
                      >
                        绑定
                      </Button>
                    }
                  />
                ))
              )}
            </div>
          </RuledSection>
        )}
      </div>
    </Modal>
  );
}

/** `SessionListModule.rowActions` contribution replacing the legacy messaging row action & relay mark. */
export const worldRowAction: SessionRowActionContribution = {
  sessionEntry: {
    id: "world-remote-control",
    label: () => (webLocale() === "en" ? "Remote control" : "远程控制"),
    icon: "paperPlane",
    Dialog: WorldSessionBindingDialog,
  },
  sessionMark: {
    kind: "relay",
    useLabel: useWorldSessionRelayMark,
  },
};
