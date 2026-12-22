/**
 * World Extension Scheduler — Cron/Timezone Evaluation, Polling Timers,
 * Offline Catch-Up Window Tracking & Idempotent `onSchedule` Execution (C28).
 *
 * Strict DAG: imports ONLY `../shared/vocabulary.js`, `../storage/index.js` (type),
 * and `./extension-runtime-utils.js`. Zero circular imports.
 */
import type { WorldState } from "../storage/index.js";
import type {
  WorldExtensionRecord,
  WorldExtensionScheduleSpec,
} from "../shared/vocabulary.js";
import { matchesCronParts, type CronDateParts } from "./extension-runtime-utils.js";

export const DEFAULT_SCHEDULE_INTERVAL_MS = 60_000;
export const DEFAULT_CRON_CATCHUP_WINDOW_MS = 6 * 3_600_000;
export const MAX_CRON_CATCHUP_WINDOW_MS = 24 * 3_600_000;

const CRON_POLL_INTERVAL_MS = 15_000;
const WEEKDAY_MAP: Readonly<Record<string, number>> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

export interface ExtensionScheduleTickMeta {
  windowKey?: string;
  timezone?: string;
  catchUp?: boolean;
}

export type ExtensionScheduleTickHandler = (
  extName: string,
  scheduleId: string,
  scopeKey: string,
  meta?: ExtensionScheduleTickMeta,
) => Promise<void> | void;

interface ZonedDateParts extends CronDateParts {
  year: number;
  resolvedTz?: string;
}

interface CronScheduleEntry {
  extName: string;
  scheduleId: string;
  scopeKey: string;
  cron: string;
  timezone?: string;
  lastMinuteKey: string;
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

/** Lightweight interval + 15s timezone-aware cron timer runner for active extensions. */
export class ExtensionScheduleTimer {
  private readonly intervalTimers: Array<ReturnType<typeof setInterval>> = [];
  private cronEntries: CronScheduleEntry[] = [];
  private cronTicker: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly opts: {
      minScheduleIntervalMs: number;
      onScheduleTick?: ExtensionScheduleTickHandler;
    },
  ) {}

  clearSchedules(): void {
    for (const timer of this.intervalTimers) clearInterval(timer);
    this.intervalTimers.length = 0;
    this.cronEntries = [];
    if (this.cronTicker) {
      clearInterval(this.cronTicker);
      this.cronTicker = null;
    }
  }

  private registerSpec(ext: WorldExtensionRecord, spec: WorldExtensionScheduleSpec, nextCrons: CronScheduleEntry[]): void {
    if (!spec || typeof spec.id !== "string" || !spec.id.trim()) return;
    const scheduleId = spec.id.trim();
    if (typeof spec.intervalMs === "number" && Number.isFinite(spec.intervalMs) && spec.intervalMs > 0) {
      const intervalMs = Math.max(this.opts.minScheduleIntervalMs, Math.floor(spec.intervalMs));
      const timer = setInterval(() => {
        void this.opts.onScheduleTick?.(ext.name, scheduleId, ext.scopeKey);
      }, intervalMs);
      timer.unref?.();
      this.intervalTimers.push(timer);
      return;
    }
    if (typeof spec.cron === "string" && spec.cron.trim() !== "") {
      nextCrons.push({
        extName: ext.name,
        scheduleId,
        scopeKey: ext.scopeKey,
        cron: spec.cron.trim(),
        ...(spec.timezone?.trim() ? { timezone: spec.timezone.trim() } : {}),
        lastMinuteKey: "",
      });
      return;
    }
    const intervalMs = Math.max(this.opts.minScheduleIntervalMs, DEFAULT_SCHEDULE_INTERVAL_MS);
    const timer = setInterval(() => {
      void this.opts.onScheduleTick?.(ext.name, scheduleId, ext.scopeKey);
    }, intervalMs);
    timer.unref?.();
    this.intervalTimers.push(timer);
  }

