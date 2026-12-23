/**
 * World Layered Extension: `room-sense` (「AI 读空气」群聊氛围感知)
 *
 * Low-interruption group atmosphere sensor:
 * - Stage 1 (0 Token deterministic gate): skips non-group, commands, muted, quiet-hours,
 *   cooldown, and non-question messages below `minBatchMessages`
 * - Stage 2 (isolated Agent verdict): calls `ctx.session.run({ isolate: true })` and
 *   executes EXACTLY ONE of:
 *     - `NO_REPLY`       -> `{ action: "next" }` (0 interruption)
 *     - `REACT:<emoji>`  -> `ctx.action(scopeKey, "reaction.add", { messageId, emoji })` + drop (0 text clutter)
 *     - `REPLY:<text>`   -> updates `lastSpokeAt` in `ctx.kv` and replies concisely
 */

const QUESTION_SIGNAL_RE = /[?？]|怎么|报错|谁知道|请问|为啥|为什么|求助|怎么办|帮看看|卡住/;
const SLASH_CMD_RE = /^\/[\p{L}\p{N}_-]+/u;

function resolveEventNowMs(event) {
  const parsed = event && typeof event.timestamp === "string" ? Date.parse(event.timestamp) : NaN;
  return Number.isFinite(parsed) ? parsed : Date.now();
}

function isQuietHour(hour, startHour, endHour) {
  const s = Number(startHour);
  const e = Number(endHour);
  if (!Number.isFinite(s) || !Number.isFinite(e) || s === e) return false;
  if (s < e) return hour >= s && hour < e;
  return hour >= s || hour < e;
}

function parseVerdict(rawText) {
  const text = String(rawText || "").trim();
  if (!text) return { kind: "no_reply" };
  if (/^NO_REPLY\b/i.test(text)) return { kind: "no_reply" };

  const reactMatch = /^REACT\s*:\s*([^\s\r\n]+)/i.exec(text);
  if (reactMatch && reactMatch[1]) {
    return { kind: "react", emoji: reactMatch[1].trim() };
  }

  const replyMatch = /^REPLY\s*:\s*([\s\S]+)$/i.exec(text);
  if (replyMatch && replyMatch[1] && replyMatch[1].trim()) {
    return { kind: "reply", text: replyMatch[1].trim() };
  }

  return { kind: "no_reply" };
}

function buildRecentContextPrompt(event, historyRes) {
  const recent = Array.isArray(historyRes && historyRes.messages) ? historyRes.messages : [];
  const lines = [];
  let sawCurrent = false;

  for (const m of recent.slice(-10)) {
    if (!m || typeof m.body !== "string" || !m.body.trim()) continue;
    if (event.eventId && m.eventId === event.eventId) sawCurrent = true;
    const speaker = String(m.senderLabel || m.senderId || "群成员").trim();
    lines.push(`[${speaker}] ${m.body.trim().replace(/\s+/g, " ").slice(0, 220)}`);
  }

  if (!sawCurrent) {
    const currentSpeaker = String(event.senderLabel || event.senderId || "群成员").trim();
    lines.push(`[${currentSpeaker}] ${String(event.text || "").trim().replace(/\s+/g, " ").slice(0, 220)}`);
  }

  return [
    `群聊空间：${event.chatLabel || event.scopeKey}`,
    `最新触发发言：[${event.senderLabel || event.senderId || "群成员"}] ${event.text}`,
    "",
    "近期上下文：",
    ...lines.map((l, i) => `${i + 1}. ${l}`),
    "",
    "请根据氛围输出唯一指令：NO_REPLY、REACT:<emoji> 或 REPLY:<简短文字>。",
  ].join("\n");
}

