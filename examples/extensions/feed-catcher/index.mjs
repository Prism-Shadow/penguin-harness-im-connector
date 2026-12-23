/**
 * World Layered Extension: `feed-catcher` (多源链接与资讯捕手)
 *
 * Cross-platform deduplicated link catcher + RSS/Atom subscription manager:
 * - Global shared KV cache (`ctx.kv.get("url:" + hash, "*")`) -> SAME URL posted in Feishu
 *   and later in Discord/Telegram hits cache at **0 Token** across platforms!
 * - Isolated Agent 3-line "省流卡片" summary via `ctx.session.run({ isolate: true })`
 * - Persists knowledge base clips into `clips/YYYY-MM-DD.md` & `clips/index.jsonl` via `ctx.files.write(...)`
 * - Supports `/订阅 add <url> | ls | del <url> | pull` and periodic `feed-poll` schedule
 */
import {
  extractHtmlTitle,
  extractUrls,
  formatClipMarkdown,
  formatDateStr,
  hashUrl,
  matchesAllowedDomains,
  normalizeUrl,
  parseFeedXml,
  stripHtmlToText,
} from "./lib/feed-parser.mjs";

const GLOBAL_CACHE_SCOPE = "*";
const MAX_SEEN_GUIDS = 300;

function isSlashCommand(text) {
  return /^\/[\p{L}\p{N}_-]+/u.test(String(text || "").trim());
}

function buildFallbackSummary(title, excerpt) {
  const cleanTitle = title || "未命名网页";
  const snippet = String(excerpt || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 140);
  return [
    `核心主题：${cleanTitle}`,
    `关键结论：${snippet || "页面已抓取，建议点击原文查看完整细节。"}`,
    `适合谁看：关注该主题或需要快速了解原文要点的群成员`,
  ].join("\n");
}

async function appendClipToFiles(ctx, entry, nowMs) {
  const dateStr = formatDateStr(nowMs);
  const mdRel = `clips/${dateStr}.md`;
  const existingMd = await ctx.files.read(mdRel);
  const header = `# 群聊资讯剪藏 · ${dateStr}\n\n`;
  const nextMd = existingMd ? `${existingMd.trimEnd()}\n\n${formatClipMarkdown(entry)}` : `${header}${formatClipMarkdown(entry)}`;
  await ctx.files.write(mdRel, nextMd);

  const indexRel = "clips/index.jsonl";
  const existingIndex = await ctx.files.read(indexRel);
  const line = JSON.stringify({
    capturedAt: entry.capturedAt,
    hash: entry.hash,
    url: entry.url,
    title: entry.title,
    kind: entry.kind,
    sourceScope: entry.sourceScope,
    ...(entry.feedTitle ? { feedTitle: entry.feedTitle } : {}),
  });
  const nextIndex = existingIndex ? `${existingIndex.trimEnd()}\n${line}\n` : `${line}\n`;
  await ctx.files.write(indexRel, nextIndex);
  return { mdRel, indexRel };
}

