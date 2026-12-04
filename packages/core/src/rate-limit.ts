import type { Database } from "../../db/src/db.js";

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

export interface RateLimiter {
  check(key: string, limit: number, windowMs?: number, now?: number): RateLimitResult | Promise<RateLimitResult>;
}

export class FixedWindowRateLimiter implements RateLimiter {
  private readonly buckets = new Map<string, { start: number; count: number }>();

  check(key: string, limit: number, windowMs = 60_000, now = Date.now()): RateLimitResult {
    if (limit <= 0) return { allowed: true, remaining: Number.POSITIVE_INFINITY, retryAfterSeconds: 0 };
    const bucket = this.buckets.get(key);
    if (!bucket || now - bucket.start >= windowMs) {
      this.buckets.set(key, { start: now, count: 1 });
      return { allowed: true, remaining: limit - 1, retryAfterSeconds: 0 };
    }
    if (bucket.count >= limit) {
      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds: Math.ceil((windowMs - (now - bucket.start)) / 1000),
      };
    }
    bucket.count += 1;
    return { allowed: true, remaining: limit - bucket.count, retryAfterSeconds: 0 };
  }
}

/**
 * Postgres-backed fixed-window limiter for multi-replica API deployments.
 * The unique (key, window_start) row is the shared counter.
 */
export class PgRateLimiter implements RateLimiter {
  constructor(private readonly db: Database) {}

  async check(key: string, limit: number, windowMs = 60_000, now = Date.now()): Promise<RateLimitResult> {
    if (limit <= 0) return { allowed: true, remaining: Number.POSITIVE_INFINITY, retryAfterSeconds: 0 };
    const windowStart = new Date(Math.floor(now / windowMs) * windowMs);
    const row = await this.db.one<{ count: number }>(
      `insert into rate_limit_windows(key, window_start, count)
       values ($1, $2, 1)
       on conflict (key, window_start) do update set count = rate_limit_windows.count + 1
       returning count`,
      [key, windowStart],
    );
    const count = row?.count ?? 1;
    if (count > limit) {
      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds: Math.ceil((windowStart.getTime() + windowMs - now) / 1000),
      };
    }
    if (Math.random() < 0.01) {
      void this.db
        .query(`delete from rate_limit_windows where window_start < now() - interval '1 hour'`)
        .catch(() => undefined);
    }
    return { allowed: true, remaining: limit - count, retryAfterSeconds: 0 };
  }
}
