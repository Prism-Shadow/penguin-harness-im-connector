/**
 * Feishu platform setup guide, capability catalog, prompt examples, and manifest.
 */

import type { WorldPlatformManifest, WorldPlatformSetupGuide } from "../../shared/vocabulary.js";

export const FEISHU_SETUP_GUIDE: WorldPlatformSetupGuide = {
  displayName: "飞书机器人",
  tagline: "填入飞书应用的 App ID 和 App Secret，长连接直连无需公网域名",
  helpUrl: "https://open.feishu.cn/app",
  helpLabel: "打开飞书开放平台",
  supportsQrScan: false,
  quickstartSteps: [
    "在飞书开放平台新建企业自建应用并开启「机器人」能力，复制 App ID（cli_ 开头）和 App Secret。",
    "在「事件与回调」里选「使用长连接接收事件」，并订阅接收消息事件（im.message.receive_v1）。",
    "在下方填入密钥并保存，把机器人拉进飞书群发一句话，群聊就会自动出现在列表里。",
  ],
  fields: [
    {
      key: "appId",
      label: "App ID",
      placeholder: "例如 cli_a1b2c3d4e5f6",
      hint: "在飞书开放平台 → 凭证与基础信息 中复制，通常以 cli_ 开头。",
      required: true,
      secret: false,
    },
    {
      key: "appSecret",
      label: "App Secret",
      placeholder: "粘贴飞书应用的 App Secret",
      hint: "妥善保管，系统不会把密钥明文写进公开元数据。",
      required: true,
      secret: true,
    },
  ],
  checklist: [
    {
      id: "feishu-ws",
      title: "已切换为长连接接收事件",
      detail: "在飞书后台「事件与回调」选择长连接模式，本机即可直接收消息，无需公网服务器。",
    },
    {
      id: "feishu-publish",
      title: "已发布应用版本并授权群消息权限",
      detail: "修改权限后记得点一次「创建版本并发布」，群里才能正常收发消息。",
    },
  ],
  troubleshooting: [
    {
      symptom: "飞书群里发消息，这边看不到新群",
      cause: "未订阅 im.message.receive_v1 事件，或应用修改权限后还没发布版本。",
      fix: "到飞书开放平台确认事件订阅已保存，并发布一个新版本。",
    },
    {
      symptom: "机器人能收消息但发不出回复",
      cause: "缺少发送消息权限（im:message:send_as_bot）。",
      fix: "在飞书权限管理勾选发送消息权限后重新发布应用。",
    },
  ],
  friendlyHint: "支持飞书群聊、私聊与话题回复，保存后直接去群里给它发句话即可自动发现该群。",
  capabilitiesSummary: [
    "支持长连接免公网",
    "支持 live_edit 流式卡片与停止按钮",
    "支持引用追问、富文本多图与合并转发解析",
  ],
  capabilityCatalog: [
    {
      key: "receive",
      label: "接收飞书群聊与话题消息",
      category: "core",
      description: "通过长连接免公网直接接收飞书私聊、群聊以及群内独立话题串消息。",
      unlockSteps: "在飞书后台选择长连接接收事件并订阅 im.message.receive_v1，然后发布应用版本。",
    },
    {
      key: "reply",
      label: "原处与话题内回复",
      category: "core",
      description: "将 AI 回复精准发回原群或对应话题串，支持 Markdown 清晰排版。",
      unlockSteps: "确认应用已开通发送消息权限（im:message:send_as_bot）并发布版本。",
    },
    {
      key: "send",
      label: "主动发消息到群",
      category: "optional",
      description: "允许 AI 主动向飞书根群聊发送日报、提醒或会议纪要（话题子串请使用原处回复）。",
      unlockSteps: "在「回复规则」中将发回方式切换为「独立主动发送」。",
    },
    {
      key: "local_history",
      label: "本机聊天记录",
      category: "optional",
      description: "按群或按话题单独开启，只在本地保留近期聊天记录，便于 AI 随时回顾。",
      unlockSteps: "在「本机记录」打开开关即可记录。",
    },
    {
      key: "topic",
      label: "群内话题串（Thread）隔离",
      category: "optional",
      description: "把同一个飞书群里的不同话题串分别绑定到不同 AI 对话，互不干扰。",
      unlockSteps: "在飞书群话题内 @ 机器人即可自动识别为独立话题空间。",
    },
    {
      key: "reaction.add",
      label: "飞书表情回应",
      category: "platform",
      description: "对收到的群消息贴上表情回应（如已收到、处理完成），沟通更自然。",
      unlockSteps: "在飞书权限管理开启消息表情回应权限并关联对话即可使用。",
    },
    {
      key: "feishu.card.update",
      label: "飞书交互卡片与 live_edit 流式进度",
      category: "platform",
      description: "支持发送结构化 Markdown 卡片、live_edit 流式进度卡片原地刷新并保留停止按钮，以及审批回调。",
      unlockSteps: "关联 AI 对话后自动启用。",
    },
    {
      key: "feishu.message.delete",
      label: "撤回机器人消息",
      category: "platform",
      description: "支持撤回机器人发出的临时进度卡片或过期消息，保持群聊版面整洁。",
      unlockSteps: "在飞书开放平台权限管理开通撤回消息权限（im:message:recall）并发布应用版本。",
    },
    {
      key: "feishu.chat.members",
      label: "查询群成员姓名",
      category: "platform",
      description: "拉取飞书群成员名单并解析发言者中文姓名，提升引用追问与合并转发上下文可读性。",
      unlockSteps: "在飞书开放平台权限管理开通获取群组信息权限（im:chat:readonly）并发布应用版本。",
    },
  ],
  promptExamples: [
    {
      id: "feishu-history",
      title: "查飞书群刚才聊了什么",
      subtitle: "提取本机记录里的关键讨论与待办",
      prompt: "帮我查一下这个群刚才聊了什么，列出关键结论和待办事项。",
      category: "history",
    },
    {
      id: "feishu-reopen",
      title: "帮这个群重开新对话",
      subtitle: "开启新会话，旧讨论记录留在原会话",
      prompt: "帮这个群重开一个新对话，我们开始聊下一个需求评审。",
      category: "reopen",
    },
    {
      id: "feishu-capabilities",
      title: "看看这个群能用哪些能力",
      subtitle: "检查话题隔离、表情回应和主动发消息状态",
      prompt: "看看这个群现在开通了哪些飞书能力，表情回应和本机记录都开了吗？",
      category: "capabilities",
    },
    {
      id: "feishu-share",
      title: "申请把两个飞书群共享对话",
      subtitle: "走本机审批，安全同步两个项目群的上下文",
      prompt: "帮我申请把这个群和另一个研发群合并共享上下文，请先走本机审批。",
      category: "share",
    },
    {
      id: "feishu-send",
      title: "生成飞书群日报并发送",
      subtitle: "整理今日进展为清晰的分点播报",
      prompt: "把今天完成的事情整理成一份飞书群播报卡片内容，发到这个群里。",
      category: "send",
    },
  ],
};

export const FEISHU_PLATFORM_MANIFEST: WorldPlatformManifest = {
  platform: "feishu",
  adapter: "feishu-receiver",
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
    "feishu.card.update",
    "feishu.message.delete",
    "feishu.chat.members",
  ],
  dynamicConditions: {
    reply: "支持原处话题回复、live_edit 流式卡片、引用追问与合并转发解析",
    send: "支持群内与私聊（含 open_id）主动发送",
    "feishu.message.delete": "需开通 im:message:recall 权限以撤回机器人消息",
    "feishu.chat.members": "需开通 im:chat:readonly 权限以解析群成员姓名",
  },
  setupGuide: FEISHU_SETUP_GUIDE,
};
