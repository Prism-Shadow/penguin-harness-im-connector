/**
 * Pure platform setup guide fallbacks & credential/bot-ID extraction helpers
 * for `WorldSetupWizard`.
 */
import type {
  WorldAccountCredentialsInput,
  WorldOverviewResponse,
  WorldPlatform,
  WorldPlatformSetupGuide,
} from "../../../shared/vocabulary.js";

export type WizardPlatform = WorldPlatform;
export type QQAuthMode = "qr" | "manual";

export const FALLBACK_GUIDES: Readonly<Record<WizardPlatform, WorldPlatformSetupGuide>> = {
  qq: {
    displayName: "QQ",
    tagline: "支持 QQ 群里被 @ 回复与私聊，最适合日常中文群聊协同",
    helpUrl: "https://q.qq.com/",
    helpLabel: "前往开放平台获取密钥 ↗",
    supportsQrScan: true,
    quickstartSteps: [
      "打开 QQ 开放平台创建一个机器人，复制 App ID 和 App Secret",
      "把 App ID 和 App Secret 填在下面，点「先测试连接」确认没填错",
      "保存后把机器人拉进 QQ 群并 @ 它说句话，群就会自动出现在列表里",
    ],
    fields: [
      {
        key: "appId",
        label: "QQ 机器人 App ID",
        placeholder: "例如：102030405",
        hint: "一串数字，在 QQ 开放平台 → 开发设置中复制",
        required: true,
      },
      {
        key: "appSecret",
        label: "QQ 机器人 App Secret（密钥）",
        placeholder: "粘贴 App Secret",
        hint: "仅保存在本机，用于让你的电脑登录机器人",
        required: false,
        secret: true,
      },
    ],
    checklist: [
      {
        id: "qq-app",
        title: "已拿到 QQ 机器人的 App ID 与 App Secret",
        detail: "在 QQ 开放平台 → 开发设置页面即可查看。",
      },
      {
        id: "qq-group",
        title: "已把机器人加进测试群或沙箱环境",
        detail: "加群后在群里 @ 机器人发一句“你好”即可自动发现该群。",
      },
    ],
    troubleshooting: [
      {
        symptom: "群里 @ 机器人没有反应",
        cause: "机器人还未加入沙箱群，或 App Secret 填写有误。",
        fix: "点「先测试连接」确认密钥通过，再检查 QQ 开放平台是否已配置测试群。",
      },
      {
        symptom: "提示「回复已过期」",
        cause: "AI 思考时间超过了 QQ 被动回复的有效时间窗口。",
        fix: "这是平台规则限制，重新 @ 机器人问一次即可，系统不会乱发消息。",
      },
    ],
    friendlyHint: "QQ 群里只有被 @ 时才会唤醒 AI，平时不会乱插嘴，非常省心。",
    capabilitiesSummary: ["群内被 @ 回复", "支持语音参考转写", "自动防乱发"],
  },
  feishu: {
    displayName: "飞书",
    tagline: "长连接免公网服务器，支持群聊全员阅读与漂亮排版回复",
    helpUrl: "https://open.feishu.cn/app",
    helpLabel: "前往开放平台获取密钥 ↗",
    supportsQrScan: false,
    quickstartSteps: [
      "在飞书开放平台新建自建应用，添加「机器人」能力，复制 App ID 和 App Secret",
      "事件接收方式选「使用长连接接收事件」，勾选接收消息事件并发布应用版本",
      "填好下面信息并测试连接，把机器人拉进飞书群发一句话即可自动出现",
    ],
    fields: [
      {
        key: "appId",
        label: "飞书应用 App ID",
        placeholder: "例如：cli_a1b2c3d4e5",
        hint: "以 cli_ 开头，在「凭证与基础信息」中复制",
        required: true,
      },
      {
        key: "appSecret",
        label: "飞书应用 App Secret（密钥）",
        placeholder: "粘贴 App Secret",
        hint: "仅保存在本机，用于建立飞书长连接",
        required: false,
        secret: true,
      },
    ],
    checklist: [
      {
        id: "fs-bot",
        title: "已为应用开启「机器人」能力",
        detail: "应用能力 → 添加机器人。",
      },
      {
        id: "fs-event",
        title: "已选「长连接接收事件」并订阅接收消息事件",
        detail: "事件与回调中勾选 im.message.receive_v1，不需要公网域名。",
      },
      {
        id: "fs-perm",
        title: "已开通收发群消息权限并发布了应用版本",
        detail: "改完权限记得点一次「创建版本并发布」才会生效。",
      },
    ],
    troubleshooting: [
      {
        symptom: "连接正常但群里说话没反应",
        cause: "修改权限或事件订阅后忘记发布新版本。",
        fix: "回到飞书开放平台 → 版本管理与发布，发布一个新版本即可。",
      },
    ],
    friendlyHint: "飞书使用长连接收消息，不需要买云服务器，在自己电脑上就能直接用。",
    capabilitiesSummary: ["免公网长连接", "可主动发消息", "漂亮卡片排版"],
  },
  telegram: {
    displayName: "Telegram",
    tagline: "支持私聊、群组以及论坛话题（Topics）分话题聊天",
    helpUrl: "https://t.me/BotFather",
    helpLabel: "前往 @BotFather 获取密钥 ↗",
    supportsQrScan: false,
    quickstartSteps: [
      "在 Telegram 里找 @BotFather 发 /newbot，拿到一串 Bot Token",
      "把 Bot Token 粘贴到下面（会自动识别机器人 ID），点「先测试连接」",
      "保存后把机器人拉进群聊发一句话，群聊或话题就会自动出现",
    ],
    fields: [
      {
        key: "botToken",
        label: "Telegram Bot Token（密钥）",
        placeholder: "例如：7412345678:AAHxxxxxxx",
        hint: "冒号前面的数字就是 Bot ID，填完会自动提取，仅保存在本机",
        required: true,
        secret: true,
      },
      {
        key: "botId",
        label: "Bot ID（可留空，自动从 Token 提取）",
        placeholder: "例如：7412345678",
        hint: "如果你暂时不填 Token，也可以只填 Bot ID 先保存配置",
        required: false,
      },
    ],
    checklist: [
      {
        id: "tg-father",
        title: "已通过 @BotFather 创建机器人并拿到 Bot Token",
        detail: "格式为「一串数字:一串字母」。",
      },
      {
        id: "tg-privacy",
        title: "想让机器人看群里所有消息？在 @BotFather 关掉隐私模式",
        detail: "发 /setprivacy 选择 Disable；不关也完全能用 @ 机器人。",
      },
    ],
    troubleshooting: [
      {
        symptom: "群里不 @ 时机器人看不到消息",
        cause: "Telegram 默认开启了群组隐私模式。",
        fix: "给 @BotFather 发送 /setprivacy 并选 Disable，再把机器人重新拉进群。",
      },
    ],
    friendlyHint: "支持 Telegram 论坛群按话题分别配不同 AI 对话，讨论互不串台。",
    capabilitiesSummary: ["支持论坛话题", "可主动发消息", "Token 自动识别 ID"],
  },
  discord: {
    displayName: "Discord",
    tagline: "支持服务器频道与子线程（Thread），适合社区和研发小组",
    helpUrl: "https://discord.com/developers/applications",
    helpLabel: "前往开放平台获取密钥 ↗",
    supportsQrScan: false,
    quickstartSteps: [
      "在 Discord Developer Portal 新建应用，进入 Bot 页面复制 Token（可自动提取 Application ID）",
      "务必打开 Message Content Intent 开关，让机器人能读懂群消息文字",
      "填好下面信息测试连接，邀请进服务器后在频道发句话就会自动出现",
    ],
    fields: [
      {
        key: "appId",
        label: "Discord Application ID（可留空，自动从 Bot Token 提取）",
        placeholder: "例如：123456789012345678",
        hint: "粘贴 Bot Token 后可自动识别 Application ID，也可手动填写",
        required: false,
      },
      {
        key: "botToken",
        label: "Discord Bot Token（密钥）",
        placeholder: "粘贴 Bot Token",
        hint: "在 Bot 页面点 Reset Token 获取，仅保存在本机",
        required: true,
        secret: true,
      },
    ],
    checklist: [
      {
        id: "dc-intent",
        title: "已打开 Message Content Intent 开关",
        detail: "Bot → Privileged Gateway Intents → 勾选 Message Content Intent。",
      },
      {
        id: "dc-perm",
        title: "邀请机器人时勾选了查看频道、发送消息和读取历史权限",
        detail: "如果在子线程里聊天，也记得勾选 Send Messages in Threads。",
      },
    ],
    troubleshooting: [
      {
        symptom: "机器人在线但收到的消息内容是空的",
        cause: "忘记在 Discord 开发者后台打开 Message Content Intent。",
        fix: "打开 Bot → Privileged Gateway Intents → Message Content Intent 并保存。",
      },
    ],
    friendlyHint: "一定要记得勾选 Message Content Intent，否则 Discord 不会把群消息文字发给机器人。",
    capabilitiesSummary: ["支持频道与子线程", "可主动发消息", "Token 自动识别 ID"],
  },
  wechat: {
    displayName: "微信",
    tagline: "手机微信扫码或本机安全录入一键接入，凭据直写本机保险库",
    supportsQrScan: true,
    quickstartSteps: [
      "在下方选好负责回复的 AI 助手，点击生成安全接入链接或执行终端扫码命令",
      "打开手机微信扫一扫并按提示确认（如弹出配对数字，按界面提示输入即可）",
      "扫码成功后系统会自动保存机器人配置，发消息就能直接开始聊天",
    ],
    fields: [],
    checklist: [
      {
        id: "wx-phone",
        title: "手机微信在身边，可以随时扫一扫确认",
        detail: "扫码授权凭证仅保存在你的本机电脑中。",
      },
      {
        id: "wx-agent",
        title: "已确认下方负责回复的 AI 助手（Agent）",
        detail: "扫码完成后会自动把该微信账号交给所选 AI 助手托管。",
      },
    ],
    troubleshooting: [
      {
        symptom: "二维码过期了或扫码没反应",
        cause: "二维码超过有效时间，或网络暂时波动。",
        fix: "重新生成一次扫码会话，再用手机微信扫一扫即可。",
      },
    ],
    friendlyHint: "微信机器人直接通过手机扫码完成授权，不需要自己申请任何 App ID 或密钥。",
    capabilitiesSummary: ["手机扫码一键接入", "凭据仅存本机", "免填密钥"],
  },
  github: {
    displayName: "GitHub",
    tagline: "连接 GitHub App，监听代码仓的 Issue 与 PR 讨论并自动回复协作（非 IM 外部系统）",
    helpUrl: "https://github.com/settings/apps",
    helpLabel: "前往 GitHub Apps 获取配置 ↗",
    supportsQrScan: false,
    quickstartSteps: [
      "在 GitHub Settings → Developer settings → GitHub Apps 创建应用，复制 App ID 并下载 .pem 私钥到本机",
      "把该 App 安装到目标仓库，从安装页面网址末尾复制 Installation ID，并填写要监听的 owner/repo",
      "填好下方信息点「先测试连接」验证私钥与仓库权限，通过后点「立即保存并启用机器人」",
    ],
    fields: [
      {
        key: "appId",
        label: "GitHub App ID",
        placeholder: "例如 6296498",
        hint: "一串数字，在 GitHub App 的 General 设置页顶部查看",
        required: true,
      },
      {
        key: "installationId",
        label: "安装编号 Installation ID",
        placeholder: "例如 194791610",
        hint: "安装 App 到仓库后，页面网址末尾 /installations/ 后面的数字",
        required: true,
      },
      {
        key: "repos",
        label: "要监听的仓库（逗号分隔）",
        placeholder: "例如 SXP-Simon/world-sandbox-test",
        hint: "格式为 owner/repo，多个仓库可用逗号或空格分隔",
        required: true,
      },
      {
        key: "privateKeyPath",
        label: "本机私钥文件路径 (.pem)",
        placeholder: "例如 C:\\Users\\...\\your-app.private-key.pem",
        hint: "填写下载到本地的 .pem 文件路径，仅本机读取绝不上传",
        required: true,
      },
      {
        key: "privateKeyPem",
        label: "或直接粘贴私钥内容（选填）",
        placeholder: "-----BEGIN RSA PRIVATE KEY----- ...",
        hint: "如已填上方文件路径则留空",
        required: false,
        secret: true,
      },
    ],
    checklist: [
      {
        id: "gh-app",
        title: "已创建 GitHub App 并下载本机 .pem 私钥文件",
        detail: "私钥仅在本机用于签发临时访问令牌，不会上传到任何第三方服务。",
      },
      {
        id: "gh-install",
        title: "已将 App 安装到目标仓库并授予 Issues / Pull requests 读写权限",
        detail: "记下安装页网址末尾的 Installation ID 填在下方即可。",
      },
    ],
    troubleshooting: [
      {
        symptom: "测试连接提示私钥读取失败或签名无效",
        cause: "本机 .pem 路径填写有误，或文件没有读取权限。",
        fix: "核对 .pem 文件完整路径（Windows 支持反斜杠），或把私钥内容粘贴到下方选填框中重试。",
      },
      {
        symptom: "连接正常但收不到仓库 Issue 评论",
        cause: "仓库名格式不是 owner/repo，或 App 未安装到该仓库。",
        fix: "确认仓库名写成 owner/repo，并在 GitHub App Installation 中勾选该仓库。",
      },
    ],
    friendlyHint:
      "GitHub 是非 IM 外部系统：每个仓库下的 Issue / PR 会像独立话题一样自动出现，方便 AI 直接跟进代码讨论。",
    capabilitiesSummary: ["非 IM 外部系统", "监听 Issue / PR", "本机私钥签名"],
  },
};

