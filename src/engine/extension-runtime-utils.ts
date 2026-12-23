/**
 * Pure leaf helpers for World ExtensionHost: 5-field cron matching, 3-strike circuit breaker,
 * and Telegram 64-byte UTF-8 safe `wext:` button callback short-token codec.
 *
 * Leaf module: imports ONLY `node:crypto`.
 */
import { createHash } from "node:crypto";

export const DEFAULT_EXTENSION_CIRCUIT_BREAKER_THRESHOLD = 3;
export const WEXT_CALLBACK_PREFIX = "wext:";
export const WEXT_SHORT_CALLBACK_PREFIX = "wext:~";
export const WEXT_MAX_CALLBACK_BYTES = 64;

const WEXT_SHORT_TOKEN_MAX_ENTRIES = 2_000;
const WEXT_SHORT_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1_000;

interface WextShortTokenEntry {
  extName: string;
  buttonId: string;
  createdAt: number;
}

const wextShortTokenRegistry = new Map<string, WextShortTokenEntry>();

function pruneExpiredWextTokens(nowMs: number): void {
  for (const [hash, entry] of wextShortTokenRegistry.entries()) {
    if (nowMs - entry.createdAt > WEXT_SHORT_TOKEN_TTL_MS) {
      wextShortTokenRegistry.delete(hash);
    }
  }
}

/**
 * Encodes `wext:<extName>:<buttonId>` with a transparent 64-byte UTF-8 guard
 * (Telegram `callback_data` hard limit). Short IDs (<= 64 UTF-8 bytes) pass through
 * unchanged; longer IDs map deterministically to `wext:~<sha256-16>` (22 bytes)
 * backed by a bounded LRU/TTL registry.
 */
export function encodeWorldExtensionCallbackData(
  extName: string,
  buttonId: string,
  nowMs = Date.now(),
): string {
  const safeExt = extName.trim() || "ext";
  const safeBtn = buttonId.trim();
  const plain = `${WEXT_CALLBACK_PREFIX}${safeExt}:${safeBtn}`;
  if (Buffer.byteLength(plain, "utf8") <= WEXT_MAX_CALLBACK_BYTES) {
    return plain;
  }

  const hash = createHash("sha256")
    .update(`${safeExt}\0${safeBtn}`, "utf8")
    .digest("hex")
    .slice(0, 16);

  if (wextShortTokenRegistry.has(hash)) {
    wextShortTokenRegistry.delete(hash);
  } else if (wextShortTokenRegistry.size >= WEXT_SHORT_TOKEN_MAX_ENTRIES) {
    pruneExpiredWextTokens(nowMs);
    while (wextShortTokenRegistry.size >= WEXT_SHORT_TOKEN_MAX_ENTRIES) {
      const oldestKey = wextShortTokenRegistry.keys().next().value;
      if (oldestKey === undefined) break;
      wextShortTokenRegistry.delete(oldestKey);
    }
  }

  wextShortTokenRegistry.set(hash, {
    extName: safeExt,
    buttonId: safeBtn,
    createdAt: nowMs,
  });
  return `${WEXT_SHORT_CALLBACK_PREFIX}${hash}`;
}

/** Strictly parses `wext:<extName>:<buttonId>` or resolves a `wext:~<hash16>` short token. */
export function parseWextCallbackData(
  raw: unknown,
  nowMs = Date.now(),
): { extName: string; buttonId: string; callbackData: string } | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || !trimmed.startsWith(WEXT_CALLBACK_PREFIX)) return null;

  if (trimmed.startsWith(WEXT_SHORT_CALLBACK_PREFIX)) {
    const hash = trimmed.slice(WEXT_SHORT_CALLBACK_PREFIX.length).trim();
    if (!hash) return null;
    const entry = wextShortTokenRegistry.get(hash);
    if (!entry) return null;
    if (nowMs - entry.createdAt > WEXT_SHORT_TOKEN_TTL_MS) {
      wextShortTokenRegistry.delete(hash);
      return null;
    }
    wextShortTokenRegistry.delete(hash);
    wextShortTokenRegistry.set(hash, entry);
    return {
      extName: entry.extName,
      buttonId: entry.buttonId,
      callbackData: trimmed,
    };
  }

  const rest = trimmed.slice(WEXT_CALLBACK_PREFIX.length);
  const sepIdx = rest.indexOf(":");
  if (sepIdx <= 0) return null;
  const extName = rest.slice(0, sepIdx).trim();
  const buttonId = rest.slice(sepIdx + 1).trim();
  if (!extName || !buttonId) return null;
  return { extName, buttonId, callbackData: trimmed };
}

export const parseWorldExtensionButtonId = parseWextCallbackData;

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

export interface CronDateParts {
  minute: number;
  hour: number;
  day: number;
  month: number;
  dow: number;
}

/** Evaluates a standard 5-field cron expression (`min hour dom month dow`) against broken-down date parts. */
export function matchesCronParts(expr: string, parts: CronDateParts): boolean {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return false;
  const [minF, hourF, domF, monthF, dowF] = fields as [string, string, string, string, string];
  return (
    matchesCronField(minF, parts.minute, 0, 59) &&
    matchesCronField(hourF, parts.hour, 0, 23) &&
    matchesCronField(domF, parts.day, 1, 31) &&
    matchesCronField(monthF, parts.month, 1, 12) &&
    matchesCronField(dowF, parts.dow, 0, 6)
  );
}

/** Evaluates a standard 5-field cron expression (`min hour dom month dow`) against `date`. */
export function matchesCronExpression(expr: string, date: Date): boolean {
  return matchesCronParts(expr, {
    minute: date.getMinutes(),
    hour: date.getHours(),
    day: date.getDate(),
    month: date.getMonth() + 1,
    dow: date.getDay(),
  });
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
