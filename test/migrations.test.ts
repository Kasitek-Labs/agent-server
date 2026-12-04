import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for migration tests");

let db: Database;

beforeAll(async () => {
  db = createDatabase(databaseUrl);
});

afterAll(async () => {
  if (db) await db.pool.end();
});

describe("migrations", () => {
  it("are idempotent and include engine projections", async () => {
    await migrate(db);
    await migrate(db);
    await resetDatabase(db);
    const rows = await db.query<{ table_name: string }>(
      `select table_name from information_schema.tables
       where table_schema = 'public' and table_name in ('runs', 'outbox_jobs', 'engine_run_events')`,
    );
    expect(rows.map((row) => row.table_name).sort()).toEqual([
      "engine_run_events",
      "outbox_jobs",
      "runs",
    ]);
  });
});
