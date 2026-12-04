import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createScriptedModelAdapter, type RunSource } from "kasitek-agent-runtime";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { LocalRunExecutor } from "../packages/core/src/executor.js";
import type { ModelFactory } from "../packages/core/src/runtime.js";
import type { ServerConfig } from "../packages/core/src/config.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for replay tests");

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

function fixedSource(): RunSource {
  let counter = 0;
  return {
    now: () => 2_000_000_000_000,
    id: (prefix) => `${prefix}-replay-${++counter}`,
  };
}

async function seedRun(): Promise<string> {
  const agentId = randomUUID();
  const versionId = randomUUID();
  const deploymentId = randomUUID();
  const conversationId = randomUUID();
  const runId = randomUUID();
  await db.query(`insert into tenants(id, name) values ('tenant-a', 'Tenant A')`);
  await db.query(
    `insert into principals(id, tenant_id, name) values ('principal-a', 'tenant-a', 'Principal A')`,
  );
  await db.query(`insert into agents(id, tenant_id, name) values ($1, 'tenant-a', 'replay-agent')`, [
    agentId,
  ]);
  await db.query(
    `insert into agent_versions(id, agent_id, version, config, config_hash)
     values ($1, $2, 1, $3::jsonb, 'replay-hash')`,
    [
      versionId,
      agentId,
      JSON.stringify({
        instructions: "Replay.",
        model: { model: "scripted", maxOutputTokens: 128 },
      }),
    ],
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
    `insert into runs(id, tenant_id, principal_id, conversation_id, agent_id, agent_version_id, status, input, root_run_id, depth)
     values ($1, 'tenant-a', 'principal-a', $2, $3, $4, 'queued', $5::jsonb, $1, 0)`,
    [runId, conversationId, agentId, versionId, JSON.stringify({ prompt: "replay me" })],
  );
  return runId;
}

function configFor(): ServerConfig {
  return {
    port: 0,
    databaseUrl,
    apiKey: "test-key",
    tenantId: "tenant-a",
    principalId: "principal-a",
    executionMode: "inline",
    model: { apiKey: "", model: "scripted" },
    workerId: "replay-worker",
    rateLimitPerMinute: 1000,
  };
}

describe("deterministic run source", () => {
  it("reproduces message IDs and timestamps on replay", async () => {
    const runId = await seedRun();
    const modelFactory: ModelFactory = () =>
      createScriptedModelAdapter([{ content: "stable answer" }]);
    const executor = new LocalRunExecutor({
      db,
      config: configFor(),
      modelFactory,
      runSource: fixedSource(),
    });

    await executor.executeRun(runId);
    const first = await db.one<{
      state: { createdAtMs: number; updatedAtMs: number; messages: Array<{ id: string; role: string }> };
      output: { output: string };
    }>(`select state, output from runs where id = $1`, [runId]);
    const firstMessages = await db.query<{ id: string; role: string; content: string }>(
      `select id, role, content from messages where metadata->>'runId' = $1 order by id`,
      [runId],
    );
    expect(first?.output.output).toBe("stable answer");
    expect(firstMessages).toHaveLength(1);

    // Simulate a worker that crashed before committing and is replayed with
    // the same injected source sequence.
    await db.query(
      `update runs set status = 'queued', state = null, output = null, updated_at = now()
       where id = $1`,
      [runId],
    );
    const replayExecutor = new LocalRunExecutor({
      db,
      config: configFor(),
      modelFactory: () => createScriptedModelAdapter([{ content: "stable answer" }]),
      runSource: fixedSource(),
    });
    await replayExecutor.executeRun(runId);
    const second = await db.one<{
      state: { createdAtMs: number; updatedAtMs: number; messages: Array<{ id: string; role: string }> };
      output: { output: string };
    }>(`select state, output from runs where id = $1`, [runId]);
    const secondMessages = await db.query<{ id: string; role: string; content: string }>(
      `select id, role, content from messages where metadata->>'runId' = $1 order by id`,
      [runId],
    );

    expect(second?.state.messages).toEqual(first?.state.messages);
    expect(second?.state.createdAtMs).toBe(2_000_000_000_000);
    expect(second?.state.updatedAtMs).toBe(2_000_000_000_000);
    expect(secondMessages).toEqual(firstMessages);
    expect(secondMessages).toHaveLength(1);
    expect(second?.output.output).toBe("stable answer");
  });
});
