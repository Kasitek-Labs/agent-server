import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for multi-replica SSE tests");

let db: Database;
let appA: FastifyInstance;
let appB: FastifyInstance;
let baseA: string;
let baseB: string;

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-api",
  principalId: "principal-api",
  executionMode: "inline",
  model: { apiKey: "", model: "scripted" },
  workerId: "sse-replica-worker",
  rateLimitPerMinute: 10_000,
};

const auth = { authorization: "Bearer test-key" };

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
  await resetDatabase(db);
  await seedIdentity(db, {
    tenantId: "tenant-api",
    principalId: "principal-api",
    apiKey: "test-key",
  });
  const factory = () => { throw new Error("not used"); };
  appA = buildApp({ db, config, modelFactory: factory });
  appB = buildApp({ db, config, modelFactory: factory });
  baseA = await appA.listen({ port: 0, host: "127.0.0.1" });
  baseB = await appB.listen({ port: 0, host: "127.0.0.1" });
});

afterAll(async () => {
  if (appA) await appA.close();
  if (appB) await appB.close();
  if (db) await db.pool.end();
});

describe("multi-replica SSE (two instances, one database)", () => {
  it("delivers events written after subscribing via the other replica's stream", async () => {
    // Create agent + deployment + session through replica A.
    const agentRes = await appA.inject({
      method: "POST",
      url: "/v1/agents",
      headers: auth,
      payload: {
        name: "sse-replica-agent",
        config: { instructions: "Be helpful.", model: { model: "scripted" } },
      },
    });
    expect(agentRes.statusCode).toBe(200);
    const agentId = (agentRes.json() as { id: string }).id;
    const deployRes = await appA.inject({
      method: "POST",
      url: `/v1/agents/${agentId}/deploy`,
      headers: auth,
      payload: {},
    });
    expect(deployRes.statusCode).toBe(200);
    const deploymentId = (deployRes.json() as { id: string }).id;
    const sessionRes = await appA.inject({
      method: "POST",
      url: "/v1/sessions",
      headers: auth,
      payload: { deploymentId },
    });
    expect(sessionRes.statusCode).toBe(200);
    const sessionId = (sessionRes.json() as { id: string }).id;

    // Subscribe to the session event stream on replica B.
    const controller = new AbortController();
    const response = await fetch(`${baseB}/v1/sessions/${sessionId}/events/stream`, {
      headers: auth,
      signal: controller.signal,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");

    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let received = "";
    const readPromise = (async () => {
      while (!received.includes("mr.ping")) {
        const { value, done } = await reader.read();
        if (done) break;
        received += decoder.decode(value, { stream: true });
      }
    })();

    // Simulate a worker connected to replica A persisting an event.
    await db.query(
      `insert into run_events (tenant_id, run_id, session_id, type, data)
       values ($1, $2, $3, 'mr.ping', $4::jsonb)`,
      ["tenant-api", "mr-run-1", sessionId, JSON.stringify({ hello: "replica-b" })],
    );

    await Promise.race([
      readPromise,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`timed out waiting for SSE event; got: ${received}`)), 15_000),
      ),
    ]);
    expect(received).toContain('"hello":"replica-b"');
    void baseA;
    controller.abort();
    reader.releaseLock();
  });
});
