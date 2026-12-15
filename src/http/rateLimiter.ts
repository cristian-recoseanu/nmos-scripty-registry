/**
 * Fixed-window request rate limiter, keyed by client address.
 *
 * Deliberately small and dependency-free: one counter per key per window. It bounds how fast any one
 * client can drive the registry (registrations, queries, subscription creation); it is not a
 * substitute for limits at a reverse proxy.
 */
export type RateDecision = {
  allowed: boolean;
  /** Seconds until the client's window resets (for Retry-After). */
  retryAfterSeconds: number;
};

export class RateLimiter {
  private readonly windows = new Map<
    string,
    { start: number; count: number }
  >();
  private lastPrune = 0;

  constructor(
    private readonly limit: number,
    private readonly windowMs: number = 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  /** Counts one request from `key` and says whether it is within the limit. */
  check(key: string): RateDecision {
    const t = this.now();
    this.prune(t);
    let w = this.windows.get(key);
    if (!w || t - w.start >= this.windowMs) {
      w = { start: t, count: 0 };
      this.windows.set(key, w);
    }
    w.count += 1;
    return {
      allowed: w.count <= this.limit,
      retryAfterSeconds: Math.max(
        1,
        Math.ceil((w.start + this.windowMs - t) / 1000),
      ),
    };
  }

  /** Number of addresses currently tracked. */
  get size(): number {
    return this.windows.size;
  }

  /** Drops expired windows at most once per window, so the map cannot grow without bound. */
  private prune(t: number): void {
    if (t - this.lastPrune < this.windowMs) return;
    this.lastPrune = t;
    for (const [key, w] of this.windows) {
      if (t - w.start >= this.windowMs) this.windows.delete(key);
    }
  }
}
