/**
 * Pure everyday-Chinese chat intent builders, plain status formatters,
 * and list-grouping helpers for `WorldSimpleView`. Zero technical jargon.
 */
import type {
  WorldBindingRecord,
  WorldBotInfo,
  WorldOverviewResponse,
  WorldScopeNode,
} from "../../shared/vocabulary.js";
import type { PatchWorldBindingPayload } from "../api";
import { formatGitHubScopeDisplay, formatScopeHeaderTitle } from "./scope-detail/scope-helpers";

export type OnboardScenarioKey =
  | "general"
  | "mobile-dm"
  | "work-group"
  | "github-repo"
  | "multi-group-digest";

export interface SimpleChatIntent {
  id: string;
  title: string;
  prompt: string;
}

export interface PlainScopeStatus {
  label: string;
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

const ONBOARD_DRAFTS: Readonly<Record<OnboardScenarioKey, string>> = {
  general:
    "帮我接入一个新的聊天机器人或代码仓库（支持 QQ、微信、飞书、Telegram、Discord、GitHub）。请先问我想接哪个平台，再一步步带我完成配置和测试。",
  "mobile-dm":
    "帮我接入一个聊天机器人，让我可以在手机私聊里直接指挥你干活。先问我想接哪个平台，再一步步带我填好信息并测通。",
  "work-group":
    "帮我把机器人接入一个工作群，默认有人 @ 你的时候才回复，并帮我确认谁可以指挥你、哪些消息不需要打扰大家。",
  "github-repo":
    "帮我接入一个 GitHub 代码仓库，让我可以在 Issue 和 PR 里直接让你审查代码、看 CI 状态和总结讨论。请先告诉我需要准备哪些信息。",
  "multi-group-digest":
    "帮我接入多个群聊，我想在一个总控对话里统一跟进各个群的重点消息，请帮我规划一下并一步步接好。",
};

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

/** Formats a friendly Chinese onboarding prompt for the given scenario. */
export function buildOnboardDraft(scenario: OnboardScenarioKey = "general"): string {
  return ONBOARD_DRAFTS[scenario] ?? ONBOARD_DRAFTS.general;
}

/** Builds everyday-Chinese quick chat intents for a selected chat or repository scope. */
export function buildScopeIntents(scope: WorldScopeNode): SimpleChatIntent[] {
  const label = formatScopeHeaderTitle(scope);

  if (scope.platform === "github") {
    return [
      {
        id: "gh-review",
        title: "审查代码改动或分析 Issue",
        prompt: `请帮我查看「${label}」的最新代码改动或 Issue 内容，梳理核心问题并给出具体修改建议。`,
      },
      {
        id: "gh-ci",
        title: "检查 CI 与可合并状态",
        prompt: `请帮我检查「${label}」当前的 CI 检查结果和可合并状态，告诉我是否还有失败项或阻塞问题。`,
      },
      {
        id: "gh-reply-mode",
        title: "调整自动回复方式",
        prompt: `请帮我调整「${label}」的自动回复方式，比如改成仅在被提及时回复，或者先暂停自动回复。`,
      },
      {
        id: "gh-why-silent",
        title: "查为什么刚才没回复",
        prompt: `「${label}」刚才有新消息或动态但你没有回复，请帮我查一下原因并告诉我怎么调整。`,
      },
      {
        id: "gh-draft-reply",
        title: "起草一条回复",
        prompt: `请根据「${label}」当前的讨论进展，先帮我起草一条清晰友好的回复，我确认后再发出去。`,
      },
    ];
  }

  return [
    {
      id: "im-reply-mode",
      title: "调整回复方式",
      prompt: `请帮我调整「${label}」的回复方式，我想设置成仅在 @ 你的时候回复、自动回复所有消息，或者先暂停自动回复。`,
    },
    {
      id: "im-filter",
      title: "加消息过滤或脱敏",
      prompt: `请帮我给「${label}」加一条消息过滤或隐私脱敏规则，比如忽略刷屏内容或在发回复前自动遮挡敏感信息。`,
    },
    {
      id: "im-why-silent",
      title: "查为什么刚才没回复",
      prompt: `刚才在「${label}」里发了消息但你没有回复，请帮我查一下原因并告诉我怎么调整。`,
    },
    {
      id: "im-summary",
      title: "总结最近聊了什么",
      prompt: `请帮我看看「${label}」最近聊了什么，用几条简短要点总结给我。`,
    },
    {
      id: "im-draft-send",
      title: "起草或代发一条消息",
      prompt: `请帮我给「${label}」起草一条消息，先给我看一遍内容，我确认后再帮我发出去。`,
    },
  ];
}

/** Builds everyday-Chinese quick chat intents for a selected bot account. */
export function buildBotIntents(bot: WorldBotInfo): SimpleChatIntent[] {
  const name = bot.label;
  return [
    {
      id: "bot-add-chat",
      title: "接入新群聊或私聊",
      prompt: `请帮我给机器人「${name}」接入一个新的群聊或私聊，并设置好默认的回复方式。`,
    },
    {
      id: "bot-check-conn",
      title: "检查机器人连接状态",
      prompt: `请帮我检查机器人「${name}」当前的连接状态和权限，看看有没有异常或需要补全的设置。`,
    },
    {
      id: "bot-controllers",
      title: "设置谁可以指挥我",
      prompt: `请帮我查看机器人「${name}」现在哪些人可以直接指挥你，我想新增或移除可信联系人。`,
    },
    {
      id: "bot-troubleshoot",
      title: "排查收发异常",
      prompt: `机器人「${name}」最近收发消息不太顺畅，请帮我排查一下哪里出了问题并给出解决办法。`,
    },
  ];
}

/** Formats a scope's binding and wakeup state into plain Chinese status + dot tone. */
export function formatPlainScopeStatus(
  scope: WorldScopeNode,
  primaryBinding?: WorldBindingRecord,
): PlainScopeStatus {
  if (scope.discovered || scope.boundSessionIds.length === 0) {
    return { label: "未启用", tone: "neutral" };
  }
  if (primaryBinding && (!primaryBinding.enabled || primaryBinding.on === "off")) {
    return { label: "已暂停", tone: "neutral" };
  }
  if (primaryBinding?.on === "all" || (!primaryBinding && scope.capabilities.observeAll)) {
    return { label: "自动回复", tone: "success" };
  }
  if (primaryBinding?.on === "mention" || scope.capabilities.mentionOnly) {
    return { label: "仅 @ 回复", tone: "success" };
  }
  return { label: "已连接", tone: "success" };
}

/** Returns whether a scope is actively bound to at least one session. */
export function isBoundSimpleScope(scope: WorldScopeNode): boolean {
  return !scope.discovered && scope.boundSessionIds.length > 0;
}

/** Finds the primary binding record for a scope (preferring enabled bindings). */
export function findSimplePrimaryBinding(
  bindings: readonly WorldBindingRecord[],
  scopeKey: string,
): WorldBindingRecord | undefined {
  return (
    bindings.find((b) => b.scopeKey === scopeKey && b.enabled) ??
    bindings.find((b) => b.scopeKey === scopeKey)
  );
}

/** Picks the default selected scope key: first bound scope, otherwise first scope. */
export function resolveInitialSimpleScopeKey(overview: WorldOverviewResponse): string | null {
  const firstBound = overview.scopes.find(isBoundSimpleScope);
  return firstBound?.scopeKey ?? overview.scopes[0]?.scopeKey ?? null;
}

/** Formats a bot's live transport state into plain Chinese status + dot tone. */
export function formatPlainBotStatus(bot: WorldBotInfo): PlainBotStatus {
  if (bot.transportState === "connected") {
    return { label: "已连接", tone: "success", pulse: false };
  }
  if (bot.transportState === "reconnecting" || bot.transportState === "connecting") {
    return { label: "连接中", tone: "attention", pulse: true };
  }
  if (bot.transportState === "error") {
    return { label: "连接异常", tone: "danger", pulse: false };
  }
  return { label: "待连接", tone: "neutral", pulse: false };
}

/** Finds any bound host session ID associated with the given bot. */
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

