/**
 * World 扩展插件：每日签到与积分排行（对标 astrbot_plugin_point_system）
 *
 * 能力特性：
 * - 零 Token 处理 `/签到`、`/积分`、`/排行` 指令及其英文/简写别名
 * - 同一自然日（UTC）防重复签到，自动维护连续签到天数与累计次数
 * - 按当前聊天空间隔离存储于 SQLite KV（键前缀 `user:<senderId>`）
 */

function todayUtcString(now = new Date()) {
  return now.toISOString().slice(0, 10);
}

function yesterdayUtcString(now = new Date()) {
  const prev = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  return prev.toISOString().slice(0, 10);
}

/** 根据 userId + 日期生成稳定落在 [10, 30] 区间的每日签到积分。 */
function computeDailyAwardPoints(userId, dateStr) {
  const seed = `${userId}:${dateStr}`;
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return 10 + ((hash >>> 0) % 21);
}

function resolveCommandAction(rawName) {
  const verb = String(rawName || "").trim().toLowerCase();
  if (verb === "签到" || verb === "qd" || verb === "checkin") return "checkin";
  if (verb === "积分" || verb === "points" || verb === "score") return "points";
  if (verb === "排行" || verb === "rank" || verb === "top") return "rank";
  return null;
}

function formatMedal(index) {
  if (index === 0) return "🥇";
  if (index === 1) return "🥈";
  if (index === 2) return "🥉";
  return `${index + 1}.`;
}

export default {
  name: "point-checkin",
  title: "每日签到积分",
  version: "1.0.0",
  description: "零 Token 处理 /签到、/积分、/排行 指令，持久化统计用户积分与连续签到天数。",
  commands: [
    {
      name: "签到",
      aliases: ["qd", "checkin"],
      usage: "/签到",
      description: "每日签到领取 10~30 积分并累计连续签到天数",
      permission: "anyone",
    },
    {
      name: "积分",
      aliases: ["points", "score"],
      usage: "/积分",
      description: "查看当前积分、连续签到天数与总签到次数",
      permission: "anyone",
    },
    {
      name: "排行",
      aliases: ["rank", "top"],
      usage: "/排行",
      description: "查看本群积分排行榜 Top 5",
      permission: "anyone",
    },
  ],

  async onCommand(cmd, ctx) {
    const action = resolveCommandAction(cmd.name);
    if (!action) {
      return { action: "next" };
    }

    const userId = String(cmd.senderId || "anonymous").trim() || "anonymous";
    const userLabel = String(cmd.senderLabel || userId).trim() || userId;
    const kvKey = `user:${userId}`;

    if (action === "checkin") {
      const now = new Date();
      const today = todayUtcString(now);
      const yesterday = yesterdayUtcString(now);
      const prev = (await ctx.kv.get(kvKey)) || {
        userId,
        label: userLabel,
        points: 0,
        streak: 0,
        totalCheckins: 0,
        lastDate: "",
      };

      if (prev.lastDate === today) {
        return ctx.reply(
          `📅 ${userLabel} 今天已经签到过啦！当前共有 ${prev.points} 积分（连续签到 ${prev.streak} 天，累计 ${prev.totalCheckins} 次）。`,
          { reason: "point_checkin_duplicate" },
        );
      }

      const award = computeDailyAwardPoints(userId, today);
      const nextStreak = prev.lastDate === yesterday ? Number(prev.streak || 0) + 1 : 1;
      const nextTotal = Number(prev.totalCheckins || 0) + 1;
      const nextPoints = Number(prev.points || 0) + award;

      await ctx.kv.set(kvKey, {
        userId,
        label: userLabel,
        points: nextPoints,
        streak: nextStreak,
        totalCheckins: nextTotal,
        lastDate: today,
      });

      return ctx.reply(
        `✅ ${userLabel} 签到成功！本次获得 +${award} 积分，当前共有 ${nextPoints} 积分（连续签到 ${nextStreak} 天，累计 ${nextTotal} 次）。`,
        { reason: "point_checkin_success" },
      );
    }

    if (action === "points") {
      const record = await ctx.kv.get(kvKey);
      if (!record) {
        return ctx.reply(`🪙 ${userLabel} 还没有签到记录，发送 /签到 即可领取今日积分！`, {
          reason: "point_query_empty",
        });
      }
      return ctx.reply(
        `🪙 ${userLabel} 的积分档案：\n• 当前积分：${record.points}\n• 连续签到：${record.streak} 天\n• 累计签到：${record.totalCheckins} 次\n• 最近签到：${record.lastDate || "暂无"}`,
        { reason: "point_query_ok" },
      );
    }

    // action === "rank"
    const entries = await ctx.kv.list("user:");
    const ranked = (Array.isArray(entries) ? entries : [])
      .map((entry) => entry && entry.value)
      .filter((v) => v && typeof v === "object" && Number.isFinite(Number(v.points)))
      .sort((a, b) => {
        const diff = Number(b.points) - Number(a.points);
        if (diff !== 0) return diff;
        const streakDiff = Number(b.streak || 0) - Number(a.streak || 0);
        if (streakDiff !== 0) return streakDiff;
        return String(a.userId || "").localeCompare(String(b.userId || ""));
      })
      .slice(0, 5);

    if (ranked.length === 0) {
      return ctx.reply("🏆 本群暂无签到积分记录，快来发送 /签到 占领榜首吧！", {
        reason: "point_rank_empty",
      });
    }

    const lines = ranked.map(
      (item, idx) =>
        `${formatMedal(idx)} ${item.label || item.userId} — ${item.points} 积分（连续 ${item.streak || 0} 天，累计 ${item.totalCheckins || 0} 次）`,
    );
    return ctx.reply(`🏆 本群积分排行榜 Top ${ranked.length}\n${lines.join("\n")}`, {
      reason: "point_rank_ok",
    });
  },
};
