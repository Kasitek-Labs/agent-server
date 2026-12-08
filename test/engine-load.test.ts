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
if (!databaseUrl) throw new Error("DATABASE_URL is required for engine load tests");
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
  throw new Error("engine did not become healthy");
}

async function seedRuns(count: number): Promise<string[]> {
  const agentId = randomUUID();
  const versionId = randomUUID();
  const deploymentId = randomUUID();
  const conversationId = randomUUID();
  await db.query(`insert into tenants(id, name) values ('tenant-load', 'Load')`);
  await db.query(
    `insert into principals(id, tenant_id, name) values ('principal-load', 'tenant-load', 'Load')`,
  );
  await db.query(`insert into agents(id, tenant_id, name) values ($1, 'tenant-load', 'load-agent')`, [agentId]);
  await db.query(
    `insert into agent_versions(id, agent_id, version, config, config_hash)
     values ($1, $2, 1, $3::jsonb, 'load-hash')`,
    [versionId, agentId, JSON.stringify({ instructions: "Load.", model: { model: "scripted" } })],
  );
  await db.query(
    `insert into deployments(id, tenant_id, agent_id, version_id, name)
     values ($1, 'tenant-load', $2, $3, 'default')`,
    [deploymentId, agentId, versionId],
  );
  await db.query(
    `insert into sessions(session_id, tenant_id, kind, visibility, root_session_id, deployment_id, active_agent_id, descriptor)
     values ($1, 'tenant-load', 'root', 'user', $1, $2, $3, jsonb_build_object('sessionId', $1::text, 'agentId', $3::text, 'status', 'idle'))`,
    [conversationId, deploymentId, agentId],
  );
  const ids: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const runId = randomUUID();
    ids.push(runId);
    await db.query(
      `insert into runs(id, tenant_id, principal_id, session_id, agent_id, agent_version_id, status, input, root_run_id, depth)
       values ($1, 'tenant-load', 'principal-load', $2, $3, $4, 'queued', $5::jsonb, $1, 0)`,
      [runId, conversationId, agentId, versionId, JSON.stringify({ prompt: `task-${index}` })],
    );
    await db.query(`insert into outbox_jobs(tenant_id, run_id) values ('tenant-load', $1)`, [
      runId,
    ]);
  }
  return ids;
}

describe("engine load smoke", () => {
  it("leases and completes concurrent runs across worker slots", async () => {
    try {
      await access(engineBinary);
    } catch {
      return;
    }
    const directory = await mkdtemp(join(tmpdir(), "kasitek-load-"));
    const port = 25_000 + Math.floor(Math.random() * 10_000);
    const address = `127.0.0.1:${port}`;
    const token = "load-token";
    const tenant = "load-tenant";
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
    try {
      await waitForHealth(`http://${address}`);
      const client = new EngineHttpClient({
        baseUrl: `http://${address}`,
        token,
        tenantId: tenant,
      });
      const config: ServerConfig = {
        port: 0,
        databaseUrl,
        apiKey: "test-key",
        tenantId: "tenant-load",
        principalId: "principal-load",
        executionMode: "engine",
        model: { apiKey: "", model: "scripted" },
        workerId: "load",
        rateLimitPerMinute: 10_000,
        engine: { baseUrl: `http://${address}`, token, tenantId: tenant },
      };
      const modelFactory = () =>
        createScriptedModelAdapter([{ content: "load result" }]);
      const executor = new LocalRunExecutor({ db, config, modelFactory });
      const dispatcher = new EngineDispatcher(db, client, "load-dispatcher");
      const workers = Array.from(
        { length: 4 },
        (_, index) => new EngineWorker(client, db, executor, `load-worker-${index + 1}`, 50),
      );
      const ids = await seedRuns(8);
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
             where tenant_id = 'tenant-load' and status = 'completed'`,
          );
          if (Number(row?.count ?? 0) === ids.length) break;
          await sleep(50);
        }
        const rows = await db.query<{ id: string; status: string }>(
          `select id, status from runs where tenant_id = 'tenant-load'`,
        );
        expect(rows).toHaveLength(ids.length);
        expect(rows.every((row) => row.status === "completed")).toBe(true);
      } finally {
        controller.abort();
        await Promise.allSettled(loops);
      }
    } finally {
      server.kill("SIGTERM");
      await rm(directory, { recursive: true, force: true });
    }
  }, 45_000);
});
