import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createScriptedModelAdapter, type RunSource } from "@kasitek/agent-runtime";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { LocalRunExecutor } from "../packages/core/src/executor.js";
import { replayOutboxJob } from "../packages/core/src/outbox-replay.js";
import { PgSessionTranscriptStore } from "../packages/core/src/session-transcript.js";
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

async function seedRun(): Promise<{
  runId: string;
  sessionId: string;
  jobId: string;
  promptSequence: number;
}> {
  const agentId = randomUUID();
  const versionId = randomUUID();
  const deploymentId = randomUUID();
  const runId = randomUUID();
  const sessionId = randomUUID();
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
  await new PgSessionTranscriptStore(db, "tenant-a").createRootSession({
    sessionId,
    deploymentId,
    activeAgentId: agentId,
  });
  const { promptSequence, jobId } = await db.tx(async (client) => {
    await client.query(
      `insert into runs(
         id, tenant_id, principal_id, session_id, agent_id, agent_version_id,
         status, input, root_run_id, depth
       ) values ($1, 'tenant-a', 'principal-a', $2, $3, $4, 'queued', $5::jsonb, $1, 0)`,
      [runId, sessionId, agentId, versionId, JSON.stringify({ prompt: "replay me" })],
    );
    const prompt = await new PgSessionTranscriptStore(db, "tenant-a").appendUserPrompt(client, {
      sessionId,
      runId,
      messageId: `message:${runId}:user`,
      content: "replay me",
      agentId,
    });
    await client.query(`update runs set base_sequence = $2 where id = $1`, [
      runId,
      prompt.sequence,
    ]);
    const job = await client.query<{ id: string }>(
      `insert into outbox_jobs(tenant_id, run_id) values ('tenant-a', $1) returning id`,
      [runId],
    );
    return { promptSequence: prompt.sequence, jobId: job.rows[0]!.id };
  });
  return { runId, sessionId, jobId, promptSequence };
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

function executor(): LocalRunExecutor {
  const modelFactory: ModelFactory = () =>
    createScriptedModelAdapter([{ content: "stable answer" }]);
  return new LocalRunExecutor({
    db,
    config: configFor(),
    modelFactory,
    runSource: fixedSource(),
  });
}

interface TranscriptRow {
  sequence: string;
  message_id: string;
  role: string;
  payload: { id?: string; role: string; content: unknown };
  include_in_context: boolean;
}

async function transcript(sessionId: string): Promise<TranscriptRow[]> {
  return db.query<TranscriptRow>(
    `select sequence, message_id, role, payload, include_in_context
     from session_transcript where session_id = $1 order by sequence`,
    [sessionId],
  );
}

describe("deterministic run replay", () => {
  it("reproduces message IDs and timestamps on replay", async () => {
    const { runId } = await seedRun();
    await executor().executeRun(runId);
    const first = await db.one<{
      state: { createdAtMs: number; updatedAtMs: number; messages: Array<{ id: string; role: string }> };
      output: { output: string };
    }>(`select state, output from runs where id = $1`, [runId]);
    const firstMessages = await transcript((await db.one<{ session_id: string }>(
      `select session_id from runs where id = $1`,
      [runId],
    ))!.session_id);

    expect(first?.output.output).toBe("stable answer");
    expect(firstMessages).toHaveLength(2);

    // Simulate a worker that crashed before committing and is replayed with
    // the same injected source sequence.
    await db.query(
      `update runs set status = 'queued', state = null, output = null, updated_at = now()
       where id = $1`,
      [runId],
    );
    const replayExecutor = executor();
    await replayExecutor.executeRun(runId);
    const second = await db.one<{
      state: { createdAtMs: number; updatedAtMs: number; messages: Array<{ id: string; role: string }> };
      output: { output: string };
    }>(`select state, output from runs where id = $1`, [runId]);
    const secondMessages = await transcript((await db.one<{ session_id: string }>(
      `select session_id from runs where id = $1`,
      [runId],
    ))!.session_id);

    expect(second?.state.messages).toEqual(first?.state.messages);
    expect(second?.state.createdAtMs).toBe(2_000_000_000_000);
    expect(second?.state.updatedAtMs).toBe(2_000_000_000_000);
    expect(secondMessages).toEqual(firstMessages);
    expect(secondMessages).toHaveLength(2);
    expect(second?.output.output).toBe("stable answer");
  });

  it("reclaims a failed outbox job without duplicating transcript rows or prompts", async () => {
    const { runId, sessionId, jobId, promptSequence } = await seedRun();
    await executor().executeRun(runId);

    const before = await transcript(sessionId);
    expect(before).toHaveLength(2);
    expect(before.filter((row) => row.role === "user")).toHaveLength(1);
    expect(Number(before[0]!.sequence)).toBe(promptSequence);
    expect(before[0]!.payload.content).toBe("replay me");

    await db.query(
      `update runs set status = 'failed', error = '{"code":"ENGINE_SUBMIT_FAILED"}'::jsonb
       where id = $1`,
      [runId],
    );
    await db.query(`update outbox_jobs set status = 'failed', attempts = 8 where id = $1`, [jobId]);
    await replayOutboxJob(db, jobId);

    await executor().executeRun(runId);
    const after = await transcript(sessionId);

    expect(after).toEqual(before);
    expect(after).toHaveLength(2);
    expect(after.filter((row) => row.role === "user")).toHaveLength(1);
    expect(after[0]!.sequence).toBe(String(promptSequence));
    expect(new Set(after.map((row) => row.message_id)).size).toBe(after.length);

    const run = await db.one<{ base_sequence: string; committed_sequence: string; status: string }>(
      `select base_sequence, committed_sequence, status from runs where id = $1`,
      [runId],
    );
    expect(run).toMatchObject({
      status: "completed",
      base_sequence: String(promptSequence),
      committed_sequence: "2",
    });
    const session = await db.one<{ head_sequence: string }>(
      `select head_sequence from sessions where session_id = $1`,
      [sessionId],
    );
    expect(session?.head_sequence).toBe("2");
  });
});
