/**
 * Pure tree-derivation helpers and collapsible toolbar component for `WorldTreeView`.
 */
import { Button } from "@prismshadow/penguin-ui";
import type {
  WorldBotInfo,
  WorldDeliveryRecord,
  WorldOverviewResponse,
  WorldScopeNode,
} from "../../shared/vocabulary.js";
import { getGitHubResourceBadgeMeta, WORLD_PLATFORM_META } from "../api-meta";
import type { BotTreeChatGroup } from "./BotTreeSection";
import { getPlatformBadgeMeta } from "./WorldBotSettingsBar";
import { formatGitHubScopeDisplay, formatScopeHeaderTitle } from "./scope-detail/scope-helpers";

/** Groups delivery records by their canonical `scopeKey`. */
export function buildDeliveriesByScope(
  deliveries: readonly WorldDeliveryRecord[],
): Map<string, WorldDeliveryRecord[]> {
  const map = new Map<string, WorldDeliveryRecord[]>();
  for (const d of deliveries) {
    const list = map.get(d.scopeKey) ?? [];
    list.push(d);
    map.set(d.scopeKey, list);
  }
  return map;
}

/** Builds a `scopeKey -> display label` map combining active and newly discovered scopes. */
export function buildScopeLabelMap(overview: WorldOverviewResponse): Map<string, string> {
  const map = new Map<string, string>();
  for (const s of overview.scopes) {
    map.set(
      s.scopeKey,
      `[${s.platformLabel}] ${s.chatLabel}${s.topicLabel ? ` / ${s.topicLabel}` : ""}`,
    );
  }
  for (const d of overview.discoveredScopes ?? []) {
    if (map.has(d.scopeKey)) continue;
    const platLabel = WORLD_PLATFORM_META[d.platform]?.badgeLabel ?? d.platform;
    map.set(
      d.scopeKey,
      `[${platLabel}] ${d.chatLabel}${d.topicLabel ? ` / ${d.topicLabel}` : ""}`,
    );
  }
  return map;
}

/** Groups scopes under each bot and chat/repository container for the 3-level tree list. */
export function buildBotTree(
  overview: WorldOverviewResponse,
): Array<{ bot: WorldBotInfo; chats: BotTreeChatGroup[] }> {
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
}

/** Resolves the currently active bot from the selected scope, selected bot key, or first bot. */
export function resolveActiveBot(
  bots: readonly WorldBotInfo[],
  selectedScope: WorldScopeNode | null,
  selectedBotKey: string | null,
): WorldBotInfo | null {
  if (selectedScope) {
    return (
      bots.find((b) => b.platform === selectedScope.platform && b.botId === selectedScope.botId) ??
      null
    );
  }
  if (selectedBotKey) {
    return bots.find((b) => `${b.platform}:${b.botId}` === selectedBotKey) ?? bots[0] ?? null;
  }
  return bots[0] ?? null;
}

/** Props for `WorldTreeToolbar`. */
export interface WorldTreeToolbarProps {
  overview: WorldOverviewResponse;
  treeCollapsed: boolean;
  selectedScope: WorldScopeNode | null;
  activeBotKey: string | null;
  onSelectScopeKey: (scopeKey: string) => void;
  onSelectBotKey: (botKey: string) => void;
  onToggleCollapse: () => void;
  onOpenWizard: () => void;
}

/** Top toolbar for toggling tree list collapse, quick scope/bot switching, and opening the wizard. */
export function WorldTreeToolbar({
  overview,
  treeCollapsed,
  selectedScope,
  activeBotKey,
  onSelectScopeKey,
  onSelectBotKey,
  onToggleCollapse,
  onOpenWizard,
}: WorldTreeToolbarProps) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line/80 bg-surface-subtle/40 px-2.5 py-1.5">
      {treeCollapsed ? (
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          <span className="shrink-0 text-[11px] font-medium text-fg-subtle">当前查看：</span>
          {overview.scopes.length > 0 ? (
            <select
              aria-label="当前查看的群聊或私聊"
              value={selectedScope?.scopeKey ?? ""}
              onChange={(e) => onSelectScopeKey(e.target.value)}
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
              onChange={(e) => onSelectBotKey(e.target.value)}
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
        <Button variant="secondary" size="sm" onClick={onToggleCollapse}>
          {treeCollapsed ? "展开全部机器人与群" : "收起列表，专心看详情"}
        </Button>
        <Button variant="secondary" size="sm" onClick={onOpenWizard}>
          + 添加机器人
        </Button>
      </div>
    </div>
  );
}
