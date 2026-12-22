/**
 * World Layered Extension: `group-digest` (群聊梳理与分析)
 *
 * Data & presentation decoupled:
 * - 0-Token deterministic history pull + stats (`lib/stats.mjs`)
 * - Isolated Agent synthesis via `ctx.session.run({ isolate: true })` (never pollutes primary group session)
 * - Saves Agent-friendly JSON (`digests/YYYY-MM-DD.json` & `digests/latest.json`) + human Markdown (`digests/YYYY-MM-DD.md`)
 * - Optional `--html` view rendered via `templates/digest.html`
 * - `/群梳理 视图 [clean|warm|dark]` re-renders `digests/latest.json` into any HTML theme at **0 Token**!
 */
import {
  computeGroupStats,
  filterDigestMessages,
  formatDateStr,
  normalizeTheme,
  parseDigestAnalysis,
  renderDigestHtml,
  renderDigestMarkdown,
  THEME_LABELS,
  VALID_THEMES,
} from "./lib/stats.mjs";

const NATIVE_BUTTON_PLATFORMS = new Set(["feishu", "discord", "telegram"]);
const FALLBACK_HTML =
  '<!DOCTYPE html><html lang="zh-CN" data-theme="{{THEME}}"><head><meta charset="utf-8" /><title>{{TITLE}} · {{DATE}}</title></head>' +
  "<body><main><h1>{{TITLE}}</h1><p>{{ONE_LINE_SUMMARY}}</p><section>{{TOP_SPEAKERS_HTML}}</section>" +
  "<section>{{TOPICS_HTML}}</section><section>{{DECISIONS_HTML}}</section><section>{{ACTION_ITEMS_HTML}}</section>" +
  "<section>{{HIGHLIGHTS_HTML}}</section><section>{{UNANSWERED_HTML}}</section></main></body></html>";

function isViewSubcommand(args) {
  const first = String(args[0] || "").trim().toLowerCase();
  return first === "视图" || first === "view" || first === "html" || first === "主题";
}

function parseCommandOptions(args, cfg) {
  let hours = Number(cfg.defaultHours) || 24;
  let wantHtml = false;
  let theme = normalizeTheme(cfg.theme, "clean");

  for (const raw of args) {
    const token = String(raw || "").trim();
    if (!token) continue;
    const lower = token.toLowerCase();
    if (lower === "--html" || lower === "-h" || lower === "html") {
      wantHtml = true;
      continue;
    }
    if (lower.startsWith("--theme=")) {
      theme = normalizeTheme(lower.slice("--theme=".length), theme);
      wantHtml = true;
      continue;
    }
    if (VALID_THEMES.has(lower)) {
      theme = lower;
      wantHtml = true;
      continue;
    }
    if (/^\d+(?:\.\d+)?h?$/i.test(token)) {
      const parsed = Number(token.replace(/h$/i, ""));
      if (Number.isFinite(parsed) && parsed > 0) {
        hours = Math.max(1, Math.min(168, Math.round(parsed)));
      }
    }
  }
  return { hours, wantHtml, theme };
}

function buildDigestPrompt(scopeLabel, hours, messages, stats) {
  const transcript = messages
    .slice(-80)
    .map((m, idx) => {
      const speaker = String(m.senderLabel || m.senderId || "群成员").trim();
      const body = String(m.body || "").trim().replace(/\s+/g, " ").slice(0, 240);
      return `${idx + 1}. [${speaker}] ${body}`;
    })
    .join("\n");

  const statsBrief = [
    `群聊空间：${scopeLabel}`,
    `回看窗口：近 ${hours} 小时`,
    `有效消息数：${stats.messageCount} 条`,
    `活跃成员数：${stats.activeSpeakers} 人`,
    `高频发言：${stats.topSpeakers.map((s) => `${s.name}(${s.count})`).join("、") || "无"}`,
    `分享链接数：${stats.linkCount}`,
    `启发式待跟进提问：${stats.unansweredQuestions.length} 条`,
  ].join("\n");

  return [
    "请根据以下客观统计与群聊记录，输出结构化 JSON 群聊梳理结果：",
    "",
    "【客观统计】",
    statsBrief,
    "",
    "【群聊记录】",
    transcript,
  ].join("\n");
}

