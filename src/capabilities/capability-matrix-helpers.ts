/**
 * Platform-specific capability matrix builders and shared item constructors.
 */

import type {
  WorldChatKind,
  WorldPlatform,
  WorldScopeCapabilityItem,
} from "../shared/vocabulary.js";
import { getPlatformManifest } from "./manifests.js";

const RUNTIME_COMMAND_MENU_SYNC_PLATFORMS: ReadonlySet<WorldPlatform> = new Set<WorldPlatform>([
  "telegram",
  "discord",
]);

/**
 * Platforms that can push inbound message recall/delete events to World.
 * Note: QQ supports `GROUP_MSG_RECALL` / OneBot compat (official QQ Open Platform restricts delivery).
 * Telegram Bot API does not push delete events; GitHub polling & WeChat do not push recalls.
 */
const MESSAGE_RECALL_EVENT_PLATFORMS: ReadonlySet<WorldPlatform> = new Set<WorldPlatform>([
  "feishu",
  "discord",
  "qq",
]);

/**
 * Platforms that can deliver inbound message/comment edit events to World.
 * Feishu (`im.message.updated_v1`), Discord (`MESSAGE_UPDATE`), Telegram (`edited_message` / `edited_channel_post`),
 * and GitHub (comment `updated_at` / `issue_comment` edited). QQ and WeChat do not support edits.
 */
const MESSAGE_EDIT_EVENT_PLATFORMS: ReadonlySet<WorldPlatform> = new Set<WorldPlatform>([
  "feishu",
  "discord",
  "telegram",
  "github",
]);

/**
 * Platforms with a hard short passive-reply window on originating message IDs
 * (e.g. QQ Open Platform v2 `msg_id` expires 5 minutes after inbound receipt).
 */
const SHORT_PASSIVE_REPLY_WINDOW_MS: Readonly<Partial<Record<WorldPlatform, number>>> = {
  qq: 5 * 60_000,
};

/**
 * Maximum mid-turn milestone narration flushes allowed per turn on non-`live_edit`
 * platforms (QQ's passive `msg_id` allows 5 replies total via `msg_seq`, so we cap
 * interim updates at 3 to always reserve headroom for the final answer & attachments).
 */
const INTERIM_REPLY_BUDGET_BY_PLATFORM: Readonly<Partial<Record<WorldPlatform, number>>> = {
  qq: 3,
  wechat: 3,
  github: 0,
};
const DEFAULT_INTERIM_REPLY_BUDGET = 6;

/**
 * Single L3 source of truth for whether a platform supports native interactive
 * buttons / card action callbacks (derived from the platform's L3 manifest).
 */
export function platformSupportsInteractiveButtons(platform: WorldPlatform): boolean {
  return getPlatformManifest(platform).supportedEvents.some(
    (evt) => evt.type === "interaction.created",
  );
}

/**
 * Single L3 source of truth for whether a platform's Bot API supports runtime
 * slash-command menu synchronization (e.g. Telegram `setMyCommands`, Discord
 * `discord.commands.sync`).
 */
export function platformSupportsCommandMenuSync(platform: WorldPlatform): boolean {
  const manifest = getPlatformManifest(platform);
  if (manifest.platformSpecificActions.some((action) => action.endsWith(".commands.sync"))) {
    return true;
  }
  return RUNTIME_COMMAND_MENU_SYNC_PLATFORMS.has(platform);
}

/**
 * Single L3 source of truth for whether a platform supports native turn-progress
 * emoji reactions (`👀` / `✅`) on inbound messages.
 */
export function platformSupportsTurnReactions(platform: WorldPlatform): boolean {
  return getPlatformManifest(platform).platformSpecificActions.includes("reaction.add");
}

/**
 * Single L3 source of truth for whether a platform supports in-place editing of
 * a live progress placeholder message/card (`live_edit` mode).
 */