async function fetchTextSafe(ctx, url, timeoutMs = 10_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await ctx.fetch(url, {
      method: "GET",
      headers: {
        "user-agent": "PenguinWorld-FeedCatcher/1.0",
        accept: "text/html,application/xhtml+xml,application/xml,application/rss+xml,application/atom+xml,text/plain;q=0.9,*/*;q=0.5",
      },
      signal: controller.signal,
    });
    if (!res || !res.ok) {
      return { ok: false, status: res ? res.status : 0, text: "" };
    }
    const text = await res.text();
    return { ok: true, status: res.status, text };
  } catch (err) {
    return { ok: false, status: 0, text: "", error: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

async function summarizeUrlWithCache(ctx, rawUrl, opts = {}) {
  const url = normalizeUrl(rawUrl);
  const urlHash = hashUrl(url);
  const cacheKey = `url:${urlHash}`;

  // Cross-platform shared cache check (scopeKey = "*") -> 0 Token on cache hit!
  const cached = await ctx.kv.get(cacheKey, GLOBAL_CACHE_SCOPE);
  if (cached && typeof cached === "object" && typeof cached.summary === "string" && cached.summary.trim()) {
    return { hit: true, entry: cached };
  }

  let title = String(opts.titleHint || "").trim();
  let bodyText = String(opts.contentHint || "").trim();

  if (!bodyText) {
    const fetched = await fetchTextSafe(ctx, url);
    if (!fetched.ok) {
      return {
        hit: false,
        failed: true,
        error: fetched.error || `HTTP ${fetched.status || "network_error"}`,
      };
    }
    if (!title) title = extractHtmlTitle(fetched.text);
    bodyText = stripHtmlToText(fetched.text, 4000);
  }

  if (!title) title = url;

  const prompt = [
    "请为以下内容生成 3 行中文「省流卡片」（核心主题 / 3 条关键结论 / 适合谁看）：",
    "",
    `标题：${title}`,
    `链接：${url}`,
    ...(opts.feedTitle ? [`订阅源：${opts.feedTitle}`] : []),
    "",
    "正文摘录：",
    bodyText.slice(0, 3500),
  ].join("\n");

  const sessionRes = await ctx.session.run({
    prompt,
    isolate: true,
    timeoutMs: 30_000,
  });

  const summary =
    sessionRes &&
    sessionRes.ok &&
    !sessionRes.dryRun &&
    typeof sessionRes.text === "string" &&
    sessionRes.text.trim()
      ? sessionRes.text.trim()
      : buildFallbackSummary(title, bodyText);

  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const entry = {
    url,
    hash: urlHash,
    title,
    summary,
    kind: opts.kind || "url",
    ...(opts.feedTitle ? { feedTitle: opts.feedTitle } : {}),
    sourceScope: ctx.scopeKey,
    capturedAt: new Date(nowMs).toISOString(),
  };

  await ctx.kv.set(cacheKey, entry, GLOBAL_CACHE_SCOPE);
  await appendClipToFiles(ctx, entry, nowMs);

  return { hit: false, entry };
}

function formatCatchReply(entry, hit) {
  const prefix = hit ? "⚡ [跨群缓存命中 · 0 Token]" : "📎 [链接已捕获并归档]";
  return `${prefix} ${entry.title}\n${entry.summary}\n🔗 ${entry.url}`;
}

async function loadFeeds(ctx) {
  const saved = await ctx.kv.get("feeds");
  return Array.isArray(saved) ? saved.filter((u) => typeof u === "string" && u.trim()) : [];
}

async function saveFeeds(ctx, feeds) {
  await ctx.kv.set("feeds", feeds);
}

async function loadSeenGuids(ctx) {
  const saved = await ctx.kv.get("seen_guids");
  return Array.isArray(saved) ? saved.filter((id) => typeof id === "string" && id.trim()) : [];
}

async function saveSeenGuids(ctx, guids) {
  const deduped = [...new Set(guids)].slice(-MAX_SEEN_GUIDS);
  await ctx.kv.set("seen_guids", deduped);
}

async function pullSubscribedFeeds(ctx, nowMs) {
  const feeds = await loadFeeds(ctx);
  if (feeds.length === 0) {
    return {
      ok: true,
      items: [],
      message: "当前群尚未配置任何 RSS/Atom 订阅源，可用 `/订阅 add <url>` 添加。",
    };
  }

  const cfg = (await ctx.config.get()) || {};
  const maxItems = Math.max(1, Math.min(10, Number(cfg.maxItemsPerPull) || 3));
  const seenList = await loadSeenGuids(ctx);
  const seenSet = new Set(seenList);
  const collected = [];
  const errors = [];

  for (const feedUrl of feeds) {
    if (collected.length >= maxItems) break;
    const fetched = await fetchTextSafe(ctx, feedUrl);
    if (!fetched.ok) {
      errors.push(`${feedUrl}（${fetched.error || `HTTP ${fetched.status}`}）`);
      continue;
    }
    const parsed = parseFeedXml(fetched.text);
    for (const item of parsed.items) {
      if (collected.length >= maxItems) break;
      const guidKey = `${hashUrl(feedUrl)}:${item.id}`;
      if (seenSet.has(guidKey)) continue;
      seenSet.add(guidKey);
      seenList.push(guidKey);

      const targetUrl = item.link || feedUrl;
      const result = await summarizeUrlWithCache(ctx, targetUrl, {
        titleHint: item.title,
        contentHint: item.summary,
        feedTitle: parsed.feedTitle || feedUrl,
        kind: "rss",
        nowMs,
      });
      if (result && result.entry) {
        collected.push({
          ...result.entry,
          hit: Boolean(result.hit),
          feedTitle: parsed.feedTitle || feedUrl,
        });
      }
    }
  }

  await saveSeenGuids(ctx, seenList);

  if (collected.length === 0) {
    const errNote = errors.length > 0 ? `\n⚠️ 拉取失败：${errors.join("；")}` : "";
    return {
      ok: true,
      items: [],
      message: `📡 已检查 ${feeds.length} 个订阅源，暂无未读新条目（零 Token）。${errNote}`,
    };
  }

  const cards = collected.map((item, idx) => {
    const tag = item.hit ? "⚡缓存" : "🆕新讯";
    return `${idx + 1}. [${tag}] ${item.title}（${item.feedTitle}）\n${item.summary}\n🔗 ${item.url}`;
  });
  const errNote = errors.length > 0 ? `\n⚠️ 部分源失败：${errors.join("；")}` : "";

  return {
    ok: true,
    items: collected,
    message: `📡 订阅拉取完成，新增 ${collected.length} 条资讯并已归档至 clips/：\n\n${cards.join("\n\n")}${errNote}`,
  };
}

export default {
  async onEvent(event, ctx) {
    if (!event || event.kind !== "message" || event.chatKind !== "group") {
      return { action: "next" };
    }
    const text = typeof event.text === "string" ? event.text.trim() : "";
    if (!text || isSlashCommand(text)) {
      return { action: "next" };
    }

    const cfg = (await ctx.config.get()) || {};
    if (cfg.autoCatchUrls === false) {
      return { action: "next" };
    }

    const urls = extractUrls(text);
    if (urls.length === 0) {
      return { action: "next" };
    }

    const matchedUrl = urls.find((u) => matchesAllowedDomains(u, cfg.allowedDomains));
    if (!matchedUrl) {
      return { action: "next" };
    }

    // When a user explicitly @mentions the bot with a question alongside a URL,
    // let the main AI handle the question instead of short-circuiting with a cached link card.
    const textWithoutUrls = text.replace(/https?:\/\/\S+/gi, "").trim();
    const isMentionQuestion = event.mentioned === true && textWithoutUrls.length >= 2;

    const evTs = event.timestamp ? Date.parse(event.timestamp) : NaN;
    const nowMs = Number.isFinite(evTs) ? evTs : Date.now();
    const res = await summarizeUrlWithCache(ctx, matchedUrl, { kind: "url", nowMs });
    if (res.failed || !res.entry) {
      ctx.log(`feed-catcher skipped unreachable url=${matchedUrl}: ${res.error || "unknown"}`);
      return { action: "next" };
    }
    if (isMentionQuestion) {
      ctx.log(`feed-catcher archived url=${matchedUrl} silently and yielded to @mention question`);
      return { action: "next" };
    }

    return ctx.reply(formatCatchReply(res.entry, res.hit), {
      reason: res.hit ? "feed_catcher_cache_hit_zero_token" : "feed_catcher_url_captured",
    });
  },

  async onCommand(cmd, ctx) {
    const args = Array.isArray(cmd && cmd.args) ? cmd.args : [];
    const sub = String(args[0] || "ls").trim().toLowerCase();
    const evTs = cmd && cmd.event && cmd.event.timestamp ? Date.parse(cmd.event.timestamp) : NaN;
    const nowMs = Number.isFinite(evTs) ? evTs : Date.now();

    if (sub === "add" || sub === "添加") {
      const rawUrl = String(args[1] || "").trim();
      const extracted = extractUrls(rawUrl);
      if (extracted.length === 0) {
        return ctx.reply("用法：`/订阅 add <RSS/Atom链接>`，请提供合法的 http(s) 地址。", {
          reason: "feed_add_invalid_url",
        });
      }
      const targetUrl = extracted[0];
      const feeds = await loadFeeds(ctx);
      if (feeds.includes(targetUrl)) {
        return ctx.reply(`该订阅源已存在：${targetUrl}`, { reason: "feed_add_duplicate" });
      }
      feeds.push(targetUrl);
      await saveFeeds(ctx, feeds);
      return ctx.reply(`✅ 已添加订阅源（当前共 ${feeds.length} 个）：\n${targetUrl}\n发送 \`/订阅 pull\` 可立即拉取最新内容。`, {
        reason: "feed_added",
      });
    }

    if (sub === "ls" || sub === "list" || sub === "列表") {
      const feeds = await loadFeeds(ctx);
      if (feeds.length === 0) {
        return ctx.reply("当前群暂无 RSS/Atom 订阅源。\n用法：`/订阅 add <url> | ls | del <url> | pull`", {
          reason: "feed_list_empty",
        });
      }
      const listText = feeds.map((u, i) => `${i + 1}. ${u}`).join("\n");
      return ctx.reply(`📡 当前群订阅源（共 ${feeds.length} 个）：\n${listText}`, {
        reason: "feed_list",
      });
    }

    if (sub === "del" || sub === "rm" || sub === "remove" || sub === "删除") {
      const rawTarget = String(args[1] || "").trim();
      if (!rawTarget) {
        return ctx.reply("用法：`/订阅 del <url或序号>`", { reason: "feed_del_missing_arg" });
      }
      const feeds = await loadFeeds(ctx);
      let idx = -1;
      if (/^\d+$/.test(rawTarget)) {
        const oneBased = Number.parseInt(rawTarget, 10);
        if (oneBased >= 1 && oneBased <= feeds.length) idx = oneBased - 1;
      } else {
        const normTarget = normalizeUrl(rawTarget);
        idx = feeds.findIndex((u) => u === normTarget || u === rawTarget);
      }
      if (idx < 0) {
        return ctx.reply(`未找到匹配的订阅源：${rawTarget}`, { reason: "feed_del_not_found" });
      }
      const [removed] = feeds.splice(idx, 1);
      await saveFeeds(ctx, feeds);
      return ctx.reply(`🗑️ 已移除订阅源：${removed}（剩余 ${feeds.length} 个）`, {
        reason: "feed_deleted",
      });
    }

    if (sub === "pull" || sub === "拉取") {
      const result = await pullSubscribedFeeds(ctx, nowMs);
      return ctx.reply(result.message, {
        reason: result.items.length > 0 ? "feed_pull_delivered" : "feed_pull_empty_zero_token",
      });
    }

    return ctx.reply("未知子命令。用法：`/订阅 add <url> | ls | del <url> | pull`", {
      reason: "feed_unknown_subcommand",
    });
  },

  async onSchedule(schedule, ctx) {
    const scopeKey = String((schedule && schedule.scopeKey) || ctx.scopeKey || "").trim();
    if (!scopeKey || scopeKey === "*") {
      return { action: "drop", reason: "feed_poll_wildcard_skipped" };
    }
    const result = await pullSubscribedFeeds(ctx, Date.now());
    if (result.items.length === 0) {
      return { action: "drop", reason: "feed_poll_no_new_items_zero_token" };
    }
    await ctx.send(scopeKey, result.message);
    return { action: "drop", reason: "feed_poll_sent" };
  },
};