function formatConciseReply(payload, htmlUrl) {
  const { dateStr, hours, stats, analysis } = payload;
  const lines = [
    `📊 群聊梳理完成（近 ${hours} 小时 · ${stats.messageCount} 条消息 / ${stats.activeSpeakers} 人参与）`,
    `💡 一句话总结：${analysis.oneLineSummary}`,
  ];

  if (analysis.topics.length > 0) {
    lines.push(
      `📌 核心话题：${analysis.topics
        .slice(0, 3)
        .map((t) => t.title)
        .join(" / ")}`,
    );
  }
  if (analysis.decisions.length > 0) {
    lines.push(`✅ 关键结论：${analysis.decisions.slice(0, 2).join("；")}`);
  }
  if (analysis.actionItems.length > 0) {
    lines.push(`📝 待办事项：${analysis.actionItems.slice(0, 2).join("；")}`);
  }
  if (stats.unansweredQuestions.length > 0) {
    lines.push(`❓ 待跟进提问：${stats.unansweredQuestions.length} 条`);
  }

  lines.push(`📁 已落盘：digests/${dateStr}.json · digests/${dateStr}.md`);
  if (htmlUrl) {
    lines.push(`🌐 HTML 视图（${THEME_LABELS[payload.theme] || payload.theme}）：${htmlUrl}`);
  } else {
    lines.push(`💡 如需切换 HTML 视图，可零 Token 执行：/群梳理 视图 [clean|warm|dark]`);
  }
  return lines.join("\n");
}

async function handleRenderView(args, cfg, ctx, opts = {}) {
  const rawLatest = await ctx.files.read("digests/latest.json");
  if (!rawLatest) {
    return ctx.reply("尚未找到已落盘的梳理数据（digests/latest.json），请先执行 `/群梳理` 生成数据。", {
      reason: "digest_latest_missing",
    });
  }

  let saved;
  try {
    saved = JSON.parse(rawLatest);
  } catch {
    return ctx.reply("已保存的 digests/latest.json 格式异常，请重新执行 `/群梳理` 生成。", {
      reason: "digest_latest_corrupt",
    });
  }

  const requestedTheme = args[1] || cfg.theme || saved.theme || "clean";
  const theme = normalizeTheme(requestedTheme, normalizeTheme(cfg.theme, "clean"));
  const dateStr = typeof saved.dateStr === "string" && saved.dateStr ? saved.dateStr : formatDateStr(Date.now());
  const nextPayload = {
    ...saved,
    dateStr,
    theme,
    generatedAt: saved.generatedAt || new Date().toISOString(),
  };

  const htmlRel = `digests/${dateStr}.html`;
  const tpl = (typeof ctx.template === "function" ? await ctx.template("digest.html") : null) || FALLBACK_HTML;
  const html = renderDigestHtml(tpl, nextPayload);
  await ctx.files.write(htmlRel, html);
  const htmlUrl = ctx.files.url(htmlRel);
  const fromButton = opts.fromButton === true;

  const replyLines = fromButton
    ? [
        `✅ 网页看板已生成（已零 Token 重新渲染 HTML 视图）`,
        `• 主题：${THEME_LABELS[theme] || theme}`,
        `• 日期：${dateStr}`,
        `• 视图链接：${htmlUrl}`,
      ]
    : [
        `🎨 已零 Token 重新渲染 HTML 视图（复用 digests/latest.json）`,
        `• 主题：${THEME_LABELS[theme] || theme}`,
        `• 日期：${dateStr}`,
        `• 视图链接：${htmlUrl}`,
      ];

  const replyOpts = {
    reason: "digest_view_rerender_zero_token",
    files: [
      {
        dataFile: htmlRel,
        name: `group-digest-${dateStr}.html`,
        mimeType: "text/html",
      },
    ],
  };
  if (fromButton) {
    replyOpts.updateOrigin = true;
    replyOpts.buttons = [{ id: "render_html", label: "🔄 刷新网页看板" }];
  }

  return ctx.reply(replyLines.join("\n"), replyOpts);
}

async function executeDigestPipeline({ scopeKey, scopeLabel, hours, wantHtml, theme, minMessages, nowMs, ctx }) {
  const historyRes = await ctx.history(scopeKey, { hours, limit: 100 });
  const rawMessages = Array.isArray(historyRes && historyRes.messages) ? historyRes.messages : [];
  const messages = filterDigestMessages(rawMessages);
  const stats = computeGroupStats(messages);

  if (stats.messageCount < minMessages) {
    return {
      enough: false,
      stats,
      replyText: `近 ${hours} 小时仅收集到 ${stats.messageCount} 条有效消息（低于阈值 ${minMessages} 条），已零 Token 跳过总结。`,
    };
  }

  const prompt = buildDigestPrompt(scopeLabel, hours, messages, stats);
  const sessionRes = await ctx.session.run({
    prompt,
    isolate: true,
    json: true,
    timeoutMs: 45_000,
  });

  const hasStructuredData =
    sessionRes &&
    sessionRes.ok &&
    sessionRes.data !== null &&
    typeof sessionRes.data === "object" &&
    !Array.isArray(sessionRes.data);
  const analysis = hasStructuredData
    ? parseDigestAnalysis(JSON.stringify(sessionRes.data), stats)
    : sessionRes && sessionRes.ok && typeof sessionRes.text === "string" && sessionRes.text.trim()
      ? parseDigestAnalysis(sessionRes.text, stats)
      : parseDigestAnalysis(
          `近 ${hours} 小时共 ${stats.messageCount} 条消息，活跃成员 ${stats.activeSpeakers} 位。`,
          stats,
        );

  const dateStr = formatDateStr(nowMs);
  const payload = {
    version: 1,
    dateStr,
    generatedAt: new Date(nowMs).toISOString(),
    scopeKey,
    scopeLabel,
    hours,
    theme,
    stats,
    analysis,
  };

  const jsonText = `${JSON.stringify(payload, null, 2)}\n`;
  const mdText = renderDigestMarkdown(dateStr, scopeLabel, stats, analysis);

  await ctx.files.write(`digests/${dateStr}.json`, jsonText);
  await ctx.files.write("digests/latest.json", jsonText);
  await ctx.files.write(`digests/${dateStr}.md`, mdText);

  let htmlUrl = "";
  if (wantHtml) {
    const htmlRel = `digests/${dateStr}.html`;
    const tpl = (typeof ctx.template === "function" ? await ctx.template("digest.html") : null) || FALLBACK_HTML;
    const html = renderDigestHtml(tpl, payload);
    await ctx.files.write(htmlRel, html);
    htmlUrl = ctx.files.url(htmlRel);
  }

  return {
    enough: true,
    payload,
    htmlUrl,
    replyText: formatConciseReply(payload, htmlUrl),
  };
}