export function platformSupportsLiveEdit(platform: WorldPlatform): boolean {
  return getPlatformManifest(platform).platformSpecificActions.some(
    (action) => action.endsWith(".message.edit") || action === "feishu.card.update",
  );
}

/**
 * Single L3 source of truth for whether a platform delivers inbound message recall
 * / delete events (`feishu`, `discord`, `qq`; `false` for `telegram`, `github`, `wechat`).
 */
export function platformSupportsMessageRecall(platform: WorldPlatform): boolean {
  return MESSAGE_RECALL_EVENT_PLATFORMS.has(platform);
}

/**
 * Single L3 source of truth for whether a platform delivers inbound message/comment edit
 * events (`feishu`, `discord`, `telegram`, `github`; `false` for `qq`, `wechat`).
 */
export function platformSupportsMessageEdit(platform: WorldPlatform): boolean {
  return MESSAGE_EDIT_EVENT_PLATFORMS.has(platform);
}

/**
 * Returns the platform's strict short passive-reply window in milliseconds when
 * the platform hard-expires passive `replyToMessageId` tokens within minutes
 * (e.g. QQ = 5 min), or `null` when no short cutoff applies.
 */
export function getPlatformPassiveReplyWindowMs(platform: WorldPlatform): number | null {
  const ttl = SHORT_PASSIVE_REPLY_WINDOW_MS[platform];
  return typeof ttl === "number" && ttl > 0 ? ttl : null;
}

/**
 * Single L3 source of truth for how many Agent-authored mid-turn milestone updates
 * may be flushed as separate IM messages during a single turn (reserving platform
 * reply-sequence headroom on strict-quota platforms like QQ).
 */
export function getPlatformInterimReplyBudget(platform: WorldPlatform): number {
  return INTERIM_REPLY_BUDGET_BY_PLATFORM[platform] ?? DEFAULT_INTERIM_REPLY_BUDGET;
}

const CAPABILITY_STATUS_LABELS: Readonly<Record<WorldScopeCapabilityItem["status"], string>> = {
  allowed: "可用",
  locked: "未开通",
  unsupported: "平台不支持",
};

/** Constructs a `WorldScopeCapabilityItem` with default localized `statusLabel`. */
export function makeCapabilityItem(
  item: Omit<WorldScopeCapabilityItem, "statusLabel"> & { statusLabel?: string },
): WorldScopeCapabilityItem {
  return {
    ...item,
    statusLabel: item.statusLabel ?? CAPABILITY_STATUS_LABELS[item.status],
  };
}

/** Constructs a platform-category capability gated on whether the scope is bound. */
export function makeBoundPlatformCapability(params: {
  key: string;
  label: string;
  isBound: boolean;
  allowedReason: string;
  lockedReason: string;
  unlockHint: string;
  alwaysShowUnlockHint?: boolean;
  ttlMs?: number;
}): WorldScopeCapabilityItem {
  const {
    key,
    label,
    isBound,
    allowedReason,
    lockedReason,
    unlockHint,
    alwaysShowUnlockHint,
    ttlMs,
  } = params;
  return makeCapabilityItem({
    key,
    label,
    category: "platform",
    status: isBound ? "allowed" : "locked",
    reason: isBound ? allowedReason : lockedReason,
    ...(alwaysShowUnlockHint || !isBound ? { unlockHint } : {}),
    ...(ttlMs !== undefined ? { ttlMs } : {}),
  });
}

function buildQqPlatformCapabilities(isBound: boolean): WorldScopeCapabilityItem[] {
  return [
    makeBoundPlatformCapability({
      key: "qq.group.state",
      label: "QQ 群能力状态核验",
      isBound,
      allowedReason: "可随运行态核验 QQ 群的消息接收范围与主动消息开关，防止静默失败。",
      lockedReason: "为该 QQ 群关联对话后即可自动启用群能力状态核验。",
      unlockHint: "先在「关联对话」中绑定该群并保持 QQ 机器人在线。",
    }),
  ];
}

