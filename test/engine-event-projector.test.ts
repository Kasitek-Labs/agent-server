import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { EngineEventProjector, type EngineEventReader } from "../packages/core/src/engine-event-projector.js";
import type { EngineEventRecord } from "../packages/core/src/engine-client.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for engine event projector tests");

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

async function seedRun(status = "running"): Promise<string> {
  const agentId = randomUUID();
  const versionId = randomUUID();
  const deploymentId = randomUUID();
  const conversationId = randomUUID();
  const runId = randomUUID();
  await db.query(`insert into tenants(id, name) values ('tenant-a', 'Tenant A')`);
  await db.query(
    `insert into principals(id, tenant_id, name) values ('principal-a', 'tenant-a', 'Principal A')`,
  );
  await db.query(`insert into agents(id, tenant_id, name) values ($1, 'tenant-a', 'projector-agent')`, [agentId]);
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
    [runId, conversationId, agentId, versionId, status, JSON.stringify({ prompt: "work" })],
  );
  return runId;
}

class FakeReader implements EngineEventReader {
  readonly events = new Map<string, EngineEventRecord[]>();

  async eventsAfter(id: string, after = 0): Promise<EngineEventRecord[]> {
    return (this.events.get(id) ?? []).filter((event) => event.sequence > after);
  }
}

describe("engine event projector", () => {
  it("copies engine events once and resumes from the last sequence", async () => {
    const runId = await seedRun();
    const reader = new FakeReader();
    reader.events.set(runId, [
      { sequence: 1, type: "accepted", data: { type: "accepted" } },
      { sequence: 2, type: "leased", data: { type: "leased" } },
    ]);
    const projector = new EngineEventProjector(db, reader);

    expect(await projector.runOnce()).toBe(2);
    const rows = await db.query<{ sequence: string | number; type: string }>(
      `select sequence, type from engine_run_events where run_id = $1 order by sequence`,
      [runId],
    );
    expect(rows.map((row) => row.type)).toEqual(["accepted", "leased"]);
    expect(await projector.runOnce()).toBe(0);

    reader.events.get(runId)!.push({
      sequence: 3,
      type: "completed",
      data: { type: "completed" },
    });
    expect(await projector.runOnce()).toBe(1);
  });

  it("skips terminal runs", async () => {
    const runId = await seedRun("completed");
    const reader = new FakeReader();
    reader.events.set(runId, [{ sequence: 1, type: "completed", data: {} }]);
    const projector = new EngineEventProjector(db, reader);

    expect(await projector.runOnce()).toBe(0);
  });
});
