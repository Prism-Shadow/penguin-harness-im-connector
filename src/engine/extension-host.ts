/**
 * Persistent Single-Process ExtensionHost Runtime & Lifecycle (C3).
 *
 * Responsibilities:
 * - Spawns ONE persistent Node ESM child process lazily with zero-secret `sanitizeFilterChildEnv`
 * - Multiplexes NDJSON RPC (`ping`, `load`, `unload`, `invoke`, `dryRun`) with per-call timeouts
 * - Handles reverse RPC from extensions (`kv.*`, `readHistory`, `send`, `waitNextMessage`)
 * - Maintains `waitNextMessage` waiter registry (`tryConsumeWaiter`) without blocking other users
 * - Runs lightweight `intervalMs` + 5-field `cron` scheduler (`syncSchedules`, `triggerScheduleNow`)
 * - Automatically recovers from worker crashes/exits without ever crashing Layer 0
 * - Provides 3-strike `ExtensionCircuitBreaker` tracker
 *
 * Strict DAG: imports ONLY `node:*`, `../shared/vocabulary.js`, `./hook-filter-exec.js`,
 * and `./extension-worker-source.js`.
 */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type {
  WorldEvent,
  WorldExtensionDecision,
  WorldExtensionHookName,
  WorldExtensionKvEntry,
  WorldExtensionManifest,
  WorldExtensionMode,
  WorldExtensionRecord,
} from "../shared/vocabulary.js";
import { sanitizeFilterChildEnv } from "./hook-filter-exec.js";
import { EXTENSION_WORKER_SOURCE } from "./extension-worker-source.js";

export const DEFAULT_EXTENSION_INVOKE_TIMEOUT_MS = 5_000;
export const DEFAULT_EXTENSION_WAIT_TIMEOUT_MS = 60_000;
export const DEFAULT_EXTENSION_CIRCUIT_BREAKER_THRESHOLD = 3;
export const DEFAULT_SCHEDULE_INTERVAL_MS = 60_000;

export interface ExtensionInvokeResult {
  decision: WorldExtensionDecision;
  logs: string[];
  repliedText?: string;
  handoffPrompt?: string;
  durationMs: number;
}

export interface ExtensionLoadResult {
  manifest: WorldExtensionManifest;
  pid: number;
}

export interface ExtensionHostCallbacks {
  kvGet: (extName: string, scopeKey: string, key: string) => unknown;
  kvSet: (extName: string, scopeKey: string, key: string, value: unknown) => WorldExtensionKvEntry;
  kvDel: (extName: string, scopeKey: string, key: string) => boolean;
  kvList: (extName: string, scopeKey: string, prefix?: string) => WorldExtensionKvEntry[];
  readHistory: (extName: string, scopeKey: string, opts?: Record<string, unknown>) => Promise<unknown> | unknown;
  send: (extName: string, scopeKey: string, text: string, opts?: Record<string, unknown>) => Promise<unknown> | unknown;
  configGet?: (extName: string, scopeKey: string, key?: string) => unknown;
  filesRead?: (extName: string, relPath: string) => string | null;
  filesWrite?: (extName: string, relPath: string, data: string, dryRun?: boolean) => unknown;
  filesList?: (extName: string, prefix?: string) => unknown;
  action?: (extName: string, scopeKey: string, action: string, args?: Record<string, unknown>) => Promise<unknown> | unknown;
  ask?: (extName: string, scopeKey: string, question: string, options: unknown[]) => Promise<unknown> | unknown;
  sessionRun?: (extName: string, scopeKey: string, opts: Record<string, unknown>) => Promise<unknown> | unknown;
  onLog?: (extName: string | undefined, level: string, message: string) => void;
  onScheduleTick?: (extName: string, scheduleId: string, scopeKey: string) => Promise<void> | void;
}

export interface WorldExtensionHostOptions {
  extensionsDir: () => string;
  callbacks: ExtensionHostCallbacks;
  defaultTimeoutMs?: number;
  minScheduleIntervalMs?: number;
  log?: (line: string) => void;
}

interface PendingRpcCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
  timeoutMs: number;
  paused: boolean;
  method: string;
}