export default {
  async onEvent(event, ctx) {
    if (!event || event.kind !== "message" || event.chatKind !== "group") {
      return { action: "next" };
    }
    // Never hijack or drop messages that explicitly @mention the bot — let main Agent respond!
    if (event.mentioned === true) {
      return { action: "next" };
    }
    const text = typeof event.text === "string" ? event.text.trim() : "";
    if (!text || SLASH_CMD_RE.test(text)) {
      return { action: "next" };
    }

    const cfg = (await ctx.config.get()) || {};
    const nowMs = resolveEventNowMs(event);

    // 1. 0-Token manual mute gate
    const muteUntil = await ctx.kv.get("muteUntil");
    if (typeof muteUntil === "number" && Number.isFinite(muteUntil) && nowMs < muteUntil) {
      return { action: "next" };
    }

    // 2. 0-Token quiet-hours gate
    const currentHour = new Date(nowMs).getHours();
    const quietStart = cfg.quietStartHour !== undefined ? Number(cfg.quietStartHour) : 23;
    const quietEnd = cfg.quietEndHour !== undefined ? Number(cfg.quietEndHour) : 8;
    if (isQuietHour(currentHour, quietStart, quietEnd)) {
      return { action: "next" };
    }

    // 3. 0-Token cooldown gate
    const cooldownSec = cfg.cooldownSeconds !== undefined ? Math.max(0, Number(cfg.cooldownSeconds)) : 180;
    const lastSpokeAt = await ctx.kv.get("lastSpokeAt");
    if (
      cooldownSec > 0 &&
      typeof lastSpokeAt === "number" &&
      Number.isFinite(lastSpokeAt) &&
      nowMs - lastSpokeAt < cooldownSec * 1000
    ) {
      return { action: "next" };
    }

    // 4. 0-Token question / batch accumulation gate
    const isQuestionSignal = QUESTION_SIGNAL_RE.test(text);
    const minBatch = Math.max(1, Number(cfg.minBatchMessages) || 4);
    const prevBatch = Number(await ctx.kv.get("batchCount")) || 0;
    const nextBatch = prevBatch + 1;

    if (!isQuestionSignal && nextBatch < minBatch) {
      await ctx.kv.set("batchCount", nextBatch);
      return { action: "next" };
    }
    await ctx.kv.set("batchCount", 0);

    // 5. Isolated Agent "读空气" judgement
    const historyRes = await ctx.history(ctx.scopeKey, { limit: 12 });
    const prompt = buildRecentContextPrompt(event, historyRes);
    const sessionRes = await ctx.session.run({
      prompt,
      isolate: true,
      timeoutMs: 25_000,
    });

    if (!sessionRes || !sessionRes.ok || typeof sessionRes.text !== "string") {
      return { action: "next" };
    }

    const verdict = parseVerdict(sessionRes.text);
    if (verdict.kind === "no_reply") {
      return { action: "next" };
    }

    if (verdict.kind === "react") {
      if (cfg.allowReaction === false) {
        return { action: "next" };
      }
      const reactRes = await ctx.action(ctx.scopeKey, "reaction.add", {
        messageId: event.eventId,
        emoji: verdict.emoji,
      });
      if (!reactRes || reactRes.ok === false) {
        return { action: "next" };
      }
      return { action: "drop", reason: "room_sense_reacted" };
    }

    if (verdict.kind === "reply") {
      await ctx.kv.set("lastSpokeAt", nowMs);
      return ctx.reply(verdict.text, { reason: "room_sense_reply" });
    }

    return { action: "next" };
  },

  async onCommand(cmd, ctx) {
    const args = Array.isArray(cmd && cmd.args) ? cmd.args : [];
    const sub = String(args[0] || "status").trim().toLowerCase();
    const nowMs = resolveEventNowMs(cmd && cmd.event);
    const cfg = (await ctx.config.get()) || {};

    if (sub === "mute" || sub === "静音") {
      const rawMins = Number(args[1]);
      const minutes = Number.isFinite(rawMins) && rawMins > 0 ? Math.min(1440, Math.round(rawMins)) : 30;
      const untilMs = nowMs + minutes * 60_000;
      await ctx.kv.set("muteUntil", untilMs);
      return ctx.reply(`🔇 已开启读空气临时静音 ${minutes} 分钟（到期：${new Date(untilMs).toISOString()}），期间零 Token 保持安静。`, {
        reason: "room_sense_muted",
      });
    }

    if (sub === "resume" || sub === "unmute" || sub === "恢复") {
      await ctx.kv.del("muteUntil");
      return ctx.reply("🔊 已恢复本群读空气感知。", {
        reason: "room_sense_resumed",
      });
    }

    if (sub === "status" || sub === "状态") {
      const muteUntil = await ctx.kv.get("muteUntil");
      const lastSpokeAt = await ctx.kv.get("lastSpokeAt");
      const batchCount = Number(await ctx.kv.get("batchCount")) || 0;
      const cooldownSec = cfg.cooldownSeconds !== undefined ? Math.max(0, Number(cfg.cooldownSeconds)) : 180;
      const quietStart = cfg.quietStartHour !== undefined ? Number(cfg.quietStartHour) : 23;
      const quietEnd = cfg.quietEndHour !== undefined ? Number(cfg.quietEndHour) : 8;
      const minBatch = Math.max(1, Number(cfg.minBatchMessages) || 4);
      const isMuted = typeof muteUntil === "number" && nowMs < muteUntil;
      const cooldownLeftSec =
        typeof lastSpokeAt === "number" && cooldownSec > 0
          ? Math.max(0, Math.ceil((lastSpokeAt + cooldownSec * 1000 - nowMs) / 1000))
          : 0;
      const quietNow = isQuietHour(new Date(nowMs).getHours(), quietStart, quietEnd);

      return ctx.reply(
        [
          "🌬️ AI 读空气门控状态：",
          `• 临时静音：${isMuted ? `静音中（剩余约 ${Math.ceil((muteUntil - nowMs) / 60_000)} 分钟）` : "未静音"}`,
          `• 免打扰时段：${String(quietStart).padStart(2, "0")}:00 – ${String(quietEnd).padStart(2, "0")}:00（当前${quietNow ? "处于免打扰" : "正常"}）`,
          `• 插嘴冷却：${cooldownSec} 秒（剩余 ${cooldownLeftSec} 秒）`,
          `• 累计消息计数：${batchCount} / ${minBatch}`,
          `• 贴表情代替插嘴：${cfg.allowReaction === false ? "关闭" : "开启"}`,
        ].join("\n"),
        { reason: "room_sense_status" },
      );
    }

    return ctx.reply("用法：`/读空气 status | mute <分钟> | resume`", {
      reason: "room_sense_usage",
    });
  },
};
