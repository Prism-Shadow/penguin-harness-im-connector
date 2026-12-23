/**
 * Collapses noisy consecutive or repeated bot reconnect activity log entries into
 * a single concise retry summary while preserving all non-reconnect events intact.
 */
import type { WorldActivityEntry } from "../shared/vocabulary.js";

const RECONNECT_SUMMARY_RE = /正在自动重连|重连中|自动重连|reconnecting/i;
const WARNING_RECONNECT_RE = /重连|reconnect/i;
const CONNECTED_SUMMARY_RE = /已就绪|已连接|\bconnected\b/i;

const EXPLICIT_COUNT_PATTERNS: readonly RegExp[] = [
  /第\s*(\d+)\s*次/,
  /已重试\s*(\d+)\s*次/,
  /(?:attempt|retry|retries)\s*#?:?\s*(\d+)/i,
  /(\d+)\s*(?:retries|attempts)/i,
];

interface ReconnectBucket {
  outputIndex: number;
  prefix: string;
  newestEntry: WorldActivityEntry;
  newestMs: number;
  latestDetail?: string;
  count: number;
  maxExplicitCount: number;
}

function isReconnectActivity(entry: WorldActivityEntry): boolean {
  const kind = entry.kind as string;
  if (kind !== "transport" && kind !== "system") return false;
  if (entry.status === "ok" || entry.status === "error") return false;

  const summary = entry.summary ?? "";
  if (RECONNECT_SUMMARY_RE.test(summary)) return true;
  if (CONNECTED_SUMMARY_RE.test(summary)) return false;
  return entry.status === "warning" && WARNING_RECONNECT_RE.test(summary);
}

function extractExplicitRetryCount(summary: string): number {
  let best = 0;
  for (const re of EXPLICIT_COUNT_PATTERNS) {
    const match = re.exec(summary);
    if (!match?.[1]) continue;
    const n = Number.parseInt(match[1], 10);
    if (Number.isFinite(n) && n > best) best = n;
  }
  return best;
}

function extractBotPrefix(summary: string): string {
  const markerMatch = /(正在自动重连|自动重连|重连中|reconnecting|reconnect)/i.exec(summary);
  if (!markerMatch || markerMatch.index === undefined) return summary.trim();
  return summary.slice(0, markerMatch.index).trim();
}

function formatCollapsedReconnectSummary(prefix: string, retryCount: number): string {
  if (!prefix) return `正在自动重连（已重试 ${retryCount} 次）`;
  const needsSpace = /[A-Za-z0-9)]$/.test(prefix);
  return `${prefix}${needsSpace ? " " : ""}正在自动重连（已重试 ${retryCount} 次）`;
}

function parseTimestampMs(iso: string): number {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * Collapses consecutive or repeated `reconnecting` retry entries belonging to the same
 * `platform` + bot prefix into a single summary entry showing cumulative retry count,
 * preserving newest `at` timestamp and newest `detail`. Never drops or merges non-reconnect
 * entries (`inbound`, `outbound`, `skipped`, `approval`, `action`, `error`, `connected`).
 */
export function collapseReconnectActivities(
  entries: readonly WorldActivityEntry[],
): WorldActivityEntry[] {
  if (entries.length === 0) return [];

  const output: Array<WorldActivityEntry | null> = [];
  const buckets = new Map<string, ReconnectBucket>();

  for (const entry of entries) {
    if (!isReconnectActivity(entry)) {
      output.push({ ...entry });
      continue;
    }

    const prefix = extractBotPrefix(entry.summary);
    const key = `${entry.platform ?? ""}::${prefix.toLowerCase()}`;
    const explicitCount = extractExplicitRetryCount(entry.summary);
    const entryMs = parseTimestampMs(entry.at);
    const existing = buckets.get(key);

    if (!existing) {
      const outputIndex = output.length;
      output.push(null);
      buckets.set(key, {
        outputIndex,
        prefix,
        newestEntry: entry,
        newestMs: entryMs,
        ...(entry.detail ? { latestDetail: entry.detail } : {}),
        count: 1,
        maxExplicitCount: explicitCount,
      });
      continue;
    }

    existing.count += 1;
    if (explicitCount > existing.maxExplicitCount) {
      existing.maxExplicitCount = explicitCount;
    }
    if (entryMs > existing.newestMs) {
      existing.newestEntry = entry;
      existing.newestMs = entryMs;
      if (entry.detail) existing.latestDetail = entry.detail;
    } else if (!existing.latestDetail && entry.detail) {
      existing.latestDetail = entry.detail;
    }
  }

  for (const bucket of buckets.values()) {
    const retryCount = Math.max(bucket.count, bucket.maxExplicitCount);
    const base = bucket.newestEntry;
    const effectiveDetail = base.detail ?? bucket.latestDetail;
    const summary =
      bucket.count > 1 || bucket.maxExplicitCount > 0
        ? formatCollapsedReconnectSummary(bucket.prefix, retryCount)
        : base.summary;
    output[bucket.outputIndex] = {
      ...base,
      summary,
      ...(effectiveDetail !== undefined ? { detail: effectiveDetail } : {}),
    };
  }

  return output.filter((item): item is WorldActivityEntry => item !== null);
}
