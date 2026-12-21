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
import type { WorldIntentIconKey, WorldReplyModeIconKind } from "./WorldPlatformIcon";
import { formatGitHubScopeDisplay, formatScopeHeaderTitle } from "./scope-detail/scope-helpers";

export type OnboardScenarioKey =
  | "general"
  | "mobile-dm"
  | "work-group"
  | "github-repo"
  | "multi-group-digest";

export interface SimpleChatIntent {
  id: string;
  icon: WorldIntentIconKey;
  title: string;
  example: string;
  prompt: string;
}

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

/** Returns a friendly Chinese onboarding prompt for the given scenario. */
export function buildOnboardDraft(scenario: OnboardScenarioKey = "general"): string {
  return ONBOARD_DRAFTS[scenario] ?? ONBOARD_DRAFTS.general;
}

/** Builds everyday-Chinese quick chat intents with icons & concrete usage references. */
export function buildScopeIntents(scope: WorldScopeNode): SimpleChatIntent[] {
  const label = formatScopeHeaderTitle(scope);

  if (scope.platform === "github") {
    return [
      {
        id: "gh-review",
        icon: "gitBranch",
        title: "审查代码改动或分析 Issue",
        example: "拉取改动文件与讨论，梳理核心问题和修改建议",
        prompt: `请帮我查看「${label}」的最新代码改动或 Issue 内容，梳理核心问题并给出具体修改建议。`,
      },
      {
        id: "gh-ci",
        icon: "checkCircle",
        title: "检查 CI 与可合并状态",
        example: "核对检查项、冲突与阻塞条件",
        prompt: `请帮我检查「${label}」当前的 CI 检查结果和可合并状态，告诉我是否还有失败项或阻塞问题。`,
      },
      {
        id: "gh-merge-approval",
        icon: "shieldCheck",
        title: "发起合并 PR 的本机审批",
        example: "先核对状态，再弹窗由你点击批准后合并",
        prompt: `请先确认「${label}」的 CI 和可合并状态；如果都正常，帮我发起合并审批请求，等我确认后再合并。`,
      },
      {
        id: "gh-summary",
        icon: "history",
        title: "总结最近的评审讨论",
        example: "提炼当前结论、争议点和待处理反馈",
        prompt: `请帮我总结「${label}」最近的评论和评审讨论，用 3 条要点列出结论和待处理事项。`,
      },
      {
        id: "gh-reply-mode",
        icon: "sliders",
        title: "调整自动回复方式",
        example: "改成仅被提及时回复、暂停自动回复或过滤通知",
        prompt: `请帮我调整「${label}」的自动回复方式，比如改成仅在被提及时回复，或者先暂停自动回复。`,
      },
      {
        id: "gh-why-silent",
        icon: "helpCircle",
        title: "查为什么刚才没回复",
        example: "排查 Webhook、权限或过滤拦截原因",
        prompt: `「${label}」刚才有新消息或动态但你没有回复，请帮我查一下原因并告诉我怎么调整。`,
      },
    ];
  }

  return [
    {
      id: "im-reply-mode",
      icon: "sliders",
      title: "调整回复方式",
      example: "改成仅 @ 回复、静音只看，或开启离线消息汇总",
      prompt: `请帮我调整「${label}」的回复方式，我想设置成仅在 @ 你的时候回复、自动回复所有消息，或者先暂停自动回复。`,
    },
    {
      id: "im-filter",
      icon: "shieldCheck",
      title: "加消息过滤或防泄密",
      example: "屏蔽广告、30% 随机插嘴，或发出去前自动脱敏",
      prompt: `请帮我给「${label}」加一条消息过滤或隐私脱敏规则，比如忽略刷屏内容或在发回复前自动遮挡敏感信息。`,
    },
    {
      id: "im-why-silent",
      icon: "helpCircle",
      title: "查为什么刚才没回复",
      example: "用大白话排查是否被拦截、离线或权限受限",
      prompt: `刚才在「${label}」里发了消息但你没有回复，请帮我查一下原因并告诉我怎么调整。`,
    },
    {
      id: "im-summary",
      icon: "history",
      title: "总结最近聊了什么",
      example: "按未读进度拉取群聊重点，整理成几条要点",
      prompt: `请帮我看看「${label}」最近聊了什么，用几条简短要点总结给我。`,
    },
    {
      id: "im-draft-send",
      icon: "bubbleLines",
      title: "起草或代发图文消息",
      example: "结合上下文先拟草稿，确认后再发到群里",
      prompt: `请结合「${label}」最近的聊天内容，先帮我起草一条合适的消息，我确认后再发出去。`,
    },
    {
      id: "im-worker-relay",
      icon: "robot",
      title: "派独立助手或转群跟进",
      example: "给当前群开独立上下文专职处理，或转接至其他群",
      prompt: `请帮我为「${label}」安排独立对话来专职跟进当前任务（或者帮我说明怎么把这个任务转到另一个群继续）。`,
    },
  ];
}

/** Builds everyday-Chinese quick chat intents for a selected bot account. */
export function buildBotIntents(bot: WorldBotInfo): SimpleChatIntent[] {
  const name = bot.label;
  return [
    {
      id: "bot-join-chat",
      icon: "plug",
      title: "接入新群聊或私聊",
      example: "引导把机器人拉进群并自动绑定对话",
      prompt: `我想让机器人「${name}」接入一个新的群聊或私聊，请告诉我具体步骤并帮我完成绑定。`,
    },
    {
      id: "bot-health",
      icon: "checkCircle",
      title: "检查机器人连接与权限",
      example: "确认在线状态、可发消息与历史读取权限",
      prompt: `请帮我检查机器人「${name}」目前的连接状态和各项权限是否正常，有问题请直接告诉我怎么修。`,
    },
    {
      id: "bot-owners",
      icon: "users",
      title: "设置谁可以指挥我",
      example: "查看或调整可信主人名单与群成员权限",
      prompt: `请帮我查看并调整机器人「${name}」的可信主人名单，确认哪些人可以在外部群里指挥你执行操作。`,
    },
    {
      id: "bot-offline",
      icon: "clock",
      title: "设置离线重连后的处理",
      example: "重连后自动跳过旧消息、合批总结或补发最近几条",
      prompt: `请帮我查看机器人「${name}」在断线重连后怎么处理漏掉的消息，并帮我调整成更合适的离线策略。`,
    },
    {
      id: "bot-troubleshoot",
      icon: "helpCircle",
      title: "排查收发异常",
      example: "检查断线重连、限流或未回复原因",
      prompt: `机器人「${name}」最近收发消息有点异常，请帮我排查一下原因，用简单的话告诉我怎么恢复。`,
    },
  ];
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
  if (bot.transportState === "error") {
    return { label: "连接异常", tone: "danger", pulse: false };
  }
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

/** Finds the primary binding for a scope (preferring an enabled binding, else the first match). */
export function findSimplePrimaryBinding(
  bindings: readonly WorldBindingRecord[],
  scopeKey: string,
): WorldBindingRecord | undefined {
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
