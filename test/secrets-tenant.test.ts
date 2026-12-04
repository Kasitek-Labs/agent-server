import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { resolveStoredSecret } from "../packages/core/src/secrets.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for tenant secret tests");

let db: Database;

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
});

afterAll(async () => {
  if (db) await db.pool.end();
});

describe("tenant-scoped secret resolution", () => {
  it("resolves a secret only for the owning tenant", async () => {
    await resetDatabase(db);
    await db.query(`insert into tenants(id, name) values ('tenant-a', 'A'), ('tenant-b', 'B')`);
    const secret = await db.one<{ id: string }>(
      `insert into secret_refs(id, tenant_id, name, provider, reference)
       values ('secret-a', 'tenant-a', 'token', 'env', 'TENANT_SECRET')
       returning id`,
    );
    process.env.TENANT_SECRET = "tenant-a-value";
    try {
      expect(await resolveStoredSecret(db, "tenant-a", secret!.id)).toBe("tenant-a-value");
      await expect(resolveStoredSecret(db, "tenant-b", secret!.id)).rejects.toThrow(
        /Unknown secret ref/,
      );
    } finally {
      delete process.env.TENANT_SECRET;
    }
  });
});
