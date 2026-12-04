import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { retentionForTenant } from "../packages/core/src/retention.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for retention tests");

let db: Database;

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
});

beforeEach(async () => {
  await resetDatabase(db);
});

afterAll(async () => {
  if (db) await db.pool.end();
});

async function seedRun(status: string, updatedAt: string): Promise<string> {
  const agentId = randomUUID();
  const versionId = randomUUID();
  const deploymentId = randomUUID();
  const conversationId = randomUUID();
  const runId = randomUUID();
  await db.query(`insert into tenants(id, name) values ('tenant-a', 'Tenant A') on conflict do nothing`);
  await db.query(`insert into principals(id, tenant_id, name) values ('principal-a', 'tenant-a', 'Principal A') on conflict do nothing`);
  await db.query(`insert into agents(id, tenant_id, name) values ($1, 'tenant-a', 'retention-agent')`, [agentId]);
  await db.query(
    `insert into agent_versions(id, agent_id, version, config, config_hash)
     values ($1, $2, 1, $3::jsonb, 'hash')`,
    [versionId, agentId, JSON.stringify({ instructions: "Work.", model: { model: "scripted" } })],
  );
  await db.query(
    `insert into deployments(id, tenant_id, agent_id, version_id, name)
     values ($1, 'tenant-a', $2, $3, 'default')`,
    [deploymentId, agentId, versionId],
  );
  await db.query(
    `insert into conversations(id, tenant_id, deployment_id, active_agent_id)
     values ($1, 'tenant-a', $2, $3)`,
    [conversationId, deploymentId, agentId],
  );
  await db.query(
    `insert into runs(id, tenant_id, principal_id, conversation_id, agent_id, agent_version_id, status, input, updated_at)
     values ($1, 'tenant-a', 'principal-a', $2, $3, $4, $5, $6::jsonb, $7)`,
    [runId, conversationId, agentId, versionId, status, JSON.stringify({ prompt: "work" }), updatedAt],
  );
  await db.query(
    `insert into run_events(tenant_id, run_id, conversation_id, type, data)
     values ('tenant-a', $1, $2, 'run.completed', '{}'::jsonb)`,
    [runId, conversationId],
  );
  return runId;
}

describe("tenant retention", () => {
  it("deletes only terminal runs older than the cutoff", async () => {
    const oldCompleted = await seedRun("completed", "2026-01-01T00:00:00Z");
    const oldRunning = await seedRun("running", "2026-01-01T00:00:00Z");
    const newCompleted = await seedRun("completed", "2026-06-01T00:00:00Z");

    const result = await retentionForTenant(db, "tenant-a", new Date("2026-03-01T00:00:00Z"));
    expect(result.runs).toBe(1);
    const remaining = await db.query<{ id: string }>(
      `select id from runs where tenant_id = 'tenant-a' order by id`,
    );
    expect(remaining.map((row) => row.id).sort()).toEqual(
      [oldRunning, newCompleted].sort(),
    );
    const events = await db.query<{ run_id: string }>(
      `select run_id from run_events where tenant_id = 'tenant-a'`,
    );
    expect(events.map((row) => row.run_id).sort()).toEqual(
      [oldRunning, newCompleted].sort(),
    );
    expect(oldCompleted).not.toBe(oldRunning);
  });
});
