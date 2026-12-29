/**
 * In-memory fixed-window rate limiter keyed by client address. One instance per route, so each
 * route gets its own budget. Memory is bounded: at most `maxKeys` entries; when full, expired
 * windows are dropped first, then the oldest keys. Single process only (no shared store).
 */
export interface RateLimiterOptions {
  /** Requests allowed per key in one window. */
  limit: number;
  windowMs: number;
  /** Upper bound on tracked keys. */
  maxKeys: number;
}

interface Window { start: number; count: number }

export class RateLimiter {
  private readonly windows = new Map<string, Window>();

  private readonly opts: RateLimiterOptions;

  constructor(opts: RateLimiterOptions) { this.opts = opts; }

  /** True when the request is within the limit (and is counted); false when it must be refused. */
  hit(key: string, now = Date.now()): boolean {
    const w = this.windows.get(key);
    if (w && now - w.start < this.opts.windowMs) {
      if (w.count >= this.opts.limit) return false;
      w.count += 1;
      return true;
    }
    if (!w && this.windows.size >= this.opts.maxKeys) this.evict(now);
    this.windows.delete(key); // an expired window restarts at the end of the insertion order
    this.windows.set(key, { start: now, count: 1 });
    return true;
  }

  /** Number of tracked keys (for tests and diagnostics). */
  get size(): number { return this.windows.size; }

  private evict(now: number): void {
    for (const [k, w] of this.windows) {
      if (now - w.start >= this.opts.windowMs) this.windows.delete(k);
    }
    while (this.windows.size >= this.opts.maxKeys) {
      const oldest = this.windows.keys().next().value;
      if (oldest === undefined) break;
      this.windows.delete(oldest);
    }
  }
}

/** Login and callback: 20 requests per client address per minute. */
export const AUTH_RATE = { limit: 20, windowMs: 60_000, maxKeys: 10_000 } as const;

/** Collections writes (deck saves, pack opens and buys): 60 per account per minute. */
export const COLLECTIONS_RATE = { limit: 60, windowMs: 60_000, maxKeys: 10_000 } as const;
/** Admin gifts and grants: 30 per admin per minute. */
export const GIFT_RATE = { limit: 30, windowMs: 60_000, maxKeys: 1_000 } as const;
