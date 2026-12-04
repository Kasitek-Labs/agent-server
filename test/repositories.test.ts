import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { createKysely, KyselyAgentRepository } from "../packages/db/src/kysely.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for repository tests");

let db: Database;
let kysely: ReturnType<typeof createKysely>;

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
  kysely = createKysely(db.pool);
});

afterAll(async () => {
  // Kysely owns the pool in this test.
  if (kysely) await kysely.destroy();
});

describe("Kysely repositories", () => {
  it("lists and loads agents with tenant scoping", async () => {
    await resetDatabase(db);
    const agentId = randomUUID();
    const versionId = randomUUID();
    await db.query(`insert into tenants(id, name) values ('tenant-a', 'A'), ('tenant-b', 'B')`);
    await db.query(`insert into agents(id, tenant_id, name) values ($1, 'tenant-a', 'Scoped')`, [agentId]);
    await db.query(`insert into agents(id, tenant_id, name) values ($1, 'tenant-b', 'Other')`, [randomUUID()]);
    await db.query(
      `insert into agent_versions(id, agent_id, version, config, config_hash)
       values ($1, $2, 1, $3::jsonb, 'hash')`,
      [versionId, agentId, JSON.stringify({ instructions: "Work.", model: { model: "scripted" } })],
    );

    const repository = new KyselyAgentRepository(kysely, "tenant-a");
    const agents = (await repository.listAgents("tenant-a")) as Array<{ id: string; name: string }>;
    expect(agents).toHaveLength(1);
    expect(agents[0]).toMatchObject({ id: agentId, name: "Scoped" });
    expect(await repository.getAgent("tenant-b", agentId)).toBeUndefined();
    expect(await repository.getAgent("tenant-a", agentId)).toMatchObject({ id: agentId });
    expect(await repository.latestVersion("tenant-a", agentId)).toMatchObject({ id: versionId, version: 1 });
    expect(await repository.latestVersion("tenant-b", agentId)).toBeUndefined();
  });
});
