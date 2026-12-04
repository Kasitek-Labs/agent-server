import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { ApprovalDispatcher } from "../packages/core/src/approval-dispatcher.js";
import type { EngineExecution } from "../packages/core/src/engine-client.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for approval dispatcher tests");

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

async function seedWaitingRun(): Promise<{ runId: string; outboxId: string }> {
  const agentId = randomUUID();
  const versionId = randomUUID();
  const deploymentId = randomUUID();
  const conversationId = randomUUID();
  const runId = randomUUID();
  await db.query(`insert into tenants(id, name) values ('tenant-a', 'A')`);
  await db.query(`insert into principals(id, tenant_id, name) values ('principal-a', 'tenant-a', 'P')`);
  await db.query(`insert into agents(id, tenant_id, name) values ($1, 'tenant-a', 'agent')`, [agentId]);
  await db.query(
    `insert into agent_versions(id, agent_id, version, config, config_hash)
     values ($1, $2, 1, $3::jsonb, 'hash')`,
    [versionId, agentId, JSON.stringify({ instructions: "x", model: { model: "scripted" } })],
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
    `insert into runs(id, tenant_id, principal_id, conversation_id, agent_id, agent_version_id, status, input, pending_approval)
     values ($1, 'tenant-a', 'principal-a', $2, $3, $4, 'waiting', $5::jsonb, $6::jsonb)`,
    [
      runId,
      conversationId,
      agentId,
      versionId,
      JSON.stringify({ prompt: "x" }),
      JSON.stringify({ opId: "op-1", toolName: "charge" }),
    ],
  );
  await db.query(
    `insert into run_approvals(id, tenant_id, run_id, status, request)
     values ($1, 'tenant-a', $2, 'approved', $3::jsonb)`,
    [randomUUID(), runId, JSON.stringify({ opId: "op-1", toolName: "charge" })],
  );
  const outbox = await db.one<{ id: string }>(
    `insert into approval_outbox(tenant_id, run_id, op_id, decision)
     values ('tenant-a', $1, 'op-1', $2::jsonb) returning id`,
    [runId, JSON.stringify({ approved: true })],
  );
  return { runId, outboxId: outbox!.id };
}

function fakeClient(options: { failTimes?: number } = {}) {
  let failures = options.failTimes ?? 0;
  let resolutions = 0;
  return {
    get resolved() { return resolutions; },
    async get(id: string): Promise<EngineExecution> {
      return {
        id,
        status: "waiting",
        input: null,
        wait: { id: "wait-1" },
      } as EngineExecution;
    },
    async resolveWait() {
      if (failures > 0) {
        failures -= 1;
        throw new Error("engine unavailable");
      }
      resolutions += 1;
      return {};
    },
  };
}

describe("ApprovalDispatcher", () => {
  it("retries a failed engine wait resolution and then completes", async () => {
    const { runId, outboxId } = await seedWaitingRun();
    const client = fakeClient({ failTimes: 1 });
    const dispatcher = new ApprovalDispatcher(db, () => client, "test", { maxAttempts: 3 });
    expect(await dispatcher.runOnce()).toBe(true);
    let row = await db.one<{ status: string; attempts: number }>(
      `select status, attempts from approval_outbox where id = $1`,
      [outboxId],
    );
    expect(row).toMatchObject({ status: "pending", attempts: 1 });
    await db.query(`update approval_outbox set available_at = now() where id = $1`, [outboxId]);
    expect(await dispatcher.runOnce()).toBe(true);
    row = await db.one<{ status: string }>(`select status from approval_outbox where id = $1`, [outboxId]);
    expect(row?.status).toBe("done");
    expect(client.resolved).toBe(1);
    const event = await db.one<{ type: string }>(
      `select type from run_events where run_id = $1 and type = 'run.approval_resolved'`,
      [runId],
    );
    expect(event?.type).toBe("run.approval_resolved");
  });

  it("fails the run after the maximum attempts", async () => {
    const { runId, outboxId } = await seedWaitingRun();
    const dispatcher = new ApprovalDispatcher(db, () => fakeClient({ failTimes: 99 }), "test", {
      maxAttempts: 2,
    });
    await dispatcher.runOnce();
    await db.query(`update approval_outbox set available_at = now() where id = $1`, [outboxId]);
    await dispatcher.runOnce();
    const row = await db.one<{ status: string; last_error: string }>(
      `select status, last_error from approval_outbox where id = $1`,
      [outboxId],
    );
    expect(row?.status).toBe("failed");
    expect(row?.last_error).toContain("engine unavailable");
    const run = await db.one<{ status: string; error: { code: string } }>(
      `select status, error from runs where id = $1`,
      [runId],
    );
    expect(run?.status).toBe("failed");
    expect(run?.error.code).toBe("APPROVAL_RESOLUTION_FAILED");
  });

  it("reclaims a stale running entry", async () => {
    const { outboxId } = await seedWaitingRun();
    await db.query(
      `update approval_outbox
       set status = 'running', attempts = 1, updated_at = now() - interval '10 minutes'
       where id = $1`,
      [outboxId],
    );
    const client = fakeClient();
    const dispatcher = new ApprovalDispatcher(db, () => client, "test");
    expect(await dispatcher.runOnce()).toBe(true);
    const row = await db.one<{ status: string }>(`select status from approval_outbox where id = $1`, [outboxId]);
    expect(row?.status).toBe("done");
    expect(client.resolved).toBe(1);
  });

  it("is idempotent after resolution", async () => {
    await seedWaitingRun();
    const client = fakeClient();
    const dispatcher = new ApprovalDispatcher(db, () => client, "test");
    expect(await dispatcher.runOnce()).toBe(true);
    expect(await dispatcher.runOnce()).toBe(false);
    expect(client.resolved).toBe(1);
  });
});
