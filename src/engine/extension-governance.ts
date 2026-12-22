/**
 * World Extension Governance Helpers (C18):
 * - Scope allow/deny policy normalization & evaluation (`normalizeScopePolicy`, `matchesExtensionScope`)
 * - Extension `data/` directory quota enforcement & oldest-archive auto-eviction
 * - Re-exports timezone-aware cron & missed-window startup catch-up from `./extension-scheduler.js`
 * - Runtime invocation log entry builder
 *
 * Strict DAG: imports ONLY `node:crypto`, `node:fs`, `node:path`, L0 vocabulary,
 * `./extension-scheduler.js`, `./hook-filters.js`, and `./runtime-bridge.js`.
 */

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { WorldState } from "../storage/index.js";
import type {
  WorldEvent,
  WorldExtensionDecision,
  WorldExtensionHookName,
  WorldExtensionManifest,
  WorldExtensionPackageKind,
  WorldExtensionRecord,
  WorldExtensionRuntimeLogEntry,
  WorldExtensionScopePolicy,
  WorldRegisteredCommandInfo,
} from "../shared/vocabulary.js";
import {
  DEFAULT_CRON_CATCHUP_WINDOW_MS,
  MAX_CRON_CATCHUP_WINDOW_MS,
  findMissedCronCatchUpWindow,
  formatCronWindowKey,
  matchesCronExpressionInTimezone,
  runMissedScheduleCatchUp,
} from "./extension-scheduler.js";
import { matchesFilterScope } from "./hook-filters.js";
import { WorldControllerError } from "./runtime-bridge.js";

export {
  DEFAULT_CRON_CATCHUP_WINDOW_MS,
  MAX_CRON_CATCHUP_WINDOW_MS,
  findMissedCronCatchUpWindow,
  formatCronWindowKey,
  matchesCronExpressionInTimezone,
  runMissedScheduleCatchUp,
};

export const DEFAULT_DATA_DIR_MAX_BYTES = 20 * 1024 * 1024;
export const DEFAULT_DATA_DIR_MAX_FILES = 200;

const PROTECTED_DATA_FILE_RE = /(^|\/)(latest|index)\.(json|jsonl)$/i;
const PROTECTED_DATA_BASENAMES = new Set(["latest.json", "index.jsonl", "index.json", "state.json", "meta.json"]);

/** Validates and normalizes a raw `WorldExtensionScopePolicy` payload. */
export function normalizeScopePolicy(raw: unknown): WorldExtensionScopePolicy | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const mode = obj.mode;
  if (mode !== "all" && mode !== "only" && mode !== "except") return undefined;
  const rawScopes = Array.isArray(obj.scopes) ? obj.scopes : [];
  const scopes: string[] = [];
  const seen = new Set<string>();
  for (const item of rawScopes) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    scopes.push(trimmed);
  }
  return { mode, scopes };
}

/**
 * Evaluates whether an extension applies to `targetScopeKey`, respecting `scopePolicy`
 * (`only` / `except` / `all`) while remaining 100% backwards-compatible with `scopeKey`.
 */
export function matchesExtensionScope(
  ext: Pick<WorldExtensionRecord, "scopeKey" | "scopePolicy">,
  targetScopeKey: string,
): boolean {
  const policy = ext.scopePolicy;
  if (!policy || policy.mode === "all") return matchesFilterScope(ext.scopeKey, targetScopeKey);
  if (policy.mode === "only") return policy.scopes.some((s) => matchesFilterScope(s, targetScopeKey));
  return (
    matchesFilterScope(ext.scopeKey, targetScopeKey) &&
    !policy.scopes.some((s) => matchesFilterScope(s, targetScopeKey))
  );
}

interface ScannedDataFile {
  relPath: string;
  fullPath: string;
  size: number;
  mtimeMs: number;
}

function isProtectedDataFile(relPath: string, targetRelPath: string): boolean {
  if (relPath === targetRelPath || PROTECTED_DATA_FILE_RE.test(relPath)) return true;
  return PROTECTED_DATA_BASENAMES.has(path.posix.basename(relPath).toLowerCase());
}

function scanDataDirFiles(rootDir: string, currentDir: string, out: ScannedDataFile[]): void {
  if (!fs.existsSync(currentDir)) return;
  for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      scanDataDirFiles(rootDir, fullPath, out);
    } else if (entry.isFile()) {
      const stat = fs.statSync(fullPath);
      out.push({
        relPath: path.relative(rootDir, fullPath).replace(/\\/g, "/"),
        fullPath,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
      });
    }
  }
}

/**
 * Enforces total byte and file count quotas on an extension's `data/` directory.
 * Automatically evicts oldest non-protected archive files by `mtimeMs` before failing.
 */
