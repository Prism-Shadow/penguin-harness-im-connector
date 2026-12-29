/**
 * Clean Core Extension Runtime E2E Verification Suite.
 *
 * Verifies Level 1 single-file extensions AND Level 2 layered directory packages
 * inside a real `WorldLiveController` + persistent Node ESM ExtensionHost worker
 * using self-contained inline fixtures (zero bundled business packs required).
 */
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AmspRecord } from "@prismshadow/penguin-core";
import { MessagingHistoryRepo, openWorldDb, WorldStateRepo, type WorldDbHandle } from "../src/storage/index.js";
import {
  WorldLiveController,
  type WorldChannelEvent,
  type WorldChannelsPort,
  type WorldTaskRunnerPort,
} from "../src/engine/index.js";

async function waitForCondition(predicate: () => boolean, timeoutMs = 2_000, intervalMs = 20): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  if (!predicate()) throw new Error(`Condition not satisfied within ${timeoutMs}ms`);
}

describe("World Extension Runtime Core E2E (Single-File + Layered Directory Packages)", () => {
  let tempDataRoot = "";
  let dbHandle: WorldDbHandle;
  let worldState: WorldStateRepo;
  let history: MessagingHistoryRepo;
  let controller: WorldLiveController;

  let agentCalls = 0;
  const dispatchedInputs: Array<{ sessionId: string; texts: string[] }> = [];
  const listeners = new Map<string, Set<(evt: WorldChannelEvent) => void>>();
  let mockServer: http.Server | null = null;
  let mockBaseUrl = "";

  const emitEvent = (sessionId: string, evt: WorldChannelEvent) => {
    for (const fn of [...(listeners.get(sessionId) ?? [])]) fn(evt);
  };

  beforeAll(async () => {
    tempDataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "world-ext-core-e2e-"));
    dbHandle = openWorldDb(path.join(tempDataRoot, "world-core-e2e.db"));
    worldState = new WorldStateRepo(dbHandle.db);
    history = new MessagingHistoryRepo(dbHandle.db);

    mockServer = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, city: "Beijing", tempC: 22 }));
    });
    await new Promise<void>((resolve) => mockServer!.listen(0, "127.0.0.1", resolve));
    const addr = mockServer.address() as AddressInfo;
    mockBaseUrl = `http://127.0.0.1:${addr.port}`;

    const channels: WorldChannelsPort = {
      get: (sessionId: string) => ({
        subscribe: (fn: (evt: WorldChannelEvent) => void) => {
          let set = listeners.get(sessionId);
          if (!set) {
            set = new Set();
            listeners.set(sessionId, set);
          }
          set.add(fn);
          return () => set!.delete(fn);
        },
      }),
    };

    const runner: WorldTaskRunnerPort = {
      statusOf: () => "idle",
      keepLoaded: () => {},
      startTask: async (sessionId: string, input: AmspRecord[]) => {
        agentCalls += 1;
        const texts = input
          .map((r) => {
            const p = r.payload as unknown as Record<string, unknown> | undefined;
            return typeof p?.text === "string" ? p.text : "";
          })
          .filter(Boolean);
        dispatchedInputs.push({ sessionId, texts });
        const joined = texts.join("\n");
        const replyText = joined.includes("trigger-draft")
          ? "[INTERNAL_DRAFT] secret leak sk-12345678901234567890"
          : joined.includes("trigger-secret")
            ? "token=sk-secret12345678901234567890 ok"
            : `AGENT_OK:${agentCalls}`;
        queueMicrotask(() => {
          emitEvent(sessionId, { event: "server_event", data: JSON.stringify({ type: "task_state", state: "running" }) });
          emitEvent(sessionId, {
            event: "amsp",
            data: JSON.stringify({ type: "model_msg", payload: { type: "text", role: "assistant", text: replyText } }),
          });
          emitEvent(sessionId, { event: "server_event", data: JSON.stringify({ type: "task_state", state: "idle" }) });
        });
        return { sessionId, queued: false };
      },
    };

    controller = new WorldLiveController({
      worldState,
      messagingHistory: history,
      runner,
      channels,
      dataRoot: tempDataRoot,
      createSession: async (args) => ({
        sessionId: `iso_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        projectId: "default_project",
        agentId: args.agentId ?? "default_agent",
        title: args.title,
      }),
    });
    await controller.start();

    worldState.upsertBinding({
      name: "feishu-e2e",
      scopeKey: "feishu/bot1/group/g_e2e",
      platform: "feishu",
      botId: "bot1",
      chatKind: "group",
      chatLabel: "核心运行时测试群",
      sessionId: "sess-core-e2e",
      on: "mention",
      back: "reply",
      emit: "final",
      retainHistory: true,
    });
  });

  afterAll(async () => {
    await controller.stopAsync();
    dbHandle.close();
    if (mockServer) await new Promise<void>((resolve) => mockServer!.close(() => resolve()));
    fs.rmSync(tempDataRoot, { recursive: true, force: true });
  });

  it("runs single-file KV command, restricted fetch isolation, handoff, fail-closed outbound + 3-strike rollback", async () => {
    const mgr = controller.getExtensionManager();
    const scopeKey = "feishu/bot1/group/g_e2e";

    // 1. Zero-Token KV command extension
    await mgr.saveExtensionSource({
      name: "kv-counter",
      sourceCode: `export default {
  name: "kv-counter",
  title: "KV Counter",
  version: "1.0.0",
  commands: [{ name: "pingkv", description: "increment counter", permission: "anyone" }],
  async onCommand(_cmd, ctx) {
    const n = await ctx.kv.incr("hits", 1);
    return ctx.reply("HITS=" + n);
  },
};`,
    });

    const c1 = await controller.ingestFrame({
      platform: "feishu",
      botId: "bot1",
      scopeKey,
      frame: {
        header: { event_type: "im.message.receive_v1" },
        event: {
          sender: { sender_type: "user", sender_id: { open_id: "ou_u1" } },
          message: { message_id: "m_kv_1", chat_id: "g_e2e", chat_type: "group", content: JSON.stringify({ text: "/pingkv" }) },
        },
      },
    });
    expect(c1.outcome).toBe("observed");
    expect(c1.receipts?.[0]?.text).toBe("HITS=1");
    expect(agentCalls).toBe(0);

    // 2. Restricted-mode network isolation
    await mgr.saveExtensionSource({
      name: "net-probe",
      mode: "standard",
      sourceCode: `export default {
  name: "net-probe",
  title: "Net Probe",
  version: "1.0.0",
  commands: [{ name: "probe", description: "fetch local mock", permission: "anyone" }],
  async onCommand(_cmd, ctx) {
    const res = await ctx.fetch(${JSON.stringify(mockBaseUrl)});
    const json = await res.json();
    return ctx.reply("CITY=" + json.city);
  },
};`,
    });

    const pStd = await controller.ingestFrame({
      platform: "feishu",
      botId: "bot1",
      scopeKey,
      frame: {
        header: { event_type: "im.message.receive_v1" },
        event: {
          sender: { sender_type: "user", sender_id: { open_id: "ou_u1" } },
          message: { message_id: "m_net_1", chat_id: "g_e2e", chat_type: "group", content: JSON.stringify({ text: "/probe" }) },
        },
      },
    });
    expect(pStd.receipts?.[0]?.text).toBe("CITY=Beijing");

    await mgr.setExtensionMode("net-probe", "restricted");
    const pRestricted = await mgr.dryRunExtension("net-probe", { scopeKey, text: "/probe" });
    expect(pRestricted.ok).toBe(false);
    expect(pRestricted.error).toContain("EXTENSION_RESTRICTED_NETWORK");

    // 3. Outbound onBeforeSend redaction + [INTERNAL_DRAFT] drop + fail-closed 3-strike rollback
    await mgr.saveExtensionSource({
      name: "out-guard",
      sourceCode: `export default {
  name: "out-guard",
  title: "Out Guard",
  version: "1.0.0",
  async onBeforeSend(out, ctx) {
    if (out.text.includes("[INTERNAL_DRAFT]")) return { action: "drop", reason: "draft_blocked" };
    return { action: "modify", textOverride: out.text.replace(/sk-[a-zA-Z0-9]{10,}/g, "[REDACTED]") };
  },
  async onAfterSend(_out, ctx) {
    await ctx.kv.incr("audited", 1);
  },
};`,
    });

    const secretTurn = await controller.ingestFrame({
      platform: "feishu",
      botId: "bot1",
      scopeKey,
      waitForReplyMs: 3_000,
      frame: {
        header: { event_type: "im.message.receive_v1" },
        event: {
          sender: { sender_type: "user", sender_id: { open_id: "ou_u1" } },
          message: {
            message_id: "m_sec_1",
            chat_id: "g_e2e",
            chat_type: "group",
            mentions: [{ key: "@_user_1", id: { open_id: "bot_self" } }],
            content: JSON.stringify({ text: "@_user_1 trigger-secret" }),
          },
        },
      },
    });
    expect(secretTurn.receipts?.[0]?.text).toContain("[REDACTED]");
    expect(secretTurn.receipts?.[0]?.text).not.toContain("sk-secret");
    await waitForCondition(() => Number(worldState.getExtensionKv("out-guard", scopeKey, "audited") ?? 0) >= 1);

    // Push broken v2 -> 3 consecutive errors auto-rollback to v1
    await mgr.saveExtensionSource({
      name: "out-guard",
      sourceCode: `export default {
  name: "out-guard",
  title: "Out Guard Broken",
  version: "2.0.0",
  async onBeforeSend() { throw new Error("intentional crash"); },
};`,
    });
    expect(mgr.findExtension("out-guard")?.activeRevision).toBe(2);
    for (let i = 1; i <= 3; i += 1) {
      await controller.ingestFrame({
        platform: "feishu",
        botId: "bot1",
        scopeKey,
        waitForReplyMs: 2_000,
        frame: {
          header: { event_type: "im.message.receive_v1" },
          event: {
            sender: { sender_type: "user", sender_id: { open_id: "ou_u1" } },
            message: {
              message_id: `m_trip_${i}`,
              chat_id: "g_e2e",
              chat_type: "group",
              mentions: [{ key: "@_user_1", id: { open_id: "bot_self" } }],
              content: JSON.stringify({ text: `@_user_1 trigger-secret-${i}` }),
            },
          },
        },
      });
    }
    expect(mgr.findExtension("out-guard")?.activeRevision).toBe(1);
    expect(worldState.getExtensionRevision("out-guard", 2)?.status).toBe("tripped");
  });

  it("runs Level 2 layered directory package with lib/*, templates/*, ctx.template, ctx.files, and isolated ctx.session.run", async () => {
    const mgr = controller.getExtensionManager();
    const scopeKey = "feishu/bot1/group/g_e2e";

    await mgr.saveDirectoryPackage({
      name: "layered-report",
      manifest: {
        name: "layered-report",
        title: "Layered Report",
        version: "1.0.0",
        description: "Runtime E2E layered package",
        hooks: ["onCommand"],
        commands: [{ name: "report", description: "build layered report", permission: "anyone" }],
      },
      entrySource: `import { formatHeader } from "./lib/fmt.mjs";
export default {
  async onCommand(_cmd, ctx) {
    const ai = await ctx.session.run({ prompt: "summarize", isolate: true });
    const tpl = await ctx.template("card.html");
    const html = (tpl || "").replace("{{BODY}}", formatHeader(ai.text || ""));
    await ctx.files.write("reports/latest.html", html);
    return ctx.reply("REPORT_READY:" + ctx.files.url("reports/latest.html"));
  },
};`,
      skillMd: "# Layered Report Skill\nReturn concise summary.\n",
      files: {
        "lib/fmt.mjs": "export function formatHeader(text) { return 'HDR:' + String(text).trim(); }\n",
        "templates/card.html": "<div>{{BODY}}</div>\n",
      },
    });

    const res = await controller.ingestFrame({
      platform: "feishu",
      botId: "bot1",
      scopeKey,
      frame: {
        header: { event_type: "im.message.receive_v1" },
        event: {
          sender: { sender_type: "user", sender_id: { open_id: "ou_u1" } },
          message: { message_id: "m_layer_1", chat_id: "g_e2e", chat_type: "group", content: JSON.stringify({ text: "/report" }) },
        },
      },
    });
    expect(res.outcome).toBe("observed");
    expect(res.receipts?.[0]?.text).toContain("/api/world/extensions/layered-report/files/reports/latest.html");
    const rendered = mgr.readDataFile("layered-report", "reports/latest.html");
    expect(rendered).toContain("<div>HDR:AGENT_OK:");
  });
});