export function resolveWizardGuide(
  platform: WizardPlatform,
  overview?: WorldOverviewResponse,
): WorldPlatformSetupGuide {
  const serverGuide = overview?.setupGuides?.[platform];
  const fallbackGuide = FALLBACK_GUIDES[platform];
  return {
    ...fallbackGuide,
    ...(serverGuide ?? {}),
    fields:
      serverGuide?.fields && serverGuide.fields.length > 0
        ? serverGuide.fields
        : fallbackGuide.fields,
    checklist:
      serverGuide?.checklist && serverGuide.checklist.length > 0
        ? serverGuide.checklist
        : fallbackGuide.checklist,
    troubleshooting:
      serverGuide?.troubleshooting && serverGuide.troubleshooting.length > 0
        ? serverGuide.troubleshooting
        : fallbackGuide.troubleshooting,
    quickstartSteps:
      serverGuide?.quickstartSteps && serverGuide.quickstartSteps.length > 0
        ? serverGuide.quickstartSteps
        : fallbackGuide.quickstartSteps,
    capabilitiesSummary:
      serverGuide?.capabilitiesSummary && serverGuide.capabilitiesSummary.length > 0
        ? serverGuide.capabilitiesSummary
        : fallbackGuide.capabilitiesSummary,
  };
}

