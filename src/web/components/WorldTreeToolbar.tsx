/**
 * Pure tree-derivation helpers and minimal left-pane search toolbar for `WorldTreeView`.
 */
import { Button, SearchInput } from "@prismshadow/penguin-ui";
import type {
  WorldBotInfo,
  WorldDeliveryRecord,
  WorldOverviewResponse,
  WorldPlatform,
  WorldScopeNode,
  WorldSessionGranularity,
} from "../../shared/vocabulary.js";
import { WORLD_PLATFORM_META } from "../api-meta";
import type { BotTreeChatGroup } from "./BotTreeSection";
import { formatGitHubScopeDisplay } from "./scope-detail/scope-helpers";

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

/** Filters the bot tree by a case-insensitive search term across bot, chat, topic, or scopeKey. */
export function filterBotTree(
  tree: ReadonlyArray<{ bot: WorldBotInfo; chats: BotTreeChatGroup[] }>,
  rawQuery: string,
): Array<{ bot: WorldBotInfo; chats: BotTreeChatGroup[] }> {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return [...tree];
  const matched: Array<{ bot: WorldBotInfo; chats: BotTreeChatGroup[] }> = [];
  for (const entry of tree) {
    const botMatches =
      entry.bot.label.toLowerCase().includes(q) ||
      entry.bot.platformLabel.toLowerCase().includes(q);
    if (botMatches) {
      matched.push(entry);
      continue;
    }
    const filteredChats: BotTreeChatGroup[] = [];
    for (const chat of entry.chats) {
      const scopes = chat.scopes.filter(
        (s) =>
          s.chatLabel.toLowerCase().includes(q) ||
          (s.topicLabel?.toLowerCase().includes(q) ?? false) ||
          s.scopeKey.toLowerCase().includes(q),
      );
      if (scopes.length > 0) {
        filteredChats.push({ ...chat, scopes });
      }
    }
    if (filteredChats.length > 0) {
      matched.push({ bot: entry.bot, chats: filteredChats });
    }
  }
  return matched;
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

export interface WorldTreeToolbarProps {
  query?: string;
  onQueryChange?: (next: string) => void;
  onOpenWizard: (preset?: {
    platform?: WorldPlatform;
    granularity?: WorldSessionGranularity;
  }) => void;
}

/** Minimal search & add-bot header bar for the left space tree column. */
export function WorldTreeToolbar({
  query = "",
  onQueryChange,
  onOpenWizard,
}: WorldTreeToolbarProps) {
  return (
    <div className="flex items-center gap-1.5 border-b border-line p-2">
      <SearchInput
        variant="panel"
        size="sm"
        icon
        value={query}
        onChange={(next) => onQueryChange?.(next)}
        placeholder="搜索群聊、私聊或仓库…"
        aria-label="搜索空间"
        className="min-w-0 flex-1"
      />
      <Button variant="secondary" size="sm" onClick={() => onOpenWizard()}>
        + 添加
      </Button>
    </div>
  );
}
