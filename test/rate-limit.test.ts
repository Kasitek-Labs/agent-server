import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, migrate, type Database } from "../packages/db/src/db.js";
import { FixedWindowRateLimiter, PgRateLimiter } from "../packages/core/src/rate-limit.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for rate limit tests");

let db: Database;

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
});

afterAll(async () => {
  if (db) await db.pool.end();
});

describe("rate limiters", () => {
  it("enforces a fixed window in memory", () => {
    const limiter = new FixedWindowRateLimiter();
    expect(limiter.check("key", 1, 60_000, 1000).allowed).toBe(true);
    expect(limiter.check("key", 1, 60_000, 1001).allowed).toBe(false);
    expect(limiter.check("key", 1, 60_000, 61_001).allowed).toBe(true);
  });

  it("caps the database pool and queues excess work", async () => {
    const small = createDatabase(databaseUrl!, 1);
    try {
      const results = await Promise.all(
        Array.from({ length: 5 }, () => small.query(`select pg_sleep(0.02)`)),
      );
      expect(results).toHaveLength(5);
    } finally {
      await small.pool.end();
    }
  });

  it("shares a Postgres-backed window across limiter instances", async () => {
    const key = `test:${randomUUID()}`;
    const first = new PgRateLimiter(db);
    const second = new PgRateLimiter(db);
    expect((await first.check(key, 2, 60_000)).allowed).toBe(true);
    expect((await second.check(key, 2, 60_000)).allowed).toBe(true);
    const denied = await first.check(key, 2, 60_000);
    expect(denied.allowed).toBe(false);
    expect(denied.remaining).toBe(0);
  });
});
