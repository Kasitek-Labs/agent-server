import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createScriptedModelAdapter } from "@kasitek/agent-runtime";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { LocalWorker } from "../apps/worker/src/worker.js";
import { LocalRunExecutor } from "../packages/core/src/executor.js";
import type { ServerConfig } from "../packages/core/src/config.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for worker tests");

let db: Database;

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-a",
  principalId: "principal-a",
  executionMode: "queue",
  model: { apiKey: "", model: "scripted" },
  workerId: "test-worker",
  rateLimitPerMinute: 1000,
};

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

async function seedRun(): Promise<{ runId: string; jobId: string }> {
  const agentId = randomUUID();
  const versionId = randomUUID();
  const deploymentId = randomUUID();
  const conversationId = randomUUID();
  const runId = randomUUID();
  await db.query(`insert into tenants(id, name) values ('tenant-a', 'Tenant A')`);
  await db.query(
    `insert into principals(id, tenant_id, name) values ('principal-a', 'tenant-a', 'Principal A')`,
  );
  await db.query(`insert into agents(id, tenant_id, name) values ($1, 'tenant-a', 'worker-agent')`, [agentId]);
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
     values ($1, 'tenant-a', 'principal-a', $2, $3, $4, 'accepted', $5::jsonb)`,
    [runId, conversationId, agentId, versionId, JSON.stringify({ prompt: "work" })],
  );
  const job = await db.one<{ id: string }>(
    `insert into outbox_jobs(tenant_id, run_id) values ('tenant-a', $1) returning id`,
    [runId],
  );
  return { runId, jobId: job!.id };
}

function realExecutor(): LocalRunExecutor {
  return new LocalRunExecutor({
    db,
    config,
    modelFactory: () => createScriptedModelAdapter([{ content: "worker result" }]),
  });
}

describe("local worker durability", () => {
  it("reclaims an expired lease from a killed worker and completes the run", async () => {
    const { runId, jobId } = await seedRun();
    await db.query(
      `update outbox_jobs
       set status = 'running', attempts = 1, lease_owner = 'dead-worker',
           lease_expires_at = now() - interval '5 minutes'
       where id = $1`,
      [jobId],
    );
    await db.query(`update runs set status = 'running' where id = $1`, [runId]);

    const spans: string[] = [];
    const tracer = {
      startSpan(name: string) {
        spans.push(name);
        return { setAttribute() {}, end() {} };
      },
    };
    const worker = new LocalWorker(db, realExecutor(), "recovery-worker", tracer);
    expect(await worker.reclaimExpiredLeases()).toBe(1);
    const reclaimed = await db.one<{ status: string }>(`select status from runs where id = $1`, [runId]);
    expect(reclaimed?.status).toBe("retrying");

    expect(await worker.runOnce()).toBe(true);
    const run = await db.one<{ status: string; output: { output: string } }>(
      `select status, output from runs where id = $1`,
      [runId],
    );
    expect(run?.status).toBe("completed");
    expect(run?.output.output).toBe("worker result");
    const job = await db.one<{ status: string; lease_owner: string | null }>(
      `select status, lease_owner from outbox_jobs where id = $1`,
      [jobId],
    );
    expect(job?.status).toBe("done");
    expect(job?.lease_owner).toBeNull();
    expect(spans).toContain("worker.job");
  });

  it("serializes queued runs within the same session", async () => {
    const agentId = randomUUID();
    const versionId = randomUUID();
    const deploymentId = randomUUID();
    const sessionId = randomUUID();
    const firstRun = randomUUID();
    const secondRun = randomUUID();
    await db.query(`insert into tenants(id, name) values ('tenant-a', 'Tenant A')`);
    await db.query(`insert into principals(id, tenant_id, name) values ('principal-a', 'tenant-a', 'P')`);
    await db.query(`insert into agents(id, tenant_id, name) values ($1, 'tenant-a', 'queue-agent')`, [agentId]);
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
      [sessionId, deploymentId, agentId],
    );
    for (const [runId, offset] of [[firstRun, "2 seconds"], [secondRun, "1 second"]] as const) {
      await db.query(
        `insert into runs(
           id, tenant_id, principal_id, session_id,
           agent_id, agent_version_id, status, input, created_at
         ) values ($1, 'tenant-a', 'principal-a', $2, $3, $4, 'queued', $5::jsonb, now() - $6::interval)`,
        [runId, sessionId, agentId, versionId, JSON.stringify({ prompt: "work" }), offset],
      );
      await db.query(`insert into outbox_jobs(tenant_id, run_id) values ('tenant-a', $1)`, [runId]);
    }
    const started: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const stub = {
      async executeRun(runId: string) {
        started.push(runId);
        await gate;
        await db.query(`update runs set status = 'completed', updated_at = now() where id = $1`, [runId]);
      },
      async resumeRun() {},
      async cancelRun() {},
    };
    const workerA = new LocalWorker(db, stub as never, "fifo-a");
    const workerB = new LocalWorker(db, stub as never, "fifo-b");
    const firstDone = workerA.runOnce();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(await workerB.runOnce()).toBe(false);
    expect(started).toEqual([firstRun]);
    const pending = await db.query<{ run_id: string; status: string }>(
      `select run_id, status from outbox_jobs where run_id in ($1, $2) order by id`,
      [firstRun, secondRun],
    );
    expect(pending.map((row) => row.status)).toEqual(["running", "pending"]);
    release();
    await firstDone;
  });

  it("rejects a stale claim before it can commit", async () => {
    const { runId, jobId } = await seedRun();
    const stale = new LocalRunExecutor({
      db,
      config,
      modelFactory: () => createScriptedModelAdapter([{ content: "stale result" }]),
    });
    await db.query(
      `update outbox_jobs
       set status = 'running', attempts = 2, lease_owner = 'worker-b',
           lease_expires_at = now() + interval '30 seconds'
       where id = $1`,
      [jobId],
    );
    await expect(
      stale.executeRun(runId, undefined, {
        claim: { jobId, workerId: "worker-a", attempt: 1 },
      }),
    ).rejects.toThrow(/no longer owns/);
    const run = await db.one<{ status: string }>(`select status from runs where id = $1`, [runId]);
    expect(run?.status).toBe("accepted");
  });

  it("aborts a running job when cancellation is recorded by another process", async () => {
    const { runId, jobId } = await seedRun();
    const executor = new LocalRunExecutor({
      db,
      config,
      modelFactory: () => createScriptedModelAdapter([{ content: "slow", delayMs: 1_500 }]),
    });
    const worker = new LocalWorker(db, executor, "cancel-worker");
    const running = worker.runOnce();
    await new Promise((resolve) => setTimeout(resolve, 150));
    await db.query(`update runs set status = 'cancelled', updated_at = now() where id = $1`, [runId]);
    await db.query(
      `update outbox_jobs
       set status = 'cancelled', lease_owner = null, lease_expires_at = null, updated_at = now()
       where id = $1`,
      [jobId],
    );
    expect(await running).toBe(true);
    const run = await db.one<{ status: string }>(`select status from runs where id = $1`, [runId]);
    expect(run?.status).toBe("cancelled");
    const job = await db.one<{ status: string }>(`select status from outbox_jobs where id = $1`, [jobId]);
    expect(job?.status).toBe("cancelled");
  });

  it("does not let a worker whose lease was reassigned commit", async () => {
    const { runId, jobId } = await seedRun();
    const executor = new LocalRunExecutor({
      db,
      config,
      modelFactory: () => createScriptedModelAdapter([{ content: "reassigned", delayMs: 1_500 }]),
    });
    const worker = new LocalWorker(db, executor, "worker-a");
    const running = worker.runOnce();
    await new Promise((resolve) => setTimeout(resolve, 150));
    await db.query(
      `update outbox_jobs
       set lease_owner = 'worker-b', attempts = 2,
           lease_expires_at = now() + interval '30 seconds', updated_at = now()
       where id = $1`,
      [jobId],
    );
    expect(await running).toBe(true);
    const run = await db.one<{ status: string }>(`select status from runs where id = $1`, [runId]);
    expect(run?.status).not.toBe("completed");
    const job = await db.one<{ status: string; lease_owner: string }>(
      `select status, lease_owner from outbox_jobs where id = $1`,
      [jobId],
    );
    expect(job).toMatchObject({ status: "running", lease_owner: "worker-b" });
  });

  it("gracefully drains the active job on shutdown", async () => {
    const { runId, jobId } = await seedRun();
    let finished = false;
    const stub = {
      async executeRun(id: string) {
        await new Promise((resolve) => setTimeout(resolve, 150));
        await db.query(`update runs set status = 'completed', updated_at = now() where id = $1`, [id]);
        finished = true;
      },
    } as unknown as LocalRunExecutor;
    const worker = new LocalWorker(db, stub, "draining-worker");
    const running = worker.runOnce();
    await new Promise((resolve) => setTimeout(resolve, 30));
    const claimed = await db.one<{ lease_owner: string }>(
      `select lease_owner from outbox_jobs where id = $1`,
      [jobId],
    );
    expect(claimed?.lease_owner).toBe("draining-worker");
    await worker.stop();
    expect(await running).toBe(true);
    expect(finished).toBe(true);
    const job = await db.one<{ status: string; lease_owner: string | null }>(
      `select status, lease_owner from outbox_jobs where id = $1`,
      [jobId],
    );
    expect(job?.status).toBe("done");
    expect(job?.lease_owner).toBeNull();
    expect(await worker.runOnce()).toBe(false);
    const run = await db.one<{ status: string }>(`select status from runs where id = $1`, [runId]);
    expect(run?.status).toBe("completed");
  });

  it("moves a failed run to retrying with a durable event", async () => {
    const { runId, jobId } = await seedRun();
    const stub = {
      async executeRun(id: string) {
        await db.query(`update runs set status = 'failed', updated_at = now() where id = $1`, [id]);
      },
    } as unknown as LocalRunExecutor;
    const worker = new LocalWorker(db, stub, "retry-worker");
    expect(await worker.runOnce()).toBe(true);
    const run = await db.one<{ status: string }>(`select status from runs where id = $1`, [runId]);
    expect(run?.status).toBe("retrying");
    const job = await db.one<{ status: string; available_at: Date }>(
      `select status, available_at from outbox_jobs where id = $1`,
      [jobId],
    );
    expect(job?.status).toBe("pending");
    const event = await db.one<{ type: string; data: { reason: string } }>(
      `select type, data from run_events where run_id = $1 and type = 'run.retrying'`,
      [runId],
    );
    expect(event?.data.reason).toBe("run_failed");
  });

  it("moves a terminal failure to the dead-letter state", async () => {
    const { runId, jobId } = await seedRun();
    await db.query(`update outbox_jobs set attempts = 2 where id = $1`, [jobId]);
    const stub = {
      async executeRun() {
        throw new Error("poison job");
      },
    } as unknown as LocalRunExecutor;
    const worker = new LocalWorker(db, stub, "dead-worker");
    expect(await worker.runOnce()).toBe(true);
    const job = await db.one<{ status: string }>(`select status from outbox_jobs where id = $1`, [jobId]);
    expect(job?.status).toBe("dead");
    const run = await db.one<{ status: string; error: { code: string } }>(
      `select status, error from runs where id = $1`,
      [runId],
    );
    expect(run?.status).toBe("failed");
    expect(run?.error.code).toBe("DEAD_LETTER");
  });

  it("releases the claim when graceful shutdown times out", async () => {
    const { jobId } = await seedRun();
    const stub = {
      executeRun: () => new Promise<void>(() => undefined),
    } as unknown as LocalRunExecutor;
    const worker = new LocalWorker(db, stub, "stuck-worker");
    const running = worker.runOnce();
    await new Promise((resolve) => setTimeout(resolve, 30));
    await worker.stop(50);
    const job = await db.one<{ status: string; lease_owner: string | null }>(
      `select status, lease_owner from outbox_jobs where id = $1`,
      [jobId],
    );
    expect(job?.status).toBe("pending");
    expect(job?.lease_owner).toBeNull();
    void running;
  });
});
