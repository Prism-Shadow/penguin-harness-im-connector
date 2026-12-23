/**
 * Node 24+ Native `--permission` Restricted Extension Worker Host (C24).
 *
 * Isolates `mode: "restricted"` extensions in a dedicated OS child process spawned
 * with `--permission` and minimal `--allow-fs-read` entries strictly limited to:
 * - the restricted worker bootstrap script (`extension-worker-restricted.mjs`)
 * - the active restricted extensions' own `.mjs` files or package directories.
 *
 * Grants ZERO `--allow-fs-write`, ZERO `--allow-child-process`, and ZERO `--allow-worker`.
 * Spawns lazily on first restricted load/invoke/dryRun (zero overhead when unused).
 *
 * Strict DAG: imports ONLY `node:child_process`, `node:fs`, `node:path`,
 * `../shared/vocabulary.js`, and `./extension-host.js`.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type {
  WorldEvent,
  WorldExtensionRestrictedIsolationInfo,
} from "../shared/vocabulary.js";
import {
  WorldExtensionHost,
  type ExtensionDryRunBatchResult,
  type ExtensionInvokeResult,
  type ExtensionLoadResult,
  type WorldExtensionHostOptions,
} from "./extension-host.js";

export const RESTRICTED_WORKER_FILE_NAME = "extension-worker-restricted.mjs";

type NodePermissionFlag = "--permission" | "--experimental-permission";

let cachedRestrictedIsolationInfo: WorldExtensionRestrictedIsolationInfo | null = null;

function probeNodePermissionFlag(flag: NodePermissionFlag): boolean {
  try {
    const res = spawnSync(process.execPath, [flag, "-e", "process.exit(0)"], {
      timeout: 3_000,
      stdio: "ignore",
      windowsHide: true,
    });
    return !res.error && res.status === 0;
  } catch {
    return false;
  }
}

/**
 * Probes whether the local Node runtime supports native `--permission` or
 * `--experimental-permission` isolation. Cached per process so repeated calls take 0ms.
 */
export function probeRestrictedIsolationInfo(): WorldExtensionRestrictedIsolationInfo {
  if (cachedRestrictedIsolationInfo) return { ...cachedRestrictedIsolationInfo };
  const nodeVersion = process.version;
  let flag: NodePermissionFlag | null = null;
  if (probeNodePermissionFlag("--permission")) {
    flag = "--permission";
  } else if (probeNodePermissionFlag("--experimental-permission")) {
    flag = "--experimental-permission";
  }
  const supported = flag !== null;
  const summary = supported
    ? `Node ${nodeVersion} 原生 ${flag} 硬隔离已启用（仅只读扩展目录 · 禁写盘/子进程/外网）`
    : `当前 Node ${nodeVersion} 不支持引擎级文件系统硬隔离（建议升级 Node 22.13+），已启用受限网络封口与应用层拦截`;
  cachedRestrictedIsolationInfo = {
    supported,
    flag,
    nodeVersion,
    networkBlocked: true,
    fsRestricted: supported,
    summary,
  };
  return { ...cachedRestrictedIsolationInfo };
}

type InvokeArgs = Parameters<WorldExtensionHost["invoke"]>[0];
type DryRunArgs = Parameters<WorldExtensionHost["dryRun"]>[0];
type DryRunBatchArgs = Parameters<WorldExtensionHost["dryRunBatch"]>[0];

export interface WorldExtensionHostLike {
  getWorkerPid(): number | null;
  isRunning(): boolean;
  loadExtension(name: string, filePath: string, allowPath?: string): Promise<ExtensionLoadResult>;
  unloadExtension(name: string): Promise<void>;
  invoke(args: InvokeArgs): Promise<ExtensionInvokeResult>;
  dryRun(args: DryRunArgs): Promise<ExtensionInvokeResult>;
  dryRunBatch(args: DryRunBatchArgs): Promise<ExtensionDryRunBatchResult>;
  restartWorker(): Promise<void>;
  tryConsumeWaiter(event: WorldEvent): boolean;
  stop(): void;
  stopAsync(): Promise<void>;
}

/**
 * Builds Node 24+ native `--permission` CLI flags granting read-only access strictly
 * to the worker bootstrap script and active restricted extension paths.
 * Never grants `--allow-fs-write`, `--allow-child-process`, or `--allow-worker`.
 */
export function buildRestrictedNodePermissionArgs(
  workerScriptPath: string,
  allowedReadPaths: readonly string[],
  permissionFlag: NodePermissionFlag | null = "--permission",
): string[] {
  if (!permissionFlag) return [];
  const deduped = new Set<string>();
  for (const raw of [workerScriptPath, ...allowedReadPaths]) {
    if (typeof raw !== "string" || !raw.trim()) continue;
    const resolved = path.resolve(raw);
    deduped.add(resolved);
    try {
      if (fs.existsSync(resolved)) {
        const real = fs.realpathSync(resolved);
        if (real && real !== resolved) deduped.add(real);
      }
    } catch {
      // ignore realpath errors on transient paths
    }
  }
  return [permissionFlag, ...[...deduped].map((p) => `--allow-fs-read=${p}`)];
}

/**
 * Computes the minimal read-only path to allow for a restricted extension:
 * - Single-file `<extensionsDir>/<name>.mjs` -> exact `.mjs` file only (blocks sibling extensions).
 * - Directory package `<extensionsDir>/<pkg>/...` -> `<extensionsDir>/<pkg>` directory only.
 */
