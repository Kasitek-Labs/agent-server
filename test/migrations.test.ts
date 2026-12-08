import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { runMigrations, type Migration } from "../packages/db/src/migrations.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for migration tests");

let db: Database;

function migration(id: string, sql: string): Migration {
  return { id, sql, checksum: createHash("sha256").update(sql).digest("hex") };
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
  await db.query(`drop table if exists migration_test_ok, migration_test_bad`);
  await db.query(`delete from schema_migrations where id like 'test_%'`);
});

afterAll(async () => {
  await db.query(`drop table if exists migration_test_ok, migration_test_bad`);
  await db.query(`delete from schema_migrations where id like 'test_%'`);
  await db.pool.end();
});

describe("versioned migrations", () => {
  it("applies files once and records checksums", async () => {
    const rows = await db.query<{ id: string; checksum: string }>(
      `select id, checksum from schema_migrations order by id`,
    );
    expect(rows.map((row) => row.id)).toEqual([
      "0001_schema",
      "0002_compat_columns",
      "0003_indexes",
      "0004_rate_limits_quotas",
      "0005_outbox_last_error",
      "0006_tenant_legal_hold",
      "0007_session_runs",
      "0008_clear_terminal_approvals",
      "0009_user_accounts",
      "0010_provider_credentials",
      "0011_knowledge",
      "0012_knowledge_hardening",
      "0013_knowledge_webhooks",
      "0014_knowledge_cost_quota",
      "0015_knowledge_chunk_partitions",
      "0016_knowledge_child_vector_index",
      "0017_knowledge_default_collection",
      "0018_mcp_connections",
      "0019_mcp_oauth_issuer",
      "0020_activity_parent_run",
      "0021_conversation_model",
      "0022_approvals",
      "0023_session_tree_and_transcript",
      "0024_drop_legacy_conversations",
      "0025_web_search",
      "0026_context_checkpoints",
      "0027_context_trigger_retry",
      "0028_completed_transcript_context",
    ]);
    expect(rows.every((row) => row.checksum.length === 64)).toBe(true);
    await migrate(db);
    const second = await db.query(`select id from schema_migrations`);
    expect(second).toHaveLength(28);
    const tables = await db.query<{ table_name: string }>(
      `select table_name from information_schema.tables
       where table_schema = 'public' and table_name in ('runs', 'outbox_jobs', 'engine_run_events')`,
    );
    expect(tables.map((row) => row.table_name).sort()).toEqual([
      "engine_run_events",
      "outbox_jobs",
      "runs",
    ]);
  });

  it("rejects a checksum mismatch", async () => {
    const first = migration("test_checksum", `create table if not exists migration_test_ok (id text);`);
    await runMigrations(db, [first]);
    await expect(
      runMigrations(db, [migration("test_checksum", `create table if not exists other_table (id text);`)]),
    ).rejects.toThrow(/checksum mismatch/);
  });

  it("rolls back a failing migration and later statements", async () => {
    const ok = migration("test_ok", `create table if not exists migration_test_ok (id text);`);
    await runMigrations(db, [ok]);
    const bad = migration(
      "test_bad",
      `create table if not exists migration_test_bad (id text); this is not sql;`,
    );
    await expect(runMigrations(db, [ok, bad])).rejects.toThrow();
    const table = await db.one(
      `select 1 from information_schema.tables where table_name = 'migration_test_bad'`,
    );
    expect(table).toBeUndefined();
    const applied = await db.one(`select 1 from schema_migrations where id = 'test_bad'`);
    expect(applied).toBeUndefined();
  });

  it("serializes concurrent migration runs", async () => {
    await resetDatabase(db);
    await Promise.all([migrate(db), migrate(db), migrate(db)]);
    const rows = await db.query(`select id from schema_migrations where id not like 'test_%'`);
    expect(rows).toHaveLength(28);
  });
});
