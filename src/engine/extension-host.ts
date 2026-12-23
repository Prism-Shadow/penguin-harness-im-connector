/**
 * Persistent Single-Process ExtensionHost Runtime & Lifecycle (C3/C28).
 *
 * Responsibilities:
 * - Coordinates extension loading/unloading/invocation/dryRun over `ExtensionWorkerRpcClient`
 * - Dispatches reverse RPC from extensions (`kv.*`, `readHistory`, `send`, `ask`, `sessionRun`, `waitNextMessage`)
 * - Maintains `waitNextMessage` waiter registry (`tryConsumeWaiter`) without blocking other users
 * - Delegates `intervalMs` + 5-field `cron` schedule polling to `ExtensionScheduleTimer`
 * - Recovers cleanly from worker crashes/restarts without ever crashing Layer 0
 *
 * Strict DAG: imports ONLY `node:fs`, `node:path`, `../shared/vocabulary.js`,
 * `./extension-runtime-utils.js`, `./extension-scheduler.js`, and `./extension-worker-rpc.js`.
 */
import fs from "node:fs";
import path from "node:path";
import type {
  WorldEvent,
  WorldExtensionDecision,
  WorldExtensionDryRunStepResult,
  WorldExtensionHookName,
  WorldExtensionManifest,
  WorldExtensionMode,
  WorldExtensionRecord,
} from "../shared/vocabulary.js";
import {
  DEFAULT_EXTENSION_CIRCUIT_BREAKER_THRESHOLD,
  encodeWorldExtensionCallbackData,
  ExtensionCircuitBreaker,
  matchesCronExpression,
} from "./extension-runtime-utils.js";
import {
  DEFAULT_SCHEDULE_INTERVAL_MS,
  ExtensionScheduleTimer,
} from "./extension-scheduler.js";
import {
  DEFAULT_EXTENSION_INVOKE_TIMEOUT_MS,
  dispatchDataRpc,
  ExtensionWorkerRpcClient,
  sanitizeWorkerEnv,
  type ExtensionHostCallbacks,
} from "./extension-worker-rpc.js";

export {
  DEFAULT_EXTENSION_CIRCUIT_BREAKER_THRESHOLD,
  DEFAULT_EXTENSION_INVOKE_TIMEOUT_MS,
  DEFAULT_SCHEDULE_INTERVAL_MS,
  encodeWorldExtensionCallbackData,
  ExtensionCircuitBreaker,
  matchesCronExpression,
  sanitizeWorkerEnv,
  type ExtensionHostCallbacks,
};

export const DEFAULT_EXTENSION_WAIT_TIMEOUT_MS = 60_000;

export interface ExtensionInvokeResult {
  decision: WorldExtensionDecision;
  logs: string[];
  repliedText?: string;
  handoffPrompt?: string;
  durationMs: number;
  sessionRuns?: number;
}

export interface ExtensionLoadResult {
  manifest: WorldExtensionManifest;
  pid: number;
}

export interface ExtensionDryRunBatchStep {
  hook: WorldExtensionHookName;
  payload: unknown;
  scopeKey: string;
  mockSessionText?: string;
}

export interface ExtensionDryRunBatchResult {
  steps: WorldExtensionDryRunStepResult[];
  durationMs: number;
}

export interface WorldExtensionHostOptions {
  extensionsDir: () => string;
  callbacks: ExtensionHostCallbacks;
  defaultTimeoutMs?: number;
  minScheduleIntervalMs?: number;
  log?: (line: string) => void;
  workerFileName?: string;
  extraNodeArgs?: () => string[];
  extraEnv?: Record<string, string>;
}

