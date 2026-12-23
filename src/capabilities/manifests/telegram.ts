/**
 * Telegram platform setup guide, capability catalog, prompt examples, and manifest.
 */

import type { WorldPlatformManifest, WorldPlatformSetupGuide } from "../../shared/vocabulary.js";

export const TELEGRAM_SETUP_GUIDE: WorldPlatformSetupGuide = {
  displayName: "Telegram 机器人",
  tagline: "找 @BotFather 领一串 Bot Token，粘贴进来就能和群里聊天",
  helpUrl: "https://t.me/BotFather",
  helpLabel: "打开 @BotFather",
  supportsQrScan: false,
  quickstartSteps: [
    "在 Telegram 里找 @BotFather 发送 /newbot，按提示起个名字就能拿到一串 Bot Token。",
    "把 Bot Token 粘贴到下方输入框，点「测试连接」检查格式，然后保存。",
    "把机器人拉进群或直接私聊它发一句话，聊天就会自动出现在「我的机器人与群」里。",
  ],
  fields: [
    {
      key: "botToken",
      label: "Bot Token",
      placeholder: "例如 123456789:AAHxxxxxxxxxxxxxxxxxxxxxxxx",
      hint: "格式为「一串数字:字母和符号」，中间带英文冒号。",
      required: true,
      secret: true,
    },
  ],
  checklist: [
    {
      id: "tg-privacy",
      title: "如需全量看群消息，记得关闭隐私模式",
      detail: "给 @BotFather 发 /setprivacy 选择你的机器人并设为 Disable，群里不用 @ 也能看到消息。",
    },
    {
      id: "tg-network",
      title: "确认本机可以访问 Telegram API",
      detail: "如处于受限网络环境，请先配置好可用的代理。",
    },
  ],
  troubleshooting: [
    {
      symptom: "提示 Bot Token 格式不对",
      cause: "漏复制了前面的数字 ID 或中间的冒号，或者复制了多余换行。",
      fix: "回到 @BotFather 用 /mybots 重新复制完整的 Token（形如 123456789:AAH...）。",
    },
    {
      symptom: "群里不 @ 就看不到消息",
      cause: "Telegram 默认开启了群组隐私模式。",
      fix: "向 @BotFather 发送 /setprivacy → Disable，并把机器人重新拉入群即可。",
    },
  ],
  friendlyHint: "支持普通群、超级群和 Forum 话题，保存后发一句话就能自动识别，无需手填负号群 ID。",
  capabilitiesSummary: ["支持私聊、群聊与话题", "支持自由主动发送", "支持交互按钮与命令"],
  capabilityCatalog: [
    {
      key: "receive",
      label: "接收私聊、群聊与话题消息",
      category: "core",
      description: "自动识别 @ 提及、引用回复与 Forum 话题消息。",
      unlockSteps: "粘贴 @BotFather 给的 Bot Token 并为该聊天关联对话；若要看全群消息需关闭隐私模式。",
    },
    {
      key: "reply",
      label: "原处回复",
      category: "core",
      description: "AI 回复会准确落回对应的群聊或 Forum 话题内。",
      unlockSteps: "确保回复规则中的发回方式为「回复原处」。",
    },
    {
      key: "send",
      label: "主动发消息",
      category: "optional",
      description: "支持随时向私聊、群聊或指定 Forum 话题主动发送提醒与汇总。",
      unlockSteps: "在「回复规则」中将发回方式切换为「独立主动发送」。",
    },
    {
      key: "local_history",
      label: "本机聊天记录",
      category: "optional",
      description: "自愿开启后在本地缓存近期消息，方便 AI 快速回看群聊上下文。",
      unlockSteps: "在「本机记录」打开开关即可记录。",
    },
    {
      key: "topic",
      label: "Forum 话题独立隔离",
      category: "optional",
      description: "把 Telegram 超级群中的每个话题分别绑定到独立 AI 对话，彻底不串题。",
      unlockSteps: "在目标话题里发一句 @机器人，系统会自动识别该话题。",
    },
    {
      key: "reaction.add",
      label: "表情回应",
      category: "platform",
      description: "给群友消息贴上轻量表情，提示机器人已收到。",
      unlockSteps: "关联 AI 对话后即可使用。",
    },
    {
      key: "telegram.callback.answer",
      label: "内联按钮回调应答",
      category: "platform",
      description: "响应群内审批或快捷操作按钮，及时反馈结果。",
      unlockSteps: "关联 AI 对话后自动启用。",
    },
    {
      key: "telegram.chat.info",
      label: "查询群聊与权限信息",
      category: "platform",
      description: "实时查询当前 Telegram 群名称、是否开启 Forum 话题模式以及机器人管理权限。",
      unlockSteps: "接入机器人并关联对话后即可随时查询。",
    },
    {
      key: "telegram.topic.create",
      label: "主动创建 Forum 话题",
      category: "platform",
      description: "在开启话题模式的 Telegram 超级群内新建独立话题并返回三层空间路径。",
      unlockSteps: "将机器人设为超级群管理员并勾选 Manage Topics 权限。",
    },
    {
      key: "telegram.message.edit",
      label: "编辑已发消息",
      category: "platform",
      description: "原地更新机器人发出的状态通知或回复内容，避免刷屏。",
      unlockSteps: "关联 AI 对话后即可对机器人消息调用。",
    },
    {
      key: "telegram.message.delete",
      label: "撤回消息",
      category: "platform",
      description: "删除机器人自己发出的消息（拥有删消息管理权限时也可清理指定消息）。",
      unlockSteps: "关联 AI 对话后即可调用。",
    },
  ],
  promptExamples: [
    {
      id: "tg-history",
      title: "查群里刚才聊了什么",
      subtitle: "总结本机记录里的近期群聊重点",
      prompt: "帮我查一下这个群刚才聊了什么，挑出最重要的 3 件事告诉我。",
      category: "history",
    },
    {
      id: "tg-reopen",
      title: "帮这个群重开新对话",
      subtitle: "开启干净的新上下文，保留旧记忆",
      prompt: "帮这个群重开一个新对话，之前的聊天记录留着以后查。",
      category: "reopen",
    },
    {
      id: "tg-capabilities",
      title: "看看这个群能用哪些能力",
      subtitle: "检查隐私模式、话题隔离与主动发送状态",
      prompt: "帮我检查一下这个群现在能用哪些能力，哪些还没打开？",
      category: "capabilities",
    },
    {
      id: "tg-share",
      title: "申请把两个群合并共享对话",
      subtitle: "发起本机审批，让两个群共享 AI 记忆",
      prompt: "申请把这个群和另一个群合并共享同一个 AI 对话，请帮我提交本机审批。",
      category: "share",
    },
    {
      id: "tg-send",
      title: "主动发一条总结到群里",
      subtitle: "草拟简洁公告并按规则发往当前群/话题",
      prompt: "请帮我写一段简短的版本更新说明，发到这个群里通知大家。",
      category: "send",
    },
  ],
};

export const TELEGRAM_PLATFORM_MANIFEST: WorldPlatformManifest = {
  platform: "telegram",
  adapter: "telegram-receiver",
  readOnly: false,
  supportedResources: [
    { kind: "private", maxDepth: 1 },
    { kind: "group", maxDepth: 2, segmentKinds: ["topic", "thread"] },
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
    "telegram.callback.answer",
    "telegram.chat.info",
    "telegram.topic.create",
    "telegram.message.edit",
    "telegram.message.delete",
  ],
  dynamicConditions: {
    observe: "群聊全量观察需在 @BotFather 关闭隐私模式（/setprivacy → Disable）",
  },
  setupGuide: TELEGRAM_SETUP_GUIDE,
};