  private pollCronEntries(): void {
    const nowMs = Date.now();
    for (const entry of this.cronEntries) {
      const windowKey = formatCronWindowKey(nowMs, entry.timezone);
      if (entry.lastMinuteKey === windowKey) continue;
      if (matchesCronExpressionInTimezone(entry.cron, nowMs, entry.timezone)) {
        entry.lastMinuteKey = windowKey;
        void this.opts.onScheduleTick?.(entry.extName, entry.scheduleId, entry.scopeKey, {
          windowKey,
          ...(entry.timezone ? { timezone: entry.timezone } : {}),
        });
      }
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
        this.registerSpec(ext, spec, nextCrons);
      }
    }

    this.cronEntries = nextCrons;
    if (this.cronEntries.length > 0) {
      this.cronTicker = setInterval(() => this.pollCronEntries(), CRON_POLL_INTERVAL_MS);
      this.cronTicker.unref?.();
    }
  }
}

export interface WorldExtensionSchedulerDeps<TInvokeResult> {
  worldState: WorldState;
  now: () => number;
  log: (line: string) => void;
  requireExtension: (name: string) => WorldExtensionRecord;
  invokeSchedule: (
    ext: WorldExtensionRecord,
    scopeKey: string,
    payload: Record<string, unknown>,
  ) => Promise<TInvokeResult>;
  syncHostSchedules: (extensions: readonly WorldExtensionRecord[]) => void;
  clearHostSchedules: () => void;
}

/** Coordinates extension schedule syncing, offline missed-window catch-up, and idempotent `onSchedule` runs. */
export class WorldExtensionScheduler<TInvokeResult = unknown> {
  constructor(private readonly deps: WorldExtensionSchedulerDeps<TInvokeResult>) {}

  syncSchedules(extensions: readonly WorldExtensionRecord[]): void {
    this.deps.syncHostSchedules(extensions);
  }

  clearSchedules(): void {
    this.deps.clearHostSchedules();
  }

  async runStartupCatchUp(extensions: readonly WorldExtensionRecord[]): Promise<number> {
    return await runMissedScheduleCatchUp({
      extensions,
      nowMs: this.deps.now(),
      getLastRun: (extName, scheduleId) => this.deps.worldState.getExtensionScheduleRun(extName, scheduleId),
      onMissedWindow: async (ext, schedule, windowKey) => {
        await this.handleScheduleTick(ext.name, schedule.id, ext.scopeKey, {
          windowKey,
          ...(schedule.timezone ? { timezone: schedule.timezone } : {}),
          catchUp: true,
        });
      },
      log: this.deps.log,
    });
  }

  async handleScheduleTick(
    extName: string,
    scheduleId: string,
    scopeKey: string,
    meta?: ExtensionScheduleTickMeta,
  ): Promise<void> {
    if (meta?.windowKey) {
      const prev = this.deps.worldState.getExtensionScheduleRun(extName, scheduleId);
      if (prev?.windowKey === meta.windowKey) return;
    }
    try {
      await this.triggerScheduleNow(extName, scheduleId, scopeKey, meta);
      if (meta?.windowKey) {
        this.deps.worldState.recordExtensionScheduleRun(
          extName,
          scheduleId,
          meta.windowKey,
          new Date(this.deps.now()).toISOString(),
        );
      }
    } catch (err) {
      this.deps.log(
        `[world:ext] scheduled run failed for ${extName}/${scheduleId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async triggerScheduleNow(
    extName: string,
    scheduleId: string,
    scopeKey?: string,
    meta?: ExtensionScheduleTickMeta,
  ): Promise<TInvokeResult> {
    const ext = this.deps.requireExtension(extName);
    const targetScope = scopeKey?.trim() || ext.scopeKey || "*";
    return await this.deps.invokeSchedule(ext, targetScope, {
      id: scheduleId,
      scheduleId,
      scopeKey: targetScope,
      triggeredAt: new Date(this.deps.now()).toISOString(),
      ...(meta?.windowKey ? { windowKey: meta.windowKey } : {}),
      ...(meta?.catchUp ? { catchUp: true } : {}),
    });
  }
}
