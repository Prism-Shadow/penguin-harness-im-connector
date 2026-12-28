/**
 * Standalone Penguin World server module (`WorldPluginModule`).
 *
 * Mounts:
 * - `/api/world/webhooks` (`auth: "none"`, order 282) — HMAC-SHA256 verified GitHub webhooks
 * - `/api/world` (`auth: "user"`, order 283) — World overview, accounts, bindings, filters,
 *   history, cursors, approvals, auth flows, and live runtime control
 *
 * Owns its own isolated SQLite database (`<paths.root>/world-plugin.db`, with automatic
 * idempotent read-only migration from legacy `web.db`), its own `0o600` credential & webhook
 * secret vaults, its `WorldLiveController`, and registers the 18 World Agent Tools +
 * 3-tier member sandbox `HostToolGuard` into the process-wide `globalThis` Symbol registry.
 *
 * All resources (tools provider, tool guard, live controller/transports, SQLite DB) are
 * deterministically torn down via `effect(...)` on plugin unload or HMR reload.
 */
import path from "node:path";
import {
  Bind,
  Interface,
  Module,
  Use,
  registerHostToolGuard,
  registerHostToolsProvider,
  type ClassCtx,
} from "@prismshadow/penguin-core/plugin";
import type { Hono } from "hono";
import type {
  AgentIndex,
  AppEnv,
  Channels,
  Log,
  Paths,
  Projects,
  SessionIndex,
  Sessions,
  SessionServiceIface,
} from "@prismshadow/penguin-server/plugin";
import {
  MessagingHistoryRepo,
  WorldStateRepo,
  openWorldDb,
} from "../storage/index.js";
import {
  WorldLiveController,
  type WorldChannelEvent,
  type WorldSessionChannelsPort,
  type WorldTaskRunnerPort,
} from "../engine/index.js";
import {
  createWorldAgentTools,
  createWorldHostToolGuard,
  type WorldAgentToolsController,
} from "../agent/index.js";
import { worldRoutes, worldWebhookRoutes } from "./routes/index.js";

/**
 * PRFC-0036 narrow structural read view satisfied by the host's `ProjectConfigStore`.
 * Declaring only `getDefaultModelRef` avoids coupling the plugin's `ifaces.json` contract
 * to internal host-only mutator methods (such as `setConnectToolBindings`).
 */
@Interface()
export abstract class WorldProjectDefaultModel {
  abstract getDefaultModelRef(
    projectId: string,
  ): Promise<{ provider: string; model_id: string } | undefined>;
}

type RunnerWithOptionalControl = Sessions & {
  abortTask?(sessionId: string): Promise<boolean> | boolean;
  clearQueue?(sessionId: string): Promise<number> | number;
};

@Module({
  contributes: {
    "HttpModule.routes": [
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
    ],
  },
})
export class WorldPluginModule {
  @Use() private readonly paths!: Paths;
  @Use() private readonly log!: Log;
  @Use() private readonly channels!: Channels;
  @Use() private readonly runner!: Sessions;
  @Use() private readonly sessionsRepo!: SessionIndex;
  @Use() private readonly sessionService!: SessionServiceIface;
  @Use() private readonly projects!: Projects;
  @Use() private readonly agents!: AgentIndex;
  @Use() private readonly projectConfig!: WorldProjectDefaultModel;

  @Bind("WorldPluginModule.webhooks") worldWebhooksRoutes!: Hono<AppEnv>;
  @Bind("WorldPluginModule.routes") worldRoutes!: Hono<AppEnv>;

  private buildRunnerPort(): WorldTaskRunnerPort {
    const hostRunner = this.runner as RunnerWithOptionalControl;
    return {
      statusOf: (sessionId: string) => hostRunner.statusOf(sessionId),
      startTask: (
        sessionId: string,
        input: unknown[],
        opts: { queueIfBusy: boolean; steerIfBusy?: boolean; recall?: unknown },
      ) =>
        hostRunner.startTask(
          sessionId,
          input as Parameters<Sessions["startTask"]>[1],
          opts as Parameters<Sessions["startTask"]>[2],
        ),
      keepLoaded: (sessionId: string, on: boolean) => hostRunner.keepLoaded(sessionId, on),
      ensureLoaded: (sessionId: string) => hostRunner.preload(sessionId),
      ...(typeof hostRunner.abortTask === "function"
        ? { abortTask: (sessionId: string) => hostRunner.abortTask!(sessionId) }
        : {}),
      ...(typeof hostRunner.clearQueue === "function"
        ? { clearQueue: (sessionId: string) => hostRunner.clearQueue!(sessionId) }
        : {}),
    };
  }

  private buildChannelsPort(): WorldSessionChannelsPort {
    return {
      get: (key: string) => {
        const ch = this.channels.get(key);
        return {
          subscribe: (listener: (event: WorldChannelEvent) => void) =>
            ch.subscribe((event) => {
              listener(event as unknown as WorldChannelEvent);
            }),
        };
      },
    };
  }

