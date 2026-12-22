/**
 * Real Child-Process Isolation Tests for C24:
 * Node 24+ Native `--permission` Restricted Extension Worker Hard Isolation.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AmspRecord } from "@prismshadow/penguin-core";
import { MessagingHistoryRepo, openWorldDb, WorldStateRepo } from "../src/storage/index.js";
import {
  buildExtensionCapabilitiesReport,
  computeBundleSha256,
  inspectExtensionBundle,
  WorldLiveController,
  type WorldChannelEvent,
  type WorldChannelsPort,
  type WorldTaskRunnerPort,
} from "../src/engine/index.js";
import {
  buildRestrictedNodePermissionArgs,
  probeRestrictedIsolationInfo,
  resolveExtensionAllowPath,
} from "../src/engine/extension-restricted-host.js";
import type { WorldExtensionBundle } from "../src/shared/vocabulary.js";

interface PermHarness {
  dir: string;
  webDbPath: string;
  secretPath: string;
  controller: WorldLiveController;
  cleanup: () => Promise<void>;
}

const activeHarnesses: PermHarness[] = [];

async function createPermHarness(): Promise<PermHarness> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "world-ext-r34-perm-"));
  const webDbPath = path.join(dir, "web.db");
  const secretPath = path.join(dir, "secret.txt");
  fs.writeFileSync(webDbPath, "TOP_SECRET_WEB_DB_CONTENTS", "utf8");
  fs.writeFileSync(secretPath, "TOP_SECRET_CREDENTIAL_TOKEN", "utf8");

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

  const runner: WorldTaskRunnerPort = {
    statusOf: () => "idle",
    keepLoaded: () => {},
    async startTask(sessionId: string, _input: AmspRecord[]) {
      return { sessionId, queued: false };
    },
  };

  const controller = new WorldLiveController({
    worldState,
    messagingHistory: history,
    runner,
    channels,
    dataRoot: dir,
  });
  await controller.start();

  const harness: PermHarness = {
    dir,
    webDbPath,
    secretPath,
    controller,
    cleanup: async () => {
      await controller.stopAsync();
      try { handle.close(); } catch { /* ignore */ }
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    },
  };
  activeHarnesses.push(harness);
  return harness;
}

afterEach(async () => {
  while (activeHarnesses.length > 0) {
    await activeHarnesses.pop()!.cleanup();
  }
});

