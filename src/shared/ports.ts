/**
 * L0 Structural Host Ports for `@penguinharness/world`.
 *
 * Pure TypeScript interfaces (zero IO, zero runtime dependencies, zero host imports)
 * describing the minimal capabilities the standalone World plugin requires from
 * the Penguin host server. Host services satisfy these structurally.
 */
import type { WorldAccountCredentialsInput } from "./vocabulary.js";

/** Host filesystem paths exposed to the plugin. */
export interface WorldHostPaths {
  /** Root directory for persistent plugin data (e.g. `world-plugin.db`, `world-credentials.json`). */
  readonly dataRoot: string;
  /** Optional media staging directory override. */
  readonly mediaStagingDir?: string;
}

/** Structured host logger (falls back to console when omitted). */
export interface WorldHostLog {
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
  debug?(message: string, ...args: unknown[]): void;
}

/** Structural event delivered on a Penguin Session pub/sub channel. */
export interface WorldHostChannelEvent {
  readonly type: string;
  readonly [key: string]: unknown;
}

/** Session pub/sub hub exposed by the host server. */
export interface WorldHostChannels {
  get(key: string): {
    subscribe(listener: (event: WorldHostChannelEvent) => void): () => void;
  };
}

/** Minimal Session record metadata returned by host session lookup / creation. */
export interface WorldHostSessionRecord {
  sessionId: string;
  projectId: string;
  agentId: string;
  provider?: string;
  modelId?: string;
  workspace?: string;
  title?: string | null;
}

/** Arguments to create a new host Session on behalf of a World scope. */
export interface WorldHostCreateSessionArgs {
  projectId: string;
  agentId: string;
  provider?: string;
  modelId?: string;
  workspace?: string;
  title?: string;
}

/** Host Session index & factory port. */
export interface WorldHostSessions {
  findById(sessionId: string): WorldHostSessionRecord | null;
  listByProject?(projectId: string): WorldHostSessionRecord[];
  updateTitle?(sessionId: string, title: string): void;
  createSession?(args: WorldHostCreateSessionArgs): Promise<WorldHostSessionRecord>;
}

/** Structural AMSP input record sent to a host Session task runner. */
export interface WorldHostInputRecord {
  readonly type: string;
  readonly [key: string]: unknown;
}

/** Host Session task execution port (matches Penguin `SessionManager` / `MessagingTaskRunnerShape`). */
export interface WorldHostRunner {
  statusOf(sessionId: string): string;
  startTask(
    sessionId: string,
    input: WorldHostInputRecord[],
    opts: { queueIfBusy: boolean; steerIfBusy?: boolean; recall?: unknown },
  ): Promise<{ sessionId: string; queued: boolean; steered?: boolean }>;
  keepLoaded(sessionId: string, on: boolean): void;
  ensureLoaded?(sessionId: string): Promise<void>;
  abortTask?(sessionId: string): Promise<boolean> | boolean;
  clearQueue?(sessionId: string): Promise<number> | number;
}

/** Minimal Project record returned by the host. */
export interface WorldHostProjectRecord {
  id: string;
  name?: string;
  workspace?: string;
  defaultAgentId?: string;
}

/** Host Projects lookup port. */
export interface WorldHostProjects {
  list(): WorldHostProjectRecord[] | Promise<WorldHostProjectRecord[]>;
  findById?(projectId: string): WorldHostProjectRecord | null | Promise<WorldHostProjectRecord | null>;
}

/** Minimal Agent record returned by the host. */
export interface WorldHostAgentRecord {
  id: string;
  name?: string;
  projectId?: string;
  provider?: string;
  modelId?: string;
}

/** Host Agents lookup port. */
export interface WorldHostAgents {
  list(projectId?: string): WorldHostAgentRecord[] | Promise<WorldHostAgentRecord[]>;
  findById?(agentId: string): WorldHostAgentRecord | null | Promise<WorldHostAgentRecord | null>;
}

/** Minimal Project configuration snapshot (default provider / model / workspace). */
export interface WorldHostProjectConfigRecord {
  projectId: string;
  defaultAgentId?: string;
  provider?: string;
  modelId?: string;
  workspace?: string;
}

/** Host Project config reader port. */
export interface WorldHostProjectConfig {
  get(projectId: string): WorldHostProjectConfigRecord | null | Promise<WorldHostProjectConfigRecord | null>;
}

/** Optional legacy credentials reader (bridges pre-plugin Penguin host credentials into the vault). */
export interface WorldHostLegacyCredentials {
  read(): Map<string, WorldAccountCredentialsInput>;
}