function buildFeishuPlatformCapabilities(isBound: boolean): WorldScopeCapabilityItem[] {
  return [
    makeBoundPlatformCapability({
      key: "reaction.add",
      label: "飞书表情回应",
      isBound,
      allowedReason: "支持对群友发来的原消息贴表情回应（如已收到、处理完成）。",
      lockedReason: "关联对话后可对收到的飞书消息自动贴表情回应。",
      unlockHint: "先为该飞书群关联 AI 对话即可启用。",
      ttlMs: 60_000,
    }),
    makeBoundPlatformCapability({
      key: "feishu.card.update",
      label: "飞书 Markdown 卡片排版",
      isBound,
      allowedReason: "支持使用飞书 Markdown 卡片清晰呈现汇报摘要与代码清单。",
      lockedReason: "关联对话后自动启用飞书 Markdown 卡片排版。",
      unlockHint: "先为该飞书群关联 AI 对话即可启用。",
    }),
  ];
}

function buildTelegramPlatformCapabilities(
  isBound: boolean,
  chatKind: WorldChatKind,
): WorldScopeCapabilityItem[] {
  return [
    makeBoundPlatformCapability({
      key: "reaction.add",
      label: "Telegram 表情回应",
      isBound,
      allowedReason: "支持对原消息添加轻量表情回应以提示机器人已收到。",
      lockedReason: "关联对话后可启用消息表情回应。",
      unlockHint: "先为该聊天关联 AI 对话即可启用。",
    }),
    makeBoundPlatformCapability({
      key: "telegram.callback.answer",
      label: "Telegram 按钮回调应答",
      isBound,
      allowedReason: "支持即时应答内联按钮点击，避免客户端按钮一直转圈。",
      lockedReason: "关联对话后自动启用按钮回调应答。",
      unlockHint: "先为该聊天关联 AI 对话即可启用。",
    }),
    makeBoundPlatformCapability({
      key: "telegram.chat.info",
      label: "查询 Telegram 群与权限状态",
      isBound,
      allowedReason: "可实时查询群名、Forum 话题模式开关与机器人在群内的管理权限。",
      lockedReason: "关联对话后可随时核验 Telegram 群权限状态。",
      unlockHint: "先为该聊天关联 AI 对话即可启用。",
    }),
    makeCapabilityItem({
      key: "telegram.topic.create",
      label: "主动创建 Forum 话题",
      category: "platform",
      status: chatKind !== "group" ? "unsupported" : isBound ? "allowed" : "locked",
      reason:
        chatKind !== "group"
          ? "仅 Telegram 超级群聊（Forum）支持创建独立话题。"
          : isBound
            ? "可在群内主动创建新 Forum 话题并返回对应三层空间路径。"
            : "关联对话后可启用主动创建 Forum 话题能力。",
      ...(chatKind === "group" && !isBound
        ? { unlockHint: "先为该群关联 AI 对话并授予机器人 Manage Topics 权限。" }
        : {}),
    }),
    makeBoundPlatformCapability({
      key: "telegram.message.edit",
      label: "编辑已发消息",
      isBound,
      allowedReason: "支持原地修改机器人发出的消息内容。",
      lockedReason: "关联对话后可编辑机器人发出的消息。",
      unlockHint: "先为该聊天关联 AI 对话即可启用。",
    }),
    makeBoundPlatformCapability({
      key: "telegram.message.delete",
      label: "撤回消息",
      isBound,
      allowedReason: "支持撤回机器人发出的指定消息。",
      lockedReason: "关联对话后可撤回机器人发出的消息。",
      unlockHint: "先为该聊天关联 AI 对话即可启用。",
    }),
  ];
}

