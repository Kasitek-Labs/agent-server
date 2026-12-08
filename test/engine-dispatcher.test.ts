import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { EngineDispatcher, type EngineSubmitter } from "../packages/core/src/engine-dispatcher.js";
import { EngineApiError } from "../packages/core/src/engine-client.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for engine dispatcher tests");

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

async function seedRun(options: { limits?: Record<string, unknown>; parentRunId?: string } = {}): Promise<{ runId: string; jobId: string }> {
  const agentId = randomUUID();
  const versionId = randomUUID();
  const deploymentId = randomUUID();
  const conversationId = randomUUID();
  const runId = randomUUID();
  await db.query(`insert into tenants(id, name) values ('tenant-a', 'Tenant A')`);
  await db.query(
    `insert into principals(id, tenant_id, name) values ('principal-a', 'tenant-a', 'Principal A')`,
  );
  await db.query(`insert into agents(id, tenant_id, name) values ($1, 'tenant-a', 'dispatcher-agent')`, [agentId]);
  await db.query(
    `insert into agent_versions(id, agent_id, version, config, config_hash)
     values ($1, $2, 1, $3::jsonb, 'hash')`,
    [
      versionId,
      agentId,
      JSON.stringify({
        instructions: "Work.",
        model: { model: "scripted" },
        ...(options.limits ? { limits: options.limits } : {}),
      }),
    ],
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
    `insert into runs(id, tenant_id, principal_id, session_id, agent_id, agent_version_id, status, input, parent_run_id, root_run_id, depth)
     values ($1, 'tenant-a', 'principal-a', $2, $3, $4, 'queued', $5::jsonb, $6, $6, $7)`,
    [
      runId,
      conversationId,
      agentId,
      versionId,
      JSON.stringify({ prompt: "work" }),
      options.parentRunId ?? null,
      options.parentRunId ? 1 : 0,
    ],
  );
  const job = await db.one<{ id: string }>(
    `insert into outbox_jobs(tenant_id, run_id) values ('tenant-a', $1) returning id`,
    [runId],
  );
  return { runId, jobId: job!.id };
}

class RecordingSubmitter implements EngineSubmitter {
  readonly calls: Array<{
    executionId: string;
    runId: string;
    budget?: { max_tokens?: number; max_cost_micros?: number };
    workloadVersion?: string;
  }> = [];
  readonly childCalls: Array<{
    parentExecutionId: string;
    executionId: string;
    runId: string;
    budget?: { max_tokens?: number; max_cost_micros?: number };
    workloadVersion?: string;
  }> = [];
  readonly contracts: Array<{
    workload: string;
    version: string;
    dynamicKeys?: boolean;
    allowedKinds?: string[];
  }> = [];
  readonly reservedChildCalls: Array<{
    parentExecutionId: string;
    executionId: string;
    runId: string;
    budget: { max_tokens?: number; max_cost_micros?: number };
    workloadVersion?: string;
  }> = [];
  results: Array<Error | undefined> = [];
  childError?: Error;

  async submit(
    executionId: string,
    runId: string,
    budget?: { max_tokens?: number; max_cost_micros?: number },
    workloadVersion?: string,
  ): Promise<unknown> {
    this.calls.push({
      executionId,
      runId,
      ...(budget ? { budget } : {}),
      ...(workloadVersion ? { workloadVersion } : {}),
    });
    const result = this.results.shift();
    if (result) throw result;
    return { id: executionId };
  }

  async submitChild(
    parentExecutionId: string,
    executionId: string,
    runId: string,
    budget?: { max_tokens?: number; max_cost_micros?: number },
    workloadVersion?: string,
  ): Promise<unknown> {
    this.childCalls.push({
      parentExecutionId,
      executionId,
      runId,
      ...(budget ? { budget } : {}),
      ...(workloadVersion ? { workloadVersion } : {}),
    });
    if (this.childError) throw this.childError;
    return { id: executionId };
  }

