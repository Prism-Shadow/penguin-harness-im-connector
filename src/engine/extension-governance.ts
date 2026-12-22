/**
 * World Extension Governance Helpers (C18):
 * - Scope allow/deny policy normalization & evaluation (`normalizeScopePolicy`, `matchesExtensionScope`)
 * - Extension `data/` directory quota enforcement & oldest-archive auto-eviction
 * - Timezone-aware 5-field cron matching & idempotent missed-window startup catch-up
 * - Runtime invocation log entry builder
 *
 * Strict DAG: imports ONLY `node:crypto`, `node:fs`, `node:path`, L0 vocabulary,
 * `./extension-runtime-utils.js`, `./hook-filters.js`, and `./runtime-bridge.js`.
 */

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  WorldExtensionDecision,
  WorldExtensionHookName,
  WorldExtensionRecord,
  WorldExtensionRuntimeLogEntry,
  WorldExtensionScheduleSpec,
  WorldExtensionScopePolicy,
} from "../shared/vocabulary.js";
import { matchesCronParts, type CronDateParts } from "./extension-runtime-utils.js";
import { matchesFilterScope } from "./hook-filters.js";
import { WorldControllerError } from "./runtime-bridge.js";

export const DEFAULT_DATA_DIR_MAX_BYTES = 20 * 1024 * 1024;
export const DEFAULT_DATA_DIR_MAX_FILES = 200;
export const DEFAULT_CRON_CATCHUP_WINDOW_MS = 6 * 3_600_000;
export const MAX_CRON_CATCHUP_WINDOW_MS = 24 * 3_600_000;

const PROTECTED_DATA_FILE_RE = /(^|\/)(latest|index)\.(json|jsonl)$/i;
const PROTECTED_DATA_BASENAMES = new Set(["latest.json", "index.jsonl", "index.json", "state.json", "meta.json"]);
const WEEKDAY_MAP: Readonly<Record<string, number>> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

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

interface ZonedDateParts extends CronDateParts {
  year: number;
  resolvedTz?: string;
}

function extractZonedParts(nowMs: number, timezone?: string): ZonedDateParts {
  const tz = timezone?.trim();
  if (tz) {
    try {
      const fmt = new Intl.DateTimeFormat("en-US", {
        timeZone: tz,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        weekday: "short",
        hourCycle: "h23",
      });
      const map: Record<string, string> = {};
      for (const p of fmt.formatToParts(new Date(nowMs))) {
        if (p.type !== "literal") map[p.type] = p.value;
      }
      const rawHour = Number(map.hour ?? 0);
      return {
        year: Number(map.year ?? 0),
        month: Number(map.month ?? 1),
        day: Number(map.day ?? 1),
        hour: rawHour === 24 ? 0 : rawHour,
        minute: Number(map.minute ?? 0),
        dow: WEEKDAY_MAP[map.weekday ?? ""] ?? new Date(nowMs).getDay(),
        resolvedTz: tz,
      };
    } catch {
      // Invalid IANA timezone -> gracefully fall back to local Date.
    }
  }
  const d = new Date(nowMs);
  return {
    year: d.getFullYear(),
    month: d.getMonth() + 1,
    day: d.getDate(),
    hour: d.getHours(),
    minute: d.getMinutes(),
    dow: d.getDay(),
  };
}

const pad2 = (n: number): string => String(Math.max(0, Math.floor(n))).padStart(2, "0");

/** Formats a deterministic minute-precision cron window key in the requested IANA timezone. */
export function formatCronWindowKey(nowMs: number, timezone?: string): string {
  const p = extractZonedParts(nowMs, timezone);
  const base = `${p.year}-${pad2(p.month)}-${pad2(p.day)}T${pad2(p.hour)}:${pad2(p.minute)}`;
  return p.resolvedTz ? `${base}@${p.resolvedTz}` : base;
}

/** Evaluates a standard 5-field cron expression in an optional IANA timezone. */
export function matchesCronExpressionInTimezone(cron: string, nowMs: number, timezone?: string): boolean {
  return matchesCronParts(cron, extractZonedParts(nowMs, timezone));
}

/**
 * Walks backward minute-by-minute within `catchUpWindowMs` (default 6h, max 24h) to find
 * the most recent scheduled cron window strictly `<= nowMs` that has not yet been executed.
 */
export function findMissedCronCatchUpWindow(args: {
  cron: string;
  nowMs: number;
  lastWindowKey?: string;
  catchUpWindowMs?: number;
  timezone?: string;
}): string | null {
  const trimmedCron = args.cron.trim();
  if (trimmedCron.split(/\s+/).length !== 5) return null;

  const rawWindowMs = args.catchUpWindowMs ?? DEFAULT_CRON_CATCHUP_WINDOW_MS;
  if (!Number.isFinite(rawWindowMs) || rawWindowMs <= 0) return null;

  const boundedMs = Math.min(rawWindowMs, MAX_CRON_CATCHUP_WINDOW_MS);
  const maxSteps = Math.floor(boundedMs / 60_000);
  const baseMinuteMs = Math.floor(args.nowMs / 60_000) * 60_000;

  for (let step = 0; step <= maxSteps; step += 1) {
    const candidateMs = baseMinuteMs - step * 60_000;
    if (!matchesCronExpressionInTimezone(trimmedCron, candidateMs, args.timezone)) continue;
    const windowKey = formatCronWindowKey(candidateMs, args.timezone);
    return windowKey === args.lastWindowKey ? null : windowKey;
  }
  return null;
}

/** Scans active extensions on startup and executes at most one missed catch-up run per cron schedule. */
export async function runMissedScheduleCatchUp(args: {
  extensions: readonly WorldExtensionRecord[];
  nowMs: number;
  getLastRun: (extName: string, scheduleId: string) => { windowKey: string; lastTriggeredAt: string } | null;
  onMissedWindow: (
    ext: WorldExtensionRecord,
    schedule: WorldExtensionScheduleSpec,
    windowKey: string,
  ) => Promise<void>;
  log: (line: string) => void;
}): Promise<number> {
  let caughtUp = 0;
  for (const ext of args.extensions) {
    if (!ext.enabled || ext.status === "tripped" || ext.status === "disabled") continue;
    for (const schedule of ext.manifest?.schedules ?? []) {
      if (!schedule?.id || typeof schedule.cron !== "string" || !schedule.cron.trim()) continue;
      const prev = args.getLastRun(ext.name, schedule.id);
      const missedKey = findMissedCronCatchUpWindow({
        cron: schedule.cron,
        nowMs: args.nowMs,
        ...(prev?.windowKey ? { lastWindowKey: prev.windowKey } : {}),
        ...(schedule.catchUpWindowMs !== undefined ? { catchUpWindowMs: schedule.catchUpWindowMs } : {}),
        ...(schedule.timezone ? { timezone: schedule.timezone } : {}),
      });
      if (!missedKey) continue;
      try {
        await args.onMissedWindow(ext, schedule, missedKey);
        caughtUp += 1;
      } catch (err) {
        args.log(
          `[world:ext] catch-up run failed for ${ext.name}/${schedule.id} (${missedKey}): ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
  }
  return caughtUp;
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
