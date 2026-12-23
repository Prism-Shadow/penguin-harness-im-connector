/**
 * Built-in Zero-Dependency ESM World Extension Templates (C3).
 *
 * Provides 4 ready-to-use templates (`point-checkin`, `keyword-reply`,
 * `member-welcome`, `scheduled-digest`) for rapid scaffolding via UI, CLI, or AI.
 *
 * Leaf module: imports ONLY `../shared/vocabulary.js`.
 */
import type { WorldExtensionTemplateInfo } from "../shared/vocabulary.js";

const EXTENSION_TEMPLATES: readonly WorldExtensionTemplateInfo[] = [
  {
    id: "point-checkin",
    name: "point-checkin",
    title: "每日签到积分",
    description: "零 Token 处理 /签到 指令，按用户持久化累计积分与连续签到天数。",
    hooks: ["onCommand"],
    sampleTrigger: "/签到",
  },
  {
    id: "keyword-reply",
    name: "keyword-reply",
    title: "关键词自动回复",
    description: "命中自定义关键词时直接零 Token 回复，未命中则放行给后续流程。",
    hooks: ["onEvent"],
    sampleTrigger: "请问官网地址是什么？",
  },
  {
    id: "member-welcome",
    name: "member-welcome",
    title: "新成员入群欢迎",
    description: "监听新成员入群通知事件（member_join），自动发送欢迎语与群规指引。",
    hooks: ["onEvent"],
    sampleTrigger: "[notice:member_join]",
  },
  {
    id: "scheduled-digest",
    name: "scheduled-digest",
    title: "定时群聊摘要",
    description: "按固定周期读取本机近期聊天记录，自动汇总并发送到目标空间。",
    hooks: ["onSchedule"],
    sampleTrigger: "[schedule:hourly-digest]",
  },
];

export interface RenderExtensionTemplateOptions {
  name?: string;
  title?: string;
  description?: string;
}

export interface RenderedExtensionTemplate {
  template: WorldExtensionTemplateInfo;
  sourceCode: string;
}

function escapeJsString(raw: string): string {
  return JSON.stringify(raw);
}

/** Lists all built-in zero-dependency ESM World Extension templates. */
export function listExtensionTemplates(): WorldExtensionTemplateInfo[] {
  return EXTENSION_TEMPLATES.map((t) => ({ ...t, hooks: [...t.hooks] }));
}

/** Renders a ready-to-run ESM `.mjs` extension source file for the given `templateId`. */
export function renderExtensionTemplate(
  templateId: string,
  opts: RenderExtensionTemplateOptions = {},
): RenderedExtensionTemplate {
  const id = templateId.trim() || "point-checkin";
  const template = EXTENSION_TEMPLATES.find((t) => t.id === id);
  if (!template) {
    throw new Error(
      `未知扩展模板「${id}」，可用模板：${EXTENSION_TEMPLATES.map((t) => t.id).join("、")}`,
    );
  }
  const name = opts.name?.trim() || template.name;
  const title = opts.title?.trim() || template.title;
  const description = opts.description?.trim() || template.description;

  let sourceCode: string;
  switch (template.id) {
    case "point-checkin":
      sourceCode = buildPointCheckinTemplate(name, title, description);
      break;
    case "keyword-reply":
      sourceCode = buildKeywordReplyTemplate(name, title, description);
      break;
    case "member-welcome":
      sourceCode = buildMemberWelcomeTemplate(name, title, description);
      break;
    case "scheduled-digest":
      sourceCode = buildScheduledDigestTemplate(name, title, description);
      break;
    default:
      sourceCode = buildPointCheckinTemplate(name, title, description);
      break;
  }

  return {
    template: { ...template, hooks: [...template.hooks] },
    sourceCode,
  };
}

