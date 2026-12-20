/**
 * Discord platform setup guide, capability catalog, prompt examples, and manifest.
 *
 * Declares:
 * - Bot Token & Message Content Intent onboarding steps, checklist, and troubleshooting tips
 * - Channel/thread messaging, native interaction button approvals, and slash-command capabilities
 * - Canonical `DISCORD_PLATFORM_MANIFEST` consumed by compatibility checks and the explain engine
 */

import type { WorldPlatformManifest, WorldPlatformSetupGuide } from "../../shared/vocabulary.js";

/** User-facing Discord bot setup wizard metadata, troubleshooting tips, and capability catalog. */
export const DISCORD_SETUP_GUIDE: WorldPlatformSetupGuide = {
  displayName: "Discord 机器人",
  tagline: "在 Discord 开发者后台复制 Bot Token，并打开 Message Content Intent",
  helpUrl: "https://discord.com/developers/applications",
  helpLabel: "打开 Discord 开发者后台",
  supportsQrScan: false,
  quickstartSteps: [
    "打开 Discord 开发者后台创建应用，进入 Bot 页面复制 Bot Token，并开启 Message Content Intent。",
    "在 OAuth2 → URL Generator 勾选 bot 权限，把机器人邀请进你的服务器频道。",
    "把机器人 ID 和 Bot Token 填到下方保存，去频道里给它发一句话就会自动出现。",
  ],
  // Credential fields collected in the Discord setup wizard (Bot Token is stored in 0600 vault)
  fields: [
    {
      key: "appId",
      label: "Application ID（可选）",
      placeholder: "例如 123456789012345678",
      hint: "可在 General Information 页面复制，不填也会自动使用上方的机器人编号。",
      required: false,
      secret: false,
    },
    {
      key: "botToken",
      label: "Bot Token",
      placeholder: "粘贴 Discord Bot Token",
      hint: "在 Bot 页面点 Reset Token 获取；绝不会明文写入公开配置。",
      required: true,
      secret: true,
    },
  ],
  // Required Gateway intents and server channel permissions before starting the bot
  checklist: [
    {
      id: "dc-intent",
      title: "已开启 Message Content Intent",
      detail: "在 Discord 开发者后台 → Bot → Privileged Gateway Intents 中打开 Message Content Intent。",
    },
    {
      id: "dc-channel-perm",
      title: "机器人在目标频道有读取与发言权限",
      detail: "确认频道权限里允许机器人 View Channel 和 Send Messages。",
    },
  ],
  // Frequent Discord gateway intent and interaction-token expiry troubleshooting items
  troubleshooting: [
    {
      symptom: "机器人能收到消息但内容是空的",
      cause: "没有开启 Message Content Intent。",
      fix: "进入 Discord Developer Portal → Bot 页面打开 Message Content Intent 并保存。",
    },
    {
      symptom: "点击交互按钮提示超时",
      cause: "Discord 交互回调有 15 分钟有效期限制。",
      fix: "超时后可直接在频道发送 /confirm 或回到本机面板点击审批。",
    },
  ],
  friendlyHint: "支持服务器频道与子区（Thread），保存后在频道里 @ 机器人发句话即可自动发现。",
  capabilitiesSummary: ["支持频道与子区对话", "支持按钮审批交互", "支持主动推送与回复"],
  // Capability catalog surfaced in channel/thread detail views
  capabilityCatalog: [
    {
      key: "receive",
      label: "接收频道与子区消息",
      category: "core",
      description: "接收服务器文字频道与子区（Thread）中的 @ 提及或全量消息。",
      unlockSteps: "在 Discord 开发者后台开启 Message Content Intent，并在本机为频道关联对话。",
    },
    {
      key: "reply",
      label: "原处频道回复",
      category: "core",
      description: "将 AI 回答直接发回原频道或子区，超长内容可自动分段避免 2000 字截断。",
      unlockSteps: "确保回复规则中发回方式为「回复原处」，需要时可勾选长消息分段。",
    },
    {
      key: "send",
      label: "主动推送到频道",
      category: "optional",
      description: "支持 AI 主动在频道播报构建结果、提醒或总结。",
      unlockSteps: "在「回复规则」中将发回方式切换为「独立主动发送」。",
    },
    {
      key: "local_history",
      label: "本机聊天记录",
      category: "optional",
      description: "按频道自愿开启本地记录，帮助 AI 快速回顾最近讨论。",
      unlockSteps: "在「本机记录」打开开关即可记录。",
    },
    {
      key: "interaction.created",
      label: "原生按钮交互审批",
      category: "optional",
      description: "支持在 Discord 频道直接点击按钮批准或拒绝敏感操作，自带防重复点击保护。",
      unlockSteps: "关联 AI 对话后自动支持。",
    },
    {
      key: "discord.defer",
      label: "3 秒交互延迟确认 (Defer)",
      category: "platform",
      description: "当 AI 思考较慢时自动向 Discord 发送延迟确认，防止按钮点击超时失败。",
      unlockSteps: "关联 AI 对话后自动启用。",
    },
    {
      key: "reaction.add",
      label: "频道表情回应",
      category: "platform",
      description: "支持对频道消息添加表情回应，直观提示处理状态。",
      unlockSteps: "确认机器人在频道有 Add Reactions 权限并关联对话。",
    },
    {
      key: "discord.channel.info",
      label: "查询频道与子区状态",
      category: "platform",
      description: "实时查询当前频道或子线程的名称、父频道、慢速模式与归档状态。",
      unlockSteps: "接入机器人并关联对话后即可随时查询。",
    },
    {
      key: "discord.thread.create",
      label: "主动创建子线程 (Thread)",
      category: "platform",
      description: "在当前服务器频道或指定消息下新建独立子帖，自动分配三层空间路径。",
      unlockSteps: "确认机器人在频道具备 Create Public/Private Threads 权限。",
    },
    {
      key: "discord.message.edit",
      label: "编辑已发消息",
      category: "platform",
      description: "原地更新机器人发出的回复或长任务进度，不额外刷屏。",
      unlockSteps: "关联 AI 对话后即可对机器人消息调用。",
    },
    {
      key: "discord.message.delete",
      label: "撤回频道消息",
      category: "platform",
      description: "撤回机器人已发出的消息（拥有 Manage Messages 时也可按需清理）。",
      unlockSteps: "关联 AI 对话后即可调用。",
    },
    {
      key: "discord.commands.sync",
      label: "同步 Discord 原生斜杠命令",
      category: "platform",
      description: "将机器人支持的斜杠命令（Slash Commands）同步到服务器或全局，成员输入 / 即可呼出提示与快捷操作。",
      unlockSteps: "确认机器人在服务器拥有 applications.commands 权限并关联 AI 对话即可同步。",
    },
  ],
  // Suggested user prompts for Discord channel collaboration and governance actions
  promptExamples: [
    {
      id: "dc-history",
      title: "查频道里刚才聊了什么",
      subtitle: "快速梳理本机记录中的频道讨论要点",
      prompt: "帮我查一下这个群刚才聊了什么，把大家的结论和待处理问题整理一下。",
      category: "history",
    },
    {
      id: "dc-reopen",
      title: "帮这个频道重开新对话",
      subtitle: "切到全新独立记忆，旧对话完整保留",
      prompt: "帮这个群重开一个新对话，准备开始新一轮讨论。",
      category: "reopen",
    },
    {
      id: "dc-capabilities",
      title: "看看这个频道能用哪些能力",
      subtitle: "查看按钮交互、延迟确认与主动推送状态",
      prompt: "看看这个群现在能用哪些 Discord 能力，还有哪些开关没开？",
      category: "capabilities",
    },
    {
      id: "dc-share",
      title: "申请两个频道共享对话",
      subtitle: "发起本机审批，让两个频道共享上下文",
      prompt: "我想申请把这个群和另一个频道合并共享对话，请帮我发起本机审批。",
      category: "share",
    },
    {
      id: "dc-send",
      title: "发一条频道播报",
      subtitle: "整理要点并按 2000 字分段安全发送",
      prompt: "请把这次发布的变更摘要整理清楚，发到这个群里同步给大家。",
      category: "send",
    },
  ],
};

