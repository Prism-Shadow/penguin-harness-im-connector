/**
 * Pure leaf helpers for World ExtensionHost: 5-field cron matching and 3-strike circuit breaker.
 *
 * Leaf module: ZERO imports.
 */

export const DEFAULT_EXTENSION_CIRCUIT_BREAKER_THRESHOLD = 3;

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
