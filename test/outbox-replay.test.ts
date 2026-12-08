import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { replayOutboxJob } from "../packages/core/src/outbox-replay.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for outbox replay tests");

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

async function seedFailedJob(): Promise<{ runId: string; jobId: string }> {
  const agentId = randomUUID();
  const versionId = randomUUID();
  const deploymentId = randomUUID();
  const conversationId = randomUUID();
  const runId = randomUUID();
  await db.query(`insert into tenants(id, name) values ('tenant-a', 'Tenant A')`);
  await db.query(
    `insert into principals(id, tenant_id, name) values ('principal-a', 'tenant-a', 'Principal A')`,
  );
  await db.query(`insert into agents(id, tenant_id, name) values ($1, 'tenant-a', 'replay-agent')`, [agentId]);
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
    `insert into sessions(session_id, tenant_id, kind, visibility, root_session_id, deployment_id, active_agent_id, descriptor)
     values ($1, 'tenant-a', 'root', 'user', $1, $2, $3, jsonb_build_object('sessionId', $1::text, 'agentId', $3::text, 'status', 'idle'))`,
    [conversationId, deploymentId, agentId],
  );
  await db.query(
    `insert into runs(id, tenant_id, principal_id, session_id, agent_id, agent_version_id, status, input, error)
     values ($1, 'tenant-a', 'principal-a', $2, $3, $4, 'failed', $5::jsonb, $6::jsonb)`,
    [
      runId,
      conversationId,
      agentId,
      versionId,
      JSON.stringify({ prompt: "work" }),
      JSON.stringify({ code: "ENGINE_SUBMIT_FAILED" }),
    ],
  );
  const job = await db.one<{ id: string }>(
    `insert into outbox_jobs(tenant_id, run_id, status, attempts)
     values ('tenant-a', $1, 'failed', 8) returning id`,
    [runId],
  );
  return { runId, jobId: job!.id };
}

describe("outbox replay", () => {
  it("requeues a failed job and run", async () => {
    const { runId, jobId } = await seedFailedJob();
    const result = await replayOutboxJob(db, jobId);
    expect(result.runId).toBe(runId);

    const job = await db.one<{ status: string; attempts: number }>(
      `select status, attempts from outbox_jobs where id = $1`,
      [jobId],
    );
    expect(job).toEqual({ status: "pending", attempts: 0 });
    const run = await db.one<{ status: string; error: unknown }>(
      `select status, error from runs where id = $1`,
      [runId],
    );
    expect(run?.status).toBe("queued");
    expect(run?.error).toBeNull();
  });

  it("rejects an unknown job", async () => {
    await expect(replayOutboxJob(db, "999999")).rejects.toThrow(/Unknown outbox job/);
  });
});