interface PendingWaiter {
  key: string;
  extName: string;
  callId?: string;
  resolve: (event: WorldEvent | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface CronScheduleEntry {
  extName: string;
  scheduleId: string;
  scopeKey: string;
  cron: string;
  lastMinuteKey: string;
}

/** Builds a minimal secret-free environment for the persistent extension worker process. */
export function sanitizeWorkerEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  return sanitizeFilterChildEnv(baseEnv);
}

/** Matches a single 5-field cron token (`*`, `star/n`, `a-b`, `a,b,c`, or exact integer). */
function matchesCronField(field: string, value: number, min: number, max: number): boolean {
  const trimmed = field.trim();
  if (!trimmed || trimmed === "*") return true;

  for (const part of trimmed.split(",")) {
    const token = part.trim();
    if (!token) continue;
    const [rawRange = "", stepPart] = token.split("/");
    const rangePart = rawRange.trim();
    const step = stepPart !== undefined ? Number(stepPart) : 1;
    if (!Number.isInteger(step) || step <= 0) continue;

    if (rangePart === "*" || rangePart === "") {
      if ((value - min) % step === 0) return true;
      continue;
    }
    if (rangePart.includes("-")) {
      const [startStr, endStr] = rangePart.split("-");
      const start = Number(startStr);
      const end = Number(endStr);
      if (
        Number.isInteger(start) &&
        Number.isInteger(end) &&
        start >= min &&
        end <= max &&
        value >= start &&
        value <= end &&
        (value - start) % step === 0
      ) {
        return true;
      }
      continue;
    }
    const exact = Number(rangePart);
    if (Number.isInteger(exact) && exact === value) return true;
  }
  return false;
}

/** Evaluates a standard 5-field cron expression (`min hour dom month dow`) against `date`. */
export function matchesCronExpression(expr: string, date: Date): boolean {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return false;
  const [minF, hourF, domF, monthF, dowF] = fields as [string, string, string, string, string];
  return (
    matchesCronField(minF, date.getMinutes(), 0, 59) &&
    matchesCronField(hourF, date.getHours(), 0, 23) &&
    matchesCronField(domF, date.getDate(), 1, 31) &&
    matchesCronField(monthF, date.getMonth() + 1, 1, 12) &&
    matchesCronField(dowF, date.getDay(), 0, 6)
  );
}

/** Tracks consecutive runtime failures per extension and signals 3-strike circuit breaker trips. */
export class ExtensionCircuitBreaker {
  private readonly counts = new Map<string, number>();

  constructor(private readonly threshold = DEFAULT_EXTENSION_CIRCUIT_BREAKER_THRESHOLD) {}

  getThreshold(): number {
    return this.threshold;
  }

  getCount(extName: string): number {
    return this.counts.get(extName.trim()) ?? 0;
  }

  reset(extName: string): void {
    this.counts.delete(extName.trim());
  }

  recordSuccess(extName: string): void {
    this.counts.delete(extName.trim());
  }

  recordFailure(extName: string): { count: number; tripped: boolean; threshold: number } {
    const key = extName.trim();
    const count = (this.counts.get(key) ?? 0) + 1;
    if (count >= this.threshold) {
      this.counts.delete(key);
      return { count, tripped: true, threshold: this.threshold };
    }
    this.counts.set(key, count);
    return { count, tripped: false, threshold: this.threshold };
  }
}

/**
 * Manages ONE persistent Node ESM worker child process for all active World extensions.
 */
export class WorldExtensionHost {
  private readonly defaultTimeoutMs: number;
  private readonly minScheduleIntervalMs: number;
  private readonly log: (line: string) => void;

  private child: ChildProcess | null = null;
  private startPromise: Promise<ChildProcess> | null = null;
  private stdoutBuf = "";
  private reqSeq = 0;
  private genSeq = 0;

  private readonly pendingCalls = new Map<string, PendingRpcCall>();
  private readonly registeredFiles = new Map<string, { filePath: string; gen: number }>();
  private readonly loadedInWorker = new Set<string>();
  private readonly waiters = new Map<string, PendingWaiter>();
  private readonly intervalTimers: Array<ReturnType<typeof setInterval>> = [];
  private cronEntries: CronScheduleEntry[] = [];
  private cronTicker: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly opts: WorldExtensionHostOptions) {
    this.defaultTimeoutMs = Math.max(
      200,
      Math.floor(opts.defaultTimeoutMs ?? DEFAULT_EXTENSION_INVOKE_TIMEOUT_MS),
    );
    this.minScheduleIntervalMs = Math.max(
      100,
      Math.floor(opts.minScheduleIntervalMs ?? 1_000),
    );
    this.log = opts.log ?? (() => {});
  }

