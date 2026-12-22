/**
 * World 扩展插件：增量群聊摘要（对标 astrbot_plugin_proactive_chat + 群聊摘要）
 *
 * Workflow × Agent 混合编排范式：
 * - 先在确定性脚本层检查 SQLite KV 水位（`last_event_id`）与本地历史消息（`ctx.readHistory`）
 * - 无新消息时 0 Token 直接返回（定时任务 `drop` / 手动指令直接回复提示），绝不空耗 LLM
 * - 存在新消息时推进水位游标，并将精简记录通过 `ctx.handoffToAgent(...)` 转交 Penguin Agent 生成 3 点摘要
 */

function isDigestCommand(rawName) {
  const verb = String(rawName || "").trim().toLowerCase();
  return verb === "摘要检查" || verb === "digest";
}

function isSelfDigestCommandBody(body) {
  return /^\/(摘要检查|digest)(?:@[A-Za-z0-9_.-]+)?(?:\s|$)/i.test(String(body || "").trim());
}

async function runIncrementalDigest(scopeKey, ctx, triggerMode) {
  const targetScope = String(scopeKey || ctx.scopeKey || "").trim();
  if (!targetScope || targetScope === "*") {
    ctx.log("skip incremental digest: wildcard or empty scopeKey");
    return triggerMode === "schedule"
      ? { action: "drop", reason: "no_new_messages_zero_token" }
      : ctx.reply("当前未指定具体聊天空间，无法执行增量摘要检查。", {
          reason: "digest_missing_scope",
        });
  }

  const lastEventId = await ctx.kv.get("last_event_id");
  const history = await ctx.readHistory(targetScope, { limit: 30 });
  const allMessages = Array.isArray(history && history.messages) ? history.messages : [];

  let afterWatermark = allMessages;
  if (typeof lastEventId === "string" && lastEventId.trim() !== "") {
    const idx = allMessages.findIndex((m) => m && m.eventId === lastEventId);
    if (idx >= 0) {
      afterWatermark = allMessages.slice(idx + 1);
    }
  }

  const newMessages = afterWatermark.filter(
    (m) =>
      m &&
      typeof m.body === "string" &&
      m.body.trim() !== "" &&
      !isSelfDigestCommandBody(m.body),
  );

  if (newMessages.length === 0) {
    if (triggerMode === "schedule") {
      return { action: "drop", reason: "no_new_messages_zero_token" };
    }
    return ctx.reply("自上次检查以来暂无新消息，无需唤醒 AI 总结。", {
      reason: "no_new_messages_zero_token",
    });
  }

  const latest = newMessages[newMessages.length - 1];
  if (latest && typeof latest.eventId === "string" && latest.eventId) {
    await ctx.kv.set("last_event_id", latest.eventId);
  }

  const transcript = newMessages
    .map((m, i) => {
      const speaker = String(m.senderLabel || m.senderId || "群成员").trim();
      const body = String(m.body || "").trim().replace(/\s+/g, " ").slice(0, 200);
      return `${i + 1}. [${speaker}] ${body}`;
    })
    .join("\n");

  const prompt = [
    `以下是自上次检查以来本群新增的 ${newMessages.length} 条聊天记录，请提炼一份清晰精炼的 3 点摘要（涵盖核心结论、待办事项与风险提醒）：`,
    "",
    transcript,
  ].join("\n");

  return ctx.handoffToAgent(prompt, { reason: "incremental_digest_handoff" });
}

export default {
  name: "scheduled-digest",
  title: "增量群聊摘要",
  version: "1.0.0",
  description: "Workflow × Agent 混合编排：无新消息零 Token 静默跳过，有新消息时推进水位并转交 AI 生成 3 点摘要。",
  schedules: [
    {
      id: "daily-digest",
      cron: "0 18 * * *",
      description: "每日 18:00 检查并汇总群聊新消息",
    },
  ],
  commands: [
    {
      name: "摘要检查",
      aliases: ["digest"],
      usage: "/摘要检查",
      description: "手动触发一次增量摘要检查",
      permission: "anyone",
    },
  ],

  async onSchedule(schedule, ctx) {
    const targetScope = (schedule && schedule.scopeKey) || ctx.scopeKey;
    return await runIncrementalDigest(targetScope, ctx, "schedule");
  },

  async onCommand(cmd, ctx) {
    if (!isDigestCommand(cmd.name)) {
      return { action: "next" };
    }
    return await runIncrementalDigest(cmd.scopeKey || ctx.scopeKey, ctx, "command");
  },
};
