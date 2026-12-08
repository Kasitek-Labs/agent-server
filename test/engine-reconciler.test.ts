import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { EngineReconciler, type EngineExecutionReader } from "../packages/core/src/engine-reconciler.js";
import { EngineApiError } from "../packages/core/src/engine-client.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for engine reconciler tests");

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

async function seedRun(options: { status?: string; outboxStatus?: string } = {}): Promise<string> {
  const agentId = randomUUID();
  const versionId = randomUUID();
  const deploymentId = randomUUID();
  const conversationId = randomUUID();
  const runId = randomUUID();
  await db.query(`insert into tenants(id, name) values ('tenant-a', 'Tenant A')`);
  await db.query(
    `insert into principals(id, tenant_id, name) values ('principal-a', 'tenant-a', 'Principal A')`,
  );
  await db.query(`insert into agents(id, tenant_id, name) values ($1, 'tenant-a', 'reconciler-agent')`, [agentId]);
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
    `insert into runs(id, tenant_id, principal_id, session_id, agent_id, agent_version_id, status, input)
     values ($1, 'tenant-a', 'principal-a', $2, $3, $4, $5, $6::jsonb)`,
    [
      runId,
      conversationId,
      agentId,
      versionId,
      options.status ?? "running",
      JSON.stringify({ prompt: "work" }),
    ],
  );
  const job = await db.one<{ id: string }>(
    `insert into outbox_jobs(tenant_id, run_id, status) values ('tenant-a', $1, $2) returning id`,
    [runId, options.outboxStatus ?? "done"],
  );
  expect(job).toBeTruthy();
  return runId;
}

class FakeReader implements EngineExecutionReader {
  readonly results = new Map<string, { status: string } | Error>();

  async get(id: string): Promise<{ status: string }> {
    const result = this.results.get(id);
    if (result instanceof Error) throw result;
    return result ?? { status: "running" };
  }
}

describe("engine reconciler", () => {
  it("marks a server run failed when the engine is failed", async () => {
    const runId = await seedRun();
    const reader = new FakeReader();
    reader.results.set(runId, { status: "failed" });
    const reconciler = new EngineReconciler(db, reader);

    expect(await reconciler.runOnce()).toBe(1);
    const run = await db.one<{ status: string; error: { code: string } }>(
      `select status, error from runs where id = $1`,
      [runId],
    );
    expect(run?.status).toBe("failed");
    expect(run?.error.code).toBe("ENGINE_EXECUTION_FAILED");
  });

  it("marks a server run cancelled when the engine is cancelled", async () => {
    const runId = await seedRun();
    const reader = new FakeReader();
    reader.results.set(runId, { status: "cancelled" });
    const reconciler = new EngineReconciler(db, reader);

    expect(await reconciler.runOnce()).toBe(1);
    const run = await db.one<{ status: string }>(`select status from runs where id = $1`, [runId]);
    expect(run?.status).toBe("cancelled");
  });

  it("leaves non-terminal runs alone", async () => {
    const runId = await seedRun();
    const reader = new FakeReader();
    reader.results.set(runId, { status: "running" });
    const reconciler = new EngineReconciler(db, reader);

    expect(await reconciler.runOnce()).toBe(0);
    const run = await db.one<{ status: string }>(`select status from runs where id = $1`, [runId]);
    expect(run?.status).toBe("running");
  });

  it("fails a dispatched run when the engine execution is missing", async () => {
    const runId = await seedRun({ outboxStatus: "done" });
    const reader = new FakeReader();
    reader.results.set(runId, new EngineApiError(404, "not found"));
    const reconciler = new EngineReconciler(db, reader);

    expect(await reconciler.runOnce()).toBe(1);
    const run = await db.one<{ status: string; error: { code: string } }>(
      `select status, error from runs where id = $1`,
      [runId],
    );
    expect(run?.status).toBe("failed");
    expect(run?.error.code).toBe("ENGINE_EXECUTION_MISSING");
  });

  it("does not fail an undispatched run", async () => {
    const runId = await seedRun({ status: "queued", outboxStatus: "pending" });
    const reader = new FakeReader();
    reader.results.set(runId, new EngineApiError(404, "not found"));
    const reconciler = new EngineReconciler(db, reader);

    expect(await reconciler.runOnce()).toBe(0);
    const run = await db.one<{ status: string }>(`select status from runs where id = $1`, [runId]);
    expect(run?.status).toBe("queued");
  });
});