  /** Returns the current live worker PID, or `null` if no worker is running. */
  getWorkerPid(): number | null {
    return this.child && this.child.exitCode === null && !this.child.killed
      ? (this.child.pid ?? null)
      : null;
  }

  /** Lazily writes the bootstrap worker script and spawns the single persistent worker process. */
  private ensureWorker(): Promise<ChildProcess> {
    if (this.child && this.child.exitCode === null && !this.child.killed) {
      return Promise.resolve(this.child);
    }
    if (this.startPromise) return this.startPromise;

    this.startPromise = this.spawnWorker().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  private ensureWorkerScriptPath(): string {
    const runtimeDir = path.join(this.opts.extensionsDir(), ".runtime");
    fs.mkdirSync(runtimeDir, { recursive: true });
    const workerScriptPath = path.join(runtimeDir, "extension-worker.mjs");
    let needsWrite = true;
    try {
      if (fs.existsSync(workerScriptPath)) {
        const existing = fs.readFileSync(workerScriptPath, "utf8");
        if (existing === EXTENSION_WORKER_SOURCE) needsWrite = false;
      }
    } catch {
      needsWrite = true;
    }
    if (needsWrite) {
      fs.writeFileSync(workerScriptPath, EXTENSION_WORKER_SOURCE, "utf8");
    }
    return workerScriptPath;
  }

  private spawnWorker(): Promise<ChildProcess> {
    const workerScriptPath = this.ensureWorkerScriptPath();
    this.stdoutBuf = "";
    this.loadedInWorker.clear();

    return new Promise<ChildProcess>((resolve, reject) => {
      let settled = false;
      let child: ChildProcess;
      try {
        child = spawn(process.execPath, [workerScriptPath], {
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
          env: sanitizeWorkerEnv(process.env),
        });
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }

      const readyTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        reject(new Error("ExtensionHost worker startup timed out"));
      }, 8_000);

      const finishReady = () => {
        if (settled) return;
        settled = true;
        clearTimeout(readyTimer);
        this.child = child;
        resolve(child);
      };

      const failStart = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(readyTimer);
        reject(err);
      };

      child.stdin?.on("error", () => {
        // Ignore broken pipe when worker exits unexpectedly.
      });

      child.stderr?.on("data", (chunk: Buffer | string) => {
        const text = (typeof chunk === "string" ? chunk : chunk.toString("utf8")).trim();
        if (text) this.log(`[world:ext-worker:stderr] ${text.slice(0, 400)}`);
      });

      child.stdout?.on("data", (chunk: Buffer | string) => {
        this.stdoutBuf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
        let idx = this.stdoutBuf.indexOf("\n");
        while (idx !== -1) {
          const line = this.stdoutBuf.slice(0, idx).trim();
          this.stdoutBuf = this.stdoutBuf.slice(idx + 1);
          if (line) {
            this.handleWorkerLine(line, finishReady);
          }
          idx = this.stdoutBuf.indexOf("\n");
        }
      });

      child.on("error", (err) => {
        failStart(err);
        this.handleWorkerExit(child, `error: ${err.message}`);
      });

      child.on("exit", (code, signal) => {
        const reason = `code=${code ?? "null"}${signal ? ` signal=${signal}` : ""}`;
        failStart(new Error(`ExtensionHost worker exited during startup (${reason})`));
        this.handleWorkerExit(child, reason);
      });
    });
  }

  private handleWorkerExit(exitedChild: ChildProcess, reason: string): void {
    if (this.child !== exitedChild) return;
    this.child = null;
    this.loadedInWorker.clear();
    this.stdoutBuf = "";

    const err = new Error(`ExtensionHost worker exited unexpectedly (${reason})`);
    for (const [id, pending] of [...this.pendingCalls.entries()]) {
      this.pendingCalls.delete(id);
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(err);
    }
    this.clearAllWaiters();
    this.log(`[world:ext-host] worker exited (${reason}); will auto-respawn on next call`);
  }

  private handleWorkerLine(line: string, onReady?: () => void): void {
    let msg: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      msg = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    if (msg.type === "event") {
      if (msg.event === "ready") {
        onReady?.();
      } else if (msg.event === "log") {
        const data = (msg.data ?? {}) as { level?: string; extName?: string; message?: string };
        this.opts.callbacks.onLog?.(data.extName, data.level ?? "info", data.message ?? "");
      }
      return;
    }

    if (msg.type === "res" && typeof msg.id === "string") {
      const pending = this.pendingCalls.get(msg.id);
      if (!pending) return;
      this.pendingCalls.delete(msg.id);
      if (pending.timer) clearTimeout(pending.timer);
      if (msg.ok) {
        pending.resolve(msg.result);
      } else {
        const errObj = (msg.error ?? {}) as { message?: string; code?: string };
        const err = new Error(errObj.message || "Extension RPC error") as Error & { code?: string };
        if (errObj.code) err.code = errObj.code;
        pending.reject(err);
      }
      return;
    }

    if (msg.type === "host_req" && typeof msg.id === "string" && typeof msg.method === "string") {
      void this.handleReverseRpc(
        msg.id,
        msg.method,
        (msg.params ?? {}) as Record<string, unknown>,
        typeof msg.callId === "string" ? msg.callId : undefined,
      );
    }
  }

  private writeToWorker(child: ChildProcess, payload: Record<string, unknown>): void {
    if (!child.stdin || child.stdin.destroyed || !child.stdin.writable) {
      throw new Error("ExtensionHost worker stdin is not writable");
    }
    child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private startCallTimer(id: string, pending: PendingRpcCall): void {
    if (pending.timer) clearTimeout(pending.timer);
    pending.paused = false;
    pending.timer = setTimeout(() => {
      if (!this.pendingCalls.has(id)) return;
      this.pendingCalls.delete(id);
      pending.reject(
        new Error(`ExtensionHost RPC "${pending.method}" timed out after ${pending.timeoutMs}ms`),
      );
    }, pending.timeoutMs);
  }

  private pauseCallTimer(callId: string | undefined): void {
    if (!callId) return;
    const pending = this.pendingCalls.get(callId);
    if (!pending) return;
    if (pending.timer) {
      clearTimeout(pending.timer);
      pending.timer = null;
    }
    pending.paused = true;
  }

  private resumeCallTimer(callId: string | undefined): void {
    if (!callId) return;
    const pending = this.pendingCalls.get(callId);
    if (!pending || !pending.paused) return;
    this.startCallTimer(callId, pending);
  }

  private async sendRpc<T>(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = this.defaultTimeoutMs,
  ): Promise<T> {
    const child = await this.ensureWorker();
    const id = `rpc_${++this.reqSeq}`;
    return new Promise<T>((resolve, reject) => {
      const pending: PendingRpcCall = {
        resolve: (v) => resolve(v as T),
        reject,
        timer: null,
        timeoutMs,
        paused: false,
        method,
      };
      this.pendingCalls.set(id, pending);
      this.startCallTimer(id, pending);
      try {
        this.writeToWorker(child, { type: "req", id, method, params });
      } catch (err) {
        this.pendingCalls.delete(id);
        if (pending.timer) clearTimeout(pending.timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private async runPausedRpc<T>(callId: string | undefined, fn: () => Promise<T> | T): Promise<T> {
    this.pauseCallTimer(callId);
    try {
      return await fn();
    } finally {
      this.resumeCallTimer(callId);
    }
  }

  private async handleReverseRpc(
    id: string,
    method: string,
    params: Record<string, unknown>,
    callId?: string,
  ): Promise<void> {
    const cb = this.opts.callbacks;
    const extName = String(params.extName ?? "");
    const scopeKey = String(params.scopeKey ?? "*");
    const reply = (ok: boolean, result?: unknown, errorMessage?: string) => {
      if (!this.child || this.child.exitCode !== null) return;
      try {
        this.writeToWorker(this.child, {
          type: "host_res",
          id,
          ok,
          ...(ok ? { result } : { error: { message: errorMessage ?? "Host RPC error" } }),
        });
      } catch {
        // ignore if worker closed while reverse RPC was in flight
      }
    };

    try {
      if (method === "kv.get") return reply(true, cb.kvGet(extName, scopeKey, String(params.key ?? "")));
      if (method === "kv.set") return reply(true, cb.kvSet(extName, scopeKey, String(params.key ?? ""), params.value));
      if (method === "kv.del") return reply(true, cb.kvDel(extName, scopeKey, String(params.key ?? "")));
      if (method === "kv.list") {
        return reply(true, cb.kvList(extName, scopeKey, typeof params.prefix === "string" ? params.prefix : undefined));
      }
      if (method === "configGet") {
        const key = typeof params.key === "string" ? params.key : undefined;
        return reply(true, cb.configGet ? cb.configGet(extName, scopeKey, key) : key ? undefined : {});
      }
      if (method === "filesRead") {
        return reply(true, cb.filesRead ? cb.filesRead(extName, String(params.relPath ?? "")) : null);
      }
      if (method === "filesWrite") {
        if (!cb.filesWrite) return reply(false, undefined, "files_unavailable");
        return reply(true, cb.filesWrite(extName, String(params.relPath ?? ""), String(params.data ?? ""), params.dryRun === true));
      }
      if (method === "filesList") {
        const prefix = typeof params.prefix === "string" ? params.prefix : undefined;
        return reply(true, cb.filesList ? cb.filesList(extName, prefix) : []);
      }
      if (method === "readHistory") {
        const histOpts = params.opts && typeof params.opts === "object" ? (params.opts as Record<string, unknown>) : undefined;
        return reply(true, await cb.readHistory(extName, scopeKey, histOpts));
      }
      if (method === "send") {
        const sendOpts = params.opts && typeof params.opts === "object" ? (params.opts as Record<string, unknown>) : undefined;
        return reply(true, await cb.send(extName, scopeKey, String(params.text ?? ""), sendOpts));
      }
      if (method === "action") {
        if (!cb.action) return reply(true, { ok: false, reason: "action_unavailable" });
        const actArgs = params.args && typeof params.args === "object" ? (params.args as Record<string, unknown>) : undefined;
        return reply(true, await cb.action(extName, scopeKey, String(params.action ?? ""), actArgs));
      }
      if (method === "ask") {
        if (!cb.ask) return reply(true, { ok: false, reason: "ask_unavailable" });
        const options = Array.isArray(params.options) ? params.options : [];
        const res = await this.runPausedRpc(callId, () => cb.ask!(extName, scopeKey, String(params.question ?? ""), options));
        return reply(true, res);
      }
      if (method === "sessionRun") {
        if (!cb.sessionRun) return reply(true, { ok: false, text: "", error: "session_runner_unavailable" });
        const res = await this.runPausedRpc(callId, () => cb.sessionRun!(extName, scopeKey, params));
        return reply(true, res);
      }
      if (method === "waitNextMessage") {
        const senderId = typeof params.senderId === "string" && params.senderId.trim() ? params.senderId.trim() : "*";
        const rawWaitMs = Number(params.timeoutMs);
        const waitMs =
          Number.isFinite(rawWaitMs) && rawWaitMs > 0
            ? Math.max(100, Math.min(300_000, Math.floor(rawWaitMs)))
            : DEFAULT_EXTENSION_WAIT_TIMEOUT_MS;
        return reply(true, await this.registerWaiter({ extName, scopeKey, senderId, timeoutMs: waitMs, callId }));
      }
      reply(false, undefined, `Unsupported host RPC method: ${method}`);
    } catch (err) {
      reply(false, undefined, err instanceof Error ? err.message : String(err));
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
      this.resumeCallTimer(existing.callId);
      existing.resolve(null);
    }

    this.pauseCallTimer(args.callId);
    return new Promise<WorldEvent | null>((resolve) => {
      const timer = setTimeout(() => {
        if (this.waiters.get(key)?.resolve !== resolve) return;
        this.waiters.delete(key);
        this.resumeCallTimer(args.callId);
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
      this.resumeCallTimer(waiter.callId);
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
    return await this.sendRpc("ping", {});
  }

  async loadExtension(name: string, filePath: string): Promise<ExtensionLoadResult> {
    const gen = ++this.genSeq;
    const resolved = path.resolve(filePath);
    const res = await this.sendRpc<ExtensionLoadResult>("load", {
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
    if (!this.child || this.child.exitCode !== null) return;
    await this.sendRpc("unload", { name }).catch(() => {});
  }

  private async ensureExtensionLoaded(name: string, fallbackFilePath?: string): Promise<void> {
    await this.ensureWorker();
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
    },
  ): Promise<ExtensionInvokeResult> {
    const startedAt = Date.now();
    await this.ensureExtensionLoaded(args.name, args.filePath);
    const raw = await this.sendRpc<{
      decision: WorldExtensionDecision;
      logs: string[];
      repliedText?: string;
      handoffPrompt?: string;
    }>(
      method,
      { name: args.name, hook: args.hook, payload: args.payload, mode: args.mode, scopeKey: args.scopeKey },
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
  }): Promise<ExtensionInvokeResult> {
    return await this.runHookRpc("dryRun", args);
  }

  /**
   * Restarts the worker child process cleanly and reloads all registered extensions,
   * flushing Node's ESM module graph so edited nested `lib/*.mjs` files reload fresh.
   */
  async restartWorker(): Promise<void> {
    const snapshot = [...this.registeredFiles.entries()];
    this.terminateWorkerProcess("ExtensionHost worker restarting");
    if (snapshot.length === 0) return;
    await this.ensureWorker();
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
    for (const timer of this.intervalTimers) clearInterval(timer);
    this.intervalTimers.length = 0;
    this.cronEntries = [];
    if (this.cronTicker) {
      clearInterval(this.cronTicker);
      this.cronTicker = null;
    }
  }

  syncSchedules(extensions: readonly WorldExtensionRecord[]): void {
    this.clearSchedules();
    const nextCrons: CronScheduleEntry[] = [];

    for (const ext of extensions) {
      if (!ext.enabled || ext.status === "tripped" || ext.status === "disabled") continue;
      const schedules = ext.manifest?.schedules;
      if (!Array.isArray(schedules) || schedules.length === 0) continue;

      for (const spec of schedules) {
        if (!spec || typeof spec.id !== "string" || !spec.id.trim()) continue;
        const scheduleId = spec.id.trim();
        if (typeof spec.intervalMs === "number" && Number.isFinite(spec.intervalMs) && spec.intervalMs > 0) {
          const intervalMs = Math.max(this.minScheduleIntervalMs, Math.floor(spec.intervalMs));
          const timer = setInterval(() => {
            void this.opts.callbacks.onScheduleTick?.(ext.name, scheduleId, ext.scopeKey);
          }, intervalMs);
          timer.unref?.();
          this.intervalTimers.push(timer);
        } else if (typeof spec.cron === "string" && spec.cron.trim() !== "") {
          nextCrons.push({
            extName: ext.name,
            scheduleId,
            scopeKey: ext.scopeKey,
            cron: spec.cron.trim(),
            lastMinuteKey: "",
          });
        } else {
          const intervalMs = Math.max(this.minScheduleIntervalMs, DEFAULT_SCHEDULE_INTERVAL_MS);
          const timer = setInterval(() => {
            void this.opts.callbacks.onScheduleTick?.(ext.name, scheduleId, ext.scopeKey);
          }, intervalMs);
          timer.unref?.();
          this.intervalTimers.push(timer);
        }
      }
    }

    this.cronEntries = nextCrons;
    if (this.cronEntries.length > 0) {
      this.cronTicker = setInterval(() => {
        const now = new Date();
        const minuteKey = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}-${now.getHours()}-${now.getMinutes()}`;
        for (const entry of this.cronEntries) {
          if (entry.lastMinuteKey === minuteKey) continue;
          if (matchesCronExpression(entry.cron, now)) {
            entry.lastMinuteKey = minuteKey;
            void this.opts.callbacks.onScheduleTick?.(entry.extName, entry.scheduleId, entry.scopeKey);
          }
        }
      }, 15_000);
      this.cronTicker.unref?.();
    }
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

  private terminateWorkerProcess(reason: string): void {
    const err = new Error(reason);
    for (const [id, pending] of [...this.pendingCalls.entries()]) {
      this.pendingCalls.delete(id);
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(err);
    }
    const child = this.child;
    this.child = null;
    this.startPromise = null;
    this.loadedInWorker.clear();
    this.stdoutBuf = "";
    if (child && child.exitCode === null) {
      try { child.stdin?.end(); } catch { /* ignore */ }
      try { child.kill("SIGTERM"); } catch {
        try { child.kill(); } catch { /* ignore */ }
      }
    }
  }

  /** Cleanly shuts down the persistent worker process, timers, schedules, and waiters. */
  stop(): void {
    this.clearSchedules();
    this.clearAllWaiters();
    this.terminateWorkerProcess("ExtensionHost stopped");
  }
}
