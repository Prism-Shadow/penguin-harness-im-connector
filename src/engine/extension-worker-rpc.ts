/**
 * Extension Worker Child-Process Lifecycle & Bidirectional NDJSON RPC Transport (C28).
 *
 * Extracted from `extension-host.ts` to keep worker process spawning, stdout NDJSON framing,
 * pending RPC correlation/timeout management, and synchronous data-RPC dispatch in a
 * focused, zero-cycle L4 module.
 *
 * Strict DAG: imports ONLY `node:child_process`, `node:fs`, `node:path`,
 * `../shared/vocabulary.js`, `./hook-filter-exec.js`, and `./extension-worker-source.js`.
 */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type {
  WorldExtensionKvEntry,
  WorldExtensionScopeInfo,
} from "../shared/vocabulary.js";
import { sanitizeFilterChildEnv } from "./hook-filter-exec.js";
import { EXTENSION_WORKER_SOURCE } from "./extension-worker-source.js";

export const DEFAULT_EXTENSION_INVOKE_TIMEOUT_MS = 5_000;
const WORKER_STARTUP_TIMEOUT_MS = 8_000;

export interface ExtensionHostCallbacks {
  kvGet: (extName: string, scopeKey: string, key: string) => unknown;
  kvSet: (extName: string, scopeKey: string, key: string, value: unknown) => WorldExtensionKvEntry;
  kvIncr?: (extName: string, scopeKey: string, key: string, delta?: number) => WorldExtensionKvEntry | number;
  kvDel: (extName: string, scopeKey: string, key: string) => boolean;
  kvList: (extName: string, scopeKey: string, prefix?: string) => WorldExtensionKvEntry[];
  listScopes?: (extName: string, filter?: { platform?: string; enabledOnly?: boolean }) => WorldExtensionScopeInfo[];
  readHistory: (extName: string, scopeKey: string, opts?: Record<string, unknown>) => Promise<unknown> | unknown;
  send: (extName: string, scopeKey: string, text: string, opts?: Record<string, unknown>) => Promise<unknown> | unknown;
  configGet?: (extName: string, scopeKey: string, key?: string) => unknown;
  filesRead?: (extName: string, relPath: string) => string | null;
  filesWrite?: (extName: string, relPath: string, data: string, dryRun?: boolean) => unknown;
  filesList?: (extName: string, prefix?: string) => unknown;
  templateRead?: (extName: string, relPath: string) => string | null;
  action?: (extName: string, scopeKey: string, action: string, args?: Record<string, unknown>) => Promise<unknown> | unknown;
  ask?: (extName: string, scopeKey: string, question: string, options: unknown[]) => Promise<unknown> | unknown;
  sessionRun?: (extName: string, scopeKey: string, opts: Record<string, unknown>) => Promise<unknown> | unknown;
  downloadAttachment?: (extName: string, scopeKey: string, attachment: Record<string, unknown>) => Promise<unknown> | unknown;
  onLog?: (extName: string | undefined, level: string, message: string) => void;
  onScheduleTick?: (
    extName: string,
    scheduleId: string,
    scopeKey: string,
    meta?: { windowKey?: string; timezone?: string; catchUp?: boolean },
  ) => Promise<void> | void;
}

export interface ExtensionWorkerRpcOptions {
  extensionsDir: () => string;
  defaultTimeoutMs: number;
  log: (line: string) => void;
  workerFileName?: string;
  extraNodeArgs?: () => string[];
  extraEnv?: Record<string, string>;
  onLog?: (extName: string | undefined, level: string, message: string) => void;
  onReverseRpc: (
    id: string,
    method: string,
    params: Record<string, unknown>,
    callId?: string,
  ) => Promise<void> | void;
  onWorkerExit?: (reason: string) => void;
  onWorkerSpawned?: () => void;
}

interface PendingRpcCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
  timeoutMs: number;
  paused: boolean;
  method: string;
  sessionRuns: number;
}

/** Builds a minimal secret-free environment for the persistent extension worker process. */
export function sanitizeWorkerEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  return sanitizeFilterChildEnv(baseEnv);
}

