/**
 * Pure zero-dependency deterministic stats, JSON parser & Markdown/HTML renderers
 * for the `group-digest` layered extension package (0 Token).
 */

const SELF_CMD_RE = /^\/(?:群梳理|digest|summary|群分析)(?:@[A-Za-z0-9_.-]+)?(?:\s|$)/i;
const SELF_REPLY_RE = /^(?:📊\s*群聊梳理完成|🎨\s*已零\s*Token\s*重新渲染|近\s*\d+\s*小时仅收集到\s*\d+\s*条有效消息)/;
const URL_RE = /https?:\/\/[^\s<>()]+/gi;
const QUESTION_END_RE = /[?？]\s*$/;
const QUESTION_HINT_RE = /(?:请问|怎么|谁知道|报错|为什么|为啥|求助|怎么办|帮看看|卡住|有没有人)/;
const BOT_PLACEHOLDER_RE = /^(?:机器人回复|AI\s*助手|bot:\S+)$/i;

export function cleanBotLabel(rawBotLabel, fallback = "AI 助手") {
  const raw = String(rawBotLabel || "").trim();
  if (!raw) return fallback;
  const cleaned = raw.replace(/\s*[(（][^()（）]+[)）]\s*$/, "").trim();
  if (!cleaned || BOT_PLACEHOLDER_RE.test(cleaned)) return fallback;
  return cleaned;
}

export const VALID_THEMES = new Set(["clean", "warm", "dark"]);

export const THEME_LABELS = {
  clean: "极简笔记 (clean)",
  warm: "暖色手账 (warm)",
  dark: "暗色终端 (dark)",
};

export function normalizeTheme(raw, fallback = "clean") {
  const key = String(raw || "").trim().toLowerCase();
  if (VALID_THEMES.has(key)) return key;
  return VALID_THEMES.has(fallback) ? fallback : "clean";
}

export function formatDateStr(tsMs) {
  const d = new Date(Number.isFinite(tsMs) ? tsMs : Date.now());
  return d.toISOString().slice(0, 10);
}

