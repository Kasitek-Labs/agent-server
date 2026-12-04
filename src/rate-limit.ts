export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

export class FixedWindowRateLimiter {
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