  async registerContract(
    workload: string,
    version: string,
    contract: {
      dynamic_keys?: boolean;
      allowed_kinds?: string[];
    },
  ): Promise<unknown> {
    this.contracts.push({
      workload,
      version,
      ...(contract.dynamic_keys ? { dynamicKeys: true } : {}),
      ...(contract.allowed_kinds ? { allowedKinds: contract.allowed_kinds } : {}),
    });
    return {};
  }

  async submitChildReserved(
    parentExecutionId: string,
    executionId: string,
    runId: string,
    budget: { max_tokens?: number; max_cost_micros?: number },
    workloadVersion?: string,
  ): Promise<unknown> {
    this.reservedChildCalls.push({
      parentExecutionId,
      executionId,
      runId,
      budget,
      ...(workloadVersion ? { workloadVersion } : {}),
    });
    return { id: executionId };
  }
}

async function makeJobReady(jobId: string): Promise<void> {
  await db.query(
    `update outbox_jobs set available_at = now(), updated_at = now() where id = $1`,
    [jobId],
  );
}

describe("engine dispatcher", () => {
  it("submits a pending outbox row and marks it done", async () => {
    const { runId, jobId } = await seedRun();
    const submitter = new RecordingSubmitter();
    const dispatcher = new EngineDispatcher(db, submitter, "dispatcher-1");

    expect(await dispatcher.runOnce()).toBe(true);
    expect(await dispatcher.runOnce()).toBe(false);
    expect(submitter.calls).toEqual([
      { executionId: runId, runId, workloadVersion: "1" },
    ]);
    expect(submitter.contracts[0]).toMatchObject({
      workload: "agent-run",
      version: "1",
      dynamicKeys: true,
      allowedKinds: expect.arrayContaining(["model", "tool", "approval"]),
    });
    const job = await db.one<{ status: string; lease_owner: string | null }>(
      `select status, lease_owner from outbox_jobs where id = $1`,
      [jobId],
    );
    expect(job).toEqual({ status: "done", lease_owner: null });
  });

  it("retries transient submission failures with backoff", async () => {
    const { runId, jobId } = await seedRun();
    const submitter = new RecordingSubmitter();
    submitter.results = [new Error("network"), new Error("network"), undefined];
    const dispatcher = new EngineDispatcher(db, submitter, "dispatcher-1", { maxAttempts: 3 });

    expect(await dispatcher.runOnce()).toBe(true);
    expect(submitter.calls).toHaveLength(1);
    expect(await dispatcher.runOnce()).toBe(false);

    await makeJobReady(jobId);
    expect(await dispatcher.runOnce()).toBe(true);
    expect(submitter.calls).toHaveLength(2);
    expect(await dispatcher.runOnce()).toBe(false);

    await makeJobReady(jobId);
    expect(await dispatcher.runOnce()).toBe(true);
    expect(submitter.calls).toHaveLength(3);
    const job = await db.one<{ status: string; attempts: number }>(
      `select status, attempts from outbox_jobs where id = $1`,
      [jobId],
    );
    expect(job).toEqual({ status: "done", attempts: 3 });
    const run = await db.one<{ status: string }>(`select status from runs where id = $1`, [runId]);
    expect(run?.status).toBe("queued");
  });

  it("fails the job and run on a terminal engine error", async () => {
    const { runId, jobId } = await seedRun();
    const submitter = new RecordingSubmitter();
    submitter.results = [new EngineApiError(400, "bad request")];
    const dispatcher = new EngineDispatcher(db, submitter, "dispatcher-1");

    expect(await dispatcher.runOnce()).toBe(true);
    const job = await db.one<{ status: string }>(
      `select status from outbox_jobs where id = $1`,
      [jobId],
    );
    expect(job?.status).toBe("dead");
    const run = await db.one<{ status: string; error: { code: string } }>(
      `select status, error from runs where id = $1`,
      [runId],
    );
    expect(run?.status).toBe("failed");
    expect(run?.error.code).toBe("ENGINE_SUBMIT_FAILED");
  });

  it("reclaims an expired dispatcher lease", async () => {
    const { jobId } = await seedRun();
    await db.query(
      `update outbox_jobs
       set status = 'running', attempts = 1, lease_owner = 'dead-dispatcher',
           lease_expires_at = now() - interval '1 minute'
       where id = $1`,
      [jobId],
    );
    const dispatcher = new EngineDispatcher(db, new RecordingSubmitter(), "dispatcher-1");
    expect(await dispatcher.reclaimExpiredLeases()).toBe(1);
    const job = await db.one<{ status: string; lease_owner: string | null }>(
      `select status, lease_owner from outbox_jobs where id = $1`,
      [jobId],
    );
    expect(job).toEqual({ status: "pending", lease_owner: null });
  });

  it("maps agent limits to an engine budget on submit", async () => {
    const { runId } = await seedRun({
      limits: { maxTotalTokens: 1000, maxCostUsd: 2.5 },
    });
    const submitter = new RecordingSubmitter();
    const dispatcher = new EngineDispatcher(db, submitter, "dispatcher-1");

    expect(await dispatcher.runOnce()).toBe(true);
    expect(submitter.calls[0]?.runId).toBe(runId);
    expect(submitter.calls[0]?.budget).toEqual({
      max_tokens: 1000,
      max_cost_micros: 2_500_000,
    });
  });


  it("dispatches a child run through the parent execution", async () => {
    const { runId } = await seedRun({ parentRunId: "parent-run" });
    const submitter = new RecordingSubmitter();
    const dispatcher = new EngineDispatcher(db, submitter, "dispatcher-1");

    expect(await dispatcher.runOnce()).toBe(true);
    expect(submitter.calls).toHaveLength(0);
    expect(submitter.childCalls).toEqual([
      {
        parentExecutionId: "parent-run",
        executionId: runId,
        runId,
        workloadVersion: "1",
      },
    ]);
  });


  it("routes a run to its tenant-specific engine submitter", async () => {
    const { runId } = await seedRun();
    const tenantA = new RecordingSubmitter();
    const tenantB = new RecordingSubmitter();
    const dispatcher = new EngineDispatcher(
      db,
      (tenantId) => (tenantId === "tenant-a" ? tenantA : tenantB),
      "dispatcher-1",
    );

    expect(await dispatcher.runOnce()).toBe(true);
    expect(tenantA.calls[0]?.runId).toBe(runId);
    expect(tenantB.calls).toHaveLength(0);
  });


  it("reserves parent budget for a budgeted child run", async () => {
    const { runId } = await seedRun({
      parentRunId: "parent-run",
      limits: { maxTotalTokens: 25 },
    });
    const submitter = new RecordingSubmitter();
    const dispatcher = new EngineDispatcher(db, submitter, "dispatcher-1");

    expect(await dispatcher.runOnce()).toBe(true);
    expect(submitter.childCalls).toHaveLength(0);
    expect(submitter.reservedChildCalls).toEqual([
      {
        parentExecutionId: "parent-run",
        executionId: runId,
        runId,
        budget: { max_tokens: 25 },
        workloadVersion: "1",
      },
    ]);
  });


  it("submits a standalone run when the session parent is terminal", async () => {
    const { runId, jobId } = await seedRun({ parentRunId: "parent-run" });
    const submitter = new RecordingSubmitter();
    submitter.childError = new EngineApiError(409, "parent is terminal");
    const dispatcher = new EngineDispatcher(db, submitter, "dispatcher-1");

    expect(await dispatcher.runOnce()).toBe(true);
    expect(submitter.childCalls).toEqual([
      {
        parentExecutionId: "parent-run",
        executionId: runId,
        runId,
        workloadVersion: "1",
      },
    ]);
    expect(submitter.calls).toEqual([{ executionId: runId, runId, workloadVersion: "1" }]);
    const job = await db.one<{ status: string }>(
      `select status from outbox_jobs where id = $1`,
      [jobId],
    );
    expect(job?.status).toBe("done");
    const run = await db.one<{ status: string }>(`select status from runs where id = $1`, [runId]);
    expect(run?.status).toBe("queued");
  });

});
