/**
 * WeChat platform setup guide, capability catalog, prompt examples, and manifest.
 */

import type { WorldPlatformManifest, WorldPlatformSetupGuide } from "../../shared/vocabulary.js";

export const WECHAT_SETUP_GUIDE: WorldPlatformSetupGuide = {
  displayName: "微信机器人",
  tagline: "扫码登录微信通道，在私聊或互动窗口内随时和助手对话",
  helpUrl: "https://open.weixin.qq.com/",
  helpLabel: "了解微信通道说明",
  supportsQrScan: true,
  quickstartSteps: [
    "点击切换至「旧版单会话通道」或使用微信扫码入口完成账号登录。",
    "回到这里确认机器人在线状态，设置好默认是否自动建会话。",
    "给微信机器人发一条消息，聊天就会自动出现在列表中，按需关联 AI 对话即可。",
  ],
  fields: [
    {
      key: "token",
      label: "登录凭证 / Token（扫码模式可留空）",
      placeholder: "若已通过扫码登录可留空",
      hint: "微信通道优先推荐直接扫码绑定，也可手动填入已有凭证。",
      required: false,
      secret: true,
    },
  ],
  checklist: [
    {
      id: "wx-scan",
      title: "已完成微信扫码登录",
      detail: "若尚未扫码，请先通过「旧版单会话通道」的微信二维码完成登录授权。",
    },
  ],
  troubleshooting: [
    {
      symptom: "主动发消息被拦截或发送失败",
      cause: "微信对非互动窗口内的主动推送有时间限制。",
      fix: "建议在回复规则中使用「回复原处」，并在收到消息后及时回复。",
    },
  ],
  friendlyHint: "微信机器人默认推荐扫码登录，并优先使用原处回复模式以符合平台窗口限制。",
  capabilitiesSummary: ["支持微信扫码登录", "支持私聊与群聊回复", "默认安全白名单保护"],
  capabilityCatalog: [
    {
      key: "receive",
      label: "接收微信消息",
      category: "core",
      description: "扫码登录后自动接收微信私聊或群聊消息，新聊天默认进入安全白名单。",
      unlockSteps: "在「添加机器人」里扫码完成微信登录，再为聊天关联 AI 对话。",
    },
    {
      key: "reply",
      label: "互动窗口内原处回复",
      category: "core",
      description: "收到消息后在微信互动有效窗口内及时回复原处，符合平台规范。",
      unlockSteps: "保持回复规则中的发回方式为「回复原处」。",
    },
    {
      key: "send",
      label: "主动发消息（受窗口限制）",
      category: "optional",
      description: "微信对非互动窗口内的主动推送有严格限制，默认关闭以防触发拦截。",
      unlockSteps: "建议在收到消息后的互动窗口内通过「回复原处」及时回应。",
    },
    {
      key: "local_history",
      label: "本机聊天记录",
      category: "optional",
      description: "按聊天单独开启本地缓存，方便回顾近期对话要点。",
      unlockSteps: "在「本机记录」打开开关即可记录。",
    },
    {
      key: "wechat.window",
      label: "微信互动窗口保护",
      category: "platform",
      description: "自动识别互动窗口状态，避免在窗口过期后盲目重试造成风控。",
      unlockSteps: "扫码登录并关联对话后自动生效。",
    },
  ],
  promptExamples: [
    {
      id: "wx-history",
      title: "查刚才聊了什么",
      subtitle: "整理本机记录里的近期对话要点",
      prompt: "帮我查一下这个群刚才聊了什么，整理成简短要点。",
      category: "history",
    },
    {
      id: "wx-reopen",
      title: "帮这个聊天重开新对话",
      subtitle: "切换到干净的新上下文，保留旧记录",
      prompt: "帮这个群重开一个新对话，以前的记录保留好。",
      category: "reopen",
    },
    {
      id: "wx-capabilities",
      title: "看看现在能用哪些能力",
      subtitle: "了解微信窗口限制与当前已开启的能力",
      prompt: "帮我看看这个群现在能用哪些能力，哪些受微信限制不能用？",
      category: "capabilities",
    },
    {
      id: "wx-share",
      title: "申请两个群共享对话",
      subtitle: "发起本机审批，安全合并两个群的上下文",
      prompt: "我想申请把这个群和另一个微信群合并共享对话，请帮我发起本机审批。",
      category: "share",
    },
  ],
};

export const WECHAT_PLATFORM_MANIFEST: WorldPlatformManifest = {
  platform: "wechat",
  adapter: "wechat-connector",
  readOnly: false,
  supportedResources: [
    { kind: "private", maxDepth: 1 },
    { kind: "group", maxDepth: 1 },
  ],
  supportedEvents: [
    {
      type: "message.created",
      versions: [1],
      optionalFields: ["media"],
      matchFilters: ["mention", "message"],
    },
  ],
  requiredActions: ["reply"],
  optionalActions: [],
  platformSpecificActions: [],
  dynamicConditions: {
    send: "微信受互动窗口限制，主动消息可能被拦截",
  },
  setupGuide: WECHAT_SETUP_GUIDE,
};