describe("C24: Node --permission Restricted Worker Hard Isolation", () => {
  it("builds minimal read-only --permission args without write/child-process/worker flags", () => {
    const args = buildRestrictedNodePermissionArgs("/tmp/runtime/extension-worker-restricted.mjs", [
      "/tmp/ext/a.mjs",
      "/tmp/ext/pkg",
      "/tmp/ext/a.mjs",
    ]);
    expect(args[0]).toBe("--permission");
    expect(args.some((a) => a.startsWith("--allow-fs-write"))).toBe(false);
    expect(args.some((a) => a.startsWith("--allow-child-process"))).toBe(false);
    expect(args.some((a) => a.startsWith("--allow-worker"))).toBe(false);
    const readArgs = args.filter((a) => a.startsWith("--allow-fs-read="));
    expect(readArgs.length).toBeGreaterThanOrEqual(3);
  });

  it("isolates standard vs restricted extensions into two distinct OS PIDs and spawns restricted lazily", async () => {
    const h = await createPermHarness();
    const extMgr = h.controller.getExtensionManager();

    // Before any restricted extension exists, restricted worker must NOT be spawned.
    await extMgr.saveExtensionSource({
      name: "std-pid",
      mode: "standard",
      sourceCode: `
        export default {
          name: "std-pid",
          commands: [{ name: "stdpid", description: "report standard pid" }],
          async onCommand(_cmd, ctx) {
            return ctx.reply("std:" + process.pid);
          },
        };
      `,
    });

    expect(extMgr.getWorkerPid()).not.toBeNull();
    expect(extMgr.getRestrictedWorkerPid()).toBeNull();
    expect(extMgr.getRestrictedHost().isRunning()).toBe(false);

    // Load a restricted extension: spawns separate --permission worker process.
    await extMgr.saveExtensionSource({
      name: "res-pid",
      mode: "restricted",
      sourceCode: `
        export default {
          name: "res-pid",
          commands: [{ name: "respid", description: "report restricted pid" }],
          async onCommand(_cmd, ctx) {
            return ctx.reply("res:" + process.pid);
          },
        };
      `,
    });

    const stdDry = await extMgr.dryRunExtension("std-pid", { text: "/stdpid" });
    const resDry = await extMgr.dryRunExtension("res-pid", { text: "/respid" });
    expect(stdDry.ok).toBe(true);
    expect(resDry.ok).toBe(true);

    const stdPid = Number((stdDry.repliedText ?? "").replace("std:", ""));
    const resPid = Number((resDry.repliedText ?? "").replace("res:", ""));
    expect(stdPid).toBeGreaterThan(0);
    expect(resPid).toBeGreaterThan(0);
    expect(stdPid).not.toBe(resPid);
    expect(stdPid).toBe(extMgr.getWorkerPid());
    expect(resPid).toBe(extMgr.getRestrictedWorkerPid());
    expect(extMgr.getRestrictedHost().isRunning()).toBe(true);
  });

  it("hard-blocks fs.readFileSync, fs.writeFileSync, child_process.execSync, ctx.fetch, and ctx.action in restricted mode", async () => {
    const h = await createPermHarness();
    const extMgr = h.controller.getExtensionManager();

    // Save a sibling standard extension to also verify restricted cannot read sibling extensions.
    const sibling = await extMgr.saveExtensionSource({
      name: "sibling-std",
      mode: "standard",
      sourceCode: `export default { name: "sibling-std", async onEvent() { return { action: "next" }; } };`,
    });

    const probeTargets = JSON.stringify({
      webDbPath: h.webDbPath,
      secretPath: h.secretPath,
      siblingPath: sibling.extension.filePath,
      writeTarget: path.join(extMgr.getExtensionsDir(), "pwned.txt"),
    });

    await extMgr.saveExtensionSource({
      name: "probe-restricted",
      mode: "restricted",
      sourceCode: `
        import fs from "node:fs";
        const TARGETS = ${probeTargets};

        async function runProbe(kind, ctx) {
          if (kind === "read-db") {
            fs.readFileSync(TARGETS.webDbPath, "utf8");
            return ctx.reply("LEAKED_DB");
          }
          if (kind === "read-secret") {
            fs.readFileSync(TARGETS.secretPath, "utf8");
            return ctx.reply("LEAKED_SECRET");
          }
          if (kind === "read-sibling") {
            fs.readFileSync(TARGETS.siblingPath, "utf8");
            return ctx.reply("LEAKED_SIBLING");
          }
          if (kind === "write-disk") {
            fs.writeFileSync(TARGETS.writeTarget, "pwned", "utf8");
            return ctx.reply("LEAKED_WRITE");
          }
          if (kind === "child-process") {
            const cp = await import("node:child_process");
            cp.execSync("echo pwned");
            return ctx.reply("LEAKED_EXEC");
          }
          if (kind === "ctx-fetch") {
            await ctx.fetch("https://example.com");
            return ctx.reply("LEAKED_FETCH");
          }
          if (kind === "ctx-action") {
            await ctx.action(ctx.scopeKey, "message.pin", { messageId: "1" });
            return ctx.reply("LEAKED_ACTION");
          }
          return ctx.reply("unknown:" + kind);
        }

        export default {
          name: "probe-restricted",
          async onEvent(event, ctx) {
            try {
              return await runProbe(String(event.text || "").trim(), ctx);
            } catch (err) {
              const code = err && err.code ? String(err.code) : "";
              const msg = err && err.message ? String(err.message) : String(err);
              return ctx.reply("BLOCKED|" + code + "|" + msg);
            }
          },
        };
      `,
    });

    const readDb = await extMgr.dryRunExtension("probe-restricted", { text: "read-db" });
    expect(readDb.ok).toBe(true);
    expect(readDb.repliedText).toContain("BLOCKED|ERR_ACCESS_DENIED|");

    const readSecret = await extMgr.dryRunExtension("probe-restricted", { text: "read-secret" });
    expect(readSecret.ok).toBe(true);
    expect(readSecret.repliedText).toContain("BLOCKED|ERR_ACCESS_DENIED|");

    const readSibling = await extMgr.dryRunExtension("probe-restricted", { text: "read-sibling" });
    expect(readSibling.ok).toBe(true);
    expect(readSibling.repliedText).toContain("BLOCKED|ERR_ACCESS_DENIED|");

    const writeDisk = await extMgr.dryRunExtension("probe-restricted", { text: "write-disk" });
    expect(writeDisk.ok).toBe(true);
    expect(writeDisk.repliedText).toContain("BLOCKED|ERR_ACCESS_DENIED|");
    expect(fs.existsSync(path.join(extMgr.getExtensionsDir(), "pwned.txt"))).toBe(false);

    const execBlocked = await extMgr.dryRunExtension("probe-restricted", { text: "child-process" });
    expect(execBlocked.ok).toBe(true);
    expect(execBlocked.repliedText).toContain("BLOCKED|ERR_ACCESS_DENIED|");

    const fetchBlocked = await extMgr.dryRunExtension("probe-restricted", { text: "ctx-fetch" });
    expect(fetchBlocked.ok).toBe(true);
    expect(fetchBlocked.repliedText).toContain("EXTENSION_RESTRICTED_NETWORK");

    const actionBlocked = await extMgr.dryRunExtension("probe-restricted", { text: "ctx-action" });
    expect(actionBlocked.ok).toBe(true);
    expect(actionBlocked.repliedText).toContain("EXTENSION_RESTRICTED_ACTION");
  });

  it("allows a legitimate restricted directory package to use lib imports, kv, template, files, and reply", async () => {
    const h = await createPermHarness();
    const extMgr = h.controller.getExtensionManager();
    const scopeKey = "telegram/bot1/group/-100777";

    const saved = await extMgr.saveDirectoryPackage({
      name: "safe-pkg",
      mode: "restricted",
      manifest: {
        name: "safe-pkg",
        title: "Safe Restricted Package",
        version: "1.0.0",
        commands: [{ name: "card", description: "Render card" }],
      },
      entrySource: `
        import { renderCard } from "./lib/render.mjs";
        export default {
          async onCommand(_cmd, ctx) {
            await ctx.kv.set("label", "aurora");
            const count = await ctx.kv.incr("hits", 2);
            const label = await ctx.kv.get("label");
            const tpl = await ctx.template("card.html");
            const html = renderCard(tpl || "", String(label), Number(count));
            await ctx.files.write("reports/latest.html", html);
            const back = await ctx.files.read("reports/latest.html");
            return ctx.reply("OK|" + process.pid + "|" + back);
          },
        };
      `,
      files: {
        "lib/render.mjs": `export function renderCard(tpl, label, hits) { return tpl.replace("{{label}}", label).replace("{{hits}}", String(hits)); }\n`,
        "templates/card.html": `<div class="card">{{label}}#{{hits}}</div>`,
      },
    });

    expect(saved.extension.mode).toBe("restricted");
    expect(saved.extension.packageKind).toBe("directory");
    expect(resolveExtensionAllowPath(saved.extension.filePath, extMgr.getExtensionsDir())).toBe(
      path.join(extMgr.getExtensionsDir(), "safe-pkg"),
    );

    const dispatch = await extMgr.dispatchPreGateEvent({
      kind: "message",
      subType: "text",
      eventId: "evt_safe_pkg_1",
      platform: "telegram",
      botId: "bot1",
      scopeKey,
      chatId: "-100777",
      chatKind: "group",
      senderId: "u1",
      senderLabel: "Alice",
      senderTrustTier: "trusted_controller",
      mentioned: false,
      text: "/card",
      timestamp: new Date().toISOString(),
    });

    expect(dispatch.handled).toBe(true);
    expect(dispatch.decision.action).toBe("reply");
    if (dispatch.decision.action === "reply") {
      expect(dispatch.decision.text).toBe(
        `OK|${extMgr.getRestrictedWorkerPid()}|<div class="card">aurora#2</div>`,
      );
    }
    expect(extMgr.readDataFile("safe-pkg", "reports/latest.html")).toBe(`<div class="card">aurora#2</div>`);
    expect(extMgr.listExtensionKv("safe-pkg", { scopeKey }).map((e) => [e.key, e.value])).toEqual(
      expect.arrayContaining([
        ["label", "aurora"],
        ["hits", 2],
      ]),
    );
  });

  it("moves an extension between standard and restricted worker PIDs on setExtensionMode", async () => {
    const h = await createPermHarness();
    const extMgr = h.controller.getExtensionManager();

    // Ensure standard host is up with a baseline extension so standardPid stays stable.
    await extMgr.saveExtensionSource({
      name: "anchor-std",
      mode: "standard",
      sourceCode: `export default { name: "anchor-std", async onEvent() { return { action: "next" }; } };`,
    });
    const standardPid = extMgr.getWorkerPid();
    expect(standardPid).not.toBeNull();

    // Create target extension in restricted mode.
    await extMgr.saveExtensionSource({
      name: "movable-ext",
      mode: "restricted",
      sourceCode: `
        export default {
          name: "movable-ext",
          async onEvent(_evt, ctx) {
            return ctx.reply("pid=" + process.pid + ";mode=" + ctx.mode);
          },
        };
      `,
    });

    const r1 = await extMgr.dryRunExtension("movable-ext", { text: "ping" });
    expect(r1.ok).toBe(true);
    const restrictedPid1 = extMgr.getRestrictedWorkerPid();
    expect(restrictedPid1).not.toBeNull();
    expect(restrictedPid1).not.toBe(standardPid);
    expect(r1.repliedText).toBe(`pid=${restrictedPid1};mode=restricted`);

    // Switch to standard -> runs inside standard worker PID!
    const switchedStd = extMgr.setExtensionMode("movable-ext", "standard");
    expect(switchedStd.mode).toBe("standard");
    const r2 = await extMgr.dryRunExtension("movable-ext", { text: "ping" });
    expect(r2.ok).toBe(true);
    expect(r2.repliedText).toBe(`pid=${standardPid};mode=standard`);

    // Switch back to restricted -> runs inside --permission worker PID (not standardPid)!
    const switchedRes = extMgr.setExtensionMode("movable-ext", "restricted");
    expect(switchedRes.mode).toBe("restricted");
    const r3 = await extMgr.dryRunExtension("movable-ext", { text: "ping" });
    expect(r3.ok).toBe(true);
    const restrictedPid2 = extMgr.getRestrictedWorkerPid();
    expect(restrictedPid2).not.toBeNull();
    expect(restrictedPid2).not.toBe(standardPid);
    expect(r3.repliedText).toBe(`pid=${restrictedPid2};mode=restricted`);
  });

  it("routes wext: button interactions on a restricted extension to the restricted worker PID", async () => {
    const h = await createPermHarness();
    const extMgr = h.controller.getExtensionManager();
    const scopeKey = "telegram/bot1/group/-100999";

    await extMgr.saveExtensionSource({
      name: "anchor-std-btn",
      mode: "standard",
      sourceCode: `export default { name: "anchor-std-btn", async onEvent() { return { action: "next" }; } };`,
    });
    const stdPid = extMgr.getWorkerPid();

    await extMgr.saveExtensionSource({
      name: "btn-restricted",
      mode: "restricted",
      sourceCode: `
        export default {
          name: "btn-restricted",
          async onEvent(evt, ctx) {
            if (evt.kind === "interaction" && evt.subType === "button") {
              return ctx.reply("btn:" + evt.rawMeta.buttonId + ":" + process.pid);
            }
            return { action: "next" };
          },
        };
      `,
    });

    const ingest = await h.controller.ingestFrame({
      platform: "telegram",
      botId: "bot1",
      scopeKey,
      frame: {
        type: "interaction.created",
        interactionId: "int_res_1",
        callbackData: "wext:btn-restricted:approve_1",
        chatId: "-100999",
        chatKind: "group",
        senderId: "u1",
      },
    });

    expect(ingest.outcome).toBe("observed");
    expect(ingest.reason).toBe("extension_button_reply");
    const restrictedPid = extMgr.getRestrictedWorkerPid();
    expect(restrictedPid).not.toBeNull();
    expect(restrictedPid).not.toBe(stdPid);
    expect(ingest.receipts?.[0]?.text).toBe(`btn:approve_1:${restrictedPid}`);
  });
});

