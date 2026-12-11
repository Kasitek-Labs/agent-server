import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for API envelope tests");

let db: Database;
let app: FastifyInstance;

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-api",
  principalId: "principal-api",
  executionMode: "inline",
  model: { apiKey: "", model: "scripted" },
  workerId: "envelope-worker",
  rateLimitPerMinute: 10_000,
};

const authA = { authorization: "Bearer test-key" };
const authB = { authorization: "Bearer key-b" };

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
  await resetDatabase(db);
  await seedIdentity(db, {
    tenantId: "tenant-api",
    principalId: "principal-api",
    apiKey: "test-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-b",
    principalId: "principal-b",
    apiKey: "key-b",
  });
  app = buildApp({ db, config, modelFactory: () => { throw new Error("not used"); } });
  await app.ready();
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
});

function expectEnvelope(body: unknown, code: string) {
  const envelope = body as { error: { code: string; message: string; requestId: string } };
  expect(envelope.error.code).toBe(code);
  expect(typeof envelope.error.message).toBe("string");
  expect(envelope.error.message.length).toBeGreaterThan(0);
  expect(typeof envelope.error.requestId).toBe("string");
  expect(envelope.error.requestId.length).toBeGreaterThan(0);
}

describe("API error envelope", () => {
  it("returns the uniform envelope for unauthenticated requests", async () => {
    const res = await app.inject({ method: "GET", url: "/v1/agents" });
    expect(res.statusCode).toBe(401);
    expectEnvelope(res.json(), "UNAUTHORIZED");
  });

  it("returns the uniform envelope for unknown routes", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/v1/does-not-exist",
      headers: authA,
    });
    expect(res.statusCode).toBe(404);
    expectEnvelope(res.json(), "NOT_FOUND");
  });

  it("returns the uniform envelope for unknown resources", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/v1/agents/no-such-agent",
      headers: authA,
    });
    expect(res.statusCode).toBe(404);
    expectEnvelope(res.json(), "NOT_FOUND");
  });

  it("isolates tenants: another tenant's agent is invisible (404, enveloped)", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/v1/agents",
      headers: authA,
      payload: {
        name: "tenant-a-agent",
        config: { instructions: "Be helpful.", model: { model: "scripted" } },
      },
    });
    expect(created.statusCode).toBe(200);
    const agentId = (created.json() as { id: string }).id;

    const crossTenant = await app.inject({
      method: "GET",
      url: `/v1/agents/${agentId}`,
      headers: authB,
    });
    expect(crossTenant.statusCode).toBe(404);
    expectEnvelope(crossTenant.json(), "NOT_FOUND");

    const ownTenant = await app.inject({
      method: "GET",
      url: `/v1/agents/${agentId}`,
      headers: authA,
    });
    expect(ownTenant.statusCode).toBe(200);
  });
});
