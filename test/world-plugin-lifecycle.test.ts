/**
 * World Plugin Lifecycle, Legacy `web.db` Auto-Migration, Bundle Registry Bridge & Teardown Tests.
 *
 * Loads the built self-contained plugin bundle (`dist/index.js`) via native Node ESM so this test
 * simultaneously verifies:
 * 1. `dist/index.js` imports cleanly in Node 24+ and exports `{ modules: [WorldPlugin, WorldPluginModule] }`.
 * 2. `WorldPluginModule.setup({ effect })` opens `<paths.root>/world-plugin.db` and
 *    automatically migrates populated legacy `web.db` tables read-only with zero data loss.
 * 3. Bundled `registerHostToolsProvider("world", ...)` and `registerHostToolGuard("world-member-sandbox", ...)`
 *    write into the EXACT same `globalThis[Symbol.for(...)]` registry read by host `@prismshadow/penguin-core`
 *    (`resolveRegisteredHostTools` returns all 18 `world_*` tools; `evaluateRegisteredHostToolGuards` runs).
 * 4. Both `worldRoutes` (`/api/world`) and `worldWebhooksRoutes` (`/api/world/webhooks`) are bound
 *    and serve `/api/world/overview`, `/api/world/runtime/status`, and `/api/world/webhooks/github/:accountName`.
 * 5. Draining all `effect(...)` teardown callbacks deterministically stops `WorldLiveController`,
 *    closes `world-plugin.db`, and unregisters BOTH the `HostToolsProvider` (0 World tools left)
 *    and the `HostToolGuard` (guard no longer present/active).
 * 6. `ifaces.json` and `cli-ifaces.json` match the Penguin plugin manifest contract.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { Hono, type Context } from "hono";
import type {
  BuiltinTool,
  HostToolContext,
  HostToolGuard,
  HostToolsProvider,
} from "@prismshadow/penguin-core";
import type { ClassCtx } from "@prismshadow/penguin-core/plugin";
import {
  errorBody,
  isHttpError,
  type AppEnv,
} from "@prismshadow/penguin-server/plugin";
import {
  LEGACY_WEB_DB_FILENAME,
  WORLD_DB_FILENAME,
  ensureWorldSchema,
} from "../src/storage/index.js";
import type {
  WorldOverviewResponse,
  WorldRuntimeStatus,
} from "../src/shared/vocabulary.js";

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HOST_TOOLS_REGISTRY_SYMBOL = Symbol.for("@prismshadow/penguin-core/host-tools-registry/v1");

interface GlobalHostToolsRegistry {
  providers: Map<string, HostToolsProvider>;
  guards: Map<string, HostToolGuard>;
}

interface LoadedWorldPluginModuleInstance {
  worldRoutes: Hono<AppEnv>;
  worldWebhooksRoutes: Hono<AppEnv>;
  setup(ctx: ClassCtx): Promise<void>;
}

interface LoadedWorldPluginBundle {
  WorldPlugin: new () => unknown;
  default: {
    modules: ReadonlyArray<new () => unknown>;
  };
}

function getGlobalHostToolsRegistry(): GlobalHostToolsRegistry | undefined {
  return (globalThis as Record<symbol, unknown>)[HOST_TOOLS_REGISTRY_SYMBOL] as
    | GlobalHostToolsRegistry
    | undefined;
}

function resolveRegisteredHostTools(ctx: HostToolContext): Map<string, BuiltinTool> {
  const resolved = new Map<string, BuiltinTool>();
  const reg = getGlobalHostToolsRegistry();
  if (!reg) return resolved;
  for (const provider of reg.providers.values()) {
    for (const tool of provider(ctx)) {
      if (tool?.name && !resolved.has(tool.name)) {
        resolved.set(tool.name, tool);
      }
    }
  }
  return resolved;
}

async function evaluateRegisteredHostToolGuards(input: Parameters<HostToolGuard>[0]) {
  const reg = getGlobalHostToolsRegistry();
  if (!reg) return { allow: true as const };
  for (const guard of reg.guards.values()) {
    const verdict = await guard(input);
    if (verdict && verdict.allow === false) return verdict;
  }
  return { allow: true as const };
}

function sha256File(filePath: string): string {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function seedLegacyWebDb(dataRoot: string): string {
  const legacyPath = path.join(dataRoot, LEGACY_WEB_DB_FILENAME);
  const db = new DatabaseSync(legacyPath);
  try {
    ensureWorldSchema(db);
    const now = "2026-12-19T08:00:00.000Z";
    db.prepare(
      `INSERT INTO world_accounts (
        name, platform, bot_id, bot_label, agent_id, auto_session,
        default_on_mode, default_back, retain_history, enabled, config_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "legacy-tg-bot",
      "telegram",
      "88001122",
      "历史迁移 TG 机器人",
      "agent-legacy",
      1,
      "mention",
      "reply",
      1,
      1,
      JSON.stringify({ liveTransport: false, memberToolPolicy: "chat_only" }),
      now,
      now,
    );

    db.prepare(
      `INSERT INTO world_bindings (
        name, scope_key, session_id, bot_id, platform, chat_kind, chat_label, topic_label,
        on_mode, observe, back_mode, emit_mode, split_lines, render_markdown, retain_history,
        allow_proactive_tool, sync_desktop_output, enabled, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "legacy-tg-group",
      "telegram/88001122/group/-100777",
      "sess-legacy-1",
      "88001122",
      "telegram",
      "group",
      "历史核心研发群",
      null,
      "mention",
      0,
      "reply",
      "final",
      0,
      1,
      1,
      1,
      0,
      1,
      now,
      now,
    );

    db.prepare(
      `INSERT INTO messaging_history_scopes (scope_key, retain, max_messages, ttl_ms, updated_at)
       VALUES (?, 1, 200, 604800000, ?)`,
    ).run("telegram/88001122/group/-100777", now);

    db.prepare(
      `INSERT INTO messaging_history_messages (
        scope_key, event_id, platform, sender_id, sender_label, direction, body, created_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "telegram/88001122/group/-100777",
      "legacy-ev-1",
      "telegram",
      "u-founder",
      "Founder",
      "inbound",
      "历史消息零丢失验证",
      Date.now() - 10_000,
    );
  } finally {
    db.close();
  }
  return legacyPath;
}

function handleError(err: Error, c: Context): Response {
  if (isHttpError(err)) {
    return c.json(errorBody(err.code, err.message, err.details), err.status as 400);
  }
  return c.json(errorBody("internal", err.message || "Internal server error."), 500);
}

const cleanupDirs: string[] = [];
const cleanupEffects: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanupEffects.length > 0) {
    try {
      await cleanupEffects.pop()!();
    } catch {
      // ignore already-drained effects
    }
  }
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("WorldPlugin & WorldPluginModule Lifecycle (Boot, Legacy Migration, Registry & Unload)", () => {
  it("boots WorldPluginModule from dist/index.js with web.db migration, 18 host tools, guard, routes, and deterministic unload", async () => {
    const distPath = path.join(pkgRoot, "dist/index.js");
    expect(fs.existsSync(distPath)).toBe(true);

    const bundle = (await import(/* @vite-ignore */ pathToFileURL(distPath).href)) as LoadedWorldPluginBundle;
    expect(bundle.default.modules).toHaveLength(2);
    const [WorldPluginCtor, WorldPluginModuleCtor] = bundle.default.modules;
    expect(WorldPluginCtor?.name).toBe("WorldPlugin");
    expect(WorldPluginModuleCtor?.name).toBe("WorldPluginModule");

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "world-plugin-lifecycle-"));
    cleanupDirs.push(tmpRoot);

    const legacyWebDbPath = seedLegacyWebDb(tmpRoot);
    const legacyHashBefore = sha256File(legacyWebDbPath);

    // Wire WorldPluginModule with official @prismshadow/penguin-server/plugin interface doubles
    const logs: string[] = [];
    const mod = new WorldPluginModuleCtor!() as LoadedWorldPluginModuleInstance;
    Object.assign(mod as unknown as Record<string, unknown>, {
      paths: { root: tmpRoot },
      log: { line: (msg: string) => logs.push(msg) },
      channels: {
        get: () => ({
          subscribe: () => () => {},
        }),
      },
      runner: {
        statusOf: () => "idle",
        startTask: async (sessionId: string) => ({ sessionId, queued: false }),
        keepLoaded: () => {},
        preload: async () => {},
      },
      sessionsRepo: {
        findById: () => null,
        listByProject: () => [],
        updateTitle: () => {},
      },
      sessionService: {
        createSession: async (args: { projectId: string; agentId: string }) => ({
          sessionId: "sess-created-1",
          projectId: args.projectId,
          agentId: args.agentId,
          provider: "mock",
          modelId: "mock-1",
          workspace: tmpRoot,
          title: null,
        }),
      },
      projects: {
        listAll: () => [{ projectId: "proj-1" }],
      },
      agents: {
        exists: () => true,
        list: () => [{ agentId: "agent-legacy" }],
      },
      projectConfig: {
        getDefaultModelRef: async () => ({ provider: "mock", model_id: "mock-1" }),
      },
    });

    const effects: Array<() => void | Promise<void>> = [];
    const ctx = {
      contributions: {},
      resources: { register: () => () => {}, claim: () => undefined },
      effect: (dispose: () => void | Promise<void>) => {
        effects.push(dispose);
        cleanupEffects.push(dispose);
      },
    } as unknown as ClassCtx;

    await mod.setup(ctx);

    // 1. Independent world-plugin.db created & legacy web.db untouched (read-only migration!)
    const pluginDbPath = path.join(tmpRoot, WORLD_DB_FILENAME);
    expect(fs.existsSync(pluginDbPath)).toBe(true);
    expect(sha256File(legacyWebDbPath)).toBe(legacyHashBefore);
    expect(logs.some((l) => l.includes("migrated") && l.includes("legacy web.db"))).toBe(true);

    // 2. All 19 World Agent Tools registered into the shared globalThis Symbol registry
    const hostTools = resolveRegisteredHostTools({
      projectId: "proj-1",
      agentId: "agent-legacy",
      sessionId: "sess-legacy-1",
      workspaceDir: tmpRoot,
    });
    const worldToolNames = [...hostTools.keys()].filter((name) => name.startsWith("world_"));
    expect(worldToolNames).toHaveLength(19);
    expect(worldToolNames).toContain("world_list_scopes");
    expect(worldToolNames).toContain("world_send_message");
    expect(worldToolNames).toContain("world_filter");
    expect(worldToolNames).toContain("world_extension");
    expect(worldToolNames).toContain("world_ask_user");

    // 3. HostToolGuard registered into the shared globalThis Symbol registry & operational
    const regBeforeUnload = getGlobalHostToolsRegistry();
    expect(regBeforeUnload?.providers.has("world")).toBe(true);
    expect(regBeforeUnload?.guards.has("world-member-sandbox")).toBe(true);

    const desktopVerdict = await evaluateRegisteredHostToolGuards({
      toolName: "bash",
      args: { command: "echo hi" },
      context: { sessionId: "sess-legacy-1", workspaceDir: tmpRoot },
    });
    expect(desktopVerdict.allow).toBe(true);

    // 4. Both bound Hono route groups work (/api/world + /api/world/webhooks)
    expect(mod.worldRoutes).toBeDefined();
    expect(mod.worldWebhooksRoutes).toBeDefined();

    const app = new Hono<AppEnv>();
    app.onError(handleError);
    app.route("/api/world/webhooks", mod.worldWebhooksRoutes);
    app.use("/api/world/*", async (c, next) => {
      c.set("user", {
        userId: "owner-lifecycle",
        passwordHash: "",
        isAdmin: true,
        passwordIsInitial: false,
        displayName: null,
        avatar: null,
        createdAt: "2026-01-01T00:00:00Z",
      });
      await next();
    });
    app.route("/api/world", mod.worldRoutes);

    const ovRes = await app.request("/api/world/overview");
    expect(ovRes.status).toBe(200);
    const ov = (await ovRes.json()) as WorldOverviewResponse;
    expect(ov.accounts.some((a) => a.name === "legacy-tg-bot")).toBe(true);
    expect(ov.bindings.some((b) => b.name === "legacy-tg-group")).toBe(true);
    const migratedScope = ov.scopes.find((s) => s.scopeKey === "telegram/88001122/group/-100777");
    expect(migratedScope?.chatLabel).toBe("历史核心研发群");
    expect(migratedScope?.capabilities.localHistoryEnabled).toBe(true);
    expect(migratedScope?.capabilities.localHistoryCount).toBe(1);

    const statusRes = await app.request("/api/world/runtime/status");
    expect(statusRes.status).toBe(200);
    const status = (await statusRes.json()) as WorldRuntimeStatus;
    expect(status.online).toBe(true);
    expect(status.accountCount).toBe(1);
    expect(status.bindingCount).toBe(1);

    const webhookRes = await app.request("/api/world/webhooks/github/unconfigured-account", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(webhookRes.status).toBe(401);

    // 5. Invoke ALL effect teardown callbacks (plugin unload / HMR disposal)
    expect(effects.length).toBeGreaterThan(0);
    for (const dispose of [...effects].reverse()) {
      await dispose();
    }
    cleanupEffects.length = 0;

    // 6. Verify complete teardown:
    //    - 0 World tools remain in resolveRegisteredHostTools
    //    - HostToolGuard "world-member-sandbox" removed from global registry
    //    - WorldLiveController stopped & world-plugin.db closed
    const toolsAfterUnload = resolveRegisteredHostTools({
      projectId: "proj-1",
      agentId: "agent-legacy",
      sessionId: "sess-legacy-1",
      workspaceDir: tmpRoot,
    });
    const remainingWorldTools = [...toolsAfterUnload.keys()].filter((name) =>
      name.startsWith("world_"),
    );
    expect(remainingWorldTools).toHaveLength(0);

    const regAfterUnload = getGlobalHostToolsRegistry();
    expect(regAfterUnload?.providers.has("world")).toBe(false);
    expect(regAfterUnload?.guards.has("world-member-sandbox")).toBe(false);
    expect(logs.some((l) => l.includes("live controller stopped"))).toBe(true);

    // Confirm world-plugin.db was closed cleanly
    const afterCloseRes = await app.request("/api/world/overview");
    expect(afterCloseRes.status).toBe(500);

    const verifyDb = new DatabaseSync(pluginDbPath, { readOnly: true });
    try {
      const migratedFlag = verifyDb
        .prepare("SELECT value FROM world_meta WHERE key = 'migrated_from_web_db'")
        .get() as { value?: string };
      expect(migratedFlag?.value).toBe("1");
    } finally {
      verifyDb.close();
    }
  });

  it("emits valid ifaces.json (WorldPlugin + WorldPluginModule) and cli-ifaces.json (WorldCommand)", () => {
    const ifaces = JSON.parse(fs.readFileSync(path.join(pkgRoot, "ifaces.json"), "utf8")) as {
      modules: Record<
        string,
        {
          requires?: Record<string, { iface: string }>;
          contributes?: Record<string, Array<Record<string, unknown>>>;
        }
      >;
      plugin?: { modules?: string[] };
    };
    expect(ifaces.plugin?.modules).toEqual(["WorldPlugin", "WorldPluginModule"]);

    const worldPlugin = ifaces.modules["WorldPlugin"];
    expect(worldPlugin?.contributes?.["PluginLibraryModule.cards"]?.[0]).toMatchObject({
      id: "world.card",
      title: "World",
      category: "office-productivity",
      icon: "icon.svg",
      preinstall: true,
    });
    expect(worldPlugin?.contributes?.["PluginLibraryModule.skills"]?.[0]).toMatchObject({
      id: "world.skill.collaboration",
      name: "world-collaboration",
      path: "skills/world-collaboration",
    });

    const worldMod = ifaces.modules["WorldPluginModule"];
    expect(worldMod?.contributes?.["HttpModule.routes"]).toEqual([
      {
        id: "WorldPluginModule.webhooks",
        prefix: "/api/world/webhooks",
        auth: "none",
        order: 282,
      },
      {
        id: "WorldPluginModule.routes",
        prefix: "/api/world",
        auth: "user",
        order: 283,
      },
    ]);
    // Verify ZERO forbidden host requires (WorldState, MessagingHistory, MessagingBindings)
    const requiredIfaces = Object.values(worldMod?.requires ?? {}).map((r) => r.iface);
    expect(requiredIfaces.some((i) => i.includes("WorldState"))).toBe(false);
    expect(requiredIfaces.some((i) => i.includes("MessagingHistory"))).toBe(false);
    expect(requiredIfaces.some((i) => i.includes("MessagingBindings"))).toBe(false);

    const cliIfaces = JSON.parse(
      fs.readFileSync(path.join(pkgRoot, "cli-ifaces.json"), "utf8"),
    ) as {
      modules: Record<string, { contributes?: Record<string, Array<Record<string, unknown>>> }>;
      plugin?: { modules?: string[] };
    };
    expect(cliIfaces.plugin?.modules).toEqual(["WorldCommand"]);
    expect(cliIfaces.modules["WorldCommand"]?.contributes?.["ShippedCommandsModule.commands"]?.[0]).toMatchObject({
      id: "world.cli",
      key: "world",
    });
  });
});
