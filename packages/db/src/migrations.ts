import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import type { Database } from "./db.js";

export interface Migration {
  id: string;
  sql: string;
  checksum: string;
}

export function migrationsDirectory(): URL {
  return new URL("../migrations/", import.meta.url);
}

export async function loadMigrations(directory = migrationsDirectory()): Promise<Migration[]> {
  const entries = (await readdir(directory))
    .filter((name) => name.endsWith(".sql"))
    .sort();
  return Promise.all(
    entries.map(async (name) => {
      const sql = await readFile(new URL(name, directory), "utf8");
      return {
        id: name.replace(/\.sql$/, ""),
        sql,
        checksum: createHash("sha256").update(sql).digest("hex"),
      };
    }),
  );
}

/**
 * Apply ordered, checksummed migrations in one transaction.
 *
 * A migration is applied once, in filename order. If a migration fails, the
 * whole run rolls back. Existing databases without a migration history are
 * bootstrapped because the migrations are written idempotently.
 */
export async function runMigrations(
  db: Database,
  migrations?: readonly Migration[],
): Promise<void> {
  const ordered = [...(migrations ?? (await loadMigrations()))].sort((a, b) =>
    a.id.localeCompare(b.id),
  );
  await db.tx(async (client) => {
    await client.query("select pg_advisory_xact_lock(hashtext('kasitek_agent_server_migrate'))");
    await client.query(`
      create table if not exists schema_migrations (
        id text primary key,
        checksum text not null,
        applied_at timestamptz not null default now()
      )
    `);
    for (const migration of ordered) {
      const existing = await client.query<{ checksum: string }>(
        `select checksum from schema_migrations where id = $1`,
        [migration.id],
      );
      if (existing.rows.length > 0) {
        if (existing.rows[0]!.checksum !== migration.checksum) {
          throw new Error(
            `migration checksum mismatch for ${migration.id}: applied ${existing.rows[0]!.checksum}, got ${migration.checksum}`,
          );
        }
        continue;
      }
      await client.query(migration.sql);
      await client.query(
        `insert into schema_migrations(id, checksum) values ($1, $2)`,
        [migration.id, migration.checksum],
      );
    }
  });
}