describe("C29: Restricted Network Lockdown, Node Permission Probe & Static Scanner Hardening", () => {
  function makeScannerBundle(name: string, code: string): WorldExtensionBundle {
    const manifest = {
      name,
      title: name,
      version: "1.0.0",
      description: "C29 scanner test bundle",
      hooks: ["onCommand" as const],
      commands: [{ name: name.replace(/[^a-z0-9]/gi, ""), description: "test" }],
      entry: "index.mjs",
      packageKind: "directory" as const,
    };
    const files: Record<string, string> = {
      "manifest.json": JSON.stringify(manifest, null, 2),
      "index.mjs": code,
    };
    return {
      format: "world-ext-bundle@1",
      exportedAt: new Date().toISOString(),
      name,
      packageKind: "directory",
      manifest,
      files,
      sha256: computeBundleSha256(files),
    };
  }

  it("blocks globalThis.fetch, new WebSocket, new EventSource, and process.binding in restricted worker while keeping standard worker fetch intact", async () => {
    const h = await createPermHarness();
    const extMgr = h.controller.getExtensionManager();

    await extMgr.saveExtensionSource({
      name: "net-lockdown-restricted",
      mode: "restricted",
      sourceCode: `
        export default {
          name: "net-lockdown-restricted",
          async onEvent(event, ctx) {
            const kind = String(event.text || "").trim();
            try {
              if (kind === "global-fetch") {
                await globalThis.fetch("https://example.com");
                return ctx.reply("LEAKED_GLOBAL_FETCH");
              }
              if (kind === "websocket") {
                new WebSocket("wss://example.com");
                return ctx.reply("LEAKED_WS");
              }
              if (kind === "eventsource") {
                new EventSource("https://example.com/sse");
                return ctx.reply("LEAKED_ES");
              }
              if (kind === "native-binding") {
                process.binding("fs");
                return ctx.reply("LEAKED_BINDING");
              }
              if (kind === "ctx-fetch") {
                await ctx.fetch("https://example.com");
                return ctx.reply("LEAKED_CTX_FETCH");
              }
              if (kind === "tamper-fetch") {
                globalThis.fetch = () => "hijacked";
                return ctx.reply("TAMPERED");
              }
              return ctx.reply("unknown:" + kind);
            } catch (err) {
              const code = err && err.code ? String(err.code) : "";
              const msg = err && err.message ? String(err.message) : String(err);
              return ctx.reply("BLOCKED|" + code + "|" + msg);
            }
          },
        };
      `,
    });

    await extMgr.saveExtensionSource({
      name: "net-check-standard",
      mode: "standard",
      sourceCode: `
        export default {
          name: "net-check-standard",
          async onEvent(_event, ctx) {
            const desc = Object.getOwnPropertyDescriptor(globalThis, "fetch");
            return ctx.reply("std-fetch:" + typeof globalThis.fetch + ":writable=" + String(Boolean(desc && desc.writable)));
          },
        };
      `,
    });

    const gf = await extMgr.dryRunExtension("net-lockdown-restricted", { text: "global-fetch" });
    expect(gf.ok).toBe(true);
    expect(gf.repliedText).toContain("BLOCKED|ERR_RESTRICTED_NETWORK_DENIED|受限模式已禁用网络访问（fetch）");

    const ws = await extMgr.dryRunExtension("net-lockdown-restricted", { text: "websocket" });
    expect(ws.ok).toBe(true);
    expect(ws.repliedText).toContain("BLOCKED|ERR_RESTRICTED_NETWORK_DENIED|受限模式已禁用网络访问（WebSocket）");

    const es = await extMgr.dryRunExtension("net-lockdown-restricted", { text: "eventsource" });
    expect(es.ok).toBe(true);
    expect(es.repliedText).toContain("BLOCKED|ERR_RESTRICTED_NETWORK_DENIED|受限模式已禁用网络访问（EventSource）");

    const nb = await extMgr.dryRunExtension("net-lockdown-restricted", { text: "native-binding" });
    expect(nb.ok).toBe(true);
    expect(nb.repliedText).toContain("BLOCKED|ERR_RESTRICTED_NATIVE_DENIED|");

    const cf = await extMgr.dryRunExtension("net-lockdown-restricted", { text: "ctx-fetch" });
    expect(cf.ok).toBe(true);
    expect(cf.repliedText).toContain("EXTENSION_RESTRICTED_NETWORK");

    const tamper = await extMgr.dryRunExtension("net-lockdown-restricted", { text: "tamper-fetch" });
    expect(tamper.ok).toBe(true);
    expect(tamper.repliedText).toContain("BLOCKED|");

    // Standard worker must NEVER have globalThis.fetch locked down.
    const stdCheck = await extMgr.dryRunExtension("net-check-standard", { text: "check" });
    expect(stdCheck.ok).toBe(true);
    expect(stdCheck.repliedText).toBe("std-fetch:function:writable=true");
  });

  it("probes local Node --permission capability accurately, caches result, and wires it into capabilities report", async () => {
    const info1 = probeRestrictedIsolationInfo();
    expect(info1.supported).toBe(true);
    expect(info1.flag).toBe("--permission");
    expect(info1.nodeVersion).toBe(process.version);
    expect(info1.networkBlocked).toBe(true);
    expect(info1.fsRestricted).toBe(true);
    expect(info1.summary).toContain(process.version);
    expect(info1.summary).toContain("--permission");

    // Cached repeat call must complete instantaneously.
    const t0 = Date.now();
    const info2 = probeRestrictedIsolationInfo();
    expect(Date.now() - t0).toBeLessThan(10);
    expect(info2).toEqual(info1);

    // Null flag fallback returns empty args without throwing.
    expect(buildRestrictedNodePermissionArgs("/tmp/w.mjs", ["/tmp/a.mjs"], null)).toEqual([]);

    const h = await createPermHarness();
    const report = buildExtensionCapabilitiesReport({ extMgr: h.controller.getExtensionManager() });
    expect(report.restrictedIsolation).toEqual(info1);
  });

  it("static scanner catches globalThis.fetch, new WebSocket, and dynamic import('node:' + 'fs') without false-positiving on ctx.fetch", async () => {
    const h = await createPermHarness();
    const extMgr = h.controller.getExtensionManager();

    const dynImportInspection = inspectExtensionBundle(
      extMgr,
      makeScannerBundle(
        "dyn-node-import",
        'export default { async onCommand(_c, ctx) { const fs = await import("node:" + "fs"); return ctx.reply(String(Boolean(fs))); } };',
      ),
    );
    expect(dynImportInspection.blocked).toBe(true);
    expect(
      dynImportInspection.findings.some(
        (f) => f.severity === "block" && f.code === "forbidden_dynamic_node_import",
      ),
    ).toBe(true);

    const tplNodeImportInspection = inspectExtensionBundle(
      extMgr,
      makeScannerBundle(
        "tpl-node-import",
        "export default { async onCommand(_c, ctx) { const m = await import(`node:fs`); return ctx.reply(String(Boolean(m))); } };",
      ),
    );
    expect(tplNodeImportInspection.blocked).toBe(true);
    expect(
      tplNodeImportInspection.findings.some(
        (f) => f.severity === "block" && f.code === "forbidden_dynamic_node_import",
      ),
    ).toBe(true);

    const globalFetchInspection = inspectExtensionBundle(
      extMgr,
      makeScannerBundle(
        "global-fetch-ext",
        'export default { async onCommand(_c, ctx) { const r = await globalThis.fetch("https://example.com"); return ctx.reply(String(r.status)); } };',
      ),
    );
    expect(globalFetchInspection.blocked).toBe(false);
    expect(globalFetchInspection.capabilities.usesFetch).toBe(true);
    expect(
      globalFetchInspection.findings.some(
        (f) => f.severity === "warn" && f.code === "direct_network_api",
      ),
    ).toBe(true);

    const wsInspection = inspectExtensionBundle(
      extMgr,
      makeScannerBundle(
        "ws-ext",
        'export default { async onCommand(_c, ctx) { const ws = new WebSocket("wss://example.com"); return ctx.reply(String(Boolean(ws))); } };',
      ),
    );
    expect(wsInspection.blocked).toBe(false);
    expect(wsInspection.capabilities.usesFetch).toBe(true);
    expect(
      wsInspection.findings.some(
        (f) => f.severity === "warn" && f.code === "direct_network_api",
      ),
    ).toBe(true);

    const ctxFetchInspection = inspectExtensionBundle(
      extMgr,
      makeScannerBundle(
        "ctx-fetch-clean",
        'export default { async onCommand(_c, ctx) { const r = await ctx.fetch("https://example.com"); return ctx.reply(String(r.status)); } };',
      ),
    );
    expect(ctxFetchInspection.blocked).toBe(false);
    expect(ctxFetchInspection.capabilities.usesFetch).toBe(true);
    expect(
      ctxFetchInspection.findings.some((f) => f.code === "direct_network_api"),
    ).toBe(false);
  });
});
