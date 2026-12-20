/**
 * Collapsible 3-Level Bot -> Group -> Topic Tree List rendered inside `WorldTreeView`.
 * Displays transport health, session granularity, diagnostic status, and nested topic scopes.
 */
import { Badge } from "@prismshadow/penguin-ui";
import type {
  WorldBotInfo,
  WorldDeliveryRecord,
  WorldDiagnosticResult,
  WorldOverviewResponse,
  WorldPlatform,
  WorldScopeNode,
} from "../../shared/vocabulary.js";
import { getTransportBadgeMeta } from "../api-meta";
import { BOT_TONE, getPlatformBadgeMeta, resolveBotGranularity } from "./WorldBotSettingsBar";
import { ScopeTreeRow } from "./ScopeTreeRow";
import {
  formatGitHubScopeDisplay,
  isScopePassThrough,
  resolveScopeIsolation,
} from "./scope-detail/scope-helpers";

/** Grouped scopes belonging to a single chat, channel, or GitHub repository under a bot. */
export interface BotTreeChatGroup {
  chatKey: string;
  chatLabel: string;
  chatKind: "private" | "group";
  platform: WorldPlatform;
  scopes: WorldScopeNode[];
}

/** Props for `BotTreeSection`. */
export interface BotTreeSectionProps {
  tree: ReadonlyArray<{ bot: WorldBotInfo; chats: BotTreeChatGroup[] }>;
  overview: WorldOverviewResponse;
  expandedBots: Readonly<Record<string, boolean>>;
  expandedChats: Readonly<Record<string, boolean>>;
  localDiagnostics: Readonly<Record<string, WorldDiagnosticResult>>;
  deliveriesByScope: ReadonlyMap<string, WorldDeliveryRecord[]>;
  selectedScopeKey: string | null;
  onToggleBot: (botKey: string, nextOpen: boolean) => void;
  onToggleChat: (chatKey: string, nextOpen: boolean) => void;
  onSelectScope: (scopeKey: string) => void;
}

/** Renders either a flat single-scope row or a collapsible chat/repository group with nested topics. */
function BotChatGroupNode({
  chat,
  overview,
  chatOpen,
  deliveriesByScope,
  selectedScopeKey,
  onToggleChat,
  onSelectScope,
}: {
  chat: BotTreeChatGroup;
  overview: WorldOverviewResponse;
  chatOpen: boolean;
  deliveriesByScope: ReadonlyMap<string, WorldDeliveryRecord[]>;
  selectedScopeKey: string | null;
  onToggleChat: (chatKey: string, nextOpen: boolean) => void;
  onSelectScope: (scopeKey: string) => void;
}) {
  const hasTopics = chat.scopes.some((s) =>
    s.platform === "github" ? Boolean(formatGitHubScopeDisplay(s).itemLabel) : Boolean(s.topicLabel),
  );

  if (!hasTopics && chat.scopes.length === 1) {
    const scope = chat.scopes[0]!;
    return (
      <ScopeTreeRow
        scope={scope}
        isolation={resolveScopeIsolation(scope, overview.bindings, overview.scopes)}
        isPassThrough={isScopePassThrough(scope, overview.bindings)}
        latestDelivery={deliveriesByScope.get(scope.scopeKey)?.[0]}
        selected={selectedScopeKey === scope.scopeKey}
        onSelect={() => onSelectScope(scope.scopeKey)}
      />
    );
  }

  return (
    <div className="rounded-lg border border-line/70 bg-surface/60">
      <button
        type="button"
        onClick={() => onToggleChat(chat.chatKey, !chatOpen)}
        className="flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left text-xs hover:bg-surface-subtle/60"
      >
        <span className="flex min-w-0 items-center gap-1.5 font-medium text-fg">
          <span className="text-fg-muted">{chatOpen ? "▾" : "▸"}</span>
          {chat.platform !== "github" && (
            <span>{chat.chatKind === "private" ? "私聊" : "群/频道"}</span>
          )}
          <span className="truncate">{chat.chatLabel}</span>
        </span>
        <Badge tone="neutral" size="sm">
          {chat.scopes.length} {chat.platform === "github" ? "个讨论" : "个话题"}
        </Badge>
      </button>

      {chatOpen && (
        <div className="space-y-1 border-t border-line/60 px-2 py-1.5">
          {chat.scopes.map((scope) => (
            <ScopeTreeRow
              key={scope.scopeKey}
              scope={scope}
              isolation={resolveScopeIsolation(scope, overview.bindings, overview.scopes)}
              isPassThrough={isScopePassThrough(scope, overview.bindings)}
              latestDelivery={deliveriesByScope.get(scope.scopeKey)?.[0]}
              nestedTopic
              selected={selectedScopeKey === scope.scopeKey}
              onSelect={() => onSelectScope(scope.scopeKey)}
            />
          ))}
        </div>
      )}
    </div>
  );
}