function buildDiscordPlatformCapabilities(
  isBound: boolean,
  chatKind: WorldChatKind,
): WorldScopeCapabilityItem[] {
  return [
    makeBoundPlatformCapability({
      key: "discord.defer",
      label: "Discord 交互延迟确认 (Defer)",
      isBound,
      allowedReason: "AI 思考超过 3 秒时会自动发送延迟确认，避免按钮交互超时报错。",
      lockedReason: "关联对话后自动启用 Discord 3 秒延迟确认保护。",
      unlockHint: "先为该频道关联 AI 对话即可启用。",
      ttlMs: 3_000,
    }),
    makeBoundPlatformCapability({
      key: "reaction.add",
      label: "Discord 表情回应",
      isBound,
      allowedReason: "支持对频道消息贴表情回应，直观提示处理进度。",
      lockedReason: "关联对话后可启用频道表情回应。",
      unlockHint: "先为该频道关联 AI 对话即可启用。",
      ttlMs: 60_000,
    }),
    makeBoundPlatformCapability({
      key: "discord.channel.info",
      label: "查询 Discord 频道与子区信息",
      isBound,
      allowedReason: "可实时查询当前频道或子线程的名称、父频道、慢速模式与归档状态。",
      lockedReason: "关联对话后可随时查询频道实时状态。",
      unlockHint: "先为该频道关联 AI 对话即可启用。",
    }),
    makeCapabilityItem({
      key: "discord.thread.create",
      label: "主动创建 Discord 子线程 (Thread)",
      category: "platform",
      status: chatKind !== "group" ? "unsupported" : isBound ? "allowed" : "locked",
      reason:
        chatKind !== "group"
          ? "仅 Discord 服务器频道支持创建子线程（Thread）。"
          : isBound
            ? "可在频道或指定消息下主动新建独立子帖，并返回三层空间路径。"
            : "关联对话后可启用主动创建子线程能力。",
      ...(chatKind === "group" && !isBound
        ? { unlockHint: "先为该频道关联 AI 对话并确认机器人有建帖权限。" }
        : {}),
    }),
    makeBoundPlatformCapability({
      key: "discord.message.edit",
      label: "编辑已发消息",
      isBound,
      allowedReason: "支持原地修改机器人发出的频道消息内容。",
      lockedReason: "关联对话后可编辑机器人发出的消息。",
      unlockHint: "先为该频道关联 AI 对话即可启用。",
    }),
    makeBoundPlatformCapability({
      key: "discord.message.delete",
      label: "撤回频道消息",
      isBound,
      allowedReason: "支持撤回机器人发出的指定消息。",
      lockedReason: "关联对话后可撤回机器人发出的消息。",
      unlockHint: "先为该频道关联 AI 对话即可启用。",
    }),
    makeBoundPlatformCapability({
      key: "discord.commands.sync",
      label: "同步 Discord 原生斜杠命令",
      isBound,
      allowedReason: "可将机器人支持的斜杠命令（Slash Commands）同步注册到服务器或全局，成员输入 / 即可呼出提示。",
      lockedReason: "关联对话后可同步注册 Discord 原生斜杠命令。",
      unlockHint: "确认机器人具备 applications.commands 权限并关联 AI 对话。",
    }),
  ];
}

function buildWechatPlatformCapabilities(isBound: boolean): WorldScopeCapabilityItem[] {
  return [
    makeBoundPlatformCapability({
      key: "wechat.window",
      label: "微信互动窗口保护",
      isBound,
      allowedReason: "自动监测微信互动窗口，仅在有效窗口内原处回复，防止触发风控拦截。",
      lockedReason: "关联对话后自动启用微信互动窗口保护机制。",
      unlockHint: "完成微信扫码登录并为该聊天关联 AI 对话。",
      ttlMs: 10 * 60_000,
    }),
  ];
}

