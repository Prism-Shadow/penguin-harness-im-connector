/**
 * C38 Verification Suite — Natural-Language Extension Proxy Execution (`runExtensionCommand`)
 * & Prompt-Cache-Friendly Per-Session Incremental Hint Injection (`SessionExtensionHintTracker`).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  Environment,
  registerHostToolGuard,
  registerHostToolsProvider,
  toolCall,
  type AmspRecord,
} from "@prismshadow/penguin-core";
import {
  createWorldAgentTools,
  createWorldHostToolGuard,
  READ_ONLY_EXTENSION_ACTIONS,
  type WorldAgentToolsController,
} from "../src/agent/index.js";
import {
  SessionExtensionHintTracker,
  WorldCommandRegistry,
  WorldLiveController,
  type WorldChannelEvent,
  type WorldChannelsPort,
  type WorldTaskRunnerPort,
} from "../src/engine/index.js";
import type {
  WorldExtensionRunInput,
  WorldPlatform,
  WorldSessionTriggerOrigin,
} from "../src/shared/vocabulary.js";
import { MessagingHistoryRepo, openWorldDb, WorldStateRepo } from "../src/storage/index.js";
import type { WorldTransportOutboundRequest } from "../src/transports/index.js";

const activeCleanups: Array<() => Promise<void>> = [];

interface CapturedOutbound {
  platform: WorldPlatform;
  botId: string;
  req: WorldTransportOutboundRequest;
}

async function createNlRunHarness(nowMs = 1_776_000_000_000) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "world-ext-c38-nl-"));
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

  const dispatchedInputs: Array<{ sessionId: string; texts: string[] }> = [];
  const runner: WorldTaskRunnerPort = {
    statusOf: () => "idle",
    keepLoaded: () => {},
    async startTask(sessionId: string, input: AmspRecord[]) {
      const texts = input
        .map((r) => ((r.payload as { text?: string } | undefined)?.text ?? ""))
        .filter(Boolean);
      dispatchedInputs.push({ sessionId, texts });
      setTimeout(() => {
        const subs = [...(listeners.get(sessionId) ?? [])];
        for (const evt of [
          { event: "server_event", data: JSON.stringify({ type: "task_state", state: "running" }) },
          { event: "message", data: JSON.stringify({ type: "model_msg", payload: { type: "text", role: "assistant", text: "NO_REPLY" } }) },
          { event: "server_event", data: JSON.stringify({ type: "task_state", state: "idle" }) },
        ]) {
          for (const fn of subs) fn(evt);
        }
      }, 5);
      return { sessionId, queued: false };
    },
  };

  const controller = new WorldLiveController({
    worldState,
    messagingHistory: history,
    runner,
    channels,
    dataRoot: dir,
    now: () => nowMs,
  });

  const sentOutbound: CapturedOutbound[] = [];
  const supervisor = (
    controller as unknown as {
      transportSupervisor: {
        getTransport: (p: WorldPlatform, b: string) => unknown;
        sendMessage: (p: WorldPlatform, b: string, req: WorldTransportOutboundRequest) => Promise<Record<string, unknown>>;
      };
    }
  ).transportSupervisor;

  supervisor.getTransport = () => ({ mocked: true });
  supervisor.sendMessage = async (platform, botId, req) => {
    sentOutbound.push({ platform, botId, req });
    return { ok: true, remoteMessageId: `mock_msg_${sentOutbound.length}` };
  };

  await controller.start();

  activeCleanups.push(async () => {
    await controller.stopAsync();
    handle.close();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  return { dir, worldState, history, controller, dispatchedInputs, sentOutbound };
}

afterEach(async () => {
  while (activeCleanups.length > 0) {
    const fn = activeCleanups.pop();
    if (fn) await fn();
  }
});

describe("C38 Natural-Language Extension Proxy Execution & Cache-Friendly Hints", () => {
  it("1) runs real worker for anyone command (/签到) as untrusted_member under real senderId & logs to SQLite", async () => {
    const h = await createNlRunHarness();
    const extMgr = h.controller.getExtensionManager();
    await extMgr.scaffoldExtension({ name: "daily-checkin", templateId: "point-checkin", scopeKey: "*" });

    const scopeKey = "qq/bot_qq_1/group/grp_alpha";
    const first = await h.controller.runExtensionCommand({
      commandText: "/签到",
      scopeKey,
      senderId: "member_u_99",
      senderLabel: "小明",
      senderTrustTier: "untrusted_member",
      deliver: false,
    });

    expect(first.ok).toBe(true);
    expect(first.extName).toBe("daily-checkin");
    expect(first.command).toBe("签到");
    expect(first.action).toBe("reply");
    expect(first.delivered).toBe(false);
    expect(first.text).toContain("小明");
    expect(first.text).toContain("+10");
    expect(h.sentOutbound).toHaveLength(0);

    // KV must be written under caller's REAL senderId ("checkin:member_u_99"), never bot/owner
    const kvEntries = extMgr.listExtensionKv("daily-checkin", { scopeKey });
    expect(kvEntries.map((e) => e.key)).toEqual(["checkin:member_u_99"]);
    expect(kvEntries[0]?.value).toMatchObject({ points: 10, streak: 1 });

    // Persistent world_extension_logs must record the invocation
    const logs = extMgr.listExtensionLogs("daily-checkin", 10);
    expect(logs.length).toBe(1);
    expect(logs[0]).toMatchObject({
      extName: "daily-checkin",
      hook: "onCommand",
      scopeKey,
      action: "reply",
      ok: true,
    });

    // Running again with command+args form credits the same real caller (already checked in today)
    const second = await h.controller.runExtensionCommand({
      command: "checkin",
      scopeKey,
      senderId: "member_u_99",
      senderLabel: "小明",
      senderTrustTier: "untrusted_member",
    });
    expect(second.ok).toBe(true);
    expect(second.text).toContain("已经签到过");

    // Built-in /help works without invoking an extension
    const helpRes = await h.controller.runExtensionCommand({ commandText: "/help", scopeKey });
    expect(helpRes.ok).toBe(true);
    expect(helpRes.command).toBe("help");
    expect(helpRes.text).toContain("/签到");
  });

  it("2) enforces ZERO privilege escalation for trusted_owner and private_only commands", async () => {
    const h = await createNlRunHarness();
    const extMgr = h.controller.getExtensionManager();

    await extMgr.saveExtensionSource({
      name: "perm-guard-ext",
      scopeKey: "*",
      sourceCode: `export default {
        name: "perm-guard-ext",
        title: "权限测试扩展",
        version: "1.0.0",
        description: "测试指令权限分级",
        commands: [
          { name: "adminop", description: "管理员专属操作", permission: "trusted_owner" },
          { name: "secretcfg", description: "仅私聊配置", permission: "private_only" },
        ],
        async onCommand(cmd, ctx) {
          return ctx.reply("OK:" + cmd.command + ":" + (cmd.senderTrustTier || "none") + ":" + (cmd.senderId || "anon"));
        },
      };`,
    });

    const groupScope = "telegram/tg_bot/group/-100123";
    const privateScope = "telegram/tg_bot/private/88888";

    // untrusted_member denied trusted_owner
    const deniedUntrusted = await h.controller.runExtensionCommand({
      commandText: "/adminop",
      scopeKey: groupScope,
      senderId: "u_random",
      senderTrustTier: "untrusted_member",
    });
    expect(deniedUntrusted.ok).toBe(false);
    expect(deniedUntrusted.errorCode).toBe("permission_denied");

    // Omitted senderTrustTier defaults conservatively to untrusted_member -> denied
    const deniedDefault = await h.controller.runExtensionCommand({
      commandText: "/adminop",
      scopeKey: groupScope,
      senderId: "u_random",
    });
    expect(deniedDefault.ok).toBe(false);
    expect(deniedDefault.errorCode).toBe("permission_denied");

    // trusted_controller succeeds
    const okController = await h.controller.runExtensionCommand({
      commandText: "/adminop",
      scopeKey: groupScope,
      senderId: "owner_1",
      senderTrustTier: "trusted_controller",
    });
    expect(okController.ok).toBe(true);
    expect(okController.text).toBe("OK:adminop:trusted_controller:owner_1");

    // local_desktop succeeds
    const okDesktop = await h.controller.runExtensionCommand({
      commandText: "/adminop",
      scopeKey: groupScope,
      senderId: "desktop_user",
      senderTrustTier: "local_desktop",
    });
    expect(okDesktop.ok).toBe(true);
    expect(okDesktop.text).toBe("OK:adminop:local_desktop:desktop_user");

    // private_only denied in group even for trusted_controller
    const deniedGroupPrivate = await h.controller.runExtensionCommand({
      commandText: "/secretcfg",
      scopeKey: groupScope,
      senderId: "owner_1",
      senderTrustTier: "trusted_controller",
    });
    expect(deniedGroupPrivate.ok).toBe(false);
    expect(deniedGroupPrivate.errorCode).toBe("permission_denied");

    // private_only allowed in private chat
    const okPrivate = await h.controller.runExtensionCommand({
      commandText: "/secretcfg",
      scopeKey: privateScope,
      senderId: "u_dm",
      senderTrustTier: "untrusted_member",
    });
    expect(okPrivate.ok).toBe(true);
    expect(okPrivate.text).toBe("OK:secretcfg:untrusted_member:u_dm");
  });

  it("3) enforces scopePolicy (only / except), blocks reserved control commands, and rejects invalid inputs", async () => {
    const h = await createNlRunHarness();
    const extMgr = h.controller.getExtensionManager();

    await extMgr.saveExtensionSource({
      name: "scoped-ext",
      scopeKey: "*",
      sourceCode: `export default {
        name: "scoped-ext",
        title: "作用域测试",
        version: "1.0.0",
        description: "作用域测试",
        commands: [{ name: "pingext", description: "测试作用域", permission: "anyone" }],
        async onCommand(cmd, ctx) { return ctx.reply("PONG:" + cmd.scopeKey); },
      };`,
    });

    const allowedScope = "qq/bot1/group/g_allowed";
    const blockedScope = "qq/bot1/group/g_blocked";

    // Policy: only [allowedScope]
    extMgr.setExtensionScopePolicy("scoped-ext", { mode: "only", scopes: [allowedScope] });
    const resAllowed = await h.controller.runExtensionCommand({ commandText: "/pingext", scopeKey: allowedScope });
    expect(resAllowed.ok).toBe(true);
    expect(resAllowed.text).toBe(`PONG:${allowedScope}`);

    const resBlockedByOnly = await h.controller.runExtensionCommand({ commandText: "/pingext", scopeKey: blockedScope });
    expect(resBlockedByOnly.ok).toBe(false);
    expect(resBlockedByOnly.errorCode).toBe("command_not_found");

    // Policy: except [blockedScope]
    extMgr.setExtensionScopePolicy("scoped-ext", { mode: "except", scopes: [blockedScope] });
    const resAllowedByExcept = await h.controller.runExtensionCommand({ commandText: "/pingext", scopeKey: allowedScope });
    expect(resAllowedByExcept.ok).toBe(true);
    const resBlockedByExcept = await h.controller.runExtensionCommand({ commandText: "/pingext", scopeKey: blockedScope });
    expect(resBlockedByExcept.ok).toBe(false);
    expect(resBlockedByExcept.errorCode).toBe("command_not_found");

    // Reserved control commands must be blocked
    for (const reserved of ["/stop", "/status", "/sessions", "/relay target", "/confirm", "/approve", "/reject"]) {
      const r = await h.controller.runExtensionCommand({
        commandText: reserved,
        scopeKey: allowedScope,
        senderTrustTier: "local_desktop",
      });
      expect(r.ok).toBe(false);
      expect(r.errorCode).toBe("reserved_control_command");
    }

    // Invalid / wildcard scopeKey rejected
    for (const badScope of ["", "*", "qq/*", "invalid"]) {
      const r = await h.controller.runExtensionCommand({ commandText: "/pingext", scopeKey: badScope });
      expect(r.ok).toBe(false);
      expect(r.errorCode).toBe("invalid_scope_key");
    }

    // Missing command rejected
    const missing = await h.controller.runExtensionCommand({ scopeKey: allowedScope });
    expect(missing.ok).toBe(false);
    expect(missing.errorCode).toBe("missing_command");

    // Name mismatch rejected
    const mismatch = await h.controller.runExtensionCommand({
      commandText: "/pingext",
      name: "other-ext",
      scopeKey: allowedScope,
    });
    expect(mismatch.ok).toBe(false);
    expect(mismatch.errorCode).toBe("extension_command_mismatch");
  });

  it("4) deliver=true sends reply + attachments + L3-filtered buttons (Telegram/Feishu/Discord yes, QQ stripped) with NO_REPLY hint", async () => {
    const h = await createNlRunHarness();
    const extMgr = h.controller.getExtensionManager();

    await extMgr.saveExtensionSource({
      name: "rich-report",
      scopeKey: "*",
      sourceCode: `export default {
        name: "rich-report",
        title: "富媒体报告",
        version: "1.0.0",
        description: "输出附件与按钮",
        commands: [{ name: "report", description: "生成报告", permission: "anyone" }],
        async onCommand(cmd, ctx) {
          await ctx.files.write("out/summary.html", "<h1>Digest OK</h1>");
          return ctx.reply("📊 报告已生成", {
            files: [{ dataFile: "out/summary.html", name: "summary.html", mimeType: "text/html" }],
            buttons: [{ id: "refresh", label: "🔄 刷新报告" }],
          });
        },
      };`,
    });

    // Interactive platforms preserve buttons + attachments
    for (const [platform, scopeKey] of [
      ["telegram", "telegram/tg1/group/-1001"],
      ["feishu", "feishu/fs1/group/oc_1"],
      ["discord", "discord/dc1/group/ch_1"],
    ] as const) {
      const prevCount = h.sentOutbound.length;
      const res = await h.controller.runExtensionCommand({
        commandText: "/report",
        scopeKey,
        senderId: "u1",
        deliver: true,
      });
      expect(res.ok).toBe(true);
      expect(res.delivered).toBe(true);
      expect(res.receiptId).toBeTruthy();
      expect(res.hint).toContain("NO_REPLY");
      expect(res.files).toHaveLength(1);
      expect(res.files?.[0]?.name).toBe("summary.html");
      expect(res.buttons?.[0]?.[0]).toEqual({
        label: "🔄 刷新报告",
        callbackData: "wext:rich-report:refresh",
      });

      expect(h.sentOutbound.length).toBe(prevCount + 1);
      const out = h.sentOutbound[h.sentOutbound.length - 1]!;
      expect(out.platform).toBe(platform);
      expect(out.req.text).toBe("📊 报告已生成");
      expect(out.req.attachments).toHaveLength(1);
      expect(out.req.buttons?.[0]?.[0]?.callbackData).toBe("wext:rich-report:refresh");
    }

    // QQ does NOT support native interactive buttons -> L3 strips buttons automatically while keeping attachment!
    const qqPrev = h.sentOutbound.length;
    const qqRes = await h.controller.runExtensionCommand({
      commandText: "/report",
      scopeKey: "qq/qq1/group/g_qq_1",
      senderId: "u_qq",
      deliver: true,
    });
    expect(qqRes.ok).toBe(true);
    expect(qqRes.delivered).toBe(true);
    expect(qqRes.hint).toContain("NO_REPLY");
    expect(qqRes.files).toHaveLength(1);
    expect(qqRes.buttons).toBeUndefined();
    expect(h.sentOutbound.length).toBe(qqPrev + 1);
    const qqOut = h.sentOutbound[h.sentOutbound.length - 1]!;
    expect(qqOut.platform).toBe("qq");
    expect(qqOut.req.attachments).toHaveLength(1);
    expect(qqOut.req.buttons).toBeUndefined();
  });

  it("5) restricted extension executes in dedicated Node --permission + network-lockdown worker via runExtensionCommand", async () => {
    const h = await createNlRunHarness();
    const extMgr = h.controller.getExtensionManager();

    await extMgr.saveExtensionSource({
      name: "std-helper",
      mode: "standard",
      scopeKey: "*",
      sourceCode: `export default {
        name: "std-helper", title: "标准扩展", version: "1.0.0", description: "标准模式",
        commands: [{ name: "stdpid", description: "查看标准进程", permission: "anyone" }],
        async onCommand(_cmd, ctx) { return ctx.reply("STD:" + process.pid); },
      };`,
    });

    await extMgr.saveExtensionSource({
      name: "locked-helper",
      mode: "restricted",
      scopeKey: "*",
      sourceCode: `export default {
        name: "locked-helper", title: "受限扩展", version: "1.0.0", description: "受限模式",
        commands: [
          { name: "lockpid", description: "查看受限进程", permission: "anyone" },
          { name: "tryfetch", description: "尝试联网", permission: "anyone" },
        ],
        async onCommand(cmd, ctx) {
          if (cmd.command === "tryfetch") {
            await fetch("https://example.com");
            return ctx.reply("UNEXPECTED_FETCH_OK");
          }
          await ctx.kv.set("lastPid", process.pid);
          return ctx.reply("LOCKED:" + process.pid);
        },
      };`,
    });

    const scopeKey = "qq/bot1/group/g_sec";
    const stdRes = await h.controller.runExtensionCommand({ commandText: "/stdpid", scopeKey });
    const lockRes = await h.controller.runExtensionCommand({ commandText: "/lockpid", scopeKey });
    expect(stdRes.ok).toBe(true);
    expect(lockRes.ok).toBe(true);

    const stdPid = extMgr.getStandardWorkerPid();
    const restrictedPid = extMgr.getRestrictedWorkerPid();
    expect(stdPid).not.toBeNull();
    expect(restrictedPid).not.toBeNull();
    expect(restrictedPid).not.toBe(stdPid);
    expect(lockRes.text).toBe(`LOCKED:${restrictedPid}`);

    // Network lockdown must block fetch inside restricted worker
    const netRes = await h.controller.runExtensionCommand({ commandText: "/tryfetch", scopeKey });
    expect(netRes.ok).toBe(false);
    expect(netRes.errorCode).toBe("extension_execution_error");
    expect(netRes.error).toContain("受限模式已禁用网络访问");
  });

  it("6) SessionExtensionHintTracker injects 1 deterministic line on 1st msg, 0 bytes on 2nd/3rd, updates on change, then 0 bytes again", async () => {
    // A) Unit-level deterministic check
    const tracker = new SessionExtensionHintTracker();
    const registry = new WorldCommandRegistry();
    const scope = "qq/bot1/group/g_cache";

    // No extensions -> null
    expect(tracker.getHintIfChanged("s1", scope, registry)).toBeNull();

    // Register 2 extensions in reverse order -> deterministic ASCII/codepoint sorted output
    const makeExt = (name: string, cmdName: string, desc: string) => ({
      name, title: name, description: desc, filePath: `/tmp/${name}.mjs`, scopeKey: "*",
      enabled: true, mode: "standard" as const, status: "active" as const,
      consecutiveFailures: 0, activeRevision: 1,
      manifest: {
        name, title: name, version: "1.0.0", description: desc, hooks: ["onCommand" as const],
        commands: [{ name: cmdName, description: desc, permission: "anyone" as const }],
      },
      createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
    });

    registry.syncFromExtensions([
      makeExt("ext-z", "zeta", "最后一项"),
      makeExt("ext-a", "alpha", "第一项"),
    ]);

    const firstHint = tracker.getHintIfChanged("s1", scope, registry);
    expect(firstHint).toBe(
      '[本群可用扩展指令：/alpha(第一项)、/zeta(最后一项) —— 当用户用自然语言请求上述能力时，请直接调用 world_extension(action="run", commandText="/...", deliver=true) 代执行，勿自己编造替代]',
    );
    // Steady state: 2nd & 3rd calls return null (0 bytes injected)
    expect(tracker.getHintIfChanged("s1", scope, registry)).toBeNull();
    expect(tracker.getHintIfChanged("s1", scope, registry)).toBeNull();

    // Another session still gets its 1st-turn hint
    expect(tracker.getHintIfChanged("s2", scope, registry)).toBe(firstHint);
    expect(tracker.getHintIfChanged("s2", scope, registry)).toBeNull();

    // Adding a command changes digest -> next turn gets updated line, then null again
    registry.syncFromExtensions([
      makeExt("ext-z", "zeta", "最后一项"),
      makeExt("ext-a", "alpha", "第一项"),
      makeExt("ext-m", "mid", "新增项"),
    ]);
    const updatedHint = tracker.getHintIfChanged("s1", scope, registry);
    expect(updatedHint).toContain("/alpha(第一项)、/mid(新增项)、/zeta(最后一项)");
    expect(tracker.getHintIfChanged("s1", scope, registry)).toBeNull();

    // clearSession resets only that session
    tracker.clearSession("s1");
    expect(tracker.getHintIfChanged("s1", scope, registry)).toBe(updatedHint);
    expect(tracker.getHintIfChanged("s1", scope, registry)).toBeNull();

    // B) Live E2E check through WorldLiveController.ingestFrame
    const h = await createNlRunHarness();
    const extMgr = h.controller.getExtensionManager();
    const liveScope = "telegram/tg_hint/group/-100555";
    h.worldState.upsertBinding({
      name: "hint-bind",
      scopeKey: liveScope,
      sessionId: "sess_hint_1",
      botId: "tg_hint",
      platform: "telegram",
      chatKind: "group",
      chatLabel: "测试群",
      on: "all",
      observe: false,
      back: "reply",
      emit: "final",
      split: false,
      markdown: true,
      retainHistory: false,
      enabled: true,
    });
    h.controller.sync();

    await extMgr.scaffoldExtension({ name: "daily-checkin", templateId: "point-checkin", scopeKey: "*" });

    const sendTgMsg = async (id: number, text: string) => {
      await h.controller.ingestFrame({
        platform: "telegram",
        botId: "tg_hint",
        scopeKey: liveScope,
        frame: {
          update_id: id,
          message: {
            message_id: id,
            date: 1_776_000_000 + id,
            text,
            from: { id: 42, first_name: "Alice" },
            chat: { id: -100555, type: "supergroup", title: "测试群" },
          },
        },
        waitForReplyMs: 500,
      });
    };

    const getLastEnvelopeText = () => {
      const last = h.dispatchedInputs[h.dispatchedInputs.length - 1]!;
      const parsed = JSON.parse(last.texts[0]!) as { text: string; world: number };
      expect(parsed.world).toBe(1);
      return parsed.text;
    };

    // 1st message -> carries 1-line hint
    await sendTgMsg(1, "帮我签个到吧");
    const msg1Text = getLastEnvelopeText();
    expect(msg1Text).toContain("帮我签个到吧\n[本群可用扩展指令：/签到(");
    expect(msg1Text).toContain('world_extension(action="run", commandText="/...", deliver=true)');

    // 2nd & 3rd messages -> 0 bytes injected!
    await sendTgMsg(2, "今天天气怎么样");
    expect(getLastEnvelopeText()).toBe("今天天气怎么样");

    await sendTgMsg(3, "继续聊项目进展");
    expect(getLastEnvelopeText()).toBe("继续聊项目进展");

    // Install a 2nd extension -> digest changes -> 4th message injects updated 1-line hint
    await extMgr.saveExtensionSource({
      name: "digest-mini",
      scopeKey: "*",
      sourceCode: `export default {
        name: "digest-mini", title: "迷你梳理", version: "1.0.0", description: "梳理近期群聊",
        commands: [{ name: "群梳理", description: "梳理近期群聊消息", permission: "anyone" }],
        async onCommand(_c, ctx) { return ctx.reply("ok"); },
      };`,
    });
    await sendTgMsg(4, "帮我梳理下刚才聊了什么");
    const msg4Text = getLastEnvelopeText();
    expect(msg4Text).toContain("帮我梳理下刚才聊了什么\n[本群可用扩展指令：");
    expect(msg4Text).toContain("/签到(");
    expect(msg4Text).toContain("/群梳理(");

    // 5th message -> back to 0 bytes injected!
    await sendTgMsg(5, "谢谢啦");
    expect(getLastEnvelopeText()).toBe("谢谢啦");

    // Toggle off digest-mini -> digest changes again -> 6th message reflects removal, 7th is 0 bytes!
    await extMgr.toggleExtension("digest-mini", false);
    await sendTgMsg(6, "还有哪些指令");
    const msg6Text = getLastEnvelopeText();
    expect(msg6Text).toContain("[本群可用扩展指令：/签到(");
    expect(msg6Text).not.toContain("/群梳理");

    await sendTgMsg(7, "好的知道了");
    expect(getLastEnvelopeText()).toBe("好的知道了");
  });
});

async function runAgentTool(
  env: Environment,
  name: string,
  args: Record<string, unknown>,
): Promise<{ status: string; rawOutput: string; parsed: Record<string, unknown> }> {
  const records: AmspRecord[] = [];
  for await (const rec of env.executeTool({
    toolCall: toolCall({ name, arguments: JSON.stringify(args), toolCallId: `tc_${name}_${Math.random().toString(36).slice(2, 7)}` }),
  })) {
    records.push(rec);
  }
  const payload = records[records.length - 1]!.payload as { type: string; output: string; status: string };
  expect(payload.type).toBe("tool_call_output");
  let parsed: Record<string, unknown> = {};
  try { parsed = JSON.parse(payload.output) as Record<string, unknown>; } catch { parsed = { rawText: payload.output }; }
  return { status: payload.status, rawOutput: payload.output, parsed };
}

async function createAgentToolNlHarness(sessionId = "sess_c39_nl_1") {
  const base = await createNlRunHarness();
  let currentTrigger: WorldSessionTriggerOrigin = { tier: "local_desktop", startedAtMs: 1_776_000_000_000 };
  const blockedTools: string[] = [];

  const agentController: WorldAgentToolsController & {
    runExtensionCommand: (input: WorldExtensionRunInput) => ReturnType<WorldLiveController["runExtensionCommand"]>;
  } = {
    status: () => base.controller.status(),
    explainEvent: (req) => base.controller.explainEvent(req),
    buildScopeCapabilityMatrix: (input) => base.controller.buildScopeCapabilityMatrix(input),
    getSetupGuides: () => base.controller.getSetupGuides(),
    requestCrossGroupShare: (s, opts) => base.controller.requestCrossGroupShare(s, opts),
    requestGroupReopenApproval: (s, opts) => base.controller.requestGroupReopenApproval(s, opts),
    requestFileSendApproval: (s, opts) => base.controller.requestFileSendApproval(s, opts),
    sendProactiveMessage: (args) => base.controller.sendProactiveMessage(args),
    manageScopeBinding: (args) => base.controller.manageScopeBinding(args),
    callScopeAction: (args) => base.controller.callScopeAction(args),
    getActiveTriggerOrigin: () => currentTrigger,
    getMemberToolPolicy: () => "chat_only",
    recordToolGuardBlock: (input) => { blockedTools.push(input.toolName); },
    getExtensionManager: () => base.controller.getExtensionManager(),
    listExtensions: (filter) => base.controller.listExtensions(filter),
    listRegisteredCommands: (scopeKey) => base.controller.listRegisteredCommands(scopeKey),
    requestExtensionWriteApproval: (input) => base.controller.requestExtensionWriteApproval(input),
    runExtensionCommand: (input) => base.controller.runExtensionCommand(input),
  };

  const tag = `c39_${Math.random().toString(36).slice(2, 8)}`;
  const unregisterProvider = registerHostToolsProvider(tag, (ctx) =>
    createWorldAgentTools({ worldState: base.worldState, messagingHistory: base.history, controller: agentController }, ctx),
  );
  const unregisterGuard = registerHostToolGuard(`${tag}_guard`, createWorldHostToolGuard(agentController));
  activeCleanups.push(async () => { unregisterGuard(); unregisterProvider(); });

  const env = new Environment({
    workspaceDir: base.dir,
    toolConfig: { customTools: [], mcpServers: [] },
    sessionContext: { projectId: "p_c39", sessionId, agentId: "a_c39" },
  });

  return {
    ...base, env, blockedTools,
    guard: createWorldHostToolGuard(agentController),
    setTrigger: (t: WorldSessionTriggerOrigin) => { currentTrigger = t; },
  };
}

describe("C39 L5 world_extension action='run' & HostToolGuard Fine-Grained Enforcement", () => {
  it("7) HostToolGuard allows untrusted_member to call world_extension(action='run') while STILL blocking all write/management actions", async () => {
    const h = await createAgentToolNlHarness();
    h.setTrigger({
      tier: "untrusted_member", platform: "qq", botId: "bot_qq_1",
      scopeKey: "qq/bot_qq_1/group/grp_a", chatKind: "group",
      senderId: "member_42", senderLabel: "路人甲", startedAtMs: 1_776_000_000_000,
    });
    const ctx = { workspaceDir: h.dir, projectId: "p_c39", sessionId: "sess_c39_nl_1", agentId: "a_c39" };

    // `run` MUST stay outside strictly read-only action set
    expect(READ_ONLY_EXTENSION_ACTIONS.has("run")).toBe(false);

    // HostToolGuard explicitly permits `action: "run"`
    expect(await h.guard({ toolName: "world_extension", permission: "rw", args: { action: "run", commandText: "/签到" }, context: ctx })).toEqual({ allow: true });

    // All write/management actions remain 100% hard-blocked for untrusted_member
    for (const blockedAction of [
      "save", "delete", "toggle", "install_pack", "import_bundle", "save_package",
      "write_file", "set_config", "set_scope_policy", "reload", "rollback", "mode", "scaffold",
    ]) {
      const decision = await h.guard({ toolName: "world_extension", permission: "rw", args: { action: blockedAction, name: "demo" }, context: ctx });
      expect(decision.allow).toBe(false);
    }
    for (const expected of ["save", "delete", "toggle", "install_pack", "import_bundle"]) {
      expect(h.blockedTools).toContain(`world_extension:${expected}`);
    }
  });

  it("8) untrusted_member world_extension(action='run') inherits real senderId/scopeKey, blocks cross_scope_denied, and blocks forged trusted_owner escalation", async () => {
    const h = await createAgentToolNlHarness();
    const extMgr = h.controller.getExtensionManager();
    await extMgr.scaffoldExtension({ name: "daily-checkin", templateId: "point-checkin", scopeKey: "*" });
    await extMgr.saveExtensionSource({
      name: "owner-ops",
      scopeKey: "*",
      sourceCode: `export default {
        name: "owner-ops", title: "主人运维", version: "1.0.0", description: "仅主人可执行",
        commands: [{ name: "ownerop", description: "主人专属命令", permission: "trusted_owner" }],
        async onCommand(cmd, ctx) {
          return ctx.reply("OWNER_OK:" + cmd.senderTrustTier + ":" + cmd.senderId + ":" + cmd.scopeKey);
        },
      };`,
    });

    const groupA = "qq/bot_qq_1/group/grp_a";
    const groupB = "qq/bot_qq_1/group/grp_b";
    h.setTrigger({
      tier: "untrusted_member",
      platform: "qq",
      botId: "bot_qq_1",
      scopeKey: groupA,
      chatKind: "group",
      senderId: "member_real_77",
      senderLabel: "小李",
      startedAtMs: 1_776_000_000_000,
    });

    // 1) Runs /签到 cleanly without passing scopeKey -> auto-inherits origin scopeKey & real senderId
    const checkinRes = await runAgentTool(h.env, "world_extension", {
      action: "run",
      commandText: "/签到",
      deliver: true,
    });
    expect(checkinRes.parsed.ok).toBe(true);
    expect(checkinRes.parsed.extName).toBe("daily-checkin");
    expect(checkinRes.parsed.scopeKey).toBe(groupA);
    expect(checkinRes.parsed.delivered).toBe(true);
    expect(String(checkinRes.parsed.hint)).toContain("NO_REPLY");
    expect(String(checkinRes.parsed.text)).toContain("小李");
    expect(h.sentOutbound).toHaveLength(1);
    const kvA = extMgr.listExtensionKv("daily-checkin", { scopeKey: groupA });
    expect(kvA.map((e) => e.key)).toEqual(["checkin:member_real_77"]);

    // 2) Cross-scope attempt against groupB is rejected with cross_scope_denied
    const crossRes = await runAgentTool(h.env, "world_extension", {
      action: "run",
      commandText: "/签到",
      scopeKey: groupB,
      deliver: true,
    });
    expect(crossRes.parsed.ok).toBe(false);
    expect(crossRes.parsed.errorCode).toBe("cross_scope_denied");
    expect(extMgr.listExtensionKv("daily-checkin", { scopeKey: groupB })).toHaveLength(0);
    expect(h.sentOutbound).toHaveLength(1);

    // 3) Forged senderTrustTier / senderId / senderLabel from LLM args MUST be ignored -> permission_denied
    const spoofRes = await runAgentTool(h.env, "world_extension", {
      action: "run",
      commandText: "/ownerop",
      senderTrustTier: "local_desktop",
      senderId: "local_desktop",
      senderLabel: "桌面主人",
    });
    expect(spoofRes.parsed.ok).toBe(false);
    expect(spoofRes.parsed.errorCode).toBe("permission_denied");
  });

  it("9) local_desktop world_extension(action='run') runs trusted_owner commands, targets explicit scopeKey, and falls back to session bound scopeKey", async () => {
    const sessionId = "sess_c39_desktop_1";
    const h = await createAgentToolNlHarness(sessionId);
    const extMgr = h.controller.getExtensionManager();
    await extMgr.saveExtensionSource({
      name: "owner-ops",
      scopeKey: "*",
      sourceCode: `export default {
        name: "owner-ops", title: "主人运维", version: "1.0.0", description: "仅主人可执行",
        commands: [{ name: "ownerop", description: "主人专属命令", permission: "trusted_owner" }],
        async onCommand(cmd, ctx) {
          return ctx.reply("OWNER_OK:" + cmd.senderTrustTier + ":" + cmd.senderId + ":" + cmd.senderLabel + ":" + cmd.scopeKey);
        },
      };`,
    });

    const boundScope = "feishu/fs_bot/group/oc_bound";
    const otherScope = "telegram/tg_bot/group/-100999";
    h.worldState.upsertBinding({
      name: "desktop-bound",
      scopeKey: boundScope,
      sessionId,
      botId: "fs_bot",
      platform: "feishu",
      chatKind: "group",
      chatLabel: "绑定测试群",
      on: "mention",
      observe: false,
      back: "reply",
      emit: "final",
      split: false,
      markdown: true,
      retainHistory: false,
      enabled: true,
    });
    h.setTrigger({ tier: "local_desktop", startedAtMs: 1_776_000_000_000 });

    // 1) Explicit target scopeKey works from local_desktop
    const explicitRes = await runAgentTool(h.env, "world_extension", {
      action: "run",
      commandText: "/ownerop",
      scopeKey: otherScope,
    });
    expect(explicitRes.parsed.ok).toBe(true);
    expect(explicitRes.parsed.scopeKey).toBe(otherScope);
    expect(explicitRes.parsed.text).toBe(`OWNER_OK:local_desktop:local_desktop:桌面主人:${otherScope}`);

    // 2) Omitted scopeKey resolves automatically to the session's bound scopeKey
    const boundRes = await runAgentTool(h.env, "world_extension", {
      action: "run",
      command: "ownerop",
    });
    expect(boundRes.parsed.ok).toBe(true);
    expect(boundRes.parsed.scopeKey).toBe(boundScope);
    expect(boundRes.parsed.text).toBe(`OWNER_OK:local_desktop:local_desktop:桌面主人:${boundScope}`);
  });
});
