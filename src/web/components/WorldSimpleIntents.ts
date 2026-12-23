/**
 * Pure everyday-Chinese status formatters and list-grouping helpers for `WorldSimpleView`.
 * Re-exports chat intent catalogs from `WorldSimpleIntentCatalog.ts`.
 */
import type {
  WorldBindingRecord,
  WorldBotInfo,
  WorldOverviewResponse,
  WorldScopeNode,
} from "../../shared/vocabulary.js";
import type { PatchWorldBindingPayload } from "../api";
import type { WorldReplyModeIconKind } from "./WorldPlatformIcon";
import { formatGitHubScopeDisplay, formatScopeHeaderTitle } from "./scope-detail/scope-helpers";

export {
  buildBotIntents,
  buildOnboardDraft,
  buildScopeIntents,
  type OnboardScenarioKey,
  type SimpleChatIntent,
  type SimpleIntentInspiration,
} from "./WorldSimpleIntentCatalog";

export interface PlainScopeStatus {
  label: string;
  modeKind: WorldReplyModeIconKind;
  tone: "success" | "neutral";
}

export interface PlainBotStatus {
  label: string;
  tone: "success" | "attention" | "danger" | "neutral";
  pulse: boolean;
}

export interface SimpleBotGroupData {
  bot: WorldBotInfo;
  botKey: string;
  enabledScopes: WorldScopeNode[];
  unboundScopes: WorldScopeNode[];
}

/** Formats a compact left-list scope row title (keeps GitHub PR/Issue items immediately distinguishable). */
export function formatSimpleScopeRowTitle(scope: WorldScopeNode): string {
  if (scope.platform === "github") {
    const gh = formatGitHubScopeDisplay(scope);
    const shortRepo = gh.repoDisplay.includes("/")
      ? gh.repoDisplay.split("/").pop() || gh.repoDisplay
      : gh.repoDisplay;
    if (gh.itemLabel) return `${gh.itemLabel} · ${shortRepo}`;
    return shortRepo;
  }
  return formatScopeHeaderTitle(scope);
}

/** Maps a scope + primary binding to a single everyday-Chinese status label, icon kind, and dot tone. */
export function formatPlainScopeStatus(
  scope: WorldScopeNode,
  primaryBinding?: WorldBindingRecord,
): PlainScopeStatus {
  if (scope.discovered || scope.boundSessionIds.length === 0) {
    return { label: "未启用", modeKind: "unbound", tone: "neutral" };
  }
  if (primaryBinding && (!primaryBinding.enabled || primaryBinding.on === "off")) {
    return { label: "已暂停", modeKind: "paused", tone: "neutral" };
  }
  if (primaryBinding?.on === "all" || (!primaryBinding && scope.capabilities.observeAll)) {
    return { label: "自动回复", modeKind: "auto", tone: "success" };
  }
  if (primaryBinding?.on === "mention" || scope.capabilities.mentionOnly) {
    return { label: "仅 @ 回复", modeKind: "mention", tone: "success" };
  }
  return { label: "已连接", modeKind: "auto", tone: "success" };
}

/** Maps a bot transport state to a plain Chinese status label and dot tone. */
export function formatPlainBotStatus(bot: WorldBotInfo): PlainBotStatus {
  if (bot.transportState === "error") return { label: "连接异常", tone: "danger", pulse: false };
  if (bot.transportState === "reconnecting" || bot.transportState === "connecting") {
    return { label: "重连中", tone: "attention", pulse: true };
  }
  if (bot.transportState === "connected" || bot.state === "connected") {
    return { label: "在线", tone: "success", pulse: false };
  }
  return { label: "离线", tone: "neutral", pulse: false };
}

/** Returns true when a scope is actively bound (not merely discovered). */
export function isBoundSimpleScope(scope: WorldScopeNode): boolean {
  return !scope.discovered && scope.boundSessionIds.length > 0;
}

