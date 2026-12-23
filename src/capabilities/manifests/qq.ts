/**
 * QQ platform setup guide, capability catalog, prompt examples, and manifest.
 */

import type { WorldPlatformManifest, WorldPlatformSetupGuide } from "../../shared/vocabulary.js";

export const QQ_SETUP_GUIDE: WorldPlatformSetupGuide = {
  displayName: "QQ 机器人",
  tagline: "填好 App ID 和 App Secret，把机器人拉进 QQ 群里 @ 它就能聊",
  helpUrl: "https://q.qq.com/",
  helpLabel: "打开 QQ 开放平台后台",
  supportsQrScan: true,
  quickstartSteps: [
    "打开 QQ 开放平台创建机器人，复制 App ID 和 App Secret（也可以在「旧版单会话通道」直接扫码登录）。",
    "在下方填入机器人编号和密钥，先点「测试连接」确认没填错，再点击保存。",
    "去 QQ 群里 @ 机器人发一句话，这个群就会自动出现在「我的机器人与群」列表里。",
  ],
  fields: [
    {
      key: "appId",
      label: "App ID（机器人编号）",
      placeholder: "例如 102030405",
      hint: "在 QQ 开放平台 → 开发管理 中可以看到这串数字编号。",
      required: true,
      secret: false,
    },
    {
      key: "appSecret",
      label: "App Secret（机器人密钥）",
      placeholder: "粘贴完整的 App Secret",
      hint: "只在安全通道校验和保存，绝不会明文展示或写入公开配置。",
      required: true,
      secret: true,
    },
  ],
  checklist: [
    {
      id: "qq-group-at",
      title: "确认已开通群聊 @ 消息权限",
      detail: "在 QQ 开放平台检查机器人已开启群聊 @ 事件，否则群里 @ 它会收不到消息。",
    },
    {
      id: "qq-ip-or-ws",
      title: "确认连接方式或白名单已配置",
      detail: "如果平台提示 IP 白名单校验，请把本机出口 IP 加进后台白名单。",
    },
  ],
  troubleshooting: [
    {
      symptom: "在群里 @ 机器人没有反应",
      cause: "常见原因是群还没关联对话（出于安全默认不会自动回复），或机器人没拿到群聊 @ 权限。",
      fix: "先到「我的机器人与群」看群是否已出现并关联对话；若未出现，去 QQ 开放平台核对事件订阅。",
    },
    {
      symptom: "提示密钥验证失败",
      cause: "App ID 和 App Secret 填反，或复制时前后多带了空格。",
      fix: "重新在 QQ 开放平台复制 App Secret，确认没有多余空格后再点「测试连接」。",
    },
  ],
  friendlyHint: "真实 QQ 群不用手动填群号！保存机器人后，去群里 @ 它发一句话，群就会自动出现。",
  capabilitiesSummary: ["支持群聊 @ 回复", "支持私聊对话", "默认安全白名单，不乱插嘴"],
  capabilityCatalog: [
    {
      key: "receive",
      label: "接收群聊 @ 与私聊消息",
      category: "core",
      description: "在 QQ 群里 @ 机器人或直接私聊它时，消息会实时送入已关联的 AI 对话。",
      unlockSteps: "在 QQ 开放平台勾选群聊 @ 与私聊消息事件，并在本机为该群关联一个 AI 对话。",
    },
    {
      key: "reply",
      label: "原处快捷回复",
      category: "core",
      description: "AI 回复后会在原消息有效窗口内直接回复到 QQ 群或私聊，过期绝不静默群发。",
      unlockSteps: "确保回复规则中的发回方式为「回复原处」。",
    },
    {
      key: "send",
      label: "主动推送消息",
      category: "optional",
      description: "无需先收到消息即可向 QQ 群主动发送总结或提醒（受 QQ 平台主动消息额度与权限限制）。",
      unlockSteps: "在 QQ 开放平台确认已开通主动消息权限，并在「回复规则」中切换为「独立主动发送」。",
    },
    {
      key: "local_history",
      label: "本机聊天记录",
      category: "optional",
      description: "按群自愿开启，只保存在你自己的电脑里，方便让 AI 回顾群里刚才聊了什么。",
      unlockSteps: "在「本机记录」打开开关即可记录。",
    },
    {
      key: "media.read",
      label: "读取图片与语音附件",
      category: "optional",
      description: "在原消息有效期内读取群友发来的图片、语音转写与文件附件。",
      unlockSteps: "关联 AI 对话后自动启用。",
    },
    {
      key: "qq.group.state",
      label: "QQ 群能力状态核验",
      category: "platform",
      description: "自动核验 QQ 群的接收范围与主动消息开关，提前提示哪些能力尚未开通。",
      unlockSteps: "保持 QQ 机器人在线并关联目标群后自动生效。",
    },
  ],
  promptExamples: [
    {
      id: "qq-history",
      title: "查群里刚才聊了什么",
      subtitle: "快速汇总本机记录中的近期群聊要点",
      prompt: "帮我查一下这个群刚才聊了什么，用 3 条要点总结一下。",
      category: "history",
    },
    {
      id: "qq-reopen",
      title: "帮这个群重开新对话",
      subtitle: "切换全新独立记忆，旧记录完整保留",
      prompt: "帮这个群重开一个全新的独立对话，以前的记录保留着别删。",
      category: "reopen",
    },
    {
      id: "qq-capabilities",
      title: "看看这个群能用哪些能力",
      subtitle: "盘点当前哪些能力已可用、哪些待开通",
      prompt: "帮我看看这个群现在能用哪些能力，还有哪些权限没开通？",
      category: "capabilities",
    },
    {
      id: "qq-share",
      title: "申请把两个群合并共享对话",
      subtitle: "发起本机审批，让两个群共享上下文记忆",
      prompt: "我想申请把这个群和另一个测试群合并共享同一个 AI 对话，请先帮我发起本机审批。",
      category: "share",
    },
    {
      id: "qq-send",
      title: "整理今日进展准备发到群里",
      subtitle: "先在对话里起草要点，确认后再发往 QQ 群",
      prompt: "请帮我把今天的工作进展整理成一段简洁的 QQ 群公告，先给我看一下再发送。",
      category: "send",
    },
  ],
};

export const QQ_PLATFORM_MANIFEST: WorldPlatformManifest = {
  platform: "qq",
  adapter: "qq-receiver",
  readOnly: false,
  supportedResources: [
    { kind: "private", maxDepth: 1 },
    { kind: "group", maxDepth: 1 },
  ],
  supportedEvents: [
    {
      type: "message.created",
      versions: [1],
      optionalFields: ["parts", "media"],
      matchFilters: ["mention", "message"],
    },
  ],
  requiredActions: ["reply"],
  optionalActions: ["media.read"],
  platformSpecificActions: ["qq.group.state"],
  dynamicConditions: {
    reply: "被动回复需在平台原消息时间窗口内完成",
    send: "QQ 群聊受平台主动推送窗口限制，默认需原处回复",
  },
  setupGuide: QQ_SETUP_GUIDE,
};
