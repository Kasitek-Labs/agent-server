import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { retentionForTenant, runRetention } from "../packages/core/src/retention.js";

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

async function seedOldData(): Promise<void> {
  const agentId = randomUUID();
  const versionId = randomUUID();
  const deploymentId = randomUUID();
  const sessionId = randomUUID();
  const runId = randomUUID();
  await db.query(`insert into tenants(id, name) values ('tenant-r', 'Retention')`);
  await db.query(`insert into principals(id, tenant_id, name) values ('principal-r', 'tenant-r', 'P')`);
  await db.query(`insert into agents(id, tenant_id, name) values ($1, 'tenant-r', 'agent')`, [agentId]);
  await db.query(
    `insert into agent_versions(id, agent_id, version, config, config_hash)
     values ($1, $2, 1, $3::jsonb, 'hash')`,
    [versionId, agentId, JSON.stringify({ instructions: "x", model: { model: "scripted" } })],
  );
  await db.query(
    `insert into deployments(id, tenant_id, agent_id, version_id, name)
     values ($1, 'tenant-r', $2, $3, 'default')`,
    [deploymentId, agentId, versionId],
  );
  await db.query(
    `insert into sessions(
       session_id, tenant_id, kind, visibility, root_session_id, deployment_id,
       active_agent_id, descriptor, updated_at
     ) values (
       $1, 'tenant-r', 'root', 'user', $1, $2, $3, $4::jsonb, now() - interval '60 days'
     )`,
    [sessionId, deploymentId, agentId, JSON.stringify({ sessionId, agentId, status: "closed" })],
  );
  await db.query(
    `insert into session_transcript(
       session_id, sequence, message_id, role, payload, ui_visible, created_at
     ) values ($1, 1, $2, 'user', $3::jsonb, true, now() - interval '60 days')`,
    [sessionId, randomUUID(), JSON.stringify({ id: randomUUID(), role: "user", content: "old" })],
  );
  await db.query(
    `insert into runs(id, tenant_id, principal_id, session_id, agent_id, agent_version_id, status, input)
     values ($1, 'tenant-r', 'principal-r', $2, $3, $4, 'completed', '{}'::jsonb)`,
    [runId, sessionId, agentId, versionId],
  );
  await db.query(
    `insert into run_events(tenant_id, run_id, session_id, type, data, created_at)
     values ('tenant-r', $1, $2, 'run.completed', '{}'::jsonb, now() - interval '60 days')`,
    [runId, sessionId],
  );
  await db.query(
    `insert into approval_requests(
       id, tenant_id, run_id, request_id, call_id, tool_name, source, risk,
       fingerprint, reason, policy_mode, status, created_at
     ) values ($1, 'tenant-r', $2, 'req-r', 'call-r', 'echo', 'custom', 'read',
       'fingerprint', 'approved', 'ask', 'approved', now() - interval '60 days')`,
    [randomUUID(), runId],
  );
  await db.query(
    `insert into outbox_jobs(tenant_id, run_id, status, updated_at)
     values ('tenant-r', $1, 'done', now() - interval '60 days')`,
    [runId],
  );
  await db.query(
    `insert into run_idempotency(tenant_id, scope, key, run_id, created_at)
     values ('tenant-r', 'scope', 'old-key', $1, now() - interval '60 days')`,
    [runId],
  );
  await db.query(
    `insert into tool_effects(tenant_id, scope, key, status, updated_at)
     values ('tenant-r', 'tool', 'old', 'completed', now() - interval '60 days')`,
  );
  await db.query(
    `insert into audit_log(tenant_id, principal_id, action, resource_type, created_at)
     values ('tenant-r', 'principal-r', 'old.action', 'test', now() - interval '60 days')`,
  );
}

describe("retention", () => {
  it("deletes terminal data older than the retention window", async () => {
    await seedOldData();
    const counts = await runRetention(db, 30);
    expect(counts.messages).toBe(1);
    expect(counts.runEvents).toBe(1);
    expect(counts.approvals).toBe(1);
    expect(counts.outboxJobs).toBe(1);
    expect(counts.toolEffects).toBe(1);
    // The recent run keeps its session alive even though the chat is closed.
    expect(counts.sessions).toBe(0);
    expect(counts.auditLog).toBe(1);
    expect(counts.idempotency).toBe(1);
    expect(counts.runs).toBe(0);
    const run = await db.one(`select 1 from runs where tenant_id = 'tenant-r'`);
    expect(run).toBeDefined();
  });

  it("supports dry-run without deleting", async () => {
    await seedOldData();
    const counts = await runRetention(db, 30, { dryRun: true });
    expect(counts.messages).toBe(1);
    expect(counts.idempotency).toBe(1);
    const transcript = await db.one(`select 1 from session_transcript`);
    expect(transcript).toBeDefined();
    const idempotency = await db.one(`select 1 from run_idempotency`);
    expect(idempotency).toBeDefined();
  });

  it("deletes terminal runs past the cutoff", async () => {
    await seedOldData();
    await db.query(
      `update runs set updated_at = now() - interval '60 days' where tenant_id = 'tenant-r'`,
    );
    const counts = await runRetention(db, 30);
    expect(counts.runs).toBe(1);
    expect(counts.sessions).toBe(1);
    const run = await db.one(`select 1 from runs where tenant_id = 'tenant-r'`);
    expect(run).toBeUndefined();
  });

  it("skips tenants under legal hold", async () => {
    await seedOldData();
    await db.query(`update tenants set legal_hold = true where id = 'tenant-r'`);
    const counts = await runRetention(db, 30);
    expect(counts.messages).toBe(0);
    expect(counts.runEvents).toBe(0);
    expect(counts.sessions).toBe(0);
    expect(counts.auditLog).toBe(0);
    const transcript = await db.one(`select 1 from session_transcript`);
    expect(transcript).toBeDefined();
  });
});

describe("retentionForTenant", () => {
  it("deletes terminal runs and related rows before the cutoff", async () => {
    await seedOldData();
    const result = await retentionForTenant(db, "tenant-r", new Date());
    expect(result.runs).toBe(1);
    const run = await db.one(`select 1 from runs where tenant_id = 'tenant-r'`);
    expect(run).toBeUndefined();
    const events = await db.query(`select 1 from run_events where tenant_id = 'tenant-r'`);
    expect(events).toHaveLength(0);
  });
});
