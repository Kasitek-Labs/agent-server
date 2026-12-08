import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { EngineTaskSessionPort } from "../packages/core/src/engine-task-session.js";
import type { EngineHttpClient } from "../packages/core/src/engine-client.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for engine task session tests");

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

async function seedParent(): Promise<{ parentId: string; childAgentId: string }> {
  const parentAgentId = randomUUID();
  const childAgentId = randomUUID();
  const parentVersionId = randomUUID();
  const childVersionId = randomUUID();
  const deploymentId = randomUUID();
  const conversationId = randomUUID();
  const parentId = randomUUID();
  await db.query(`insert into tenants(id, name) values ('tenant-a', 'Tenant A')`);
  await db.query(
    `insert into principals(id, tenant_id, name) values ('principal-a', 'tenant-a', 'Principal A')`,
  );
  await db.query(
    `insert into agents(id, tenant_id, name) values ($1, 'tenant-a', 'parent'), ($2, 'tenant-a', 'child')`,
    [parentAgentId, childAgentId],
  );
  await db.query(
    `insert into agent_versions(id, agent_id, version, config, config_hash, published)
     values ($1, $2, 1, $3::jsonb, 'hash-parent', true), ($4, $5, 1, $6::jsonb, 'hash-child', true)`,
    [
      parentVersionId,
      parentAgentId,
      JSON.stringify({ instructions: "Parent.", model: { model: "scripted" } }),
      childVersionId,
      childAgentId,
      JSON.stringify({ instructions: "Child.", model: { model: "scripted" } }),
    ],
  );
  await db.query(
    `insert into deployments(id, tenant_id, agent_id, version_id, name)
     values ($1, 'tenant-a', $2, $3, 'default')`,
    [deploymentId, parentAgentId, parentVersionId],
  );
  await db.query(
    `insert into sessions(session_id, tenant_id, kind, visibility, root_session_id, deployment_id, active_agent_id, descriptor)
     values ($1, 'tenant-a', 'root', 'user', $1, $2, $3, jsonb_build_object('sessionId', $1::text, 'agentId', $3::text, 'status', 'idle'))`,
    [conversationId, deploymentId, parentAgentId],
  );
  await db.query(
    `insert into runs(id, tenant_id, principal_id, session_id, agent_id, agent_version_id, status, input, root_run_id, depth)
     values ($1, 'tenant-a', 'principal-a', $2, $3, $4, 'running', $5::jsonb, $1, 0)`,
    [parentId, conversationId, parentAgentId, parentVersionId, JSON.stringify({ prompt: "parent" })],
  );
  return { parentId, childAgentId };
}

function message(parentId: string, childAgentId: string) {
  return {
    id: "task-1",
    sessionId: parentId,
    from: { sessionId: parentId, agentId: "parent", kind: "agent" as const },
    to: { sessionId: parentId, agentId: childAgentId, kind: "agent" as const },
    type: "task" as const,
    content: "do the child task",
    createdAtMs: Date.now(),
  };
}

describe("engine task session port", () => {
  it("creates a linked child run and waits for its outcome", async () => {
    const { parentId, childAgentId } = await seedParent();
    const port = new EngineTaskSessionPort(db, {} as EngineHttpClient);
    const handle = await port.spawn({
      requestId: "child-run-1",
      agentId: childAgentId,
      mode: "task",
      task: message(parentId, childAgentId),
      parentSessionId: parentId,
      identity: { tenantId: "tenant-a", principalId: "principal-a", grants: [] },
    });
    expect(handle.descriptor.sessionId).toBe("child-run-1");

    const child = await db.one<{
      parent_run_id: string;
      root_run_id: string;
      depth: number;
      status: string;
    }>(`select parent_run_id, root_run_id, depth, status from runs where id = $1`, ["child-run-1"]);
    expect(child).toEqual({
      parent_run_id: parentId,
      root_run_id: parentId,
      depth: 1,
      status: "queued",
    });
    const jobs = await db.query<{ status: string }>(
      `select status from outbox_jobs where run_id = $1`,
      ["child-run-1"],
    );
    expect(jobs).toEqual([{ status: "pending" }]);

    await db.query(
      `update runs set status = 'completed', output = $2::jsonb where id = $1`,
      [
        "child-run-1",
        JSON.stringify({
          status: "Completed",
          runId: "child-run-1",
          output: "child done",
          finishReason: "stop",
          counters: {
            turns: 1,
            toolCalls: 0,
            inputTokens: 0,
            outputTokens: 0,
            totalTokens: 0,
            cachedInputTokens: 0,
            costUsd: 0,
          },
          state: {},
        }),
      ],
    );
    const outcome = await handle.wait({ for: "completion", timeoutMs: 1_000 });
    expect("status" in outcome && outcome.status).toBe("Completed");
    if ("status" in outcome && outcome.status === "Completed") {
      expect(outcome.output).toBe("child done");
    }
  });

  it("is idempotent for the same request id", async () => {
    const { parentId, childAgentId } = await seedParent();
    const port = new EngineTaskSessionPort(db, {} as EngineHttpClient);
    await port.spawn({
      requestId: "child-run-1",
      agentId: childAgentId,
      mode: "task",
      task: message(parentId, childAgentId),
      parentSessionId: parentId,
      identity: { tenantId: "tenant-a", principalId: "principal-a", grants: [] },
    });
    await port.spawn({
      requestId: "child-run-1",
      agentId: childAgentId,
      mode: "task",
      task: message(parentId, childAgentId),
      parentSessionId: parentId,
      identity: { tenantId: "tenant-a", principalId: "principal-a", grants: [] },
    });
    const rows = await db.query(`select id from runs where id = $1`, ["child-run-1"]);
    expect(rows).toHaveLength(1);
  });

  it("keeps waiting while a child approval is pending", async () => {
    const { parentId, childAgentId } = await seedParent();
    const port = new EngineTaskSessionPort(db, {} as EngineHttpClient);
    const handle = await port.spawn({
      requestId: "child-run-1",
      agentId: childAgentId,
      mode: "task",
      task: message(parentId, childAgentId),
      parentSessionId: parentId,
      identity: { tenantId: "tenant-a", principalId: "principal-a", grants: [] },
    });
    await db.query(
      `update runs set status = 'waiting', output = $2::jsonb where id = $1`,
      [
        "child-run-1",
        JSON.stringify({
          status: "Waiting",
          runId: "child-run-1",
          pendingApprovals: [{ opId: "approval-1" }],
          counters: {
            turns: 1,
            toolCalls: 0,
            inputTokens: 0,
            outputTokens: 0,
            totalTokens: 0,
            cachedInputTokens: 0,
            costUsd: 0,
          },
          state: {},
        }),
      ],
    );
    await expect(handle.wait({ for: "completion", timeoutMs: 50 })).rejects.toThrow(
      /Timed out/,
    );

    await db.query(
      `update runs set status = 'completed', output = $2::jsonb where id = $1`,
      [
        "child-run-1",
        JSON.stringify({
          status: "Completed",
          runId: "child-run-1",
          output: "approved child done",
          finishReason: "stop",
          counters: {
            turns: 1,
            toolCalls: 0,
            inputTokens: 0,
            outputTokens: 0,
            totalTokens: 0,
            cachedInputTokens: 0,
            costUsd: 0,
          },
          state: {},
        }),
      ],
    );
    const outcome = await handle.wait({ for: "completion", timeoutMs: 1_000 });
    expect("status" in outcome && outcome.status).toBe("Completed");
  });

});