/** Canonical capability manifest for the Discord Gateway v10 receiver adapter. */
export const DISCORD_PLATFORM_MANIFEST: WorldPlatformManifest = {
  platform: "discord",
  adapter: "discord-receiver",
  readOnly: false,
  supportedResources: [
    { kind: "private", maxDepth: 1 },
    { kind: "group", maxDepth: 2, segmentKinds: ["thread", "topic"] },
  ],
  supportedEvents: [
    {
      type: "message.created",
      versions: [1, 2],
      optionalFields: ["parts", "media"],
      matchFilters: ["mention", "message"],
    },
    {
      type: "interaction.created",
      versions: [2],
      optionalFields: ["viewVersion", "approvalId"],
      matchFilters: ["interaction"],
    },
  ],
  requiredActions: ["reply"],
  optionalActions: ["send", "history", "media.read"],
  platformSpecificActions: [
    "reaction.add",
    "discord.defer",
    "discord.channel.info",
    "discord.thread.create",
    "discord.message.edit",
    "discord.message.delete",
    "discord.commands.sync",
  ],
  dynamicConditions: {
    observe: "群聊全量观察需开启 Message Content Intent",
    "interaction.ack": "Discord 交互令牌需在 15 分钟内完成响应",
  },
  setupGuide: DISCORD_SETUP_GUIDE,
};
