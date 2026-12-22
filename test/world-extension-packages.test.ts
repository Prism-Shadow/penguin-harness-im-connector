/**
 * Integration & Unit Tests for C8:
 * Level 2 Layered Directory Extension Packages + Zero-Jargon Flat `ctx` Primitives.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AmspRecord } from "@prismshadow/penguin-core";
import { MessagingHistoryRepo, openWorldDb, WorldStateRepo } from "../src/storage/index.js";
import {
  detectExtensionPackage,
  discoverDiskExtensions,
  resolveSafeDataFilePath,
  resolveSafePackageFilePath,
  WorldLiveController,
  type WorldChannelEvent,
  type WorldChannelsPort,
  type WorldCreateSessionArgs,
  type WorldSessionRecord,
  type WorldTaskRunnerPort,
} from "../src/engine/index.js";

interface C8Harness {
  dir: string;
  worldState: WorldStateRepo;
  history: MessagingHistoryRepo;
  controller: WorldLiveController;
  createdSessions: Array<{ args: WorldCreateSessionArgs; record: WorldSessionRecord }>;
  dispatchedInputs: Array<{ sessionId: string; texts: string[] }>;
  emitAssistantReply: (sessionId: string, text: string) => void;
  setAutoSessionReply: (fn: ((sessionId: string, texts: string[]) => string | null) | null) => void;
  cleanup: () => Promise<void>;
}

const activeHarnesses: C8Harness[] = [];

async function createC8Harness(nowFn?: () => number): Promise<C8Harness> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "world-ext-c8-test-"));
  const handle = openWorldDb({ dataRoot: dir, skipMigration: true });
  const worldState = new WorldStateRepo(handle.db);
  const history = new MessagingHistoryRepo(handle.db);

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

  const emitEvent = (sessionId: string, evt: WorldChannelEvent) => {
    for (const fn of [...(listeners.get(sessionId) ?? [])]) {
      fn(evt);
    }
  };

  const emitAssistantReply = (sessionId: string, text: string) => {
    emitEvent(sessionId, { event: "server_event", data: JSON.stringify({ type: "task_state", state: "running" }) });
    emitEvent(sessionId, {
      event: "message",
      data: JSON.stringify({ type: "model_msg", payload: { type: "text", role: "assistant", text } }),
    });
    emitEvent(sessionId, { event: "server_event", data: JSON.stringify({ type: "task_state", state: "idle" }) });
  };

  let autoReplyFn: ((sessionId: string, texts: string[]) => string | null) | null = null;
  const dispatchedInputs: Array<{ sessionId: string; texts: string[] }> = [];
  const runner: WorldTaskRunnerPort = {
    statusOf: () => "idle",
    keepLoaded: () => {},
    async startTask(sessionId: string, input: AmspRecord[]) {
      const texts = input
        .map((r) => ((r.payload as { text?: string } | undefined)?.text ?? ""))
        .filter(Boolean);
      dispatchedInputs.push({ sessionId, texts });
      if (autoReplyFn) {
        const reply = autoReplyFn(sessionId, texts);
        if (reply !== null) {
          setTimeout(() => emitAssistantReply(sessionId, reply), 10);
        }
      }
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
    ...(nowFn ? { now: nowFn } : {}),
  });
  await controller.start();

  const harness: C8Harness = {
    dir,
    worldState,
    history,
    controller,
    createdSessions,
    dispatchedInputs,
    emitAssistantReply,
    setAutoSessionReply: (fn) => {
      autoReplyFn = fn;
    },
    cleanup: async () => {
      await controller.stopAsync();
      handle.close();
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore transient cleanup lock on Windows
      }
    },
  };
  activeHarnesses.push(harness);
  return harness;
}

afterEach(async () => {
  while (activeHarnesses.length > 0) {
    const h = activeHarnesses.pop();
    if (h) await h.cleanup();
  }
});

describe("C8 Level 2 Directory Extension Packages & Zero-Jargon Flat ctx", () => {
  it("loads directory packages with nested lib/*.mjs, SKILL.md, and hot-reloads nested lib edits via restartWorker", async () => {
    const h = await createC8Harness();
    const mgr = h.controller.getExtensionManager();

    const saved = await mgr.saveDirectoryPackage({
      name: "daily-digest",
      manifest: {
        name: "daily-digest",
        title: "每日群聊摘要",
        version: "1.2.0",
        description: "Layered directory package test",
        entry: "index.mjs",
        commands: [{ name: "digest", description: "生成今日摘要" }],
        configSchema: [
          { key: "maxItems", label: "最大条数", type: "number", default: 5, min: 1, max: 50 },
          { key: "tone", label: "风格", type: "select", default: "concise", options: ["concise", "detailed"] },
        ],
      },
      entrySource: `
        import { formatDigest } from "./lib/helper.mjs";
        export default {
          async onCommand(cmd, ctx) {
            const cfg = await ctx.config.get();
            return ctx.reply(formatDigest(cmd.rawArgs || "world", cfg.maxItems));
          }
        };
      `,
      skillMd: "# Daily Digest Skill\nAlways produce crisp bullet points.",
      files: {
        "lib/helper.mjs": `export function formatDigest(topic, max) { return "v1:" + topic + ":" + max; }\n`,
      },
    });

    expect(saved.extension.packageKind).toBe("directory");
    expect(saved.extension.packageDir).toBeTruthy();
    expect(saved.extension.manifest.configSchema).toHaveLength(2);
    expect(saved.extension.manifest.commands?.[0]?.name).toBe("digest");

    // Verify package listing & source reading
    const files = mgr.listPackageFiles("daily-digest");
    expect(files.map((f) => f.relPath)).toEqual(["index.mjs", "lib/helper.mjs", "manifest.json", "SKILL.md"]);
    expect(mgr.readExtensionSource("daily-digest").sourceCode).toContain("formatDigest");

    // Invoke v1
    const scopeKey = "telegram/bot1/group/-1001";
    const r1 = await h.controller.ingestFrame({
      platform: "telegram",
      scopeKey,
      frame: {
        eventId: "ev_1",
        chatId: "-1001",
        chatKind: "group",
        senderId: "u1",
        text: "/digest news",
      },
    });
    expect(r1.outcome).toBe("observed");
    expect(r1.receipts?.[0]?.text).toBe("v1:news:5");

    // Edit nested lib/helper.mjs -> triggers restartWorker() so ESM module graph reloads cleanly!
    const pidBefore = mgr.getWorkerPid();
    await mgr.writePackageFile(
      "daily-digest",
      "lib/helper.mjs",
      `export function formatDigest(topic, max) { return "v2:" + topic + ":" + max; }\n`,
    );
    const pidAfter = mgr.getWorkerPid();
    expect(pidBefore).not.toBeNull();
    expect(pidAfter).not.toBeNull();
    expect(pidAfter).not.toBe(pidBefore);

    // Invoke v2
    const r2 = await h.controller.ingestFrame({
      platform: "telegram",
      scopeKey,
      frame: {
        eventId: "ev_2",
        chatId: "-1001",
        chatKind: "group",
        senderId: "u1",
        text: "/digest news",
      },
    });
    expect(r2.receipts?.[0]?.text).toBe("v2:news:5");

    // Strict path confinement checks on package files
    const pkgDir = saved.extension.packageDir!;
    expect(() => resolveSafePackageFilePath(pkgDir, "../escape.mjs")).toThrow();
    expect(() => resolveSafePackageFilePath(pkgDir, "data/secret.txt")).toThrow();
    expect(() => resolveSafePackageFilePath(pkgDir, ".env")).toThrow();
    expect(() => resolveSafePackageFilePath(pkgDir, "node_modules/pkg/index.js")).toThrow();
  });

  it("supports pi-style setup(api) registration (api.command, api.on, api.schedule) & disk auto-discovery", async () => {
    const h = await createC8Harness();
    const mgr = h.controller.getExtensionManager();
    const extDir = mgr.getExtensionsDir();

    // Place a Level 2 directory package directly on disk before hydrateExtensions()
    const pkgDir = path.join(extDir, "pi-style-ext");
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(
      path.join(pkgDir, "manifest.json"),
      JSON.stringify({
        name: "pi-style-ext",
        title: "Pi Style Setup Extension",
        version: "1.0.0",
        description: "Uses setup(api)",
        entry: "index.mjs",
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(pkgDir, "index.mjs"),
      `
        export default function setup(api) {
          api.command({ name: "hello", aliases: ["hi"], description: "Say hello" }, async (cmd, ctx) => {
            return ctx.reply("Hello from setup(api): " + (cmd.rawArgs || "friend"));
          });
          api.on("event", async (ev, ctx) => {
            if (ev.text === "ping-pi") return ctx.reply("pong-pi");
          });
          api.on("beforeSend", async (out) => {
            if (out.text && out.text.includes("SECRET")) return { action: "drop", reason: "pi_secret" };
          });
          api.schedule({ id: "tick", intervalMs: 60000 }, async (sched, ctx) => {
            await ctx.kv.set("lastTick", sched.scheduleId);
          });
        }
      `,
      "utf8",
    );

    expect(detectExtensionPackage(extDir, "pi-style-ext")?.packageKind).toBe("directory");
    expect(discoverDiskExtensions(extDir).some((d) => d.name === "pi-style-ext")).toBe(true);

    await mgr.hydrateExtensions();
    const rec = mgr.findExtension("pi-style-ext");
    expect(rec?.packageKind).toBe("directory");
    expect(rec?.manifest.hooks).toEqual(expect.arrayContaining(["onEvent", "onCommand", "onBeforeSend", "onSchedule"]));
    expect(rec?.manifest.commands?.[0]?.name).toBe("hello");
    expect(rec?.manifest.schedules?.[0]?.id).toBe("tick");

    // Test api.command
    const scopeKey = "telegram/bot1/group/-1002";
    const cmdRes = await h.controller.ingestFrame({
      platform: "telegram",
      scopeKey,
      frame: { eventId: "pi_1", chatId: "-1002", chatKind: "group", senderId: "u1", text: "/hi world" },
    });
    expect(cmdRes.receipts?.[0]?.text).toBe("Hello from setup(api): world");

    // Test api.on("event")
    const evRes = await h.controller.ingestFrame({
      platform: "telegram",
      scopeKey,
      frame: { eventId: "pi_2", chatId: "-1002", chatKind: "group", senderId: "u1", text: "ping-pi" },
    });
    expect(evRes.receipts?.[0]?.text).toBe("pong-pi");

    // Test api.on("beforeSend")
    const bsRes = await mgr.dispatchBeforeSend({
      scopeKey,
      platform: "telegram",
      sessionId: "s1",
      bindingName: "b1",
      source: "inbound_reply",
      text: "contains SECRET token",
      markdown: true,
      origin: {},
    });
    expect(bsRes.action).toBe("drop");

    // Test api.schedule
    await mgr.triggerScheduleNow("pi-style-ext", "tick", scopeKey);
    expect(h.worldState.getExtensionKv("pi-style-ext", scopeKey, "lastTick")).toBe("tick");
  });

  it("merges configSchema defaults -> global '*' -> per-scope overrides cleanly and cleans up on delete", async () => {
    const h = await createC8Harness();
    const mgr = h.controller.getExtensionManager();

    await mgr.saveDirectoryPackage({
      name: "cfg-ext",
      manifest: {
        name: "cfg-ext",
        title: "Config Test",
        configSchema: [
          { key: "lang", label: "语言", type: "string", default: "zh" },
          { key: "limit", label: "上限", type: "number", default: 10 },
          { key: "notify", label: "通知", type: "boolean", default: true },
        ],
        commands: [{ name: "cfg", description: "Inspect config" }],
      },
      entrySource: `
        export default {
          async onCommand(_cmd, ctx) {
            const all = await ctx.config.get();
            const lang = await ctx.config.get("lang");
            return ctx.reply(JSON.stringify({ lang, limit: all.limit, notify: all.notify }));
          }
        };
      `,
    });

    const scopeA = "telegram/bot1/group/-100A";
    const scopeB = "telegram/bot1/group/-100B";

    // Schema defaults
    expect(mgr.getExtensionConfig("cfg-ext", scopeA)).toEqual({ lang: "zh", limit: 10, notify: true });

    // Global "*" override
    mgr.patchExtensionConfig("cfg-ext", { limit: 25, notify: false }, "*");
    // Scope A specific override
    mgr.patchExtensionConfig("cfg-ext", { lang: "en", limit: 99 }, scopeA);

    const rA = await h.controller.ingestFrame({
      platform: "telegram",
      scopeKey: scopeA,
      frame: { eventId: "cfg_1", chatId: "-100A", chatKind: "group", senderId: "u1", text: "/cfg" },
    });
    expect(JSON.parse(rA.receipts?.[0]?.text ?? "{}")).toEqual({ lang: "en", limit: 99, notify: false });

    const rB = await h.controller.ingestFrame({
      platform: "telegram",
      scopeKey: scopeB,
      frame: { eventId: "cfg_2", chatId: "-100B", chatKind: "group", senderId: "u1", text: "/cfg" },
    });
    expect(JSON.parse(rB.receipts?.[0]?.text ?? "{}")).toEqual({ lang: "zh", limit: 25, notify: false });

    // Deleting extension also deletes world_extension_configs
    await mgr.deleteExtension("cfg-ext");
    expect(h.worldState.listExtensionConfigs("cfg-ext")).toEqual([]);
  });

  it("normalizes standard JSON Schema manifest.configSchema into WorldExtensionConfigField[] for UI & ctx.config", async () => {
    const h = await createC8Harness();
    const mgr = h.controller.getExtensionManager();

    const saved = await mgr.saveDirectoryPackage({
      name: "json-schema-cfg",
      manifest: {
        name: "json-schema-cfg",
        title: "JSON Schema Config Ext",
        configSchema: {
          type: "object",
          properties: {
            maxNotes: {
              type: "integer",
              title: "最大记录数",
              description: "单次汇总最多展示的条目数",
              default: 5,
              minimum: 1,
              maximum: 50,
            },
            mode: {
              type: "string",
              title: "输出模式",
              enum: ["brief", "full"],
              default: "brief",
            },
            tags: {
              type: "array",
              title: "默认标签",
              default: ["standup"],
            },
          },
        },
        commands: [{ name: "jscfg", description: "Read normalized JSON Schema defaults" }],
      },
      entrySource: `
        export default {
          async onCommand(_cmd, ctx) {
            const cfg = await ctx.config.get();
            return ctx.reply(JSON.stringify(cfg));
          }
        };
      `,
    });

    expect(saved.extension.manifest.configSchema).toEqual([
      {
        key: "maxNotes",
        label: "最大记录数",
        type: "number",
        description: "单次汇总最多展示的条目数",
        default: 5,
        min: 1,
        max: 50,
      },
      {
        key: "mode",
        label: "输出模式",
        type: "select",
        default: "brief",
        options: ["brief", "full"],
      },
      {
        key: "tags",
        label: "默认标签",
        type: "string_list",
        default: ["standup"],
      },
    ]);

    const scopeKey = "telegram/bot1/group/-100J";
    expect(mgr.getExtensionConfig("json-schema-cfg", scopeKey)).toEqual({
      maxNotes: 5,
      mode: "brief",
      tags: ["standup"],
    });

    const res = await h.controller.ingestFrame({
      platform: "telegram",
      scopeKey,
      frame: { eventId: "jscfg_1", chatId: "-100J", chatKind: "group", senderId: "u1", text: "/jscfg" },
    });
    expect(JSON.parse(res.receipts?.[0]?.text ?? "{}")).toEqual({
      maxNotes: 5,
      mode: "brief",
      tags: ["standup"],
    });
  });

  it("supports ctx.files write/read/list/url, blocks ../ traversal, and enforces dryRun zero side-effects", async () => {
    const h = await createC8Harness();
    const mgr = h.controller.getExtensionManager();

    await mgr.saveDirectoryPackage({
      name: "report-ext",
      manifest: {
        name: "report-ext",
        title: "Report Generator",
        commands: [
          { name: "gen", description: "Generate report" },
          { name: "evil", description: "Attempt path escape" },
        ],
      },
      entrySource: `
        export default {
          async onCommand(cmd, ctx) {
            if (cmd.name === "evil") {
              await ctx.files.write("../secret.txt", "pwned");
              return ctx.reply("should not reach");
            }
            const info = await ctx.files.write("reports/today.md", "# Daily Report\\nAll good.");
            const content = await ctx.files.read("reports/today.md");
            const list = await ctx.files.list("reports/");
            const url = ctx.files.url("reports/today.md");
            return ctx.reply({
              text: JSON.stringify({ size: info.size, count: list.length, url, hasTitle: content.includes("Daily Report") }),
              files: [{ dataFile: "reports/today.md", name: "today.md" }],
              buttons: [{ id: "ack", label: "已阅" }],
            });
          }
        };
      `,
    });

    const scopeKey = "telegram/bot1/group/-1003";

    // Dry-run must NOT write reports/today.md to disk!
    const dry = await mgr.dryRunExtension("report-ext", { scopeKey, text: "/gen" });
    expect(dry.ok).toBe(true);
    expect(dry.sideEffects).toBe(false);
    expect(mgr.listDataFiles("report-ext")).toEqual([]);
    const dryParsed = JSON.parse(dry.repliedText ?? "{}");
    expect(dryParsed.hasTitle).toBe(true);
    expect(dryParsed.count).toBe(1);

    // Live run writes file and attaches it to reply!
    const live = await h.controller.ingestFrame({
      platform: "telegram",
      scopeKey,
      frame: { eventId: "rep_1", chatId: "-1003", chatKind: "group", senderId: "u1", text: "/gen" },
    });
    expect(live.outcome).toBe("observed");
    const liveParsed = JSON.parse(live.receipts?.[0]?.text ?? "{}");
    expect(liveParsed.hasTitle).toBe(true);
    expect(liveParsed.url).toBe("/api/world/extensions/report-ext/files/reports/today.md");
    expect(mgr.readDataFile("report-ext", "reports/today.md")).toContain("Daily Report");

    const dl = mgr.getDataFileDownload("report-ext", "reports/today.md");
    expect(dl.mimeType).toBe("text/markdown; charset=utf-8");
    expect(fs.existsSync(dl.fullPath)).toBe(true);

    // Path traversal rejected in both direct helper and worker RPC!
    expect(() => resolveSafeDataFilePath(path.dirname(dl.fullPath), "../secret.txt")).toThrow();
    const evilDry = await mgr.dryRunExtension("report-ext", { scopeKey, text: "/evil" });
    expect(evilDry.ok).toBe(false);
    expect(evilDry.error).toMatch(/路径穿越|非法文件路径/);
  });

  it("wires ctx.history({ hours }), ctx.action (blocked in restricted mode), and ctx.ask", async () => {
    const baseNow = Date.now();
    const h = await createC8Harness(() => baseNow);
    const mgr = h.controller.getExtensionManager();

    const scopeKey = "qq/bot1/group/999";
    h.worldState.upsertBinding({
      name: "qq-main",
      scopeKey,
      sessionId: "primary_sess",
      botId: "bot1",
      platform: "qq",
      chatKind: "group",
      chatLabel: "测试群",
      on: "mention",
      back: "send",
      retainHistory: true,
      enabled: true,
    });
    h.history.setPolicy(scopeKey, { retain: true });
    h.history.append({
      scopeKey,
      eventId: "old_msg",
      platform: "qq",
      senderId: "u1",
      senderLabel: "Alice",
      direction: "inbound",
      body: "10 hours ago",
      createdAtMs: baseNow - 10 * 3_600_000,
    });
    h.history.append({
      scopeKey,
      eventId: "recent_msg",
      platform: "qq",
      senderId: "u2",
      senderLabel: "Bob",
      direction: "inbound",
      body: "1 hour ago",
      createdAtMs: baseNow - 1 * 3_600_000,
    });

    await mgr.saveExtensionSource({
      name: "ops-ext",
      sourceCode: `
        export default {
          name: "ops-ext",
          title: "Ops Primitives",
          commands: [
            { name: "hist", description: "Read recent history" },
            { name: "act", description: "Run scope action" },
            { name: "poll", description: "Ask user question" }
          ],
          async onCommand(cmd, ctx) {
            if (cmd.name === "hist") {
              const res = await ctx.history(ctx.scopeKey, { hours: 3 });
              return ctx.reply(JSON.stringify({ count: res.count, bodies: res.messages.map((m) => m.body) }));
            }
            if (cmd.name === "act") {
              const res = await ctx.action(ctx.scopeKey, "qq.group.state");
              return ctx.reply(JSON.stringify({ ok: res.ok, action: res.action }));
            }
            if (cmd.name === "poll") {
              const res = await ctx.ask({ question: "今晚吃什么？", options: ["火锅", "烧烤"] });
              return ctx.reply("asked:" + (res && res.question ? res.question.id : "none"));
            }
          }
        };
      `,
    });

    // ctx.history({ hours: 3 }) filters out 10h-old message
    const histRes = await h.controller.ingestFrame({
      platform: "qq",
      scopeKey,
      frame: { id: "op_1", group_openid: "999", author: { member_openid: "u1" }, content: "/hist" },
    });
    expect(JSON.parse(histRes.receipts?.[0]?.text ?? "{}")).toEqual({
      count: 1,
      bodies: ["1 hour ago"],
    });

    // ctx.action works in standard mode
    const actRes = await h.controller.ingestFrame({
      platform: "qq",
      scopeKey,
      frame: { id: "op_2", group_openid: "999", author: { member_openid: "u1" }, content: "/act" },
    });
    expect(JSON.parse(actRes.receipts?.[0]?.text ?? "{}")).toEqual({ ok: true, action: "qq.group.state" });

    // ctx.action is blocked in restricted mode
    mgr.setExtensionMode("ops-ext", "restricted");
    const blockedDry = await mgr.dryRunExtension("ops-ext", { scopeKey, text: "/act" });
    expect(blockedDry.ok).toBe(false);
    expect(blockedDry.error).toContain("EXTENSION_RESTRICTED_ACTION");

    // ctx.ask persists interactive question
    mgr.setExtensionMode("ops-ext", "standard");
    const askRes = await h.controller.ingestFrame({
      platform: "qq",
      scopeKey,
      frame: { id: "op_3", group_openid: "999", author: { member_openid: "u1" }, content: "/poll" },
    });
    expect(askRes.receipts?.[0]?.text).toMatch(/^asked:/);
    const questions = h.worldState.listQuestions({ scopeKey });
    expect(questions).toHaveLength(1);
    expect(questions[0]?.question).toBe("今晚吃什么？");
  });

  it("runs ctx.session.run({ isolate: true }) in an isolated session with SKILL.md without polluting primary session", async () => {
    const h = await createC8Harness();
    const mgr = h.controller.getExtensionManager();

    const scopeKey = "telegram/bot1/group/-2001";
    h.worldState.upsertBinding({
      name: "tg-main",
      scopeKey,
      sessionId: "group_primary_sess",
      botId: "bot1",
      platform: "telegram",
      chatKind: "group",
      chatLabel: "产品群",
      on: "mention",
      back: "reply",
      enabled: true,
    });

    await mgr.saveDirectoryPackage({
      name: "ai-summary",
      manifest: {
        name: "ai-summary",
        title: "AI Summary",
        commands: [{ name: "sum", description: "Run isolated summary" }],
      },
      skillMd: "# SKILL: Summary Guidelines\nRespond in concise bullet list.",
      entrySource: `
        export default {
          async onCommand(cmd, ctx) {
            const res = await ctx.session.run({
              prompt: "Summarize: " + (cmd.rawArgs || "today"),
              isolate: true,
              timeoutMs: 5000,
            });
            return ctx.reply("summary=" + res.text + "|sid=" + (res.sessionId || "none"));
          }
        };
      `,
    });

    h.setAutoSessionReply((_sid, texts) => {
      const prompt = texts[0] ?? "";
      return `<thinking>internal chain of thought</thinking>\n• Done (${prompt.includes("SKILL: Summary Guidelines") ? "with-skill" : "no-skill"})`;
    });

    // Dry-run does NOT spawn a real session
    const dry = await mgr.dryRunExtension("ai-summary", { scopeKey, text: "/sum sprint" });
    expect(dry.ok).toBe(true);
    expect(h.createdSessions).toHaveLength(0);

    // Live run spawns isolated session, prepends SKILL.md, strips <thinking>, leaves primary session untouched!
    const live = await h.controller.ingestFrame({
      platform: "telegram",
      scopeKey,
      frame: { eventId: "sum_1", chatId: "-2001", chatKind: "group", senderId: "u1", text: "/sum sprint" },
    });
    expect(live.outcome).toBe("observed");
    expect(h.createdSessions).toHaveLength(1);
    expect(h.createdSessions[0]?.args.title).toBe("World Ext · ai-summary");
    const isoSessionId = h.createdSessions[0]!.record.sessionId;
    expect(isoSessionId).not.toBe("group_primary_sess");

    expect(h.dispatchedInputs).toHaveLength(1);
    expect(h.dispatchedInputs[0]?.sessionId).toBe(isoSessionId);
    expect(h.dispatchedInputs[0]?.texts[0]).toContain("# SKILL: Summary Guidelines");
    expect(h.dispatchedInputs[0]?.texts[0]).toContain("Summarize: sprint");

    // Primary group session was NEVER polluted
    expect(h.dispatchedInputs.some((d) => d.sessionId === "group_primary_sess")).toBe(false);

    // Assistant reply had <thinking> stripped cleanly
    expect(live.receipts?.[0]?.text).toBe(`summary=• Done (with-skill)|sid=${isoSessionId}`);
  });
});
