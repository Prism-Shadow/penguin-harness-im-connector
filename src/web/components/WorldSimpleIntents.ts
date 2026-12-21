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

export interface SimpleIntentInspiration {
  label: string;
  prompt: string;
}

export interface SimpleChatIntent {
  id: string;
  icon: WorldIntentIconKey;
  title: string;
  example: string;
  prompt: string;
  inspirations: readonly SimpleIntentInspiration[];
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

function buildGitHubScopeIntents(label: string): SimpleChatIntent[] {
  return [
    {
      id: "gh-review",
      icon: "gitBranch",
      title: "审查代码改动或分析问题",
      example: "查看最新改动和讨论，给出问题定位与修改建议",
      prompt: `请帮我查看「${label}」的最新代码改动或 Issue 内容，梳理核心问题并给出具体修改建议。`,
      inspirations: [
        { label: "审查 PR 潜在风险", prompt: `请帮我审查「${label}」的代码改动，重点指出边界条件、回归风险和可以简化的地方。` },
        { label: "梳理 Issue 复现与方案", prompt: `请帮我阅读「${label}」的问题描述和评论，总结复现步骤并给出修复思路。` },
        { label: "起草一条评审评论", prompt: `请先看「${label}」的最新改动，帮我起草一条专业友好的评审评论草稿，我确认后再发。` },
      ],
    },
    {
      id: "gh-ci",
      icon: "checkCircle",
      title: "检查构建状态与能否合并",
      example: "核对自动检查结果、代码冲突和阻塞项",
      prompt: `请帮我检查「${label}」当前的自动检查结果和可合并状态，告诉我是否还有失败项或阻塞问题。`,
      inspirations: [
        { label: "查看失败的检查项", prompt: `请帮我拉取「${label}」的 CI 检查详情，列出所有失败或卡住的检查项及原因。` },
        { label: "确认现在能不能合并", prompt: `请帮我检查「${label}」是否还有代码冲突、未通过检查或待解决评审，告诉我现在能不能合。` },
      ],
    },
    {
      id: "gh-merge-approval",
      icon: "shieldCheck",
      title: "确认后发起合并审批",
      example: "先核对检查状态，由你在本机点同意后再合并",
      prompt: `请先确认「${label}」的检查结果和可合并状态；如果都正常，帮我发起合并审批请求，等我在本机点同意后再合并。`,
      inspirations: [
        { label: "核对无误后发起合并", prompt: `请核对「${label}」的 CI 与冲突状态，全部通过后帮我发起本机合并审批，不要跳过确认。` },
        { label: "先看合并前检查清单", prompt: `请先帮我整理「${label}」的合并前检查清单（CI、冲突、评审意见），确认没问题再告诉我。` },
      ],
    },
    {
      id: "gh-summary",
      icon: "history",
      title: "总结最近的评审讨论",
      example: "提炼当前结论、待解决分歧和下一步待办",
      prompt: `请帮我总结「${label}」最近的评论和评审讨论，用 3 条要点列出结论和待处理事项。`,
      inspirations: [
        { label: "整理最近评论要点", prompt: `请帮我拉取「${label}」最近的评论记录，按“已达成结论 / 尚有分歧 / 待处理事项”整理给我。` },
        { label: "列出未回应的评审意见", prompt: `请帮我查看「${label}」里还有哪些评审建议尚未回应或修改，逐条列出来。` },
      ],
    },
    {
      id: "gh-reply-mode",
      icon: "sliders",
      title: "控制什么时候自动参与回复",
      example: "设置仅在被提及时回复、暂停自动回复或过滤通知",
      prompt: `请帮我调整「${label}」的自动回复方式，比如改成仅在被提及时回复，或者先暂停自动回复。我想设置成：`,
      inspirations: [
        { label: "仅被提及时再回复", prompt: `请帮我把「${label}」改成只在有人 @ 提及时才回复，平时只看不打扰。` },
        { label: "先暂停自动回复", prompt: `请帮我先暂停「${label}」的自动回复，需要时我再叫你恢复。` },
        { label: "过滤机器账号通知", prompt: `请帮我给「${label}」加一条入站过滤规则，忽略自动构建机器人发出的常规通知评论。` },
      ],
    },
    {
      id: "gh-why-silent",
      icon: "helpCircle",
      title: "查一下刚才为什么没回",
      example: "看看是不是事件没收到、规则拦住了或权限不足",
      prompt: `「${label}」刚才有新评论或动态但你没有回复，请帮我排查一下具体原因，并用简单的话告诉我怎么调整。`,
      inspirations: [
        { label: "排查新评论没触发", prompt: `刚才在「${label}」里发了新评论但你没有回应，请帮我诊断路由和过滤规则看是哪一步拦住了。` },
        { label: "检查仓库接收与权限", prompt: `请帮我检查「${label}」所在的 GitHub 账号连接、事件接收和评论权限是否都正常。` },
      ],
    },
  ];
}

function buildImScopeIntents(label: string): SimpleChatIntent[] {
  return [
    {
      id: "im-reply-mode",
      icon: "sliders",
      title: "控制 AI 什么时候说话",
      example: "设置只回复 @ 我的消息、全量自动回复，或暂时静音",
      prompt: `请帮我调整「${label}」的回复方式，例如改成只在有人 @ 你时才回复，或者开启离线重连后的消息汇总。我想设置成：`,
      inspirations: [
        { label: "只在 @ 我时回复", prompt: `请帮我把「${label}」改成只在有人 @ 你时才回复，平时安静旁听不要打扰。` },
        { label: "全量自动回复", prompt: `请帮我把「${label}」改成自动回复群里的所有消息，并尽量直接引用原消息回复。` },
        { label: "断线后自动汇总", prompt: `请帮我把「${label}」的离线重连处理改成合批总结，重连后把漏掉的消息整理成一条摘要告诉我。` },
      ],
    },
    {
      id: "im-filter",
      icon: "shieldCheck",
      title: "给消息加把关和过滤",
      example: "自定义哪些消息值得回复、哪些敏感内容不能发出去",
      prompt: `请帮我给「${label}」加一条消息把关规则（例如忽略广告和无意义水群，或者在发出回复前自动隐藏密码和内网地址）。我的具体要求是：`,
      inspirations: [
        { label: "过滤水群只回重点", prompt: `请帮我给「${label}」建一条入站过滤规则：普通闲聊先忽略，有人提到“报错、上线、紧急”或 @ 你时才回复，建好后帮我试跑验证一下。` },
        { label: "发前隐藏敏感信息", prompt: `请帮我给「${label}」建一条出站把关规则：发出去的回复里如果出现手机号、内网 IP 或密钥，自动打码隐藏后再发送，并帮我试跑确认。` },
        { label: "查看现有把关规则", prompt: `请帮我看看「${label}」现在挂载了哪些消息过滤或出站把关规则，分别起什么作用。` },
      ],
    },
    {
      id: "im-why-silent",
      icon: "helpCircle",
      title: "查一下刚才为什么没回",
      example: "看看是不是消息被规则拦了、机器人掉线或缺少权限",
      prompt: `刚才在「${label}」里发了消息但你没有回复，请帮我排查一下具体原因，并用简单的话告诉我怎么调整。`,
      inspirations: [
        { label: "排查普通消息没回", prompt: `刚才在「${label}」里发了普通消息（没有 @ 你）但你没回复，请帮我诊断路由和过滤规则看看是哪一步拦住了。` },
        { label: "排查被 @ 也没回", prompt: `刚才在「${label}」里已经 @ 你了但还是没有回复，请帮我检查机器人连接、过滤规则和发送权限。` },
      ],
    },
    {
      id: "im-summary",
      icon: "history",
      title: "总结这个群最近聊了什么",
      example: "快速整理群里最近的重点讨论、结论和待办事项",
      prompt: `请帮我拉取「${label}」最近的聊天记录，提炼 3 条核心重点和需要跟进的事项发给我。`,
      inspirations: [
        { label: "整理最近 20 条重点", prompt: `请帮我查看「${label}」最近 20 条消息，按“讨论主题 / 已定结论 / 待办事项”整理给我。` },
        { label: "只看还没读的新消息", prompt: `请帮我查看「${label}」里上次之后的新增未读消息，总结一下有没有需要我回应的事情。` },
      ],
    },
    {
      id: "im-draft-send",
      icon: "bubbleLines",
      title: "帮我起草并发送消息",
      example: "结合群聊上下文先拟好回复或通知，确认后再发",
      prompt: `请结合「${label}」最近的聊天内容，先帮我起草一条合适的消息草稿给我看（先别直接发出去），我要表达的意思是：`,
      inspirations: [
        { label: "起草进度同步通知", prompt: `请帮我给「${label}」起草一条简短的项目进度同步消息，先发草稿给我确认，等我说发再发。` },
        { label: "针对最新消息拟回复", prompt: `请先看看「${label}」最后几条消息大家在问什么，帮我起草一条准确友好的回复草稿，确认后再发。` },
      ],
    },
    {
      id: "im-worker-relay",
      icon: "robot",
      title: "交给独立助手或换群继续",
      example: "专门派一个助手跟进这件事，或把对话转到另一个群",
      prompt: `我想把「${label}」当前的事情交给独立助手专职处理，或者把这段对话转接到另一个群继续跟进。请先告诉我当前能怎么安排：`,
      inspirations: [
        { label: "拆成独立对话专职跟进", prompt: `请帮我把「${label}」拆分成一个全新的独立对话，避免和别的群上下文混在一起（需要确认就让我点一下）。` },
        { label: "把当前对话转到别的群", prompt: `请先帮我查看当前还有哪些已连接的群，我想把「${label}」这段对话无缝转接到另一个群继续聊。` },
      ],
    },
  ];
}

/** Builds everyday-Chinese quick chat intents with icons & concrete clickable inspirations. */
export function buildScopeIntents(scope: WorldScopeNode): SimpleChatIntent[] {
  const label = formatScopeHeaderTitle(scope);
  return scope.platform === "github" ? buildGitHubScopeIntents(label) : buildImScopeIntents(label);
}

/** Builds everyday-Chinese quick chat intents for a selected bot account. */
export function buildBotIntents(bot: WorldBotInfo): SimpleChatIntent[] {
  const name = bot.label;
  return [
    {
      id: "bot-join-chat",
      icon: "plug",
      title: "接入新的群聊或私聊",
      example: "一步步把机器人拉进群并自动关联好对话",
      prompt: `我想让机器人「${name}」接入一个新的群聊或私聊，请告诉我具体步骤并帮我完成绑定。`,
      inspirations: [
        { label: "接入一个新工作群", prompt: `请带我把机器人「${name}」拉进新的工作群，默认设置成仅在 @ 你时回复并自动建对话。` },
        { label: "开通手机私聊直连", prompt: `我想在手机私聊里直接指挥机器人「${name}」，请告诉我怎么发第一条消息完成认领和绑定。` },
      ],
    },
    {
      id: "bot-health",
      icon: "checkCircle",
      title: "检查连接状态与权限",
      example: "确认是否在线，能不能正常收发消息和看记录",
      prompt: `请帮我检查机器人「${name}」目前的连接状态和各项权限是否正常，有问题请直接告诉我怎么修。`,
      inspirations: [
        { label: "做一次全面连接体检", prompt: `请帮我给机器人「${name}」做一次连接体检，看看在线状态、认证信息和最近有没有报错。` },
        { label: "检查发消息和读历史权限", prompt: `请帮我核对机器人「${name}」能不能主动发群消息、引用回复和读取群历史，缺哪项请告诉我怎么开。` },
      ],
    },
    {
      id: "bot-owners",
      icon: "users",
      title: "设置谁可以指挥我",
      example: "查看或调整信任名单，控制群成员能用哪些能力",
      prompt: `请帮我查看并调整机器人「${name}」的可信主人名单，确认哪些人可以在外部群里指挥你执行操作。`,
      inspirations: [
        { label: "查看当前信任主人名单", prompt: `请帮我列出机器人「${name}」现在登记的可信主人和最近发言成员，看看谁有权限指挥你。` },
        { label: "群友只聊天不执行工具", prompt: `请帮我把机器人「${name}」的普通群成员权限收紧为仅聊天，只有可信主人才能调用本机工具。` },
      ],
    },
    {
      id: "bot-offline",
      icon: "clock",
      title: "设置断线重连后怎么处理",
      example: "决定重连后跳过旧消息、汇总摘要还是补处理",
      prompt: `请帮我查看机器人「${name}」在断线重连后怎么处理漏掉的消息，并帮我调整成更合适的策略。`,
      inspirations: [
        { label: "重连后自动汇总漏消息", prompt: `请帮我把机器人「${name}」的离线重连处理改成合批总结，断线期间漏掉的群消息整理成摘要给我。` },
        { label: "重连后跳过旧消息防刷屏", prompt: `请帮我把机器人「${name}」的离线重连处理改成直接跳过旧消息，避免恢复在线时一次性刷屏回复。` },
      ],
    },
    {
      id: "bot-troubleshoot",
      icon: "helpCircle",
      title: "排查收发消息异常",
      example: "用简单的话查清掉线、限流或没回复的原因",
      prompt: `机器人「${name}」最近收发消息有点异常，请帮我排查一下原因，用简单的话告诉我怎么恢复。`,
      inspirations: [
        { label: "查为什么收不到消息", prompt: `机器人「${name}」最近好像收不到群里发的消息，请帮我检查连接状态、权限和入站过滤规则。` },
        { label: "查为什么回复发不出去", prompt: `机器人「${name}」能收到消息但回复发不出去，请帮我检查发送权限、出站把关规则和最近错误记录。` },
      ],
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
  if (bot.transportState === "error") return { label: "连接异常", tone: "danger", pulse: false };
  if (bot.transportState === "reconnecting" || bot.transportState === "connecting") return { label: "重连中", tone: "attention", pulse: true };
  if (bot.transportState === "connected" || bot.state === "connected") return { label: "在线", tone: "success", pulse: false };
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
    const exact = bindings.find((b) => b.scopeKey === scopeKey && b.sessionId === sid && b.enabled) ?? bindings.find((b) => b.scopeKey === scopeKey && b.sessionId === sid);
    if (exact) return exact;
  }
  return bindings.find((b) => b.scopeKey === scopeKey && b.enabled) ?? bindings.find((b) => b.scopeKey === scopeKey);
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