export function escapeHtml(raw) {
  return String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Filters out empty messages, self-invoked digest commands, and own operational replies. */
export function filterDigestMessages(rawMessages) {
  if (!Array.isArray(rawMessages)) return [];
  return rawMessages.filter((m) => {
    if (!m || typeof m !== "object") return false;
    const body = typeof m.body === "string" ? m.body.trim() : "";
    if (!body) return false;
    if (SELF_CMD_RE.test(body)) return false;
    if (m.direction === "outbound" && SELF_REPLY_RE.test(body)) return false;
    return true;
  });
}

function resolveSpeakerName(m, botName) {
  const label = typeof m?.senderLabel === "string" ? m.senderLabel.trim() : "";
  const id = typeof m?.senderId === "string" ? m.senderId.trim() : "";
  if (m?.direction === "outbound" || id.startsWith("bot:") || BOT_PLACEHOLDER_RE.test(label)) {
    if (label && !BOT_PLACEHOLDER_RE.test(label)) return cleanBotLabel(label);
    return cleanBotLabel(botName, "AI 助手");
  }
  if (label) return label;
  if (id) return id;
  return "群成员";
}

function resolveSpeakerIdentityKey(m, botName) {
  const label = typeof m?.senderLabel === "string" ? m.senderLabel.trim() : "";
  const id = typeof m?.senderId === "string" ? m.senderId.trim() : "";
  if (m?.direction === "outbound" || id.startsWith("bot:") || BOT_PLACEHOLDER_RE.test(label)) {
    return "__bot__";
  }
  if (id) return `id:${id}`;
  return `name:${resolveSpeakerName(m, botName)}`;
}

function hasExplicitSpeakerLabel(m) {
  const label = typeof m?.senderLabel === "string" ? m.senderLabel.trim() : "";
  if (!label) return false;
  return !BOT_PLACEHOLDER_RE.test(label);
}

function isLikelyQuestion(text) {
  return QUESTION_END_RE.test(text) || QUESTION_HINT_RE.test(text);
}

/**
 * Deterministic 0-Token group statistics computation:
 * messageCount, activeSpeakers, topSpeakers, hourlyHistogram, linkCount, unansweredQuestions.
 */
export function computeGroupStats(rawMessages, opts = {}) {
  const botName = opts?.botName;
  const messages = filterDigestMessages(rawMessages);
  const speakerStats = new Map();
  const hourlyHistogram = Array.from({ length: 24 }, () => 0);
  let linkCount = 0;
  let minTs = Infinity;
  let maxTs = -Infinity;

  for (const m of messages) {
    const key = resolveSpeakerIdentityKey(m, botName);
    const label = resolveSpeakerName(m, botName);
    const explicit = hasExplicitSpeakerLabel(m) || (key === "__bot__" && Boolean(cleanBotLabel(botName, "")));
    const ts = typeof m.createdAtMs === "number" && Number.isFinite(m.createdAtMs) ? m.createdAtMs : 0;
    const prev = speakerStats.get(key);
    if (!prev) {
      speakerStats.set(key, { count: 1, latestLabel: label, latestTs: ts, hasExplicitLabel: explicit });
    } else {
      prev.count += 1;
      const isNewerOrSame = (ts === 0 && prev.latestTs === 0) || (ts > 0 && ts >= prev.latestTs);
      if (isNewerOrSame && (explicit || !prev.hasExplicitLabel)) {
        prev.latestLabel = label;
        prev.hasExplicitLabel = prev.hasExplicitLabel || explicit;
      } else if (explicit && !prev.hasExplicitLabel) {
        prev.latestLabel = label;
        prev.hasExplicitLabel = true;
      }
      if (ts > prev.latestTs) prev.latestTs = ts;
    }

    if (ts > 0) {
      if (ts < minTs) minTs = ts;
      if (ts > maxTs) maxTs = ts;
      const hour = new Date(ts).getHours();
      if (hour >= 0 && hour < 24) hourlyHistogram[hour] += 1;
    }

    const body = String(m.body || "");
    const urls = body.match(URL_RE);
    if (urls) linkCount += urls.length;
  }

  const total = messages.length;
  const topSpeakers = [...speakerStats.values()]
    .sort((a, b) => b.count - a.count || a.latestLabel.localeCompare(b.latestLabel))
    .slice(0, 6)
    .map((entry) => ({
      name: entry.latestLabel,
      count: entry.count,
      share: total > 0 ? Math.round((entry.count / total) * 100) : 0,
    }));

  let peakHour = 0;
  let peakCount = 0;
  for (let h = 0; h < 24; h += 1) {
    if (hourlyHistogram[h] > peakCount) {
      peakCount = hourlyHistogram[h];
      peakHour = h;
    }
  }

  // Heuristic: question messages from human members where no different speaker responds within the next 3 messages.
  const unansweredQuestions = [];
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i];
    const askerKey = resolveSpeakerIdentityKey(m, botName);
    if (askerKey === "__bot__") continue;
    const body = String(m.body || "").trim();
    if (!isLikelyQuestion(body)) continue;
    const asker = speakerStats.get(askerKey)?.latestLabel || resolveSpeakerName(m, botName);
    const lookahead = messages.slice(i + 1, i + 4);
    const hasDifferentResponder = lookahead.some((next) => {
      const nextKey = resolveSpeakerIdentityKey(next, botName);
      const nextBody = String(next.body || "").trim();
      return nextKey !== askerKey && !isLikelyQuestion(nextBody) && nextBody.length >= 6;
    });
    if (!hasDifferentResponder) {
      unansweredQuestions.push({
        speaker: asker,
        text: body.replace(/\s+/g, " ").slice(0, 140),
        timestamp:
          typeof m.createdAtMs === "number" && Number.isFinite(m.createdAtMs)
            ? new Date(m.createdAtMs).toISOString()
            : "",
      });
    }
  }

  return {
    messageCount: total,
    activeSpeakers: speakerStats.size,
    topSpeakers,
    hourlyHistogram,
    peakHour,
    peakCount,
    linkCount,
    unansweredQuestions: unansweredQuestions.slice(0, 5),
    timeRange: {
      startIso: Number.isFinite(minTs) ? new Date(minTs).toISOString() : "",
      endIso: Number.isFinite(maxTs) ? new Date(maxTs).toISOString() : "",
    },
  };
}

function asStringList(val) {
  if (!Array.isArray(val)) return [];
  return val
    .map((item) => {
      if (typeof item === "string") return item.trim();
      if (item && typeof item === "object") {
        const text = item.title || item.task || item.text || item.summary || item.name || "";
        const owner = item.owner || item.assignee || "";
        return owner && text ? `${text}（负责：${owner}）` : String(text).trim();
      }
      return "";
    })
    .filter(Boolean);
}

function normalizeTopics(val) {
  if (!Array.isArray(val)) return [];
  return val
    .map((item) => {
      if (typeof item === "string" && item.trim()) {
        return { title: item.trim(), summary: "", participants: [] };
      }
      if (!item || typeof item !== "object") return null;
      const title = String(item.title || item.topic || item.name || "").trim();
      const summary = String(item.summary || item.detail || item.description || "").trim();
      const participants = Array.isArray(item.participants)
        ? item.participants.map((p) => String(p).trim()).filter(Boolean)
        : [];
      if (!title && !summary) return null;
      return { title: title || summary.slice(0, 24), summary, participants };
    })
    .filter(Boolean);
}

