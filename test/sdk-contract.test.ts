import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import { AgentServerClient, type AgentServerError } from "../sdk/typescript/src/index.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for SDK contract tests");

let db: Database;
let app: FastifyInstance;
let baseUrl: string;

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-api",
  principalId: "principal-api",
  executionMode: "inline",
  model: { apiKey: "", model: "scripted" },
  workerId: "sdk-contract-worker",
  rateLimitPerMinute: 10_000,
};

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
  await resetDatabase(db);
  await seedIdentity(db, {
    tenantId: "tenant-api",
    principalId: "principal-api",
    apiKey: "test-key",
  });
  app = buildApp({ db, config, modelFactory: () => { throw new Error("not used"); } });
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  baseUrl = address;
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
});

describe("SDK live contract (real server)", () => {
  it("creates and reads back an agent through the SDK", async () => {
    const client = new AgentServerClient({ baseUrl, apiKey: "test-key" });
    const created = await client.createAgent("sdk-contract-agent", {
      instructions: "Be helpful.",
      model: { model: "scripted" },
    });
    expect(created.id).toBeTruthy();

    const listed = await client.listAgents();
    expect(listed.agents.map((a) => a.id)).toContain(created.id);

    const fetched = await client.getAgent(created.id);
    expect(fetched.agent.id).toBe(created.id);
  });

  it("surfaces enveloped errors with status/code/requestId", async () => {
    const client = new AgentServerClient({ baseUrl, apiKey: "test-key" });
    const error = (await client.getAgent("no-such-agent").catch((e) => e)) as AgentServerError;
    expect(error.status).toBe(404);
    expect(error.code).toBe("NOT_FOUND");
    expect(error.requestId).toBeTruthy();
  });

  it("rejects unauthenticated calls with 401 UNAUTHORIZED", async () => {
    // The SDK client cannot be constructed without credentials (by
    // design), so exercise the server's unauthenticated shape directly.
    const response = await fetch(`${baseUrl}/v1/agents`);
    expect(response.status).toBe(401);
    const body = (await response.json()) as {
      error: { code: string; message: string; requestId: string };
    };
    expect(body.error.code).toBe("UNAUTHORIZED");
    expect(body.error.requestId).toBeTruthy();
  });
});