function dispatchKvRpc(
  cb: ExtensionHostCallbacks,
  method: string,
  params: Record<string, unknown>,
  extName: string,
  scopeKey: string,
): { matched: true; value: unknown } | { matched: false } {
  if (method === "kv.get") return { matched: true, value: cb.kvGet(extName, scopeKey, String(params.key ?? "")) };
  if (method === "kv.set") return { matched: true, value: cb.kvSet(extName, scopeKey, String(params.key ?? ""), params.value) };
  if (method === "kv.incr") {
    const k = String(params.key ?? "");
    const delta = typeof params.delta === "number" && Number.isFinite(params.delta) ? params.delta : 1;
    if (cb.kvIncr) {
      const res = cb.kvIncr(extName, scopeKey, k, delta);
      return { matched: true, value: typeof res === "number" ? res : Number(res?.value ?? 0) };
    }
    const cur = cb.kvGet(extName, scopeKey, k);
    const base = typeof cur === "number" && Number.isFinite(cur) ? cur : 0;
    const entry = cb.kvSet(extName, scopeKey, k, base + delta);
    return { matched: true, value: typeof entry?.value === "number" ? entry.value : base + delta };
  }
  if (method === "kv.del") return { matched: true, value: cb.kvDel(extName, scopeKey, String(params.key ?? "")) };
  if (method === "kv.list") {
    return { matched: true, value: cb.kvList(extName, scopeKey, typeof params.prefix === "string" ? params.prefix : undefined) };
  }
  return { matched: false };
}

/** Dispatches synchronous host-side data reverse-RPC calls (`kv.*`, `scopes.list`, `configGet`, `files*`). */
export function dispatchDataRpc(
  cb: ExtensionHostCallbacks,
  method: string,
  params: Record<string, unknown>,
  extName: string,
  scopeKey: string,
): { matched: true; value: unknown } | { matched: false } {
  const kvHit = dispatchKvRpc(cb, method, params, extName, scopeKey);
  if (kvHit.matched) return kvHit;
  if (method === "scopes.list") {
    const filter = params.filter && typeof params.filter === "object"
      ? (params.filter as { platform?: string; enabledOnly?: boolean })
      : undefined;
    return { matched: true, value: cb.listScopes ? cb.listScopes(extName, filter) : [] };
  }
  if (method === "configGet") {
    const key = typeof params.key === "string" ? params.key : undefined;
    return { matched: true, value: cb.configGet ? cb.configGet(extName, scopeKey, key) : key ? undefined : {} };
  }
  if (method === "filesRead") return { matched: true, value: cb.filesRead ? cb.filesRead(extName, String(params.relPath ?? "")) : null };
  if (method === "templateRead") return { matched: true, value: cb.templateRead ? cb.templateRead(extName, String(params.relPath ?? "")) : null };
  if (method === "filesList") {
    const prefix = typeof params.prefix === "string" ? params.prefix : undefined;
    return { matched: true, value: cb.filesList ? cb.filesList(extName, prefix) : [] };
  }
  return { matched: false };
}

/**
 * Manages the persistent Node ESM worker child process, NDJSON framing, pending RPC map,
 * pausable per-call timeouts, and reverse-RPC framing.
 */
export class ExtensionWorkerRpcClient {
  private child: ChildProcess | null = null;
  private startPromise: Promise<ChildProcess> | null = null;
  private stdoutBuf = "";
  private reqSeq = 0;
  private readonly pendingCalls = new Map<string, PendingRpcCall>();

  constructor(private readonly opts: ExtensionWorkerRpcOptions) {}

  /** Returns the current live worker PID, or `null` if no worker is running. */
  getWorkerPid(): number | null {
    return this.child && this.child.exitCode === null && !this.child.killed
      ? (this.child.pid ?? null)
      : null;
  }

  isRunning(): boolean {
    return this.getWorkerPid() !== null;
  }

  /** Lazily writes the bootstrap worker script and spawns the single persistent worker process. */
  ensureWorker(): Promise<ChildProcess> {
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
    const workerScriptPath = path.join(runtimeDir, this.opts.workerFileName || "extension-worker.mjs");
    let needsWrite = true;
    try {
      if (fs.existsSync(workerScriptPath) && fs.readFileSync(workerScriptPath, "utf8") === EXTENSION_WORKER_SOURCE) {
        needsWrite = false;
      }
    } catch {
      needsWrite = true;
    }
    if (needsWrite) fs.writeFileSync(workerScriptPath, EXTENSION_WORKER_SOURCE, "utf8");
    return workerScriptPath;
  }

