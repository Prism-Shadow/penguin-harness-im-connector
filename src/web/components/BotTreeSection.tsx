/**
 * Hairline 3-Level Bot -> Chat -> Topic Tree List rendered in the left pane of `WorldTreeView`.
 * Zero outer card boxes: each bot is a clean hairline group header with Dot + Count + Chevron.
 */
import { Chevron, Count, Dot } from "@prismshadow/penguin-ui";
import type {
  WorldBotInfo,
  WorldDeliveryRecord,
  WorldDiagnosticResult,
  WorldOnMode,
  WorldOverviewResponse,
  WorldPlatform,
  WorldScopeNode,
} from "../../shared/vocabulary.js";
import { getTransportBadgeMeta } from "../api-meta";
import { WorldPlatformIcon } from "./WorldPlatformIcon";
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

export interface BotTreeSectionProps {
  tree: ReadonlyArray<{ bot: WorldBotInfo; chats: BotTreeChatGroup[] }>;
  overview: WorldOverviewResponse;
  expandedBots: Readonly<Record<string, boolean>>;
  expandedChats: Readonly<Record<string, boolean>>;
  localDiagnostics?: Readonly<Record<string, WorldDiagnosticResult>>;
  deliveriesByScope: ReadonlyMap<string, WorldDeliveryRecord[]>;
  selectedScopeKey: string | null;
  selectedBotKey?: string | null;
  deletingScopeKey?: string | null;
  onToggleBot: (botKey: string, nextOpen: boolean) => void;
  onSelectBot?: (botKey: string) => void;
  onToggleChat: (chatKey: string, nextOpen: boolean) => void;
  onSelectScope: (scopeKey: string) => void;
  onDeleteDiscoveredScope?: (scopeKey: string) => void | Promise<void>;
}

function findPrimaryBindingOn(
  overview: WorldOverviewResponse,
  scopeKey: string,
): WorldOnMode | undefined {
  return overview.bindings.find((b) => b.scopeKey === scopeKey && b.enabled)?.on;
}