function buildPointCheckinTemplate(name: string, title: string, description: string): string {
  return `/**
 * World 扩展插件：${title}
 * 说明：${description}
 */
export default {
  name: ${escapeJsString(name)},
  title: ${escapeJsString(title)},
  version: "1.0.0",
  description: ${escapeJsString(description)},
  commands: [
    {
      name: "签到",
      aliases: ["checkin", "qd"],
      usage: "/签到",
      description: "每日签到领取 +10 积分",
      permission: "anyone",
    },
  ],
  async onCommand(cmd, ctx) {
    const userId = cmd.senderId || "anonymous";
    const userLabel = cmd.senderLabel || userId;
    const today = new Date().toISOString().slice(0, 10);
    const kvKey = "checkin:" + userId;
    const record = (await ctx.kv.get(kvKey)) || { points: 0, streak: 0, lastDate: "" };

    if (record.lastDate === today) {
      return ctx.reply(\`📅 \${userLabel} 今天已经签到过啦！当前累计 \${record.points} 积分（连续 \${record.streak} 天）。\`);
    }

    const nextPoints = Number(record.points || 0) + 10;
    const nextStreak = Number(record.streak || 0) + 1;
    await ctx.kv.set(kvKey, { points: nextPoints, streak: nextStreak, lastDate: today });
    return ctx.reply(\`✅ \${userLabel} 签到成功！积分 +10，当前累计 \${nextPoints} 积分（连续 \${nextStreak} 天）。\`);
  },
};
`;
}

function buildKeywordReplyTemplate(name: string, title: string, description: string): string {
  return `/**
 * World 扩展插件：${title}
 * 说明：${description}
 */
const KEYWORD_RULES = [
  { keyword: "官网", reply: "🌐 欢迎查看项目文档与最新动态，如需进一步帮助请 @ 我。" },
  { keyword: "帮助文档", reply: "📘 发送 /help 可查看当前空间全部可用指令与扩展能力。" },
];

export default {
  name: ${escapeJsString(name)},
  title: ${escapeJsString(title)},
  version: "1.0.0",
  description: ${escapeJsString(description)},
  async onEvent(event, ctx) {
    if (event.kind !== "message" || !event.text) {
      return { action: "next" };
    }
    const text = event.text.trim();
    for (const rule of KEYWORD_RULES) {
      if (rule.keyword && text.includes(rule.keyword)) {
        return ctx.reply(rule.reply, { reason: "keyword_reply:" + rule.keyword });
      }
    }
    return { action: "next" };
  },
};
`;
}

function buildMemberWelcomeTemplate(name: string, title: string, description: string): string {
  return `/**
 * World 扩展插件：${title}
 * 说明：${description}
 */
export default {
  name: ${escapeJsString(name)},
  title: ${escapeJsString(title)},
  version: "1.0.0",
  description: ${escapeJsString(description)},
  async onEvent(event, ctx) {
    if (event.kind === "notice" && event.subType === "member_join") {
      const memberName = event.senderLabel || event.senderId || "新朋友";
      return ctx.reply(\`🎉 欢迎 \${memberName} 加入本群！发送 /help 可查看可用指令。\`, {
        reason: "member_welcome",
      });
    }
    return { action: "next" };
  },
};
`;
}

function buildScheduledDigestTemplate(name: string, title: string, description: string): string {
  return `/**
 * World 扩展插件：${title}
 * 说明：${description}
 */
export default {
  name: ${escapeJsString(name)},
  title: ${escapeJsString(title)},
  version: "1.0.0",
  description: ${escapeJsString(description)},
  schedules: [
    {
      id: "hourly-digest",
      intervalMs: 3600000,
      description: "定时汇总近期群聊消息",
    },
  ],
  async onSchedule(schedule, ctx) {
    const scopeKey = schedule.scopeKey;
    if (!scopeKey || scopeKey === "*") {
      ctx.log("skip wildcard digest without concrete scopeKey");
      return { action: "next" };
    }
    const history = await ctx.readHistory(scopeKey, { limit: 10 });
    const messages = Array.isArray(history && history.messages) ? history.messages : [];
    if (messages.length === 0) {
      return { action: "next" };
    }
    const preview = messages
      .slice(-5)
      .map((m) => \`- \${m.senderLabel || m.senderId || "成员"}：\${String(m.body || "").slice(0, 60)}\`)
      .join("\\n");
    await ctx.send(scopeKey, \`🗞️ 近期聊天速览（共 \${messages.length} 条）：\\n\${preview}\`);
    return { action: "next" };
  },
};
`;
}
