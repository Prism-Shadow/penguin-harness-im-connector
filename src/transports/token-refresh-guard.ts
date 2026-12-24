/**
 * Shared L2 Token Cache & Out-of-Band Permission Refresh Coordinator.
 *
 * Guarantees:
 * - Monotonic `authEpoch` prevents stale in-flight fetches from re-poisoning cache after `invalidate()`
 * - Concurrent callers within the same epoch coalesce onto a single in-flight exchange (even on refresh)
 * - Per-call immutable `{ token, mintedAtMs, epoch }` snapshot prevents race corruption of age checks
 * - Concurrent 403/401 callers coalesce onto an already-advanced token without triggering duplicate refreshes
 * - Named min-token-age (5s) and permission-refresh cooldown (15s) constants prevent retry storms
 *
 * Zero external or upper-layer dependencies.
 */

export const MIN_TOKEN_AGE_FOR_PERM_REFRESH_MS = 5_000;
export const PERMISSION_REFRESH_COOLDOWN_MS = 15_000;

export interface AcquiredTokenSnapshot {
  readonly token: string;
  readonly mintedAtMs: number;
  readonly epoch: number;
}

export class RefreshableTokenCache {
  private token: string | null = null;
  private expiresAtMs = 0;
  private mintedAtMs = 0;
  private authEpoch = 0;
  private lastPermissionRefreshAtMs = 0;
  private inflight: { epoch: number; promise: Promise<AcquiredTokenSnapshot> } | null = null;

  private readonly cooldownMs: number;
  private readonly minTokenAgeMs: number;

  constructor(opts?: { cooldownMs?: number; minTokenAgeMs?: number }) {
    this.cooldownMs = Math.max(0, opts?.cooldownMs ?? PERMISSION_REFRESH_COOLDOWN_MS);
    this.minTokenAgeMs = Math.max(
      0,
      opts?.minTokenAgeMs ?? Math.min(this.cooldownMs, MIN_TOKEN_AGE_FOR_PERM_REFRESH_MS),
    );
  }

  /** Invalidates any cached token and detaches any pre-invalidation in-flight fetch. */
  invalidate(): void {
    this.authEpoch += 1;
    this.token = null;
    this.expiresAtMs = 0;
    this.mintedAtMs = 0;
    this.inflight = null;
  }

  /** Acquires a valid token snapshot, coalescing concurrent fetches within the current `authEpoch`. */
  async acquire(
    fetcher: () => Promise<{ token: string; expiresAtMs: number }>,
    opts?: { forceRefresh?: boolean; refreshMarginMs?: number },
  ): Promise<AcquiredTokenSnapshot> {
    const forceRefresh = opts?.forceRefresh === true;
    const marginMs = opts?.refreshMarginMs ?? 0;

    if (
      !forceRefresh &&
      this.token !== null &&
      this.token !== "" &&
      Date.now() < this.expiresAtMs - marginMs
    ) {
      return { token: this.token, mintedAtMs: this.mintedAtMs, epoch: this.authEpoch };
    }

    if (forceRefresh) {
      this.invalidate();
    }

    if (this.inflight && this.inflight.epoch === this.authEpoch) {
      return this.inflight.promise;
    }

    const fetchEpoch = this.authEpoch;
    const promise = (async (): Promise<AcquiredTokenSnapshot> => {
      const fetched = await fetcher();
      const mintedAtMs = Date.now();
      // Only commit to cache if no newer invalidation occurred while fetch was in flight.
      if (fetchEpoch === this.authEpoch) {
        this.token = fetched.token;
        this.expiresAtMs = fetched.expiresAtMs;
        this.mintedAtMs = mintedAtMs;
      }
      return { token: fetched.token, mintedAtMs, epoch: fetchEpoch };
    })().finally(() => {
      if (this.inflight?.promise === promise) {
        this.inflight = null;
      }
    });

    this.inflight = { epoch: fetchEpoch, promise };
    return promise;
  }

  /**
   * Decides whether a failed request carrying `acquired` should retry once:
   * - `"use_latest"`: another request or webhook already advanced `authEpoch`/token — retry without re-minting
   * - `"refresh"`: safe to invalidate and mint a fresh token now (marks cooldown for `"permission"` retries)
   * - `"none"`: do not retry (brand-new token below min age or inside permission cooldown)
   */
  decideRetry(
    acquired: AcquiredTokenSnapshot,
    reason: "expired" | "permission",
  ): "use_latest" | "refresh" | "none" {
    if (
      this.authEpoch !== acquired.epoch ||
      (this.token !== null && this.token !== acquired.token)
    ) {
      return "use_latest";
    }
    if (reason === "expired") {
      return "refresh";
    }
    const nowMs = Date.now();
    if (nowMs - acquired.mintedAtMs < this.minTokenAgeMs) {
      return "none";
    }
    if (nowMs - this.lastPermissionRefreshAtMs < this.cooldownMs) {
      return "none";
    }
    this.lastPermissionRefreshAtMs = nowMs;
    return "refresh";
  }
}

/** Cancels an unused HTTP response body stream so undici can cleanly reuse keep-alive sockets. */
export function discardResponseBody(res: Response): void {
  void res.body?.cancel().catch(() => {});
}