export default {
  async onCommand(cmd, ctx) {
    const scopeKey = String((cmd && cmd.scopeKey) || ctx.scopeKey || "").trim();
    if (!scopeKey || scopeKey === "*") {
      return ctx.reply("当前未定位到具体群聊空间，请在群内执行 `/群梳理`。", {
        reason: "digest_missing_scope",
      });
    }

    const cfg = (await ctx.config.get()) || {};
    const args = Array.isArray(cmd && cmd.args) ? cmd.args : [];

    // 0-Token HTML theme re-render from saved digests/latest.json
    if (isViewSubcommand(args)) {
      return await handleRenderView(args, cfg, ctx);
    }

    const { hours, wantHtml, theme } = parseCommandOptions(args, cfg);
    const minMessages = Math.max(1, Number(cfg.minMessages) || 3);
    const evTs = cmd && cmd.event && cmd.event.timestamp ? Date.parse(cmd.event.timestamp) : NaN;
    const nowMs = Number.isFinite(evTs) ? evTs : Date.now();
    const scopeLabel =
      (cmd && cmd.event && cmd.event.chatLabel) ||
      (cmd && cmd.chatLabel) ||
      scopeKey;
    const platform = String(
      (cmd && cmd.platform) || (cmd && cmd.event && cmd.event.platform) || scopeKey.split("/")[0] || "",
    )
      .trim()
      .toLowerCase();

    const result = await executeDigestPipeline({
      scopeKey,
      scopeLabel,
      hours,
      wantHtml,
      theme,
      minMessages,
      nowMs,
      ctx,
    });

    const replyOpts = {
      reason: result.enough ? "digest_generated" : "digest_below_threshold_zero_token",
    };
    if (result.enough && !wantHtml && NATIVE_BUTTON_PLATFORMS.has(platform)) {
      replyOpts.buttons = [{ id: "render_html", label: "🌐 生成网页看板" }];
    }
    return ctx.reply(result.replyText, replyOpts);
  },

  async onEvent(event, ctx) {
    if (
      !event ||
      event.kind !== "interaction" ||
      event.subType !== "button" ||
      !event.rawMeta ||
      event.rawMeta.buttonId !== "render_html"
    ) {
      return { action: "next" };
    }
    const cfg = (await ctx.config.get()) || {};
    return await handleRenderView([], cfg, ctx, { fromButton: true });
  },

  async onSchedule(schedule, ctx) {
    const scopeKey = String((schedule && schedule.scopeKey) || ctx.scopeKey || "").trim();
    const cfg = (await ctx.config.get()) || {};
    if (!cfg.autoScheduleEnabled) {
      return { action: "drop", reason: "auto_schedule_disabled" };
    }
    if (!scopeKey || scopeKey === "*") {
      return { action: "drop", reason: "schedule_wildcard_scope_skipped" };
    }

    const hours = Math.max(1, Math.min(168, Number(cfg.defaultHours) || 24));
    const minMessages = Math.max(1, Number(cfg.minMessages) || 3);
    const theme = normalizeTheme(cfg.theme, "clean");

    const result = await executeDigestPipeline({
      scopeKey,
      scopeLabel: scopeKey,
      hours,
      wantHtml: false,
      theme,
      minMessages,
      nowMs: Date.now(),
      ctx,
    });

    if (!result.enough) {
      return { action: "drop", reason: "digest_below_threshold_zero_token" };
    }
    await ctx.send(scopeKey, result.replyText);
    return { action: "drop", reason: "digest_schedule_sent" };
  },
};
