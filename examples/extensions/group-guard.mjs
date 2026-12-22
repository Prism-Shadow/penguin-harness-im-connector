/**
 * World 扩展插件：群管迎新与防刷屏守卫（对标 astrbot_plugin_police）
 *
 * 能力特性：
 * - `onEvent` 监听 `notice/member_join`：零 Token 欢迎新成员入群
 * - `onEvent` 监听群内普通消息：连续相同内容 ≥ 3 次或命中可配置违禁词（默认 `"代刷广告"`）时零 Token 提醒，不唤醒 AI
 * - `onCommand` 提供 `/群管重置`（仅 `trusted_owner`）：通过 `ctx.waitNextMessage` 二次确认后清空本群防刷屏记录
 */

const DEFAULT_BLOCKED_KEYWORDS = ["代刷广告"];
const SPAM_REPEAT_THRESHOLD = 3;

function isResetCommand(rawName) {
  const verb = String(rawName || "").trim().toLowerCase();
  return verb === "群管重置" || verb === "guard-reset" || verb === "resetguard";
}

async function resolveBlockedKeywords(ctx) {
  const scoped = await ctx.kv.get("blocked_keywords");
  const raw = scoped !== undefined ? scoped : await ctx.kv.get("blocked_keywords", "*");
  if (Array.isArray(raw)) {
    const cleaned = raw.map((k) => String(k || "").trim()).filter(Boolean);
    return cleaned.length > 0 ? cleaned : DEFAULT_BLOCKED_KEYWORDS;
  }
  if (typeof raw === "string" && raw.trim()) {
    const cleaned = raw
      .split(/[,，\n]/)
      .map((k) => k.trim())
      .filter(Boolean);
    return cleaned.length > 0 ? cleaned : DEFAULT_BLOCKED_KEYWORDS;
  }
  return DEFAULT_BLOCKED_KEYWORDS;
}

export default {
  name: "group-guard",
  title: "群管迎新与防刷屏守卫",
  version: "1.0.0",
  description: "零 Token 处理新成员入群欢迎、群内连续刷屏/违禁词提醒，以及可信主人二次确认清空防刷屏计数。",
  commands: [
    {
      name: "群管重置",
      aliases: ["guard-reset", "resetguard"],
      usage: "/群管重置",
      description: "清空本群防刷屏记录（需二次确认）",
      permission: "trusted_owner",
    },
  ],

  async onEvent(event, ctx) {
    if (!event || typeof event !== "object") {
      return { action: "next" };
    }

    // 1. 新成员入群通知（0 Token 迎新）
    if (event.kind === "notice" && event.subType === "member_join") {
      const memberName = String(event.senderLabel || event.senderId || "新朋友").trim();
      return ctx.reply(
        `🎉 欢迎 ${memberName} 加入本群！请遵守群聊规范，发送 /help 可查看本群可用指令。`,
        { reason: "group_guard_member_welcome" },
      );
    }

    // 2. 群内非指令普通消息：违禁词检测 + 连续刷屏检测
    if (event.kind !== "message" || event.chatKind !== "group") {
      return { action: "next" };
    }

    const text = typeof event.text === "string" ? event.text.trim() : "";
    if (!text || text.startsWith("/")) {
      return { action: "next" };
    }

    const senderId = String(event.senderId || "").trim();
    if (!senderId) {
      return { action: "next" };
    }
    const senderName = String(event.senderLabel || senderId).trim();

    // 违禁词检查
    const blockedKeywords = await resolveBlockedKeywords(ctx);
    const hitKeyword = blockedKeywords.find((kw) => kw && text.includes(kw));
    if (hitKeyword) {
      return ctx.reply(
        `🚫 群管提示：${senderName}，消息包含受限关键词「${hitKeyword}」，请注意维护群内交流秩序。`,
        { reason: "group_guard_blocked_keyword" },
      );
    }

    // 连续重复刷屏计数
    const spamKey = `spam:${senderId}`;
    const prev = (await ctx.kv.get(spamKey)) || { lastText: "", count: 0 };
    const nextCount = prev.lastText === text ? Number(prev.count || 0) + 1 : 1;

    await ctx.kv.set(spamKey, {
      senderId,
      label: senderName,
      lastText: text,
      count: nextCount,
      updatedAt: new Date().toISOString(),
    });

    if (nextCount >= SPAM_REPEAT_THRESHOLD) {
      return ctx.reply(
        `⚠️ 刷屏警告：${senderName} 已连续发送相同内容 ${nextCount} 次，请放慢发言频率，避免刷屏打扰其他群友。`,
        { reason: "group_guard_spam_warning" },
      );
    }

    return { action: "next" };
  },

  async onCommand(cmd, ctx) {
    if (!isResetCommand(cmd.name)) {
      return { action: "next" };
    }

    await ctx.send(
      cmd.scopeKey,
      "⚠️ 即将清空本群所有防刷屏计数记录。请在 30 秒内回复「确认」或「confirm」继续，回复其他内容将取消。",
    );

    const followUp = await ctx.waitNextMessage({
      timeoutMs: 30000,
      matchSenderOnly: true,
      senderId: cmd.senderId,
    });

    if (!followUp) {
      return ctx.reply("⏱️ 等待确认超时，已取消清空本群防刷屏记录。", {
        reason: "group_guard_reset_timeout",
      });
    }

    const answer = String(followUp.text || "").trim().toLowerCase();
    if (answer === "确认" || answer === "confirm") {
      const entries = await ctx.kv.list("spam:");
      const list = Array.isArray(entries) ? entries : [];
      for (const entry of list) {
        if (entry && typeof entry.key === "string") {
          await ctx.kv.del(entry.key);
        }
      }
      return ctx.reply(`✅ 已清空本群防刷屏记录（共清理 ${list.length} 条计数）。`, {
        reason: "group_guard_reset_confirmed",
      });
    }

    return ctx.reply("❎ 已取消清空本群防刷屏记录。", {
      reason: "group_guard_reset_cancelled",
    });
  },
};