  private async resolveModelFallback(
    projectId: string,
    agentId: string,
  ): Promise<{ provider?: string; modelId?: string }> {
    const def = await this.projectConfig.getDefaultModelRef(projectId).catch(() => undefined);
    if (def) return { provider: def.provider, modelId: def.model_id };
    const existing = this.sessionsRepo.listByProject(projectId);
    const fallback =
      existing.find((s) => s.agentId === agentId && s.provider && s.modelId) ??
      existing.find((s) => s.provider && s.modelId);
    return fallback ? { provider: fallback.provider, modelId: fallback.modelId } : {};
  }

  private async createControllerSession(args: {
    projectId: string;
    agentId: string;
    provider?: string;
    modelId?: string;
    workspace?: string;
    title?: string;
  }) {
    let { provider, modelId } = args;
    if (!provider || !modelId) {
      const resolved = await this.resolveModelFallback(args.projectId, args.agentId);
      provider = resolved.provider;
      modelId = resolved.modelId;
    }
    const created = await this.sessionService.createSession({
      projectId: args.projectId,
      agentId: args.agentId,
      ...(provider && modelId ? { provider, modelId } : {}),
      ...(args.workspace ? { workspace: args.workspace } : {}),
      approvalMode: "allow-all",
      isAdmin: true,
    });
    if (args.title) {
      this.sessionsRepo.updateTitle(created.sessionId, args.title);
    }
    return {
      sessionId: created.sessionId,
      projectId: created.projectId,
      agentId: created.agentId,
      provider: created.provider,
      modelId: created.modelId,
      workspace: created.workspace,
      title: args.title ?? created.title ?? null,
    };
  }

  private async resolveDefaultProjectAgent(preferredAgentId?: string) {
    const allProjects = this.projects.listAll();
    let chosenProjectId = allProjects[0]?.projectId;
    let chosenAgentId = preferredAgentId;

    if (preferredAgentId) {
      const match = allProjects.find((p) => this.agents.exists(p.projectId, preferredAgentId));
      if (match) {
        chosenProjectId = match.projectId;
        chosenAgentId = preferredAgentId;
      }
    }
    if (!chosenProjectId) return null;
    if (!chosenAgentId || !this.agents.exists(chosenProjectId, chosenAgentId)) {
      chosenAgentId = this.agents.list(chosenProjectId)[0]?.agentId ?? preferredAgentId ?? "default_agent";
    }
    const { provider, modelId } = await this.resolveModelFallback(chosenProjectId, chosenAgentId);
    return {
      projectId: chosenProjectId,
      agentId: chosenAgentId,
      ...(provider && modelId ? { provider, modelId } : {}),
    };
  }

  async setup({ effect }: ClassCtx): Promise<void> {
    const worldDb = openWorldDb(this.paths.root);
    const worldState = new WorldStateRepo(worldDb.db);
    const messagingHistory = new MessagingHistoryRepo(worldDb.db);

    if (worldDb.migration.migrated) {
      this.log.line(
        `[world] migrated ${worldDb.migration.totalRowsCopied} rows from legacy web.db into ${worldDb.dbPath}`,
      );
    }

    const credentialStorePath = path.join(this.paths.root, "world-credentials.json");
    const mediaStagingDir = path.join(this.paths.root, "world-media");

    const controller = new WorldLiveController({
      worldState,
      messagingHistory,
      runner: this.buildRunnerPort(),
      channels: this.buildChannelsPort(),
      dataRoot: this.paths.root,
      credentialStorePath,
      mediaStagingDir,
      sessions: {
        findById: (sessionId) => this.sessionsRepo.findById(sessionId),
        listByProject: (projectId) => this.sessionsRepo.listByProject(projectId),
        updateTitle: (sessionId, title) => this.sessionsRepo.updateTitle(sessionId, title),
      },
      createSession: (args) => this.createControllerSession(args),
      resolveDefaultProjectAgent: (preferredAgentId) =>
        this.resolveDefaultProjectAgent(preferredAgentId),
      log: (line) => this.log.line(line),
    });

    await controller.start();

    const unregisterTools = registerHostToolsProvider("world", (ctx) =>
      createWorldAgentTools(
        {
          worldState,
          messagingHistory,
          controller: controller as unknown as WorldAgentToolsController,
        },
        ctx,
      ),
    );
    const unregisterGuard = registerHostToolGuard(
      "world-member-sandbox",
      createWorldHostToolGuard(controller as unknown as WorldAgentToolsController, {
        hasGitHubAccount: () =>
          worldState.listAccounts().some((acc) => acc.platform === "github" && acc.enabled),
      }),
    );

    let dbClosed = false;
    effect(async () => {
      unregisterTools();
      unregisterGuard();
      await controller.stopAsync();
      if (!dbClosed) {
        dbClosed = true;
        worldDb.close();
      }
    });

    const routeDeps = {
      worldState,
      messagingHistory,
      controller,
      dataRoot: this.paths.root,
      credentialStorePath,
    };
    this.worldWebhooksRoutes = worldWebhookRoutes(routeDeps);
    this.worldRoutes = worldRoutes(routeDeps);
  }
}
