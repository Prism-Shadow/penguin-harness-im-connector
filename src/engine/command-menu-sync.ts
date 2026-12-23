/**
 * World Command Menu Auto-Sync Coordinator (C36).
 *
 * Collects built-in + active extension commands (including aliases) from `WorldCommandRegistry`,
 * debounces rapid updates, and pushes `commands.sync` ONLY to online accounts where L3
 * `platformSupportsCommandMenuSync(platform)` is true (Telegram & Discord), deduplicated by
 * payload digest per `(platform, botId)` with non-fatal error isolation.
 *
 * Strict L4 DAG: imports ONLY `node:crypto`, L0 vocabulary, L1 storage types, L2 transport types,
 * L3 `platformSupportsCommandMenuSync`, `./command-registry.js`, and `./runtime-bridge.js`.
 */
import { createHash } from "node:crypto";
import type { WorldState } from "../storage/index.js";
import { platformSupportsCommandMenuSync } from "../capabilities/index.js";
import type { WorldTransportSupervisor } from "../transports/index.js";
import type { WorldPlatform, WorldRegisteredCommandInfo } from "../shared/vocabulary.js";
import type { WorldCommandRegistry } from "./command-registry.js";
import type { ActivityRecordInput } from "./runtime-bridge.js";

export interface WorldSyncableCommandInput {
  name: string;
  description?: string;
  hasArgs?: boolean;
}

export interface CommandMenuSyncTarget {
  platform: WorldPlatform;
  botId: string;
}

export interface CommandMenuSyncResult {
  synced: number;
  skipped: number;
  failed: number;
}

export interface CommandMenuSyncHost {
  worldState: Pick<WorldState, "listAccounts">;
  transportSupervisor: Pick<WorldTransportSupervisor, "getStatus" | "callAction">;
  getCommandRegistry: () => Pick<WorldCommandRegistry, "listCommands">;
  isOnline?: () => boolean;
  recordActivity?: (input: ActivityRecordInput) => void;
  log?: (line: string) => void;
  debounceMs?: number;
}

export interface CommandMenuSyncCoordinator {
  scheduleSync(reason?: string): void;
  syncNow(target?: CommandMenuSyncTarget): Promise<CommandMenuSyncResult>;
  invalidateBot(platform: WorldPlatform, botId: string): void;
  dispose(): void;
}

const DEFAULT_SYNC_DEBOUNCE_MS = 1_500;

function pushCommandEntry(
  out: WorldSyncableCommandInput[],
  seen: Set<string>,
  rawName: string,
  description: string | undefined,
  hasArgs: boolean,
): void {
  const cleaned = rawName.trim().replace(/^\/+/, "");
  const key = cleaned.toLowerCase();
  if (!cleaned || seen.has(key)) return;
  seen.add(key);
  out.push({ name: cleaned, ...(description ? { description } : {}), hasArgs });
}

function appendRegistryEntries(
  out: WorldSyncableCommandInput[],
  seen: Set<string>,
  entries: readonly WorldRegisteredCommandInfo[],
): void {
  for (const entry of entries) {
    const desc = entry.description?.trim() || undefined;
    const hasArgs = entry.source !== "builtin" || entry.usage.trim().includes(" ");
    pushCommandEntry(out, seen, entry.name, desc, hasArgs);
    for (const alias of entry.aliases ?? []) {
      pushCommandEntry(out, seen, alias, desc, hasArgs);
    }
  }
}

/** Collects built-in commands first, then active extension commands and all aliases. */
export function collectSyncableMenuCommands(
  registry: Pick<WorldCommandRegistry, "listCommands">,
): WorldSyncableCommandInput[] {
  const all = registry.listCommands();
  const out: WorldSyncableCommandInput[] = [];
  const seen = new Set<string>();
  appendRegistryEntries(out, seen, all.filter((c) => c.source === "builtin"));
  appendRegistryEntries(out, seen, all.filter((c) => c.source !== "builtin"));
  return out;
}

async function syncSingleBotMenu(args: {
  host: CommandMenuSyncHost;
  platform: WorldPlatform;
  botId: string;
  commands: readonly WorldSyncableCommandInput[];
  digest: string;
  lastDigestByBot: Map<string, string>;
}): Promise<"synced" | "skipped" | "failed"> {
  const { host, platform, botId, commands, digest, lastDigestByBot } = args;
  if (!platformSupportsCommandMenuSync(platform)) return "skipped";
  if (host.transportSupervisor.getStatus(platform, botId).state !== "connected") return "skipped";

  const key = `${platform}:${botId}`;
  if (lastDigestByBot.get(key) === digest) return "skipped";

  try {
    const res = await host.transportSupervisor.callAction(platform, botId, {
      scopeKey: `${platform}/${botId}/private/0`,
      chatId: "0",
      chatKind: "private",
      action: "commands.sync",
      args: { commands, ...(platform === "discord" ? { global: true } : {}) },
    });
    if (res.ok) {
      lastDigestByBot.set(key, digest);
      return "synced";
    }
    if (res.errorCode !== "transport_not_connected") {
      const detail = res.errorMessage ?? res.errorCode ?? "unknown_error";
      host.log?.(`[world] command menu sync failed (${key}): ${detail}`);
      host.recordActivity?.({
        kind: "transport",
        status: "warning",
        platform,
        summary: `${platform}:${botId} 指令菜单自动同步失败`,
        detail,
      });
    }
    return "failed";
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    host.log?.(`[world] command menu sync error (${key}): ${detail}`);
    host.recordActivity?.({
      kind: "transport",
      status: "warning",
      platform,
      summary: `${platform}:${botId} 指令菜单自动同步异常`,
      detail,
    });
    return "failed";
  }
}

/** Creates a debounced, capability-gated, digest-deduplicated command menu sync coordinator. */
export function createCommandMenuSyncCoordinator(
  host: CommandMenuSyncHost,
): CommandMenuSyncCoordinator {
  const debounceMs = Math.max(0, Math.floor(host.debounceMs ?? DEFAULT_SYNC_DEBOUNCE_MS));
  const lastDigestByBot = new Map<string, string>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const syncNow = async (target?: CommandMenuSyncTarget): Promise<CommandMenuSyncResult> => {
    if (disposed || (host.isOnline && !host.isOnline())) {
      return { synced: 0, skipped: 0, failed: 0 };
    }
    const commands = collectSyncableMenuCommands(host.getCommandRegistry());
    const digest = createHash("sha256").update(JSON.stringify(commands)).digest("hex");
    const targets: CommandMenuSyncTarget[] = target
      ? [target]
      : host.worldState.listAccounts().filter((a) => a.enabled).map((a) => ({ platform: a.platform, botId: a.botId }));

    let synced = 0;
    let skipped = 0;
    let failed = 0;
    for (const item of targets) {
      if (disposed) break;
      const outcome = await syncSingleBotMenu({ host, ...item, commands, digest, lastDigestByBot });
      if (outcome === "synced") synced += 1;
      else if (outcome === "skipped") skipped += 1;
      else failed += 1;
    }
    return { synced, skipped, failed };
  };

  const scheduleSync = (_reason?: string): void => {
    if (disposed || (host.isOnline && !host.isOnline())) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void syncNow();
    }, debounceMs);
    timer.unref?.();
  };

  return {
    scheduleSync,
    syncNow,
    invalidateBot: (platform, botId) => {
      lastDigestByBot.delete(`${platform}:${botId}`);
    },
    dispose: () => {
      disposed = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      lastDigestByBot.clear();
    },
  };
}