function BotChatGroupNode({
  chat,
  overview,
  chatOpen,
  deliveriesByScope,
  selectedScopeKey,
  deletingScopeKey,
  onToggleChat,
  onSelectScope,
  onDeleteDiscoveredScope,
}: {
  chat: BotTreeChatGroup;
  overview: WorldOverviewResponse;
  chatOpen: boolean;
  deliveriesByScope: ReadonlyMap<string, WorldDeliveryRecord[]>;
  selectedScopeKey: string | null;
  deletingScopeKey?: string | null;
  onToggleChat: (chatKey: string, nextOpen: boolean) => void;
  onSelectScope: (scopeKey: string) => void;
  onDeleteDiscoveredScope?: (scopeKey: string) => void | Promise<void>;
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
        bindingOn={findPrimaryBindingOn(overview, scope.scopeKey)}
        latestDelivery={deliveriesByScope.get(scope.scopeKey)?.[0]}
        selected={selectedScopeKey === scope.scopeKey}
        deleting={deletingScopeKey === scope.scopeKey}
        onSelect={() => onSelectScope(scope.scopeKey)}
        onDeleteDiscovered={onDeleteDiscoveredScope}
      />
    );
  }

  return (
    <div>
      <button
        type="button"
        onClick={() => onToggleChat(chat.chatKey, !chatOpen)}
        className="flex w-full items-center justify-between gap-2 border-b border-line-muted py-1.5 pl-4 pr-2.5 text-left text-xs text-fg-subtle hover:bg-surface-muted hover:text-fg"
      >
        <span className="flex min-w-0 items-center gap-1.5 font-medium">
          <Chevron open={chatOpen} size={12} className="text-fg-muted" />
          <span className="truncate">{chat.chatLabel}</span>
        </span>
        <Count n={chat.scopes.length} />
      </button>

      {chatOpen && (
        <div>
          {chat.scopes.map((scope) => (
            <ScopeTreeRow
              key={scope.scopeKey}
              scope={scope}
              isolation={resolveScopeIsolation(scope, overview.bindings, overview.scopes)}
              isPassThrough={isScopePassThrough(scope, overview.bindings)}
              bindingOn={findPrimaryBindingOn(overview, scope.scopeKey)}
              latestDelivery={deliveriesByScope.get(scope.scopeKey)?.[0]}
              nestedTopic
              selected={selectedScopeKey === scope.scopeKey}
              deleting={deletingScopeKey === scope.scopeKey}
              onSelect={() => onSelectScope(scope.scopeKey)}
              onDeleteDiscovered={onDeleteDiscoveredScope}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function BotTreeNode({
  bot,
  chats,
  overview,
  botOpen,
  botSelected,
  expandedChats,
  deliveriesByScope,
  selectedScopeKey,
  deletingScopeKey,
  onToggleBot,
  onSelectBot,
  onToggleChat,
  onSelectScope,
  onDeleteDiscoveredScope,
}: {
  bot: WorldBotInfo;
  chats: BotTreeChatGroup[];
  overview: WorldOverviewResponse;
  botOpen: boolean;
  botSelected: boolean;
  expandedChats: Readonly<Record<string, boolean>>;
  deliveriesByScope: ReadonlyMap<string, WorldDeliveryRecord[]>;
  selectedScopeKey: string | null;
  deletingScopeKey?: string | null;
  onToggleBot: () => void;
  onSelectBot?: () => void;
  onToggleChat: (chatKey: string, nextOpen: boolean) => void;
  onSelectScope: (scopeKey: string) => void;
  onDeleteDiscoveredScope?: (scopeKey: string) => void | Promise<void>;
}) {
  const transport = getTransportBadgeMeta(bot);
  const scopeCount = chats.reduce((sum, c) => sum + c.scopes.length, 0);

  return (
    <div className="border-b border-line last:border-b-0">
      <div
        className={`flex items-center gap-1 px-2 py-2 transition-colors ${
          botSelected ? "bg-accent-muted" : "hover:bg-surface-muted"
        }`}
      >
        <button
          type="button"
          aria-label={botOpen ? `折叠 ${bot.label}` : `展开 ${bot.label}`}
          aria-expanded={botOpen}
          onClick={onToggleBot}
          className="flex h-5 w-5 shrink-0 items-center justify-center rounded-sm text-fg-muted hover:text-fg"
        >
          <Chevron open={botOpen} size={12} />
        </button>

        <button
          type="button"
          onClick={onSelectBot ?? onToggleBot}
          className="flex min-w-0 flex-1 items-center justify-between gap-2 text-left"
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="relative inline-flex shrink-0 items-center">
              <WorldPlatformIcon platform={bot.platform} size={15} />
              <span className="absolute -bottom-0.5 -right-0.5 rounded-full bg-surface p-[1px]">
                <Dot
                  tone={transport.tone}
                  size="xs"
                  pulse={bot.transportState === "reconnecting" || bot.transportState === "connecting"}
                />
              </span>
            </span>
            <span className="truncate text-xs font-semibold text-fg">{bot.label}</span>
          </span>
          <Count n={scopeCount} />
        </button>
      </div>

      {botOpen && (
        <div className="border-t border-line-muted">
          {bot.transportState === "error" && bot.lastTransportError && (
            <div className="border-b border-line-muted px-4 py-1.5 text-[11px] text-tone-danger-fg">
              {bot.lastTransportError}
            </div>
          )}

          {chats.length === 0 ? (
            <div className="px-4 py-2 text-xs text-fg-muted">拉进群发一句话即自动出现</div>
          ) : (
            chats.map((chat) => (
              <BotChatGroupNode
                key={chat.chatKey}
                chat={chat}
                overview={overview}
                chatOpen={expandedChats[chat.chatKey] ?? true}
                deliveriesByScope={deliveriesByScope}
                selectedScopeKey={selectedScopeKey}
                deletingScopeKey={deletingScopeKey}
                onToggleChat={onToggleChat}
                onSelectScope={onSelectScope}
                onDeleteDiscoveredScope={onDeleteDiscoveredScope}
              />
            ))
          )}
        </div>
      )}
    </div>
  );
}

export function BotTreeSection({
  tree,
  overview,
  expandedBots,
  expandedChats,
  deliveriesByScope,
  selectedScopeKey,
  selectedBotKey,
  deletingScopeKey,
  onToggleBot,
  onSelectBot,
  onToggleChat,
  onSelectScope,
  onDeleteDiscoveredScope,
}: BotTreeSectionProps) {
  return (
    <div>
      {tree.map(({ bot, chats }) => {
        const bKey = `${bot.platform}:${bot.botId}`;
        const botOpen = expandedBots[bKey] ?? true;
        return (
          <BotTreeNode
            key={bKey}
            bot={bot}
            chats={chats}
            overview={overview}
            botOpen={botOpen}
            botSelected={selectedScopeKey === null && selectedBotKey === bKey}
            expandedChats={expandedChats}
            deliveriesByScope={deliveriesByScope}
            selectedScopeKey={selectedScopeKey}
            deletingScopeKey={deletingScopeKey}
            onToggleBot={() => onToggleBot(bKey, !botOpen)}
            onSelectBot={onSelectBot ? () => onSelectBot(bKey) : undefined}
            onToggleChat={onToggleChat}
            onSelectScope={onSelectScope}
            onDeleteDiscoveredScope={onDeleteDiscoveredScope}
          />
        );
      })}
    </div>
  );
}