export function enforceExtensionDataDirQuota(
  dataDir: string,
  targetRelPath: string,
  incomingBytes: number,
  opts?: { maxTotalBytes?: number; maxFiles?: number },
): { evicted: string[]; totalBytes: number; fileCount: number } {
  const maxTotalBytes = Math.max(1, Math.floor(opts?.maxTotalBytes ?? DEFAULT_DATA_DIR_MAX_BYTES));
  const maxFiles = Math.max(1, Math.floor(opts?.maxFiles ?? DEFAULT_DATA_DIR_MAX_FILES));
  const normTarget = targetRelPath.replace(/\\/g, "/").replace(/^\/+/, "");
  const root = path.resolve(dataDir);

  const files: ScannedDataFile[] = [];
  scanDataDirFiles(root, root, files);

  const existingTarget = files.find((f) => f.relPath === normTarget);
  const currentTotal = files.reduce((sum, f) => sum + f.size, 0);
  let projectedBytes = currentTotal - (existingTarget?.size ?? 0) + Math.max(0, incomingBytes);
  let projectedCount = existingTarget ? files.length : files.length + 1;
  const evicted: string[] = [];

  if (projectedBytes > maxTotalBytes || projectedCount > maxFiles) {
    const evictable = files
      .filter((f) => !isProtectedDataFile(f.relPath, normTarget))
      .sort((a, b) => a.mtimeMs - b.mtimeMs || a.relPath.localeCompare(b.relPath));

    for (const candidate of evictable) {
      if (projectedBytes <= maxTotalBytes && projectedCount <= maxFiles) break;
      try {
        fs.unlinkSync(candidate.fullPath);
        projectedBytes -= candidate.size;
        projectedCount -= 1;
        evicted.push(candidate.relPath);
      } catch {
        // Ignore transient unlink errors and continue trying other candidates.
      }
    }
  }

  if (projectedBytes > maxTotalBytes || projectedCount > maxFiles) {
    throw new WorldControllerError(
      400,
      "data_dir_quota_exceeded",
      `扩展数据目录配额已超限（预计 ${projectedBytes}B / ${projectedCount} 文件，上限 ${maxTotalBytes}B / ${maxFiles} 文件），自动清理旧归档后仍不足。`,
    );
  }
  return { evicted, totalBytes: projectedBytes, fileCount: projectedCount };
}

/** Builds a normalized `WorldExtensionRuntimeLogEntry` for SQLite persistence. */
export function buildRuntimeLogEntry(args: {
  extName: string;
  hook: WorldExtensionHookName;
  scopeKey: string;
  nowMs: number;
  durationMs: number;
  sessionRuns?: number;
  decision?: WorldExtensionDecision;
  repliedText?: string;
  handoffPrompt?: string;
  logs?: readonly string[];
  error?: string;
}): WorldExtensionRuntimeLogEntry {
  const ok = !args.error;
  const decision = args.decision;
  const detail = ok
    ? args.repliedText?.slice(0, 140) ||
      args.handoffPrompt?.slice(0, 140) ||
      (decision && "reason" in decision && typeof decision.reason === "string"
        ? decision.reason.slice(0, 140)
        : undefined)
    : undefined;
  return {
    id: `extlog_${args.nowMs.toString(36)}_${randomUUID().slice(0, 6)}`,
    extName: args.extName,
    hook: args.hook,
    scopeKey: args.scopeKey,
    action: ok ? (decision?.action ?? "next") : "error",
    durationMs: Math.max(0, Math.floor(args.durationMs)),
    sessionRuns: Math.max(0, Math.floor(args.sessionRuns ?? 0)),
    ok,
    timestamp: new Date(args.nowMs).toISOString(),
    ...(args.logs && args.logs.length > 0 ? { logs: [...args.logs] } : {}),
    ...(args.error ? { error: args.error.slice(0, 500) } : {}),
    ...(detail ? { detail } : {}),
  };
}