function buildGithubPlatformCapabilities(isBound: boolean): WorldScopeCapabilityItem[] {
  return [
    makeBoundPlatformCapability({
      key: "github.issue.info",
      label: "查询 GitHub Issue / PR 详情",
      isBound,
      allowedReason: "可实时查询当前 Issue / PR 的标题、状态、标签、负责人与评论统计。",
      lockedReason: "关联对话后可随时查询 Issue / PR 实时状态。",
      unlockHint: "先为该 Issue / PR 关联 AI 对话即可启用。",
    }),
    makeBoundPlatformCapability({
      key: "github.repo.overview",
      label: "读取仓库概览与近期提交",
      isBound: true,
      allowedReason: "可只读获取仓库基础信息、最近提交记录与裁剪版 README（支持公开仓自动降级读取）。",
      lockedReason: "可只读获取仓库概览。",
      unlockHint: "传入 args: { repo: 'owner/repo' } 即可只读获取仓库概览。",
    }),
    makeBoundPlatformCapability({
      key: "github.pr.list",
      label: "列出仓库 Pull Request",
      isBound: true,
      allowedReason: "可按状态分页拉取紧凑版 PR 列表（不含大体积正文与机器人评论）。",
      lockedReason: "可拉取仓库 PR 列表。",
      unlockHint: "传入 args: { repo: 'owner/repo' } 即可拉取 PR 列表。",
    }),
    makeBoundPlatformCapability({
      key: "github.issue.list",
      label: "列出仓库 Issue",
      isBound: true,
      allowedReason: "可按状态与标签分页拉取紧凑版 Issue 列表（自动剔除 PR 条目）。",
      lockedReason: "可拉取仓库 Issue 列表。",
      unlockHint: "传入 args: { repo: 'owner/repo' } 即可拉取 Issue 列表。",
    }),
    makeBoundPlatformCapability({
      key: "github.pr.files",
      label: "读取 PR 代码改动与 Diff 补丁",
      isBound,
      allowedReason: "可只读拉取 PR 改动文件清单、增删统计与安全截断后的 Diff 补丁，辅助代码审查。",
      lockedReason: "关联对话后可拉取 PR 改动文件与 Diff 补丁。",
      unlockHint: "确认 GitHub App 具备 Pull requests: Read 权限并关联 AI 对话。",
    }),
    makeBoundPlatformCapability({
      key: "github.pr.checks",
      label: "查看 PR CI 检查与状态汇总",
      isBound,
      allowedReason: "可汇总 PR 最新提交的 Check Runs 与 Commit Status，快速定位失败或等待中的检查。",
      lockedReason: "关联对话后可实时查看 PR 的 CI 检查结果。",
      unlockHint: "确认 GitHub App 具备 Checks: Read 权限并关联 AI 对话。",
    }),
    makeBoundPlatformCapability({
      key: "github.issue.create",
      label: "创建仓库新 Issue",
      isBound,
      allowedReason: "支持在目标仓库直接创建新 Issue（含标题、正文、标签与负责人）并返回新空间路径。",
      lockedReason: "关联对话后可按指令在仓库中创建新 Issue。",
      unlockHint: "确认 GitHub App 具备 Issues: Read and write 权限并关联 AI 对话。",
    }),
    makeBoundPlatformCapability({
      key: "github.issue.state",
      label: "打开或关闭 Issue / PR",
      isBound,
      allowedReason: "支持修改当前 Issue / PR 的 open / closed 状态（可选 completed / not_planned / reopened 原因）。",
      lockedReason: "关联对话后可按指令打开或关闭 Issue / PR。",
      unlockHint: "确认 GitHub App 具备 Issues / Pull requests: Read and write 权限并关联 AI 对话。",
    }),
    makeBoundPlatformCapability({
      key: "github.label.add",
      label: "为 Issue / PR 添加标签",
      isBound,
      allowedReason: "支持自动或按指令为当前 Issue / PR 添加分类标签（如 world-triaged、bug）。",
      lockedReason: "关联对话后可调用标签能力辅助自动分诊。",
      unlockHint: "确认 GitHub App 具备 Issues: Read and write 权限并关联 AI 对话。",
    }),
    makeBoundPlatformCapability({
      key: "github.label.remove",
      label: "移除 Issue / PR 标签",
      isBound,
      allowedReason: "支持单个或批量移除当前 Issue / PR 上已过时的标签。",
      lockedReason: "关联对话后可按指令移除标签。",
      unlockHint: "确认 GitHub App 具备 Issues: Read and write 权限并关联 AI 对话。",
    }),
    makeBoundPlatformCapability({
      key: "github.assignees.set",
      label: "设置或清空 Issue / PR 负责人",
      isBound,
      allowedReason: "支持为当前 Issue / PR 指派或清空仓库负责人（assignees）。",
      lockedReason: "关联对话后可按指令指派负责人。",
      unlockHint: "确认 GitHub App 具备 Issues: Read and write 权限并关联 AI 对话。",
    }),
    makeBoundPlatformCapability({
      key: "github.pr.review",
      label: "提交 PR 代码审查评审",
      isBound,
      allowedReason: "支持提交 COMMENT / APPROVE / REQUEST_CHANGES 正式 PR 代码评审并附带行级建议。",
      lockedReason: "关联对话后可提交 PR 代码评审。",
      unlockHint: "确认 GitHub App 具备 Pull requests: Read and write 权限并关联 AI 对话。",
    }),
    makeBoundPlatformCapability({
      key: "github.pr.reviewers.request",
      label: "邀请 PR 代码审查人",
      isBound,
      allowedReason: "支持为 PR 指派个人或团队代码审查人（reviewers / team_reviewers）。",
      lockedReason: "关联对话后可按指令邀请 PR 审查人。",
      unlockHint: "确认 GitHub App 具备 Pull requests: Read and write 权限并关联 AI 对话。",
    }),
    makeBoundPlatformCapability({
      key: "github.pr.merge",
      label: "合并 Pull Request（需审批 + Contents 写权限）",
      isBound,
      allowedReason: "支持 squash / merge / rebase 合并 PR；执行前必须经过本机或 IM 审批确认，且要求 GitHub App 已开通 Contents: Read and write 与 Pull requests: Read and write 权限。",
      lockedReason: "关联对话并经过本机/IM 审批且开通 Contents: Read and write 权限后方可合并 PR。",
      unlockHint: "执行合并前需先通过本机审批面板或 IM /confirm 确认，并确保 GitHub App 已开通 Contents: Read and write 与 Pull requests: Read and write 权限。",
      alwaysShowUnlockHint: true,
    }),
    makeBoundPlatformCapability({
      key: "github.discussion.answer",
      label: "标记 Discussion 最佳答案",
      isBound,
      allowedReason: "支持在 Q&A 类型的 GitHub Discussion 中将指定评论标记为已采纳的最佳答案。",
      lockedReason: "关联对话后可标记 Discussion 最佳答案。",
      unlockHint: "确认仓库已开启 Discussions 且 GitHub App 具备 Discussions: Read and write 权限。",
    }),
    makeBoundPlatformCapability({
      key: "reaction.add",
      label: "GitHub 表情回应",
      isBound,
      allowedReason: "支持对普通评论、PR 代码行评或主楼添加 👍(+1)、👀(eyes)、🚀(rocket)、❤️(heart) 等原生表情回应。",
      lockedReason: "关联对话后可对 Issue / PR 评论添加表情回应。",
      unlockHint: "先为该 Issue / PR 关联 AI 对话即可启用。",
    }),
  ];
}

/** Builds platform-specific capability rows for a given platform and chat kind. */
export function buildPlatformSpecificCapabilities(
  platform: WorldPlatform,
  chatKind: WorldChatKind,
  isBound: boolean,
): WorldScopeCapabilityItem[] {
  switch (platform) {
    case "qq":
      return buildQqPlatformCapabilities(isBound);
    case "feishu":
      return buildFeishuPlatformCapabilities(isBound);
    case "telegram":
      return buildTelegramPlatformCapabilities(isBound, chatKind);
    case "discord":
      return buildDiscordPlatformCapabilities(isBound, chatKind);
    case "wechat":
      return buildWechatPlatformCapabilities(isBound);
    case "github":
      return buildGithubPlatformCapabilities(isBound);
    default:
      return [];
  }
}