  private spawnWorker(): Promise<ChildProcess> {
    const workerScriptPath = this.ensureWorkerScriptPath();
    this.stdoutBuf = "";
    this.opts.onWorkerSpawned?.();

    return new Promise<ChildProcess>((resolve, reject) => {
      let settled = false;
      let child: ChildProcess;
      try {
        const nodeArgs = [
          "--disable-warning=ExperimentalWarning",
          ...(this.opts.extraNodeArgs?.() ?? []),
          workerScriptPath,
        ];
        child = spawn(process.execPath, nodeArgs, {
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
          env: {
            ...sanitizeWorkerEnv(process.env),
            ...(this.opts.extraEnv ?? {}),
          },
        });
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }

      const readyTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { child.kill("SIGKILL"); } catch { /* ignore */ }
        reject(new Error("ExtensionHost worker startup timed out"));
      }, WORKER_STARTUP_TIMEOUT_MS);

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

      child.stdin?.on("error", () => { /* Ignore broken pipe when worker exits unexpectedly. */ });
      child.stderr?.on("data", (chunk: Buffer | string) => {
        const text = (typeof chunk === "string" ? chunk : chunk.toString("utf8")).trim();
        if (text) this.opts.log(`[world:ext-worker:stderr] ${text.slice(0, 400)}`);
      });
      child.stdout?.on("data", (chunk: Buffer | string) => this.consumeStdoutChunk(chunk, finishReady));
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

  private consumeStdoutChunk(chunk: Buffer | string, onReady: () => void): void {
    this.stdoutBuf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    let idx = this.stdoutBuf.indexOf("\n");
    while (idx !== -1) {
      const line = this.stdoutBuf.slice(0, idx).trim();
      this.stdoutBuf = this.stdoutBuf.slice(idx + 1);
      if (line) this.handleWorkerLine(line, onReady);
      idx = this.stdoutBuf.indexOf("\n");
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [id, pending] of [...this.pendingCalls.entries()]) {
      this.pendingCalls.delete(id);
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(err);
    }
  }

  private handleWorkerExit(exitedChild: ChildProcess, reason: string): void {
    if (this.child !== exitedChild) return;
    this.child = null;
    this.stdoutBuf = "";
    this.rejectAllPending(new Error(`ExtensionHost worker exited unexpectedly (${reason})`));
    this.opts.onWorkerExit?.(reason);
    this.opts.log(`[world:ext-host] worker exited (${reason}); will auto-respawn on next call`);
  }

  private handleRpcResponse(msg: Record<string, unknown>, id: string): void {
    const pending = this.pendingCalls.get(id);
    if (!pending) return;
    this.pendingCalls.delete(id);
    if (pending.timer) clearTimeout(pending.timer);
    if (msg.ok) {
      const resVal =
        pending.method === "invoke" && msg.result && typeof msg.result === "object" && !Array.isArray(msg.result)
          ? { ...(msg.result as Record<string, unknown>), sessionRuns: pending.sessionRuns }
          : msg.result;
      pending.resolve(resVal);
      return;
    }
    const errObj = (msg.error ?? {}) as { message?: string; code?: string };
    const err = new Error(errObj.message || "Extension RPC error") as Error & {
      code?: string;
      sessionRuns?: number;
    };
    if (errObj.code) err.code = errObj.code;
    if (pending.sessionRuns > 0) err.sessionRuns = pending.sessionRuns;
    pending.reject(err);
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
      if (msg.event === "ready") onReady?.();
      else if (msg.event === "log") {
        const data = (msg.data ?? {}) as { level?: string; extName?: string; message?: string };
        this.opts.onLog?.(data.extName, data.level ?? "info", data.message ?? "");
      }
      return;
    }
    if (msg.type === "res" && typeof msg.id === "string") {
      this.handleRpcResponse(msg, msg.id);
      return;
    }
    if (msg.type === "host_req" && typeof msg.id === "string" && typeof msg.method === "string") {
      void this.opts.onReverseRpc(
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

  /** Sends a reverse-RPC response frame back to the active worker child process. */
  replyToWorker(id: string, ok: boolean, result?: unknown, errorMessage?: string): void {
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

  pauseCallTimer(callId: string | undefined): void {
    if (!callId) return;
    const pending = this.pendingCalls.get(callId);
    if (!pending) return;
    if (pending.timer) {
      clearTimeout(pending.timer);
      pending.timer = null;
    }
    pending.paused = true;
  }

  resumeCallTimer(callId: string | undefined): void {
    if (!callId) return;
    const pending = this.pendingCalls.get(callId);
    if (!pending || !pending.paused) return;
    this.startCallTimer(callId, pending);
  }

  async runPausedRpc<T>(callId: string | undefined, fn: () => Promise<T> | T): Promise<T> {
    this.pauseCallTimer(callId);
    try {
      return await fn();
    } finally {
      this.resumeCallTimer(callId);
    }
  }

  incrementSessionRuns(callId: string | undefined): void {
    if (!callId) return;
    const pending = this.pendingCalls.get(callId);
    if (pending) pending.sessionRuns += 1;
  }

  async sendRpc<T>(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = this.opts.defaultTimeoutMs,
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
        sessionRuns: 0,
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

  terminateWorkerProcess(reason: string): void {
    this.rejectAllPending(new Error(reason));
    const child = this.child;
    this.child = null;
    this.startPromise = null;
    this.stdoutBuf = "";
    if (child && child.exitCode === null) {
      try { child.stdin?.end(); } catch { /* ignore */ }
      try { child.kill("SIGTERM"); } catch {
        try { child.kill(); } catch { /* ignore */ }
      }
    }
  }
}