/** Hydrates all active on-disk extensions into their respective mode workers during startup. */
export async function hydrateActiveExtensions(args: {
  worldState: WorldState;
  extensions: readonly WorldExtensionRecord[];
  loadExtension: (ext: WorldExtensionRecord) => Promise<{ manifest: WorldExtensionManifest }>;
}): Promise<void> {
  for (const ext of args.extensions) {
    if (!ext.enabled || ext.status === "tripped" || ext.status === "disabled") continue;
    if (!ext.filePath || !fs.existsSync(ext.filePath)) continue;
    try {
      const loaded = await args.loadExtension(ext);
      const packageKind: WorldExtensionPackageKind = loaded.manifest.packageKind ?? ext.packageKind ?? "single_file";
      args.worldState.patchExtension(ext.name, {
        title: loaded.manifest.title || ext.title,
        description: loaded.manifest.description || ext.description,
        manifest: loaded.manifest,
        packageKind,
        status: "active",
        lastError: null,
      });
    } catch (err) {
      args.worldState.patchExtension(ext.name, {
        status: "error",
        lastError: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

/** Dispatches a matched extension slash command with scope & permission enforcement. */
export async function dispatchMatchedExtensionCommand<TInvokeResult extends { decision: WorldExtensionDecision }>(args: {
  worldState: WorldState;
  event: WorldEvent;
  spec: WorldRegisteredCommandInfo;
  call: unknown;
  checkPermission: (
    spec: WorldRegisteredCommandInfo,
    chatKind: WorldEvent["chatKind"],
    isTrustedOwner: boolean,
  ) => { allowed: boolean; reason?: string; denyMessage?: string };
  invoke: (ext: WorldExtensionRecord, payload: unknown) => Promise<TInvokeResult>;
}): Promise<{
  handled: boolean;
  decision: WorldExtensionDecision;
  extName?: string;
  commandName?: string;
  permissionDenied?: boolean;
  error?: string;
} | null> {
  const { event, spec } = args;
  const ext = spec.extensionName ? args.worldState.findExtension(spec.extensionName) : null;
  if (!ext || !ext.enabled || ext.status === "tripped" || ext.status === "disabled" || !matchesExtensionScope(ext, event.scopeKey)) {
    return null;
  }
  const isTrustedOwner = event.senderTrustTier === "trusted_controller" || event.senderTrustTier === "local_desktop";
  const perm = args.checkPermission(spec, event.chatKind, isTrustedOwner);
  if (!perm.allowed) {
    return {
      handled: true,
      extName: ext.name,
      commandName: spec.name,
      permissionDenied: true,
      decision: { action: "reply", text: perm.denyMessage ?? `权限不足，无法执行 /${spec.name}。`, reason: perm.reason },
    };
  }
  try {
    const res = await args.invoke(ext, { command: args.call, event });
    return { handled: res.decision.action !== "next", decision: res.decision, extName: ext.name, commandName: spec.name };
  } catch (err) {
    return {
      handled: false,
      decision: { action: "next" },
      extName: ext.name,
      commandName: spec.name,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Executes a single extension hook with persistent runtime log recording and circuit-breaker callbacks. */
export async function invokeExtensionWithGuard<
  TInvokeResult extends {
    decision: WorldExtensionDecision;
    logs: string[];
    repliedText?: string;
    handoffPrompt?: string;
    durationMs: number;
    sessionRuns?: number;
  },
>(args: {
  worldState: WorldState;
  ext: WorldExtensionRecord;
  hook: WorldExtensionHookName;
  scopeKey: string;
  now: () => number;
  invoke: () => Promise<TInvokeResult>;
  onSuccess: () => void;
  onFailure: (errMsg: string) => Promise<void>;
}): Promise<TInvokeResult> {
  const startedAt = Date.now();
  const { ext, hook, scopeKey } = args;
  try {
    const res = await args.invoke();
    args.onSuccess();
    args.worldState.appendExtensionLog(
      buildRuntimeLogEntry({
        extName: ext.name,
        hook,
        scopeKey,
        nowMs: args.now(),
        durationMs: res.durationMs,
        sessionRuns: res.sessionRuns ?? 0,
        decision: res.decision,
        logs: res.logs,
        ...(res.repliedText !== undefined ? { repliedText: res.repliedText } : {}),
        ...(res.handoffPrompt !== undefined ? { handoffPrompt: res.handoffPrompt } : {}),
      }),
    );
    if (ext.consecutiveFailures > 0 || ext.lastError) {
      args.worldState.patchExtension(ext.name, {
        consecutiveFailures: 0,
        lastError: null,
        status: ext.enabled ? "active" : "disabled",
      });
    }
    return res;
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const errSessions = (err as { sessionRuns?: number } | null)?.sessionRuns ?? 0;
    args.worldState.appendExtensionLog(
      buildRuntimeLogEntry({
        extName: ext.name,
        hook,
        scopeKey,
        nowMs: args.now(),
        durationMs: Math.max(0, Date.now() - startedAt),
        sessionRuns: errSessions,
        error: errMsg,
      }),
    );
    await args.onFailure(errMsg);
    throw err;
  }
}

/** Reads an extension's on-disk source code or falls back to its latest persisted revision. */
export function readExtensionSourceText(worldState: WorldState, ext: WorldExtensionRecord): string {
  if (ext.filePath && fs.existsSync(ext.filePath)) {
    return fs.readFileSync(ext.filePath, "utf8");
  }
  const rev =
    worldState.getActiveExtensionRevision(ext.name) ??
    worldState.listExtensionRevisions(ext.name, 1)[0];
  if (!rev) {
    throw new WorldControllerError(404, "extension_source_not_found", `扩展「${ext.name}」的源码文件不存在。`);
  }
  return rev.sourceCode;
}