interface PendingWaiter {
  key: string;
  extName: string;
  callId?: string;
  resolve: (event: WorldEvent | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Manages ONE persistent Node ESM worker child process for all active World extensions.
 */
export class WorldExtensionHost {
  private readonly defaultTimeoutMs: number;
  private readonly log: (line: string) => void;
  private readonly rpc: ExtensionWorkerRpcClient;
  private readonly scheduleTimer: ExtensionScheduleTimer;

  private genSeq = 0;
  private readonly registeredFiles = new Map<string, { filePath: string; gen: number }>();
  private readonly loadedInWorker = new Set<string>();
  private readonly waiters = new Map<string, PendingWaiter>();

  constructor(private readonly opts: WorldExtensionHostOptions) {
    this.defaultTimeoutMs = Math.max(
      200,
      Math.floor(opts.defaultTimeoutMs ?? DEFAULT_EXTENSION_INVOKE_TIMEOUT_MS),
    );
    const minScheduleIntervalMs = Math.max(
      100,
      Math.floor(opts.minScheduleIntervalMs ?? 1_000),
    );
    this.log = opts.log ?? (() => {});
    this.rpc = new ExtensionWorkerRpcClient({
      extensionsDir: opts.extensionsDir,
      defaultTimeoutMs: this.defaultTimeoutMs,
      log: this.log,
      ...(opts.workerFileName ? { workerFileName: opts.workerFileName } : {}),
      ...(opts.extraNodeArgs ? { extraNodeArgs: opts.extraNodeArgs } : {}),
      ...(opts.extraEnv ? { extraEnv: opts.extraEnv } : {}),
      ...(opts.callbacks.onLog ? { onLog: opts.callbacks.onLog } : {}),
      onWorkerSpawned: () => {
        this.loadedInWorker.clear();
      },
      onWorkerExit: () => {
        this.loadedInWorker.clear();
        this.clearAllWaiters();
      },
      onReverseRpc: (id, method, params, callId) =>
        this.handleReverseRpc(id, method, params, callId),
    });
    this.scheduleTimer = new ExtensionScheduleTimer({
      minScheduleIntervalMs,
      ...(opts.callbacks.onScheduleTick ? { onScheduleTick: opts.callbacks.onScheduleTick } : {}),
    });
  }

  /** Returns the current live worker PID, or `null` if no worker is running. */
  getWorkerPid(): number | null {
    return this.rpc.getWorkerPid();
  }

  isRunning(): boolean {
    return this.rpc.isRunning();
  }

  private async dispatchAsyncRpc(
    method: string,
    params: Record<string, unknown>,
    extName: string,
    scopeKey: string,
    callId?: string,
  ): Promise<{ matched: true; ok: boolean; value?: unknown; error?: string } | { matched: false }> {
    const cb = this.opts.callbacks;
    if (method === "filesWrite") {
      if (!cb.filesWrite) return { matched: true, ok: false, error: "files_unavailable" };
      const res = cb.filesWrite(extName, String(params.relPath ?? ""), String(params.data ?? ""), params.dryRun === true);
      return { matched: true, ok: true, value: res };
    }
    if (method === "readHistory") {
      const histOpts = params.opts && typeof params.opts === "object" ? (params.opts as Record<string, unknown>) : undefined;
      return { matched: true, ok: true, value: await cb.readHistory(extName, scopeKey, histOpts) };
    }
    if (method === "send") {
      const sendOpts = params.opts && typeof params.opts === "object" ? (params.opts as Record<string, unknown>) : undefined;
      return { matched: true, ok: true, value: await cb.send(extName, scopeKey, String(params.text ?? ""), sendOpts) };
    }
    if (method === "action") {
      if (!cb.action) return { matched: true, ok: true, value: { ok: false, reason: "action_unavailable" } };
      const actArgs = params.args && typeof params.args === "object" ? (params.args as Record<string, unknown>) : undefined;
      return { matched: true, ok: true, value: await cb.action(extName, scopeKey, String(params.action ?? ""), actArgs) };
    }
    if (method === "ask") {
      if (!cb.ask) return { matched: true, ok: true, value: { ok: false, reason: "ask_unavailable" } };
      const options = Array.isArray(params.options) ? params.options : [];
      const val = await this.rpc.runPausedRpc(callId, () => cb.ask!(extName, scopeKey, String(params.question ?? ""), options));
      return { matched: true, ok: true, value: val };
    }
    if (method === "sessionRun") {
      if (!cb.sessionRun) return { matched: true, ok: true, value: { ok: false, text: "", error: "session_runner_unavailable" } };
      if (params.dryRun !== true) this.rpc.incrementSessionRuns(callId);
      return { matched: true, ok: true, value: await this.rpc.runPausedRpc(callId, () => cb.sessionRun!(extName, scopeKey, params)) };
    }
    if (method === "downloadAttachment") {
      if (!cb.downloadAttachment) return { matched: true, ok: true, value: { ok: false, error: "attachment_download_unavailable" } };
      const att = params.attachment && typeof params.attachment === "object" ? (params.attachment as Record<string, unknown>) : {};
      return { matched: true, ok: true, value: await this.rpc.runPausedRpc(callId, () => cb.downloadAttachment!(extName, scopeKey, att)) };
    }
    if (method === "waitNextMessage") {
      const senderId = typeof params.senderId === "string" && params.senderId.trim() ? params.senderId.trim() : "*";
      const rawWaitMs = Number(params.timeoutMs);
      const waitMs =
        Number.isFinite(rawWaitMs) && rawWaitMs > 0
          ? Math.max(100, Math.min(300_000, Math.floor(rawWaitMs)))
          : DEFAULT_EXTENSION_WAIT_TIMEOUT_MS;
      return { matched: true, ok: true, value: await this.registerWaiter({ extName, scopeKey, senderId, timeoutMs: waitMs, callId }) };
    }
    return { matched: false };
  }

  private async handleReverseRpc(
    id: string,
    method: string,
    params: Record<string, unknown>,
    callId?: string,
  ): Promise<void> {
    const extName = String(params.extName ?? "");
    const scopeKey = String(params.scopeKey ?? "*");
    try {
      const dataHit = dispatchDataRpc(this.opts.callbacks, method, params, extName, scopeKey);
      if (dataHit.matched) {
        this.rpc.replyToWorker(id, true, dataHit.value);
        return;
      }
      const asyncHit = await this.dispatchAsyncRpc(method, params, extName, scopeKey, callId);
      if (asyncHit.matched) {
        this.rpc.replyToWorker(id, asyncHit.ok, asyncHit.value, asyncHit.error);
        return;
      }
      this.rpc.replyToWorker(id, false, undefined, `Unsupported host RPC method: ${method}`);
    } catch (err) {
      this.rpc.replyToWorker(id, false, undefined, err instanceof Error ? err.message : String(err));
    }
  }

  private registerWaiter(args: {
    extName: string;
    scopeKey: string;
    senderId: string;
    timeoutMs: number;
    callId?: string;
  }): Promise<WorldEvent | null> {
    const key = `${args.scopeKey}::${args.senderId}`;
    const existing = this.waiters.get(key);
    if (existing) {
      clearTimeout(existing.timer);
      this.waiters.delete(key);
      this.rpc.resumeCallTimer(existing.callId);
      existing.resolve(null);
    }

    this.rpc.pauseCallTimer(args.callId);
    return new Promise<WorldEvent | null>((resolve) => {
      const timer = setTimeout(() => {
        if (this.waiters.get(key)?.resolve !== resolve) return;
        this.waiters.delete(key);
        this.rpc.resumeCallTimer(args.callId);
        resolve(null);
      }, args.timeoutMs);
      timer.unref?.();

      this.waiters.set(key, {
        key,
        extName: args.extName,
        ...(args.callId ? { callId: args.callId } : {}),
        resolve,
        timer,
      });
    });
  }

  /**
   * Attempts to deliver an incoming event to an active `ctx.waitNextMessage` waiter.
   * Returns `true` when consumed so Layer 0 skips normal routing for this follow-up turn.
   */
  tryConsumeWaiter(event: WorldEvent): boolean {
    if (this.waiters.size === 0) return false;
    const sender = event.senderId?.trim();
    const candidates = sender
      ? [`${event.scopeKey}::${sender}`, `${event.scopeKey}::*`]
      : [`${event.scopeKey}::*`];

    for (const key of candidates) {
      const waiter = this.waiters.get(key);
      if (!waiter) continue;
      this.waiters.delete(key);
      clearTimeout(waiter.timer);
      this.rpc.resumeCallTimer(waiter.callId);
      waiter.resolve(event);
      return true;
    }
    return false;
  }

  private clearAllWaiters(): void {
    for (const [key, waiter] of [...this.waiters.entries()]) {
      this.waiters.delete(key);
      clearTimeout(waiter.timer);
      waiter.resolve(null);
    }
  }

  // ---- Public RPC Surface ----

  async ping(): Promise<{ pong: boolean; pid: number; loaded: string[] }> {
    return await this.rpc.sendRpc("ping", {});
  }

  async loadExtension(name: string, filePath: string): Promise<ExtensionLoadResult> {
    const gen = ++this.genSeq;
    const resolved = path.resolve(filePath);
    const res = await this.rpc.sendRpc<ExtensionLoadResult>("load", {
      name,
      filePath: resolved,
      gen,
    });
    this.registeredFiles.set(name, { filePath: resolved, gen });
    this.loadedInWorker.add(name);
    return res;
  }

  async unloadExtension(name: string): Promise<void> {
    this.registeredFiles.delete(name);
    this.loadedInWorker.delete(name);
    if (!this.rpc.isRunning()) return;
    await this.rpc.sendRpc("unload", { name }).catch(() => {});
  }

  private async ensureExtensionLoaded(name: string, fallbackFilePath?: string): Promise<void> {
    await this.rpc.ensureWorker();
    if (this.loadedInWorker.has(name)) return;
    const entry = this.registeredFiles.get(name);
    const targetPath = entry?.filePath ?? fallbackFilePath;
    if (!targetPath) {
      throw new Error(`Extension "${name}" is not registered with ExtensionHost`);
    }
    await this.loadExtension(name, targetPath);
  }

  private async runHookRpc(
    method: "invoke" | "dryRun",
    args: {
      name: string;
      hook: WorldExtensionHookName;
      payload: unknown;
      mode: WorldExtensionMode;
      scopeKey: string;
      filePath?: string;
      timeoutMs?: number;
      mockSessionText?: string;
    },
  ): Promise<ExtensionInvokeResult> {
    const startedAt = Date.now();
    await this.ensureExtensionLoaded(args.name, args.filePath);
    const raw = await this.rpc.sendRpc<{
      decision: WorldExtensionDecision;
      logs: string[];
      repliedText?: string;
      handoffPrompt?: string;
      sessionRuns?: number;
    }>(
      method,
      {
        name: args.name,
        hook: args.hook,
        payload: args.payload,
        mode: args.mode,
        scopeKey: args.scopeKey,
        ...(args.mockSessionText !== undefined ? { mockSessionText: args.mockSessionText } : {}),
      },
      args.timeoutMs ?? this.defaultTimeoutMs,
    );
    return { ...raw, durationMs: Math.max(0, Date.now() - startedAt) };
  }

  async invoke(args: {
    name: string;
    hook: WorldExtensionHookName;
    payload: unknown;
    mode: WorldExtensionMode;
    scopeKey: string;
    filePath?: string;
    timeoutMs?: number;
  }): Promise<ExtensionInvokeResult> {
    return await this.runHookRpc("invoke", args);
  }

  async dryRun(args: {
    name: string;
    hook: WorldExtensionHookName;
    payload: unknown;
    mode: WorldExtensionMode;
    scopeKey: string;
    filePath?: string;
    timeoutMs?: number;
    mockSessionText?: string;
  }): Promise<ExtensionInvokeResult> {
    return await this.runHookRpc("dryRun", args);
  }

  async dryRunBatch(args: {
    name: string;
    mode: WorldExtensionMode;
    steps: ExtensionDryRunBatchStep[];
    filePath?: string;
    timeoutMs?: number;
  }): Promise<ExtensionDryRunBatchResult> {
    const startedAt = Date.now();
    await this.ensureExtensionLoaded(args.name, args.filePath);
    const timeout = args.timeoutMs ?? Math.max(this.defaultTimeoutMs, args.steps.length * this.defaultTimeoutMs);
    const raw = await this.rpc.sendRpc<{ steps: WorldExtensionDryRunStepResult[] }>(
      "dryRunBatch",
      { name: args.name, mode: args.mode, steps: args.steps },
      timeout,
    );
    return { steps: Array.isArray(raw.steps) ? raw.steps : [], durationMs: Math.max(0, Date.now() - startedAt) };
  }

  /**
   * Restarts the worker child process cleanly and reloads all registered extensions,
   * flushing Node's ESM module graph so edited nested `lib/*.mjs` files reload fresh.
   */
  async restartWorker(): Promise<void> {
    const snapshot = [...this.registeredFiles.entries()];
    this.loadedInWorker.clear();
    this.rpc.terminateWorkerProcess("ExtensionHost worker restarting");
    if (snapshot.length === 0) return;
    await this.rpc.ensureWorker();
    for (const [name, entry] of snapshot) {
      if (fs.existsSync(entry.filePath)) {
        await this.loadExtension(name, entry.filePath).catch((err) => {
          this.log(`[world:ext-host] reload after restart failed for ${name}: ${err instanceof Error ? err.message : String(err)}`);
        });
      }
    }
  }

  // ---- Lightweight Schedule Runner ----

  clearSchedules(): void {
    this.scheduleTimer.clearSchedules();
  }

  syncSchedules(extensions: readonly WorldExtensionRecord[]): void {
    this.scheduleTimer.syncSchedules(extensions);
  }

  /** Deterministically triggers an extension's `onSchedule` hook immediately. */
  async triggerScheduleNow(
    extName: string,
    scheduleId: string,
    scopeKey: string,
    opts?: { mode?: WorldExtensionMode; filePath?: string; timeoutMs?: number },
  ): Promise<ExtensionInvokeResult> {
    const triggeredAt = new Date().toISOString();
    return await this.invoke({
      name: extName,
      hook: "onSchedule",
      mode: opts?.mode ?? "standard",
      scopeKey,
      ...(opts?.filePath ? { filePath: opts.filePath } : {}),
      ...(opts?.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
      payload: {
        id: scheduleId,
        scheduleId,
        scopeKey,
        triggeredAt,
      },
    });
  }

  /** Cleanly shuts down the persistent worker process, timers, schedules, and waiters. */
  stop(): void {
    this.clearSchedules();
    this.clearAllWaiters();
    this.loadedInWorker.clear();
    this.rpc.terminateWorkerProcess("ExtensionHost stopped");
  }

  async stopAsync(): Promise<void> {
    this.stop();
  }
}