/** Renders a single collapsible bot card with transport/diagnostic badges and its nested chat groups. */
function BotTreeNode({
  bot,
  chats,
  overview,
  botOpen,
  botDiag,
  expandedChats,
  deliveriesByScope,
  selectedScopeKey,
  onToggleBot,
  onToggleChat,
  onSelectScope,
}: {
  bot: WorldBotInfo;
  chats: BotTreeChatGroup[];
  overview: WorldOverviewResponse;
  botOpen: boolean;
  botDiag?: WorldDiagnosticResult;
  expandedChats: Readonly<Record<string, boolean>>;
  deliveriesByScope: ReadonlyMap<string, WorldDeliveryRecord[]>;
  selectedScopeKey: string | null;
  onToggleBot: () => void;
  onToggleChat: (chatKey: string, nextOpen: boolean) => void;
  onSelectScope: (scopeKey: string) => void;
}) {
  const transportBadge = getTransportBadgeMeta(bot);
  const platformBadge = getPlatformBadgeMeta(bot.platform, bot.platformLabel);
  const botGranularity = resolveBotGranularity(bot, overview.accounts);
  const diagTone =
    botDiag?.status === "healthy"
      ? "success"
      : botDiag?.status === "warning"
        ? "attention"
        : "danger";

  return (
    <div className="rounded-xl border border-line bg-surface-subtle/40">
      <button
        type="button"
        onClick={onToggleBot}
        className="flex w-full flex-wrap items-center justify-between gap-1.5 px-3 py-2 text-left hover:bg-surface-subtle/80"
      >
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="shrink-0 text-xs text-fg-muted">{botOpen ? "▾" : "▸"}</span>
          <Badge tone={platformBadge.tone} size="sm">
            {platformBadge.label}
          </Badge>
          <span className="truncate text-xs font-medium text-fg">{bot.label}</span>
          {bot.transportState === "connected" && bot.identityLabel && (
            <span className="truncate text-[11px] text-fg-muted">{bot.identityLabel}</span>
          )}
          {bot.autoSession && (
            <Badge tone="neutral" size="sm">
              新群自动开对话
            </Badge>
          )}
          <Badge tone={botGranularity === "per_account" ? "info" : "neutral"} size="sm">
            {botGranularity === "per_account" ? "🧭 整号单会话 · 原路回发" : "🔒 按群独立会话"}
          </Badge>
          {botDiag && (
            <Badge tone={diagTone} size="sm">
              {botDiag.statusLabel}
            </Badge>
          )}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1">
          <Badge tone={transportBadge.tone} size="sm">
            {transportBadge.label}
          </Badge>
          <Badge tone={BOT_TONE[bot.state]} size="sm">
            {bot.statusLabel}
          </Badge>
        </div>
      </button>

      {botOpen && (
        <div className="space-y-1.5 border-t border-line/70 px-2.5 py-2">
          <div className="px-1 text-[11px] leading-relaxed text-fg-muted">{bot.hint}</div>
          {bot.transportState === "error" && bot.lastTransportError && (
            <div className="break-words rounded-lg border border-red-500/30 bg-red-500/8 px-2 py-1 text-[11px] leading-relaxed text-red-700 dark:text-red-300">
              连接异常：{bot.lastTransportError}
            </div>
          )}

          {chats.length === 0 ? (
            <div className="rounded-lg border border-dashed border-line px-2.5 py-2 text-xs text-fg-muted">
              还没有收到群聊或私聊消息。把机器人拉进群发一句话，那个群就会自动出现在这里！
            </div>
          ) : (
            chats.map((chat) => (
              <BotChatGroupNode
                key={chat.chatKey}
                chat={chat}
                overview={overview}
                chatOpen={expandedChats[chat.chatKey] ?? true}
                deliveriesByScope={deliveriesByScope}
                selectedScopeKey={selectedScopeKey}
                onToggleChat={onToggleChat}
                onSelectScope={onSelectScope}
              />
            ))
          )}
        </div>
      )}
    </div>
  );
}

/** Renders the full 3-level Bot -> Chat -> Scope collapsible tree list. */
export function BotTreeSection({
  tree,
  overview,
  expandedBots,
  expandedChats,
  localDiagnostics,
  deliveriesByScope,
  selectedScopeKey,
  onToggleBot,
  onToggleChat,
  onSelectScope,
}: BotTreeSectionProps) {
  return (
    <div className="space-y-2">
      {tree.map(({ bot, chats }) => {
        const bKey = `${bot.platform}:${bot.botId}`;
        const botOpen = expandedBots[bKey] ?? true;
        const botDiag =
          localDiagnostics[bKey] ?? overview.diagnosticsByBot?.[bKey] ?? bot.lastDiagnostic;
        return (
          <BotTreeNode
            key={bKey}
            bot={bot}
            chats={chats}
            overview={overview}
            botOpen={botOpen}
            botDiag={botDiag}
            expandedChats={expandedChats}
            deliveriesByScope={deliveriesByScope}
            selectedScopeKey={selectedScopeKey}
            onToggleBot={() => onToggleBot(bKey, !botOpen)}
            onToggleChat={onToggleChat}
            onSelectScope={onSelectScope}
          />
        );
      })}
    </div>
  );
}
