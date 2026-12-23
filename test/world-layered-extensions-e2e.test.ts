/**
 * Comprehensive E2E Verification Suite for C11:
 * 3 Practical Cross-Platform Layered Directory Extension Packages
 * (`group-digest`, `feed-catcher`, `room-sense`) running inside a real
 * `WorldLiveController` across Feishu, Discord, and Telegram scopes.
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { AmspRecord } from "@prismshadow/penguin-core";
import { MessagingHistoryRepo, openWorldDb, WorldStateRepo } from "../src/storage/index.js";
import {
  WorldLiveController,
  type WorldChannelEvent,
  type WorldChannelsPort,
  type WorldCreateSessionArgs,
  type WorldSessionRecord,
  type WorldTaskRunnerPort,
} from "../src/engine/index.js";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_EXT_DIR = path.resolve(THIS_DIR, "..", "examples", "extensions");

interface LocalTestServer {
  port: number;
  baseUrl: string;
  close: () => Promise<void>;
}

async function startLocalTestServer(): Promise<LocalTestServer> {
  const articleHtml = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>Penguin World 架构实践指南</title>
  <script>console.log("ignore-script-noise");</script>
  <style>body { color: #111; }</style>
</head>
<body>
  <article>
    <h1>Penguin World 分层扩展运行时</h1>
    <p>本文介绍如何通过数据与呈现解耦、隔离 Session 与跨群 KV 缓存构建零打扰的跨平台 IM 扩展插件。</p>
    <p>核心亮点包括：本地目录包热加载、0 Token 确定性门控、以及一键切换多主题 HTML 视图。</p>
  </article>
</body>
</html>`;

  const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Penguin 工程周报</title>
    <link>http://127.0.0.1/feed</link>
    <description>精选架构与 AI 工程动态</description>
    <item>
      <guid>rss-item-001</guid>
      <title><![CDATA[Node 24 原生 ESM 隔离 Worker 实战]]></title>
      <link>http://127.0.0.1/posts/node24-worker</link>
      <description><![CDATA[<p>零第三方依赖构建轻量级常驻 Worker 与 NDJSON RPC 通道，显著降低内存占用。</p>]]></description>
      <pubDate>Mon, 15 Jun 2026 08:00:00 GMT</pubDate>
    </item>
    <item>
      <guid>rss-item-002</guid>
      <title>跨平台群聊知识库自动归档方案</title>
      <link>http://127.0.0.1/posts/group-kb</link>
      <description>结合 Markdown 与 JSONL 索引，让人类与 Agent 都能高效检索群内沉淀资料。</description>
      <pubDate>Mon, 15 Jun 2026 09:00:00 GMT</pubDate>
    </item>
  </channel>
</rss>`;

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    if (reqUrl.pathname === "/article") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(articleHtml);
      return;
    }
    if (reqUrl.pathname === "/rss.xml") {
      res.writeHead(200, { "content-type": "application/rss+xml; charset=utf-8" });
      res.end(rssXml);
      return;
    }
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("Not Found");
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

interface E2EHarness {
  dir: string;
  worldState: WorldStateRepo;
  history: MessagingHistoryRepo;
  controller: WorldLiveController;
  createdSessions: Array<{ args: WorldCreateSessionArgs; record: WorldSessionRecord }>;
  dispatchedInputs: Array<{ sessionId: string; texts: string[] }>;
  getNowMs: () => number;
  setNowMs: (ms: number) => void;
  setAutoSessionReply: (fn: (sessionId: string, prompt: string) => string) => void;
  cleanup: () => Promise<void>;
}

const activeCleanups: Array<() => Promise<void>> = [];

function copyDirRecursive(srcDir: string, dstDir: string): void {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(src, dst);
    } else if (entry.isFile()) {
      fs.copyFileSync(src, dst);
    }
  }
}

async function createLayeredE2EHarness(initialNowMs: number): Promise<E2EHarness> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "world-ext-c11-e2e-"));
  const handle = openWorldDb({ dataRoot: dir, skipMigration: true });
  const worldState = new WorldStateRepo(handle.db);
  const history = new MessagingHistoryRepo(handle.db);

  let currentNowMs = initialNowMs;
  const listeners = new Map<string, Set<(evt: WorldChannelEvent) => void>>();
  const channels: WorldChannelsPort = {
    get(sessionId: string) {
      let set = listeners.get(sessionId);
      if (!set) {
        set = new Set();
        listeners.set(sessionId, set);
      }
      const current = set;
      return {
        subscribe(fn) {
          current.add(fn);
          return () => current.delete(fn);
        },
      };
    },
  };

  const emitAssistantReply = (sessionId: string, text: string) => {
    const subs = [...(listeners.get(sessionId) ?? [])];
    const push = (evt: WorldChannelEvent) => {
      for (const fn of subs) fn(evt);
    };
    push({ event: "server_event", data: JSON.stringify({ type: "task_state", state: "running" }) });
    push({
      event: "message",
      data: JSON.stringify({ type: "model_msg", payload: { type: "text", role: "assistant", text } }),
    });
    push({ event: "server_event", data: JSON.stringify({ type: "task_state", state: "idle" }) });
  };

  let autoReplyFn: (sessionId: string, prompt: string) => string = () => "NO_REPLY";
  const dispatchedInputs: Array<{ sessionId: string; texts: string[] }> = [];
  const runner: WorldTaskRunnerPort = {
    statusOf: () => "idle",
    keepLoaded: () => {},
    async startTask(sessionId: string, input: AmspRecord[]) {
      const texts = input
        .map((r) => ((r.payload as { text?: string } | undefined)?.text ?? ""))
        .filter(Boolean);
      dispatchedInputs.push({ sessionId, texts });
      const replyText = autoReplyFn(sessionId, texts.join("\n"));
      setTimeout(() => emitAssistantReply(sessionId, replyText), 8);
      return { sessionId, queued: false };
    },
  };

  let sessionSeq = 0;
  const createdSessions: Array<{ args: WorldCreateSessionArgs; record: WorldSessionRecord }> = [];
  const createSession = async (args: WorldCreateSessionArgs): Promise<WorldSessionRecord> => {
    sessionSeq += 1;
    const record: WorldSessionRecord = {
      sessionId: `iso_sess_${sessionSeq}`,
      projectId: args.projectId,
      agentId: args.agentId,
      ...(args.title ? { title: args.title } : {}),
    };
    createdSessions.push({ args, record });
    return record;
  };

  const controller = new WorldLiveController({
    worldState,
    messagingHistory: history,
    runner,
    channels,
    createSession,
    dataRoot: dir,
    now: () => currentNowMs,
  });

  // Copy all 3 real layered directory packages into <dataRoot>/world-extensions/
  const extDir = controller.getExtensionManager().getExtensionsDir();
  for (const pkgName of ["group-digest", "feed-catcher", "room-sense"]) {
    copyDirRecursive(path.join(EXAMPLES_EXT_DIR, pkgName), path.join(extDir, pkgName));
  }

  await controller.start();

  const cleanup = async () => {
    await controller.stopAsync();
    handle.close();
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore transient Windows temp cleanup lock
    }
  };
  activeCleanups.push(cleanup);

  return {
    dir,
    worldState,
    history,
    controller,
    createdSessions,
    dispatchedInputs,
    getNowMs: () => currentNowMs,
    setNowMs: (ms: number) => {
      currentNowMs = ms;
    },
    setAutoSessionReply: (fn) => {
      autoReplyFn = fn;
    },
    cleanup,
  };
}

function makeFeishuGroupFrame(eventId: string, chatId: string, senderId: string, senderName: string, text: string) {
  return {
    header: { app_id: "cli_bot", tenant_key: "t_demo", event_type: "im.message.receive_v1" },
    event: {
      sender: { sender_type: "user", name: senderName, sender_id: { open_id: senderId } },
      message: {
        message_id: eventId,
        chat_id: chatId,
        chat_type: "group",
        chat_name: "飞书研发群",
        message_type: "text",
        content: JSON.stringify({ text }),
      },
    },
  };
}

function makeDiscordGroupFrame(eventId: string, channelId: string, senderId: string, username: string, content: string) {
  return {
    t: "MESSAGE_CREATE",
    d: {
      id: eventId,
      guild_id: "guild_demo",
      channel_id: channelId,
      channel_name: "engineering",
      author: { id: senderId, username, global_name: username },
      content,
    },
  };
}

function makeTelegramGroupFrame(eventId: string, chatId: string, senderId: string, firstName: string, text: string) {
  return {
    message: {
      message_id: eventId,
      chat: { id: chatId, type: "supergroup", title: "Telegram 技术交流群" },
      from: { id: senderId, first_name: firstName, is_bot: false },
      text,
    },
  };
}

afterEach(async () => {
  while (activeCleanups.length > 0) {
    const fn = activeCleanups.pop();
    if (fn) await fn();
  }
});

describe("C11 Layered Directory Extensions E2E (group-digest, feed-catcher, room-sense)", () => {
  it("hydrates all 3 real directory packages and verifies end-to-end workflows across Feishu, Discord & Telegram", async () => {
    const srv = await startLocalTestServer();
    activeCleanups.push(() => srv.close());

    // Start at today's local daytime 14:30 (within history TTL) so quiet-hours gate (23:00-08:00) is inactive initially
    const daytimeDate = new Date();
    daytimeDate.setHours(14, 30, 0, 0);
    const daytimeMs = daytimeDate.getTime();
    const h = await createLayeredE2EHarness(daytimeMs);
    const mgr = h.controller.getExtensionManager();

    // Ensure hydrateExtensions() discovers and loads all 3 directory packages cleanly
    await mgr.hydrateExtensions();
    const digestExt = mgr.findExtension("group-digest");
    const feedExt = mgr.findExtension("feed-catcher");
    const senseExt = mgr.findExtension("room-sense");

    expect(digestExt?.packageKind).toBe("directory");
    expect(digestExt?.status).toBe("active");
    expect(digestExt?.manifest.configSchema?.map((f) => f.key)).toEqual([
      "defaultHours",
      "minMessages",
      "theme",
      "autoScheduleEnabled",
    ]);

    expect(feedExt?.packageKind).toBe("directory");
    expect(feedExt?.status).toBe("active");
    expect(feedExt?.manifest.commands?.[0]?.name).toBe("订阅");

    expect(senseExt?.packageKind).toBe("directory");
    expect(senseExt?.status).toBe("active");
    expect(senseExt?.manifest.commands?.[0]?.name).toBe("读空气");

    // Register bindings across Feishu, Discord, and Telegram
    const feishuScope = "feishu/cli_bot/group/oc_feishu_100";
    const discordScope = "discord/dc_bot/group/ch_discord_200";
    const telegramScope = "telegram/tg_bot/group/-100300";

    h.worldState.upsertBinding({
      name: "feishu-dev",
      scopeKey: feishuScope,
      sessionId: "feishu_primary_sess",
      botId: "cli_bot",
      platform: "feishu",
      chatKind: "group",
      chatLabel: "飞书研发群",
      on: "mention",
      back: "reply",
      retainHistory: true,
      enabled: true,
    });
    h.history.setPolicy(feishuScope, { retain: true });

    h.worldState.upsertBinding({
      name: "discord-eng",
      scopeKey: discordScope,
      sessionId: "discord_primary_sess",
      botId: "dc_bot",
      platform: "discord",
      chatKind: "group",
      chatLabel: "#engineering",
      on: "mention",
      back: "reply",
      retainHistory: true,
      enabled: true,
    });
    h.history.setPolicy(discordScope, { retain: true });

    h.worldState.upsertBinding({
      name: "telegram-tech",
      scopeKey: telegramScope,
      sessionId: "telegram_primary_sess",
      botId: "tg_bot",
      platform: "telegram",
      chatKind: "group",
      chatLabel: "Telegram 技术交流群",
      on: "mention",
      back: "reply",
      retainHistory: true,
      enabled: true,
    });
    h.history.setPolicy(telegramScope, { retain: true });

    // Configure realistic mock isolated Agent responses routed by SKILL.md header / prompt content
    let nextRoomSenseVerdict = "NO_REPLY";
    h.setAutoSessionReply((_sid, prompt) => {
      if (prompt.includes("SKILL: 群聊梳理与分析")) {
        return JSON.stringify({
          oneLineSummary: "团队敲定了 C11 扩展包目录规范并安排了发布前验证。",
          topics: [
            {
              title: "扩展包目录分层与零依赖规范",
              summary: "明确 manifest.json、index.mjs、lib/ 与 templates/ 的职责拆分。",
              participants: ["Alice", "Bob"],
            },
            {
              title: "跨群链接缓存策略",
              summary: "使用全局 '*' 作用域 KV 缓存 URL 摘要，实现跨平台 0 Token 命中。",
              participants: ["Carol", "Alice"],
            },
          ],
          decisions: ["所有示例插件保持零第三方依赖且通过 node --check"],
          actionItems: ["Bob 负责补齐跨平台 E2E 验证用例"],
          highlights: ["HTML 视图完全自包含，不依赖外部 CDN"],
        });
      }
      if (prompt.includes("SKILL: 多源链接与资讯省流摘要")) {
        if (prompt.includes("Node 24")) {
          return "核心主题：Node 24 零依赖常驻 Worker 实践\n关键结论：1) 纯 NDJSON RPC 通信；2) 低内存开销；3) 便于热重载\n适合谁看：需要构建本地插件运行时的后端开发者";
        }
        if (prompt.includes("跨平台群聊知识库")) {
          return "核心主题：群聊知识库自动归档方案\n关键结论：1) MD 与 JSONL 双写；2) 人机双重友好；3) 便于后续检索\n适合谁看：团队知识管理与社群运营成员";
        }
        return "核心主题：Penguin World 分层扩展运行时架构指南\n关键结论：1) 数据与呈现彻底解耦；2) 隔离 Session 不污染主群上下文；3) 跨群共享 KV 实现零 Token 缓存\n适合谁看：搭建多平台 AI 群聊插件的开发者";
      }
      if (prompt.includes("SKILL: AI 读空气")) {
        return nextRoomSenseVerdict;
      }
      return "NO_REPLY";
    });

    // =========================================================================
    // 1. `group-digest` E2E on Feishu: 0-Token threshold -> digest + HTML -> 0-Token dark re-render
    // =========================================================================

    // 1a. Below minMessages (0 messages in history) -> 0-Token early return!
    const callsBeforeThreshold = h.dispatchedInputs.length;
    const emptyDigestRes = await h.controller.ingestFrame({
      platform: "feishu",
      botId: "cli_bot",
      scopeKey: feishuScope,
      frame: makeFeishuGroupFrame("fs_cmd_0", "oc_feishu_100", "u_alice", "Alice", "/群梳理 24"),
    });
    expect(emptyDigestRes.outcome).toBe("observed");
    expect(emptyDigestRes.receipts?.[0]?.text).toContain("零 Token 跳过");
    expect(h.dispatchedInputs.length).toBe(callsBeforeThreshold);

    // 1b. Seed realistic group chat history in Feishu scope
    const seedMessages = [
      { id: "h_1", senderId: "u_alice", label: "Alice", body: "今天把目录型扩展规范定下来吧，参考 https://github.com/penguin/world-ext", offsetMin: -90 },
      { id: "h_2", senderId: "u_bob", label: "Bob", body: "同意，把统计和模板放到 lib/ 和 templates/，做到数据和视图解耦。", offsetMin: -82 },
      { id: "h_3", senderId: "u_carol", label: "Carol", body: "跨群 URL 缓存建议用 '*' 全局作用域 KV，飞书总结完 Discord 直接命中！", offsetMin: -60 },
      { id: "h_4", senderId: "u_alice", label: "Alice", body: "好主意，那 Bob 负责补齐跨平台 E2E 测试用例，所有文件保持零外部依赖。", offsetMin: -45 },
      { id: "h_5", senderId: "u_dave", label: "Dave", body: "请问暗色终端主题的配色变量有规范文档吗？", offsetMin: -10 },
    ];
    for (const m of seedMessages) {
      h.history.append({
        scopeKey: feishuScope,
        eventId: m.id,
        platform: "feishu",
        senderId: m.senderId,
        senderLabel: m.label,
        direction: "inbound",
        body: m.body,
        createdAtMs: daytimeMs + m.offsetMin * 60_000,
      });
    }

    // 1c. Run `/群梳理 24 --html`
    const callsBeforeDigest = h.dispatchedInputs.length;
    const digestRes = await h.controller.ingestFrame({
      platform: "feishu",
      botId: "cli_bot",
      scopeKey: feishuScope,
      frame: makeFeishuGroupFrame("fs_cmd_1", "oc_feishu_100", "u_alice", "Alice", "/群梳理 24 --html"),
    });
    expect(digestRes.outcome).toBe("observed");
    expect(h.dispatchedInputs.length - callsBeforeDigest).toBe(1);
    expect(h.dispatchedInputs.some((d) => d.sessionId === "feishu_primary_sess")).toBe(false);

    const dateStr = new Date(daytimeMs).toISOString().slice(0, 10);
    const digestReply = digestRes.receipts?.[0]?.text ?? "";
    expect(digestReply).toContain("团队敲定了 C11 扩展包目录规范");
    expect(digestReply).toContain(`/api/world/extensions/group-digest/files/digests/${dateStr}.html`);

    // Verify JSON, latest.json, MD, and clean HTML files persisted in data dir
    const rawJson = mgr.readDataFile("group-digest", `digests/${dateStr}.json`);
    const rawLatest = mgr.readDataFile("group-digest", "digests/latest.json");
    const rawMd = mgr.readDataFile("group-digest", `digests/${dateStr}.md`);
    const cleanHtml = mgr.readDataFile("group-digest", `digests/${dateStr}.html`);

    expect(rawJson).toBeTruthy();
    expect(rawLatest).toBe(rawJson);
    expect(rawMd).toContain(`# 群聊梳理报告 · ${dateStr}`);
    expect(rawMd).toContain("Bob 负责补齐跨平台 E2E 验证用例");

    const parsedDigest = JSON.parse(rawJson!);
    expect(parsedDigest.stats.messageCount).toBe(5);
    expect(parsedDigest.stats.activeSpeakers).toBe(4);
    expect(parsedDigest.stats.linkCount).toBe(1);
    expect(parsedDigest.stats.unansweredQuestions.length).toBe(1);
    expect(parsedDigest.stats.unansweredQuestions[0].speaker).toBe("Dave");
    expect(parsedDigest.analysis.topics).toHaveLength(2);

    expect(cleanHtml).toContain('data-theme="clean"');
    expect(cleanHtml).not.toMatch(/https?:\/\/(?:cdn|fonts)\./i);
    expect(cleanHtml).toContain("扩展包目录分层与零依赖规范");

    // 1d. Run `/群梳理 视图 dark` -> 0-Token HTML re-render reusing digests/latest.json!
    const callsBeforeRerender = h.dispatchedInputs.length;
    const rerenderRes = await h.controller.ingestFrame({
      platform: "feishu",
      botId: "cli_bot",
      scopeKey: feishuScope,
      frame: makeFeishuGroupFrame("fs_cmd_2", "oc_feishu_100", "u_bob", "Bob", "/群梳理 视图 dark"),
    });
    expect(rerenderRes.outcome).toBe("observed");
    expect(h.dispatchedInputs.length - callsBeforeRerender).toBe(0);
    expect(rerenderRes.receipts?.[0]?.text).toContain("零 Token 重新渲染");
    expect(rerenderRes.receipts?.[0]?.text).toContain("dark");

    const darkHtml = mgr.readDataFile("group-digest", `digests/${dateStr}.html`);
    expect(darkHtml).toContain('data-theme="dark"');
    expect(darkHtml).toContain("团队敲定了 C11 扩展包目录规范");

    // =========================================================================
    // 2. `feed-catcher` E2E: Feishu URL capture -> Discord 0-Token cross-platform cache hit -> Telegram RSS
    // =========================================================================
    const articleUrl = `${srv.baseUrl}/article`;

    // 2a. Post article URL in Feishu -> fetch + isolated Agent summary + clips persisted
    const callsBeforeUrlCatch = h.dispatchedInputs.length;
    const feishuUrlRes = await h.controller.ingestFrame({
      platform: "feishu",
      botId: "cli_bot",
      scopeKey: feishuScope,
      frame: makeFeishuGroupFrame(
        "fs_url_1",
        "oc_feishu_100",
        "u_carol",
        "Carol",
        `大家看看这篇架构文章：${articleUrl}`,
      ),
    });
    expect(feishuUrlRes.outcome).toBe("observed");
    expect(h.dispatchedInputs.length - callsBeforeUrlCatch).toBe(1);
    expect(feishuUrlRes.receipts?.[0]?.text).toContain("Penguin World 架构实践指南");
    expect(feishuUrlRes.receipts?.[0]?.text).toContain("核心主题：Penguin World 分层扩展运行时架构指南");

    const clipsMd = mgr.readDataFile("feed-catcher", `clips/${dateStr}.md`);
    const clipsIndex = mgr.readDataFile("feed-catcher", "clips/index.jsonl");
    expect(clipsMd).toContain("Penguin World 架构实践指南");
    expect(clipsMd).toContain(articleUrl);
    const indexLines = (clipsIndex ?? "").trim().split("\n").map((l) => JSON.parse(l));
    expect(indexLines).toHaveLength(1);
    expect(indexLines[0].url).toBe(articleUrl);

    // 2b. Post the EXACT SAME URL in Discord -> 0-Token cross-platform cache hit!
    const callsBeforeCacheHit = h.dispatchedInputs.length;
    const discordUrlRes = await h.controller.ingestFrame({
      platform: "discord",
      botId: "dc_bot",
      scopeKey: discordScope,
      frame: makeDiscordGroupFrame(
        "dc_url_1",
        "ch_discord_200",
        "dc_u1",
        "DevBob",
        `Sharing this doc here too: ${articleUrl}`,
      ),
    });
    expect(discordUrlRes.outcome).toBe("observed");
    expect(h.dispatchedInputs.length - callsBeforeCacheHit).toBe(0);
    expect(discordUrlRes.receipts?.[0]?.text).toContain("⚡ [跨群缓存命中");
    expect(discordUrlRes.receipts?.[0]?.text).toContain("核心主题：Penguin World 分层扩展运行时架构指南");

    // 2c. Telegram `/订阅 add` + `/订阅 ls` + `/订阅 pull` against local mock RSS 2.0 XML feed
    const rssUrl = `${srv.baseUrl}/rss.xml`;
    const addRes = await h.controller.ingestFrame({
      platform: "telegram",
      botId: "tg_bot",
      scopeKey: telegramScope,
      frame: makeTelegramGroupFrame("tg_rss_1", "-100300", "tg_u1", "Eve", `/订阅 add ${rssUrl}`),
    });
    expect(addRes.receipts?.[0]?.text).toContain("已添加订阅源");

    const lsRes = await h.controller.ingestFrame({
      platform: "telegram",
      botId: "tg_bot",
      scopeKey: telegramScope,
      frame: makeTelegramGroupFrame("tg_rss_2", "-100300", "tg_u1", "Eve", "/订阅 ls"),
    });
    expect(lsRes.receipts?.[0]?.text).toContain(rssUrl);

    const callsBeforePull = h.dispatchedInputs.length;
    const pullRes = await h.controller.ingestFrame({
      platform: "telegram",
      botId: "tg_bot",
      scopeKey: telegramScope,
      frame: makeTelegramGroupFrame("tg_rss_3", "-100300", "tg_u1", "Eve", "/订阅 pull"),
    });
    expect(pullRes.outcome).toBe("observed");
    expect(h.dispatchedInputs.length - callsBeforePull).toBe(2);
    expect(pullRes.receipts?.[0]?.text).toContain("新增 2 条资讯");
    expect(pullRes.receipts?.[0]?.text).toContain("Node 24 原生 ESM 隔离 Worker 实战");
    expect(pullRes.receipts?.[0]?.text).toContain("跨平台群聊知识库自动归档方案");

    // Second `/订阅 pull` -> 0-Token GUID deduplication!
    const callsBeforePull2 = h.dispatchedInputs.length;
    const pullRes2 = await h.controller.ingestFrame({
      platform: "telegram",
      botId: "tg_bot",
      scopeKey: telegramScope,
      frame: makeTelegramGroupFrame("tg_rss_4", "-100300", "tg_u1", "Eve", "/订阅 pull"),
    });
    expect(h.dispatchedInputs.length - callsBeforePull2).toBe(0);
    expect(pullRes2.receipts?.[0]?.text).toContain("暂无未读新条目");

    // =========================================================================
    // 3. `room-sense` E2E on Telegram: quiet hours -> batch gate -> NO_REPLY / REACT / REPLY -> cooldown -> mute
    // =========================================================================

    // 3a. Quiet hours (23:30 local) -> 0-Token gate even on explicit question!
    const quietDate = new Date(daytimeDate);
    quietDate.setHours(23, 30, 0, 0);
    const quietNightMs = quietDate.getTime();
    h.setNowMs(quietNightMs);
    const callsBeforeQuiet = h.dispatchedInputs.length;
    const quietRes = await h.controller.ingestFrame({
      platform: "telegram",
      botId: "tg_bot",
      scopeKey: telegramScope,
      frame: makeTelegramGroupFrame("tg_rs_quiet", "-100300", "tg_u2", "Frank", "请问半夜部署报错怎么解决？"),
    });
    expect(h.dispatchedInputs.length - callsBeforeQuiet).toBe(0);
    expect(quietRes.receipts ?? []).toHaveLength(0);

    // Move back to daytime 14:40
    const senseDate = new Date(daytimeDate);
    senseDate.setHours(14, 40, 0, 0);
    let senseClockMs = senseDate.getTime();
    h.setNowMs(senseClockMs);

    // 3b. Casual messages below `minBatchMessages` (default 4) -> 0-Token gate!
    const callsBeforeCasual = h.dispatchedInputs.length;
    await h.controller.ingestFrame({
      platform: "telegram",
      botId: "tg_bot",
      scopeKey: telegramScope,
      frame: makeTelegramGroupFrame("tg_rs_c1", "-100300", "tg_u2", "Frank", "下午好大家"),
    });
    await h.controller.ingestFrame({
      platform: "telegram",
      botId: "tg_bot",
      scopeKey: telegramScope,
      frame: makeTelegramGroupFrame("tg_rs_c2", "-100300", "tg_u3", "Grace", "刚喝完咖啡继续写代码"),
    });
    expect(h.dispatchedInputs.length - callsBeforeCasual).toBe(0);

    // 3c. Verdict 1: `NO_REPLY` -> isolated Agent invoked, 0 outbound message!
    nextRoomSenseVerdict = "NO_REPLY";
    const callsBeforeNoReply = h.dispatchedInputs.length;
    const noReplyRes = await h.controller.ingestFrame({
      platform: "telegram",
      botId: "tg_bot",
      scopeKey: telegramScope,
      frame: makeTelegramGroupFrame("tg_rs_v1", "-100300", "tg_u2", "Frank", "今天天气怎么样？随便聊聊"),
    });
    expect(h.dispatchedInputs.length - callsBeforeNoReply).toBe(1);
    expect(noReplyRes.receipts ?? []).toHaveLength(0);

    // 3d. Verdict 2: `REACT:thumbsup` -> `ctx.action("reaction.add")` invoked, 0 text reply!
    nextRoomSenseVerdict = "REACT:thumbsup";
    const callsBeforeReact = h.dispatchedInputs.length;
    const actionsBeforeReact = h.controller
      .getRecentActivity({ scopeKey: telegramScope })
      .filter((a) => a.kind === "action").length;
    const reactRes = await h.controller.ingestFrame({
      platform: "telegram",
      botId: "tg_bot",
      scopeKey: telegramScope,
      frame: makeTelegramGroupFrame("tg_rs_v2", "-100300", "tg_u3", "Grace", "刚刚把 CI 全部修绿了，大家觉得怎么样？"),
    });
    expect(h.dispatchedInputs.length - callsBeforeReact).toBe(1);
    expect(reactRes.outcome).toBe("ignored");
    expect(reactRes.reason).toBe("room_sense_reacted");
    expect(reactRes.receipts ?? []).toHaveLength(0);
    const actionsAfterReact = h.controller
      .getRecentActivity({ scopeKey: telegramScope })
      .filter((a) => a.kind === "action");
    expect(actionsAfterReact.length).toBeGreaterThan(actionsBeforeReact);
    expect(actionsAfterReact.some((a) => a.summary.includes("reaction.add") && a.scopeKey === telegramScope)).toBe(true);

    // 3e. Verdict 3: `REPLY:...` -> concise reply delivered + cooldown set!
    nextRoomSenseVerdict = "REPLY:这个 EADDRINUSE 报错表示端口被占用，建议先换端口或用 lsof 排查占用进程。";
    const callsBeforeReply = h.dispatchedInputs.length;
    const replyRes = await h.controller.ingestFrame({
      platform: "telegram",
      botId: "tg_bot",
      scopeKey: telegramScope,
      frame: makeTelegramGroupFrame("tg_rs_v3", "-100300", "tg_u2", "Frank", "启动本地服务报错 EADDRINUSE 怎么办？"),
    });
    expect(h.dispatchedInputs.length - callsBeforeReply).toBe(1);
    expect(replyRes.outcome).toBe("observed");
    expect(replyRes.receipts?.[0]?.text).toContain("EADDRINUSE");

    // 3f. Cooldown gate (30s later < 180s cooldown) -> 0-Token skip!
    senseClockMs += 30_000;
    h.setNowMs(senseClockMs);
    const callsBeforeCooldown = h.dispatchedInputs.length;
    const cooldownRes = await h.controller.ingestFrame({
      platform: "telegram",
      botId: "tg_bot",
      scopeKey: telegramScope,
      frame: makeTelegramGroupFrame("tg_rs_cd", "-100300", "tg_u2", "Frank", "请问怎么清理端口缓存？"),
    });
    expect(h.dispatchedInputs.length - callsBeforeCooldown).toBe(0);
    expect(cooldownRes.receipts ?? []).toHaveLength(0);

    // 3g. `/读空气 status` + `/读空气 mute 10` + `/读空气 resume`
    const statusRes = await h.controller.ingestFrame({
      platform: "telegram",
      botId: "tg_bot",
      scopeKey: telegramScope,
      frame: makeTelegramGroupFrame("tg_rs_cmd1", "-100300", "tg_u2", "Frank", "/读空气 status"),
    });
    expect(statusRes.receipts?.[0]?.text).toContain("AI 读空气门控状态");
    expect(statusRes.receipts?.[0]?.text).toContain("剩余 150 秒");

    const muteRes = await h.controller.ingestFrame({
      platform: "telegram",
      botId: "tg_bot",
      scopeKey: telegramScope,
      frame: makeTelegramGroupFrame("tg_rs_cmd2", "-100300", "tg_u2", "Frank", "/读空气 mute 10"),
    });
    expect(muteRes.receipts?.[0]?.text).toContain("临时静音 10 分钟");

    // Advance past cooldown (+200s), still inside 10min mute -> 0 Token!
    senseClockMs += 200_000;
    h.setNowMs(senseClockMs);
    const callsBeforeMuted = h.dispatchedInputs.length;
    await h.controller.ingestFrame({
      platform: "telegram",
      botId: "tg_bot",
      scopeKey: telegramScope,
      frame: makeTelegramGroupFrame("tg_rs_muted", "-100300", "tg_u2", "Frank", "请问静音期间会触发吗？"),
    });
    expect(h.dispatchedInputs.length - callsBeforeMuted).toBe(0);

    const resumeRes = await h.controller.ingestFrame({
      platform: "telegram",
      botId: "tg_bot",
      scopeKey: telegramScope,
      frame: makeTelegramGroupFrame("tg_rs_cmd3", "-100300", "tg_u2", "Frank", "/读空气 resume"),
    });
    expect(resumeRes.receipts?.[0]?.text).toContain("已恢复");

    // Global guarantee: NONE of the primary group sessions were ever polluted by any of the 3 extensions!
    expect(h.dispatchedInputs.some((d) => d.sessionId === "feishu_primary_sess")).toBe(false);
    expect(h.dispatchedInputs.some((d) => d.sessionId === "discord_primary_sess")).toBe(false);
    expect(h.dispatchedInputs.some((d) => d.sessionId === "telegram_primary_sess")).toBe(false);
  }, 30_000);
});