function extractJsonBlock(rawText) {
  const text = String(rawText || "").trim();
  if (!text) return null;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidate = fenced ? fenced[1].trim() : text;
  const firstBrace = candidate.indexOf("{");
  const lastBrace = candidate.lastIndexOf("}");
  if (firstBrace < 0 || lastBrace <= firstBrace) return null;
  try {
    const parsed = JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Parses isolated Agent JSON output with clean plain-bullet fallback. */
export function parseDigestAnalysis(rawText, stats) {
  const parsed = extractJsonBlock(rawText);
  if (parsed) {
    const topics = normalizeTopics(parsed.topics);
    const decisions = asStringList(parsed.decisions);
    const actionItems = asStringList(parsed.actionItems);
    const highlights = asStringList(parsed.highlights);
    const oneLineSummary =
      typeof parsed.oneLineSummary === "string" && parsed.oneLineSummary.trim()
        ? parsed.oneLineSummary.trim()
        : topics[0]?.title || `共梳理 ${stats.messageCount} 条群聊消息，${stats.activeSpeakers} 位成员参与讨论。`;
    return {
      oneLineSummary,
      topics,
      decisions,
      actionItems,
      highlights,
      structured: true,
    };
  }

  const lines = String(rawText || "")
    .split(/\r?\n/)
    .map((l) => l.replace(/^[-*•\d.)\s]+/, "").trim())
    .filter(Boolean);
  const oneLineSummary =
    lines[0] || `共梳理 ${stats.messageCount} 条群聊消息，${stats.activeSpeakers} 位成员参与讨论。`;
  return {
    oneLineSummary,
    topics: [],
    decisions: [],
    actionItems: [],
    highlights: lines.slice(0, 6),
    structured: false,
  };
}

/** Renders human-friendly Markdown report decoupled from storage & HTML presentation. */
export function renderDigestMarkdown(dateStr, scopeLabel, stats, analysis) {
  const lines = [
    `# 群聊梳理报告 · ${dateStr}`,
    "",
    `- **群聊空间**：${scopeLabel}`,
    `- **一句话总结**：${analysis.oneLineSummary}`,
    "",
    "## 核心指标",
    "",
    "| 指标 | 数值 |",
    "| --- | --- |",
    `| 有效消息数 | ${stats.messageCount} |`,
    `| 活跃发言人数 | ${stats.activeSpeakers} |`,
    `| 分享链接数 | ${stats.linkCount} |`,
    `| 峰值活跃时段 | ${stats.peakCount > 0 ? `${String(stats.peakHour).padStart(2, "0")}:00（${stats.peakCount} 条）` : "—"} |`,
    `| 待跟进提问 | ${stats.unansweredQuestions.length} |`,
    "",
  ];

  if (stats.topSpeakers.length > 0) {
    lines.push("## 活跃成员 Top", "");
    for (const sp of stats.topSpeakers) {
      lines.push(`- **${sp.name}**：${sp.count} 条（${sp.share}%）`);
    }
    lines.push("");
  }

  if (analysis.topics.length > 0) {
    lines.push("## 核心话题", "");
    for (const t of analysis.topics) {
      const who = t.participants.length > 0 ? `（参与：${t.participants.join("、")}）` : "";
      lines.push(`### ${t.title}${who}`);
      if (t.summary) lines.push(t.summary);
      lines.push("");
    }
  }

  if (analysis.decisions.length > 0) {
    lines.push("## 关键结论", "");
    for (const d of analysis.decisions) lines.push(`- ${d}`);
    lines.push("");
  }

  if (analysis.actionItems.length > 0) {
    lines.push("## 待办事项", "");
    for (const a of analysis.actionItems) lines.push(`- [ ] ${a}`);
    lines.push("");
  }

  if (analysis.highlights.length > 0) {
    lines.push("## 亮点与补充", "");
    for (const h of analysis.highlights) lines.push(`- ${h}`);
    lines.push("");
  }

  if (stats.unansweredQuestions.length > 0) {
    lines.push("## 待解答问题（启发式识别）", "");
    for (const q of stats.unansweredQuestions) {
      lines.push(`- **${q.speaker}**：${q.text}`);
    }
    lines.push("");
  }

  return lines.join("\n");
}

function renderListHtml(items, emptyText, tag = "li") {
  if (!Array.isArray(items) || items.length === 0) {
    return `<p class="empty">${escapeHtml(emptyText)}</p>`;
  }
  return `<ul class="list">${items.map((item) => `<${tag}>${escapeHtml(item)}</${tag}>`).join("")}</ul>`;
}

function renderTopicsHtml(topics) {
  if (!Array.isArray(topics) || topics.length === 0) {
    return `<p class="empty">暂无细分话题条目。</p>`;
  }
  return topics
    .map((t) => {
      const chips =
        Array.isArray(t.participants) && t.participants.length > 0
          ? `<div class="chips">${t.participants.map((p) => `<span class="chip">${escapeHtml(p)}</span>`).join("")}</div>`
          : "";
      return `<article class="topic-card"><h3>${escapeHtml(t.title)}</h3>${
        t.summary ? `<p>${escapeHtml(t.summary)}</p>` : ""
      }${chips}</article>`;
    })
    .join("\n");
}

function renderSpeakersHtml(topSpeakers) {
  if (!Array.isArray(topSpeakers) || topSpeakers.length === 0) {
    return `<p class="empty">暂无发言统计。</p>`;
  }
  const maxCount = Math.max(1, ...topSpeakers.map((s) => s.count || 0));
  return topSpeakers
    .map((s) => {
      const pct = Math.max(6, Math.round(((s.count || 0) / maxCount) * 100));
      return `<div class="bar-row"><span class="bar-label">${escapeHtml(s.name)}</span><div class="bar-track"><div class="bar-fill" style="width:${pct}%"></div></div><span class="bar-val">${s.count} 条 (${s.share}%)</span></div>`;
    })
    .join("\n");
}

function renderHistogramHtml(hourlyHistogram) {
  const arr = Array.isArray(hourlyHistogram) && hourlyHistogram.length === 24
    ? hourlyHistogram
    : Array.from({ length: 24 }, () => 0);
  const maxVal = Math.max(1, ...arr);
  return arr
    .map((count, hour) => {
      const height = count > 0 ? Math.max(10, Math.round((count / maxVal) * 100)) : 3;
      const label = String(hour).padStart(2, "0");
      return `<div class="hist-col" title="${label}:00 · ${count} 条"><div class="hist-bar" style="height:${height}%"></div><span class="hist-lbl">${hour % 3 === 0 ? label : ""}</span></div>`;
    })
    .join("");
}

function renderUnansweredHtml(questions) {
  if (!Array.isArray(questions) || questions.length === 0) {
    return `<p class="empty">本时段未检测到明显的悬而未决提问。</p>`;
  }
  return `<ul class="list">${questions
    .map((q) => `<li><strong>${escapeHtml(q.speaker)}</strong>：${escapeHtml(q.text)}</li>`)
    .join("")}</ul>`;
}

/**
 * Pure 0-Token HTML renderer: injects structured JSON digest payload into `templates/digest.html`.
 */
export function renderDigestHtml(template, payload) {
  const theme = normalizeTheme(payload.theme, "clean");
  const stats = payload.stats || {};
  const analysis = payload.analysis || {};
  const replacements = {
    "{{THEME}}": escapeHtml(theme),
    "{{THEME_LABEL}}": escapeHtml(THEME_LABELS[theme] || theme),
    "{{TITLE}}": escapeHtml(`群聊梳理 · ${payload.scopeLabel || payload.scopeKey || "群聊"}`),
    "{{DATE}}": escapeHtml(payload.dateStr || ""),
    "{{SCOPE_LABEL}}": escapeHtml(payload.scopeLabel || payload.scopeKey || "群聊"),
    "{{HOURS}}": escapeHtml(String(payload.hours ?? 24)),
    "{{GENERATED_AT}}": escapeHtml(payload.generatedAt || ""),
    "{{ONE_LINE_SUMMARY}}": escapeHtml(analysis.oneLineSummary || ""),
    "{{MESSAGE_COUNT}}": escapeHtml(String(stats.messageCount ?? 0)),
    "{{ACTIVE_SPEAKERS}}": escapeHtml(String(stats.activeSpeakers ?? 0)),
    "{{LINK_COUNT}}": escapeHtml(String(stats.linkCount ?? 0)),
    "{{UNANSWERED_COUNT}}": escapeHtml(String(Array.isArray(stats.unansweredQuestions) ? stats.unansweredQuestions.length : 0)),
    "{{PEAK_HOUR}}": escapeHtml(
      stats.peakCount > 0 ? `${String(stats.peakHour).padStart(2, "0")}:00 (${stats.peakCount}条)` : "—",
    ),
    "{{TOP_SPEAKERS_HTML}}": renderSpeakersHtml(stats.topSpeakers),
    "{{HISTOGRAM_HTML}}": renderHistogramHtml(stats.hourlyHistogram),
    "{{TOPICS_HTML}}": renderTopicsHtml(analysis.topics),
    "{{DECISIONS_HTML}}": renderListHtml(analysis.decisions, "暂无明确结论。"),
    "{{ACTION_ITEMS_HTML}}": renderListHtml(analysis.actionItems, "暂无待办事项。"),
    "{{HIGHLIGHTS_HTML}}": renderListHtml(analysis.highlights, "暂无额外亮点。"),
    "{{UNANSWERED_HTML}}": renderUnansweredHtml(stats.unansweredQuestions),
  };

  let out = String(template || "");
  for (const [token, value] of Object.entries(replacements)) {
    out = out.split(token).join(value);
  }
  return out;
}