/** Finds the primary binding for a scope (prefers `preferredSessionId`'s own binding first). */
export function findSimplePrimaryBinding(
  bindings: readonly WorldBindingRecord[],
  scopeKey: string,
  preferredSessionId?: string,
): WorldBindingRecord | undefined {
  const sid = preferredSessionId?.trim();
  if (sid) {
    const exact =
      bindings.find((b) => b.scopeKey === scopeKey && b.sessionId === sid && b.enabled) ??
      bindings.find((b) => b.scopeKey === scopeKey && b.sessionId === sid);
    if (exact) return exact;
  }
  return (
    bindings.find((b) => b.scopeKey === scopeKey && b.enabled) ??
    bindings.find((b) => b.scopeKey === scopeKey)
  );
}

/** Picks the default selected scope key: first bound scope, otherwise first scope, else null. */
export function resolveInitialSimpleScopeKey(overview: WorldOverviewResponse): string | null {
  const firstBound = overview.scopes.find(isBoundSimpleScope);
  return firstBound?.scopeKey ?? overview.scopes[0]?.scopeKey ?? null;
}

/** Resolves the primary session ID associated with a bot (account session or first bound scope). */
export function resolveBotPrimarySessionId(
  bot: WorldBotInfo,
  scopes: readonly WorldScopeNode[],
): string | undefined {
  if (bot.accountSessionId) return bot.accountSessionId;
  for (const s of scopes) {
    if (s.platform === bot.platform && s.botId === bot.botId && s.boundSessionIds[0]) {
      return s.boundSessionIds[0];
    }
  }
  return undefined;
}

/** Builds the patch payload for toggling pause/resume on a scope's primary binding. */
export function buildTogglePausePatch(
  primaryBinding: WorldBindingRecord,
): PatchWorldBindingPayload {
  if (primaryBinding.on === "off") {
    return { enabled: true, on: "mention" };
  }
  return { enabled: !primaryBinding.enabled };
}

function scopeMatchesQuery(scope: WorldScopeNode, query: string): boolean {
  const title = formatScopeHeaderTitle(scope).toLowerCase();
  return (
    title.includes(query) ||
    scope.chatLabel.toLowerCase().includes(query) ||
    (scope.topicLabel?.toLowerCase().includes(query) ?? false)
  );
}

/** Groups and filters bots with enabled vs unbound scopes for the Simple View list. */
export function buildFilteredSimpleBotGroups(
  overview: WorldOverviewResponse,
  rawQuery: string,
): SimpleBotGroupData[] {
  const q = rawQuery.trim().toLowerCase();
  const groups: SimpleBotGroupData[] = [];
  for (const bot of overview.bots) {
    const botScopes = overview.scopes.filter(
      (s) => s.platform === bot.platform && s.botId === bot.botId,
    );
    const botMatches =
      !q ||
      bot.label.toLowerCase().includes(q) ||
      bot.platformLabel.toLowerCase().includes(q);
    const matched = botMatches ? botScopes : botScopes.filter((s) => scopeMatchesQuery(s, q));
    if (q && !botMatches && matched.length === 0) continue;
    groups.push({
      bot,
      botKey: `${bot.platform}:${bot.botId}`,
      enabledScopes: matched.filter(isBoundSimpleScope),
      unboundScopes: matched.filter((s) => !isBoundSimpleScope(s)),
    });
  }
  return groups;
}

/** Resolves the currently selected scope (or null when inspecting a bot). */
export function resolveSelectedSimpleScope(
  overview: WorldOverviewResponse,
  inspectBotMode: boolean,
  selectedScopeKey: string | null,
): WorldScopeNode | null {
  if (inspectBotMode) return null;
  const direct = overview.scopes.find((s) => s.scopeKey === selectedScopeKey);
  if (direct) return direct;
  const fallbackKey = resolveInitialSimpleScopeKey(overview);
  return overview.scopes.find((s) => s.scopeKey === fallbackKey) ?? null;
}

/** Resolves the active bot for the selected scope, selected bot key, or first bot. */
export function resolveActiveSimpleBot(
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
  return bots.find((b) => `${b.platform}:${b.botId}` === selectedBotKey) ?? bots[0] ?? null;
}