export function parseRepoList(raw?: string): string[] {
  if (!raw) return [];
  return raw
    .split(/[\s,，;；]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

/** Extracts the numeric Discord snowflake Bot ID from the Base64-encoded first segment of a Bot Token. */
export function decodeDiscordBotIdFromToken(rawToken: string): string {
  const trimmed = rawToken.trim().replace(/^Bot\s+/i, "");
  const firstDot = trimmed.indexOf(".");
  if (firstDot <= 0) return "";
  const seg = trimmed.slice(0, firstDot).replace(/-/g, "+").replace(/_/g, "/");
  const padded = seg + "=".repeat((4 - (seg.length % 4)) % 4);
  try {
    const decoded =
      typeof atob === "function"
        ? atob(padded)
        : typeof Buffer !== "undefined"
          ? Buffer.from(padded, "base64").toString("utf8")
          : "";
    const clean = decoded.trim();
    return /^\d{15,22}$/.test(clean) ? clean : "";
  } catch {
    return "";
  }
}

export function extractBotId(
  platform: WizardPlatform,
  values: Record<string, string>,
  probedBotId = "",
): string {
  if (platform === "github") {
    return (values.appId || values.botId || "").trim();
  }
  const explicit = (values.botId || values.appId || "").trim();
  if (explicit) return explicit;
  if (platform === "telegram") {
    const tok = (values.botToken || values.token || "").trim();
    const colon = tok.indexOf(":");
    if (colon > 0) return tok.slice(0, colon).trim();
  }
  if (platform === "discord") {
    const fromToken = decodeDiscordBotIdFromToken(values.botToken || values.token || "");
    if (fromToken) return fromToken;
    if (probedBotId.trim()) return probedBotId.trim();
  }
  return "";
}

export function extractIdFromIdentityLabel(identityLabel?: string): string {
  if (!identityLabel) return "";
  const m = /\((\d{6,22})\)\s*$/.exec(identityLabel.trim());
  return m?.[1] ?? "";
}

export function extractDisplayNameFromIdentityLabel(identityLabel?: string): string {
  if (!identityLabel) return "";
  const clean = identityLabel.replace(/\s*\(\d{6,22}\)\s*$/, "").trim();
  if (!clean || /^Discord Bot$/i.test(clean)) return "";
  return clean;
}

export function buildCredentials(
  platform: WizardPlatform,
  values: Record<string, string>,
): WorldAccountCredentialsInput | undefined {
  const creds: WorldAccountCredentialsInput = {};
  const appId = (values.appId || "").trim();
  const appSecret = (values.appSecret || "").trim();
  const botToken = (values.botToken || values.token || "").trim();
  if (appId) creds.appId = appId;
  if (appSecret) creds.appSecret = appSecret;
  if (botToken) {
    if (platform === "telegram" || platform === "discord") {
      creds.botToken = botToken;
      creds.token = botToken;
    } else {
      creds.token = botToken;
    }
  }
  if (platform === "github") {
    const installationId = (values.installationId || "").trim();
    const privateKeyPath = (values.privateKeyPath || "").trim();
    const privateKeyPem = (values.privateKeyPem || "").trim();
    const repos = parseRepoList(values.repos);
    if (installationId) creds.installationId = installationId;
    if (privateKeyPath) creds.privateKeyPath = privateKeyPath;
    if (privateKeyPem) creds.privateKeyPem = privateKeyPem;
    if (repos.length > 0) creds.repos = repos;
  }
  return Object.keys(creds).length > 0 ? creds : undefined;
}