export function resolveExtensionAllowPath(filePath: string, extensionsDir?: string): string {
  const resolvedFile = path.resolve(filePath);
  if (extensionsDir) {
    const resolvedExtDir = path.resolve(extensionsDir);
    if (path.dirname(resolvedFile) === resolvedExtDir) return resolvedFile;
    const rel = path.relative(resolvedExtDir, resolvedFile);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      const topSegment = rel.split(path.sep)[0];
      if (topSegment) return path.join(resolvedExtDir, topSegment);
    }
  }
  try {
    const dir = path.dirname(resolvedFile);
    if (fs.existsSync(path.join(dir, "manifest.json"))) return dir;
  } catch {
    // ignore stat errors
  }
  return resolvedFile;
}

/**
 * Lazily wraps a dedicated `WorldExtensionHost` running inside Node's `--permission`
 * sandbox for `mode: "restricted"` extensions.
 */
export class RestrictedExtensionHost implements WorldExtensionHostLike {
  private inner: WorldExtensionHost | null = null;
  private readonly allowedPaths = new Map<string, string>();
  private activeWorkerAllowSnapshot = new Set<string>();
  private opChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly opts: Omit<WorldExtensionHostOptions, "workerFileName" | "extraNodeArgs" | "extraEnv">,
  ) {}

  getWorkerPid(): number | null { return this.inner?.getWorkerPid() ?? null; }
  isRunning(): boolean { return this.getWorkerPid() !== null; }
  getAllowedPaths(): string[] { return [...this.allowedPaths.values()]; }
  tryConsumeWaiter(event: WorldEvent): boolean { return this.inner ? this.inner.tryConsumeWaiter(event) : false; }

  private getWorkerScriptPath(): string {
    return path.join(this.opts.extensionsDir(), ".runtime", RESTRICTED_WORKER_FILE_NAME);
  }

  private ensureInner(): WorldExtensionHost {
    if (!this.inner) {
      this.inner = new WorldExtensionHost({
        ...this.opts,
        workerFileName: RESTRICTED_WORKER_FILE_NAME,
        extraEnv: { WORLD_EXT_RESTRICTED_LOCKDOWN: "1" },
        extraNodeArgs: () => {
          const paths = [...this.allowedPaths.values()];
          this.activeWorkerAllowSnapshot = new Set(paths);
          const iso = probeRestrictedIsolationInfo();
          return buildRestrictedNodePermissionArgs(this.getWorkerScriptPath(), paths, iso.flag);
        },
      });
    }
    return this.inner;
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.opChain.then(fn, fn);
    this.opChain = run.then(() => undefined, () => undefined);
    return run;
  }

  private computeAllowPath(filePath: string, explicitAllowPath?: string): string {
    return explicitAllowPath?.trim()
      ? path.resolve(explicitAllowPath)
      : resolveExtensionAllowPath(filePath, this.opts.extensionsDir());
  }

  private async ensurePathAllowedLocked(name: string, filePath?: string, explicitAllowPath?: string): Promise<void> {
    if (!filePath) return;
    const allowPath = this.computeAllowPath(filePath, explicitAllowPath);
    this.allowedPaths.set(name, allowPath);
    if (this.isRunning() && !this.activeWorkerAllowSnapshot.has(allowPath)) {
      await this.ensureInner().restartWorker();
    }
  }

  async loadExtension(name: string, filePath: string, allowPath?: string): Promise<ExtensionLoadResult> {
    return await this.runSerialized(async () => {
      const prevAllow = this.allowedPaths.get(name);
      const nextAllow = this.computeAllowPath(filePath, allowPath);
      this.allowedPaths.set(name, nextAllow);
      const host = this.ensureInner();
      try {
        if (this.isRunning() && !this.activeWorkerAllowSnapshot.has(nextAllow)) {
          await host.restartWorker();
        }
        return await host.loadExtension(name, filePath);
      } catch (err) {
        if (prevAllow !== undefined) this.allowedPaths.set(name, prevAllow);
        else this.allowedPaths.delete(name);
        throw err;
      }
    });
  }

  async unloadExtension(name: string): Promise<void> {
    return await this.runSerialized(async () => {
      const prevAllow = this.allowedPaths.get(name);
      this.allowedPaths.delete(name);
      if (!this.inner) return;
      await this.inner.unloadExtension(name);
      if (!this.isRunning()) return;
      if (this.allowedPaths.size === 0) {
        this.inner.stop();
        this.activeWorkerAllowSnapshot.clear();
        return;
      }
      if (prevAllow && ![...this.allowedPaths.values()].includes(prevAllow)) {
        await this.inner.restartWorker();
      }
    });
  }

  async invoke(args: InvokeArgs): Promise<ExtensionInvokeResult> {
    await this.runSerialized(() => this.ensurePathAllowedLocked(args.name, args.filePath));
    return await this.ensureInner().invoke(args);
  }

  async dryRun(args: DryRunArgs): Promise<ExtensionInvokeResult> {
    await this.runSerialized(() => this.ensurePathAllowedLocked(args.name, args.filePath));
    return await this.ensureInner().dryRun(args);
  }

  async dryRunBatch(args: DryRunBatchArgs): Promise<ExtensionDryRunBatchResult> {
    await this.runSerialized(() => this.ensurePathAllowedLocked(args.name, args.filePath));
    return await this.ensureInner().dryRunBatch(args);
  }

  async restartWorker(): Promise<void> {
    return await this.runSerialized(async () => {
      if (this.inner) await this.inner.restartWorker();
    });
  }

  stop(): void {
    this.activeWorkerAllowSnapshot.clear();
    this.inner?.stop();
  }

  async stopAsync(): Promise<void> {
    this.activeWorkerAllowSnapshot.clear();
    if (this.inner) await this.inner.stopAsync();
  }
}
