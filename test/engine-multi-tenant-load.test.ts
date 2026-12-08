import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtemp, rm, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createScriptedModelAdapter } from "kasitek-agent-runtime";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { EngineHttpClient } from "../packages/core/src/engine-client.js";
import { EngineDispatcher } from "../packages/core/src/engine-dispatcher.js";
import { EngineWorker } from "../packages/core/src/engine-executor.js";
import { LocalRunExecutor } from "../packages/core/src/executor.js";
import type { ServerConfig } from "../packages/core/src/config.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for multi-tenant load tests");
const engineBinary = join(
  process.cwd(),
  "..",
  "kasitek-execution-engine",
  "target",
  "debug",
  "kasitek-engine-server",
);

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

async function waitForHealth(baseUrl: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      if ((await fetch(`${baseUrl}/health`)).ok) return;
    } catch {
      // starting
    }
    await sleep(100);
  }
  throw new Error(`engine did not become healthy at ${baseUrl}`);
}

async function seedTenant(tenantId: string, count: number): Promise<string[]> {
  const agentId = randomUUID();
  const versionId = randomUUID();
  const deploymentId = randomUUID();
  const conversationId = randomUUID();
  await db.query(`insert into tenants(id, name) values ($1, $1)`, [tenantId]);
  await db.query(
    `insert into principals(id, tenant_id, name) values ($1, $2, $2)`,
    [`principal-${tenantId}`, tenantId],
  );
  await db.query(`insert into agents(id, tenant_id, name) values ($1, $2, 'load-agent')`, [
    agentId,
    tenantId,
  ]);
  await db.query(
    `insert into agent_versions(id, agent_id, version, config, config_hash)
     values ($1, $2, 1, $3::jsonb, $4)`,
    [versionId, agentId, JSON.stringify({ instructions: "Load.", model: { model: "scripted" } }), `hash-${tenantId}`],
  );
  await db.query(
    `insert into deployments(id, tenant_id, agent_id, version_id, name)
     values ($1, $2, $3, $4, 'default')`,
    [deploymentId, tenantId, agentId, versionId],
  );
  await db.query(
    `insert into sessions(session_id, tenant_id, kind, visibility, root_session_id, deployment_id, active_agent_id, descriptor)
     values ($1, $2, 'root', 'user', $1, $3, $4, jsonb_build_object('sessionId', $1::text, 'agentId', $4::text, 'status', 'idle'))`,
    [conversationId, tenantId, deploymentId, agentId],
  );
  const ids: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const runId = randomUUID();
    ids.push(runId);
    await db.query(
      `insert into runs(id, tenant_id, principal_id, session_id, agent_id, agent_version_id, status, input, root_run_id, depth)
       values ($1, $2, $3, $4, $5, $6, 'queued', $7::jsonb, $1, 0)`,
      [
        runId,
        tenantId,
        `principal-${tenantId}`,
        conversationId,
        agentId,
        versionId,
        JSON.stringify({ prompt: `task-${index}` }),
      ],
    );
    await db.query(`insert into outbox_jobs(tenant_id, run_id) values ($1, $2)`, [tenantId, runId]);
  }
  return ids;
}

async function startEngine(prefix: string, tenant: string) {
  const directory = await mkdtemp(join(tmpdir(), `kasitek-${prefix}-`));
  const port = 26_000 + Math.floor(Math.random() * 10_000);
  const address = `127.0.0.1:${port}`;
  const token = `${prefix}-token`;
  const server = spawn(engineBinary, [], {
    env: {
      ...(() => {
        const { DATABASE_URL: _db, ...base } = process.env;
        return base;
      })(),
      ENGINE_ADDR: address,
      ENGINE_DB: join(directory, "engine.sqlite"),
      ENGINE_AUTH_TOKEN: token,
      ENGINE_TENANT_ID: tenant,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  await waitForHealth(`http://${address}`);
  return {
    baseUrl: `http://${address}`,
    token,
    tenant,
    client: new EngineHttpClient({ baseUrl: `http://${address}`, token, tenantId: tenant }),
    cleanup: async () => {
      server.kill("SIGTERM");
      await rm(directory, { recursive: true, force: true });
    },
  };
}

describe("multi-tenant engine load", () => {
  it("runs two tenant engine deployments with independent worker pools", async () => {
    try {
      await access(engineBinary);
    } catch {
      return;
    }
    const tenantA = "tenant-a";
    const tenantB = "tenant-b";
    const engineA = await startEngine("tenant-a", "engine-a");
    const engineB = await startEngine("tenant-b", "engine-b");
    try {
      const config: ServerConfig = {
        port: 0,
        databaseUrl,
        apiKey: "test-key",
        tenantId: tenantA,
        principalId: "principal-tenant-a",
        executionMode: "engine",
        model: { apiKey: "", model: "scripted" },
        workerId: "load",
        rateLimitPerMinute: 10_000,
        engines: {
          [tenantA]: {
            baseUrl: engineA.baseUrl,
            token: engineA.token,
            tenantId: engineA.tenant,
          },
          [tenantB]: {
            baseUrl: engineB.baseUrl,
            token: engineB.token,
            tenantId: engineB.tenant,
          },
        },
      };
      const executor = new LocalRunExecutor({
        db,
        config,
        modelFactory: () => createScriptedModelAdapter([{ content: "load result" }]),
      });
      const dispatcher = new EngineDispatcher(
        db,
        (tenantId) => (tenantId === tenantA ? engineA.client : engineB.client),
        "multi-load-dispatcher",
      );
      const workers = [
        new EngineWorker(engineA.client, db, executor, "a-worker-1", 50),
        new EngineWorker(engineA.client, db, executor, "a-worker-2", 50),
        new EngineWorker(engineB.client, db, executor, "b-worker-1", 50),
        new EngineWorker(engineB.client, db, executor, "b-worker-2", 50),
      ];
      const idsA = await seedTenant(tenantA, 4);
      const idsB = await seedTenant(tenantB, 4);
      const controller = new AbortController();
      const loops = [
        (async () => {
          while (!controller.signal.aborted) {
            await dispatcher.runOnce().catch(() => false);
            await sleep(15);
          }
        })(),
        ...workers.map((worker) =>
          (async () => {
            while (!controller.signal.aborted) {
              await worker.runOnce().catch(() => false);
              await sleep(15);
            }
          })(),
        ),
      ];
      try {
        const deadline = Date.now() + 20_000;
        while (Date.now() < deadline) {
          const row = await db.one<{ count: string }>(
            `select count(*)::text as count from runs
             where tenant_id in ($1, $2) and status = 'completed'`,
            [tenantA, tenantB],
          );
          if (Number(row?.count ?? 0) === idsA.length + idsB.length) break;
          await sleep(50);
        }
        const rows = await db.query<{ status: string }>(
          `select status from runs where tenant_id in ($1, $2)`,
          [tenantA, tenantB],
        );
        expect(rows).toHaveLength(idsA.length + idsB.length);
        expect(rows.every((row) => row.status === "completed")).toBe(true);
      } finally {
        controller.abort();
        await Promise.allSettled(loops);
      }
    } finally {
      await engineA.cleanup();
      await engineB.cleanup();
    }
  }, 45_000);
});
