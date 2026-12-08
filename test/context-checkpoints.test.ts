import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { PgSessionTranscriptStore } from "../packages/core/src/session-transcript.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for context checkpoint tests");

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

async function seed(): Promise<{
  sessionId: string;
  runId: string;
  store: PgSessionTranscriptStore;
}> {
  const agentId = randomUUID();
  const versionId = randomUUID();
  const deploymentId = randomUUID();
  const sessionId = randomUUID();
  const runId = randomUUID();
  await db.query(`insert into tenants(id, name) values ('tenant-c', 'Checkpoints')`);
  await db.query(
    `insert into principals(id, tenant_id, name) values ('principal-c', 'tenant-c', 'P')`,
  );
  await db.query(`insert into agents(id, tenant_id, name) values ($1, 'tenant-c', 'agent')`, [
    agentId,
  ]);
  await db.query(
    `insert into agent_versions(id, agent_id, version, config, config_hash)
     values ($1, $2, 1, $3::jsonb, 'hash')`,
    [versionId, agentId, JSON.stringify({ instructions: "x", model: { model: "scripted" } })],
  );
  await db.query(
    `insert into deployments(id, tenant_id, agent_id, version_id, name)
     values ($1, 'tenant-c', $2, $3, 'default')`,
    [deploymentId, agentId, versionId],
  );
  const store = new PgSessionTranscriptStore(db, "tenant-c");
  await store.createRootSession({
    sessionId,
    deploymentId,
    activeAgentId: agentId,
  });
  await db.query(
    `insert into runs(id, tenant_id, principal_id, session_id, agent_id, agent_version_id, status, input)
     values ($1, 'tenant-c', 'principal-c', $2, $3, $4, 'running', '{}'::jsonb)`,
    [runId, sessionId, agentId, versionId],
  );
  return { sessionId, runId, store };
}

async function addMessage(
  sessionId: string,
  sequence: number,
  messageId: string,
  role: "user" | "assistant",
  content: string,
): Promise<void> {
  await db.query(
    `insert into session_transcript(
       session_id, sequence, message_id, role, payload, ui_visible, include_in_context
     ) values ($1, $2, $3, $4, $5::jsonb, true, true)`,
    [sessionId, sequence, messageId, role, JSON.stringify({ id: messageId, role, content })],
  );
  await db.query(`update sessions set head_sequence = $2 where session_id = $1`, [
    sessionId,
    sequence,
  ]);
}

describe("durable context checkpoints", () => {
  it("excludes cancelled runs and re-includes a retried run", async () => {
    const { sessionId, runId } = await seed();
    await addMessage(sessionId, 1, "m1", "user", "delete this");
    await db.query(
      `update session_transcript set run_id = $2 where session_id = $1 and sequence = 1`,
      [sessionId, runId],
    );
    await db.query(
      `insert into session_transcript(session_id, sequence, message_id, run_id, role, payload)
       values ($1, 2, 'm2', $2, 'assistant', $3::jsonb)`,
      [sessionId, runId, JSON.stringify({ id: "m2", role: "assistant", content: "done" })],
    );
    await db.query(`update runs set status = 'cancelled' where id = $1`, [runId]);
    let rows = await db.query<{ include_in_context: boolean }>(
      `select include_in_context from session_transcript where session_id = $1 order by sequence`,
      [sessionId],
    );
    expect(rows.every((row) => row.include_in_context === false)).toBe(true);

    await db.query(`update runs set status = 'failed' where id = $1`, [runId]);
    rows = await db.query<{ include_in_context: boolean }>(
      `select include_in_context from session_transcript where session_id = $1 order by sequence`,
      [sessionId],
    );
    expect(rows.every((row) => row.include_in_context === false)).toBe(true);

    await db.query(`update runs set status = 'queued' where id = $1`, [runId]);
    rows = await db.query<{ include_in_context: boolean }>(
      `select include_in_context from session_transcript where session_id = $1 order by sequence`,
      [sessionId],
    );
    expect(rows.every((row) => row.include_in_context === true)).toBe(true);
  });

  it("projects the latest checkpoint summary and post-boundary messages", async () => {
    const { sessionId, runId, store } = await seed();
    await addMessage(sessionId, 1, "m1", "user", "old request");
    await addMessage(sessionId, 2, "m2", "assistant", "old answer");
    await addMessage(sessionId, 3, "m3", "user", "follow up");
    await db.tx(async (client) => {
      await store.saveCheckpointRecord(client, {
        sessionId,
        runId,
        compaction: {
          summary: "## Objective\nOld request was completed.",
          fromMessageId: "m1",
          toMessageId: "m2",
          sourceHash: "checkpoint-hash",
          tokens: 20,
          strategy: "custom",
          createdAtTurn: 1,
          summaryVersion: 2,
        },
        boundarySequence: 2,
        keepFromMessageId: "m3",
      });
    });
    const context = await store.loadContext(sessionId, 3);
    expect(context.compaction?.summary).toContain("Old request was completed.");
    expect(context.messages.map((message) => message.id)).toEqual(["m3"]);
  });

  it("does not replay a cancelled retry prompt into the next turn", async () => {
    const { sessionId, runId, store } = await seed();
    await addMessage(sessionId, 1, "m1", "user", "delete the old tasks");
    await addMessage(sessionId, 2, "m2", "assistant", "Done.");
    await addMessage(sessionId, 3, "m3", "user", "try again");
    await db.query(
      `update session_transcript set run_id = $2 where session_id = $1 and sequence = 3`,
      [sessionId, runId],
    );
    await db.query(`update runs set status = 'cancelled' where id = $1`, [runId]);
    await addMessage(sessionId, 4, "m4", "user", "what time is it?");
    const context = await store.loadContext(sessionId, 4);
    const text = context.messages
      .map((message) => (typeof message.content === "string" ? message.content : ""))
      .join("\n");
    expect(text).not.toContain("try again");
    expect(text).toContain("what time is it?");
  });

  it("falls back to full history when a checkpoint boundary is missing", async () => {
    const { sessionId } = await seed();
    await addMessage(sessionId, 1, "m1", "user", "keep me");
    await db.query(
      `insert into sessions(
         session_id, tenant_id, kind, visibility, root_session_id, descriptor,
         compaction, compaction_sequence
       ) values (
         'missing-boundary', 'tenant-c', 'root', 'user', 'missing-boundary',
         '{"sessionId":"missing-boundary","status":"idle"}'::jsonb, $1::jsonb, 99
       )
       on conflict (session_id) do nothing`,
      [JSON.stringify({
        summary: "legacy summary",
        fromMessageId: "unknown",
        toMessageId: "missing",
        sourceHash: "missing",
        tokens: 1,
        strategy: "deterministic",
        createdAtTurn: 1,
        summaryVersion: 2,
      })],
    );
    await addMessage("missing-boundary", 1, "mb1", "user", "still here");
    const context = await new PgSessionTranscriptStore(db, "tenant-c").loadContext(
      "missing-boundary",
      1,
    );
    expect(context.messages.map((message) => message.id)).toContain("mb1");
    // The summary is framed v2 history, but the missing boundary must not drop rows.
    expect(context.compaction?.summary).toBe("legacy summary");
  });
});
