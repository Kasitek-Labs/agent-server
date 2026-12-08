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
import type { ModelFactory } from "../packages/core/src/runtime.js";
import type { ServerConfig } from "../packages/core/src/config.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for engine child e2e tests");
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
      const response = await fetch(`${baseUrl}/health`);
      if (response.ok) return;
    } catch {
      // starting
    }
    await sleep(100);
  }
  throw new Error(`engine did not become healthy at ${baseUrl}`);
}

async function seedParent(childAgentId: string, parentAgentId: string): Promise<string> {
  const parentVersionId = randomUUID();
  const childVersionId = randomUUID();
  const deploymentId = randomUUID();
  const conversationId = randomUUID();
  const parentRunId = randomUUID();
  await db.query(`insert into tenants(id, name) values ('tenant-a', 'Tenant A')`);
  await db.query(
    `insert into principals(id, tenant_id, name) values ('principal-a', 'tenant-a', 'Principal A')`,
  );
  await db.query(
    `insert into agents(id, tenant_id, name) values ($1, 'tenant-a', 'parent'), ($2, 'tenant-a', 'child')`,
    [parentAgentId, childAgentId],
  );
  await db.query(
    `insert into agent_versions(id, agent_id, version, config, config_hash, published)
     values ($1, $2, 1, $3::jsonb, 'parent-hash', true), ($4, $5, 1, $6::jsonb, 'child-hash', true)`,
    [
      parentVersionId,
      parentAgentId,
      JSON.stringify({
        instructions: "Parent.",
        model: { model: "scripted", maxOutputTokens: 256 },
        delegates: [{ agentId: childAgentId, name: "delegate_task" }],
      }),
      childVersionId,
      childAgentId,
      JSON.stringify({
        instructions: "Child.",
        model: { model: "scripted", maxOutputTokens: 256 },
      }),
    ],
  );
  await db.query(
    `insert into deployments(id, tenant_id, agent_id, version_id, name)
     values ($1, 'tenant-a', $2, $3, 'default')`,
    [deploymentId, parentAgentId, parentVersionId],
  );
  await db.query(
    `insert into sessions(session_id, tenant_id, kind, visibility, root_session_id, deployment_id, active_agent_id, descriptor)
     values ($1, 'tenant-a', 'root', 'user', $1, $2, $3, jsonb_build_object('sessionId', $1::text, 'agentId', $3::text, 'status', 'idle'))`,
    [conversationId, deploymentId, parentAgentId],
  );
  await db.query(
    `insert into runs(id, tenant_id, principal_id, session_id, agent_id, agent_version_id, status, input, root_run_id, depth)
     values ($1, 'tenant-a', 'principal-a', $2, $3, $4, 'queued', $5::jsonb, $1, 0)`,
    [
      parentRunId,
      conversationId,
      parentAgentId,
      parentVersionId,
      JSON.stringify({ prompt: "delegate" }),
    ],
  );
  await db.query(`insert into outbox_jobs(tenant_id, run_id) values ('tenant-a', $1)`, [
    parentRunId,
  ]);
  return parentRunId;
}

describe("engine child run e2e", () => {
  it("runs a delegated task as a linked engine child run", async () => {
    try {
      await access(engineBinary);
    } catch {
      return;
    }

    const directory = await mkdtemp(join(tmpdir(), "kasitek-child-e2e-"));
    const port = 24_000 + Math.floor(Math.random() * 10_000);
    const address = `127.0.0.1:${port}`;
    const token = "child-e2e-token";
    const engineTenant = "child-e2e-tenant";
    const server = spawn(engineBinary, [], {
      env: {
        ...(() => {
          const { DATABASE_URL: _db, ...base } = process.env;
          return base;
        })(),
        ENGINE_ADDR: address,
        ENGINE_DB: join(directory, "engine.sqlite"),
        ENGINE_AUTH_TOKEN: token,
        ENGINE_TENANT_ID: engineTenant,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const cleanup: Array<() => Promise<void>> = [
      async () => {
        server.kill("SIGTERM");
        await rm(directory, { recursive: true, force: true });
      },
    ];

    try {
      await waitForHealth(`http://${address}`);
      const client = new EngineHttpClient({
        baseUrl: `http://${address}`,
        token,
        tenantId: engineTenant,
      });
      const config: ServerConfig = {
        port: 0,
        databaseUrl,
        apiKey: "test-key",
        tenantId: "tenant-a",
        principalId: "principal-a",
        executionMode: "engine",
        model: { apiKey: "", model: "scripted" },
        workerId: "child-e2e",
        rateLimitPerMinute: 1000,
        engine: { baseUrl: `http://${address}`, token, tenantId: engineTenant },
      };

      const parentAgentId = randomUUID();
      const childAgentId = randomUUID();
      const parentModel = createScriptedModelAdapter([
        {
          toolCalls: [
            {
              callId: "child-call-1",
              name: "delegate_task",
              arguments: { message: "do the child task" },
            },
          ],
        },
        { content: "parent done" },
      ]);
      const childModel = createScriptedModelAdapter([{ content: "child done" }]);
      const modelFactory: ModelFactory = (version) =>
        version.instructions.includes("Parent") ? parentModel : childModel;
      const executor = new LocalRunExecutor({ db, config, modelFactory });
      const dispatcher = new EngineDispatcher(db, client, "child-e2e-dispatcher");
      const workers = [
        new EngineWorker(client, db, executor, "child-e2e-worker-1", 50),
        new EngineWorker(client, db, executor, "child-e2e-worker-2", 50),
      ];
      const parentRunId = await seedParent(childAgentId, parentAgentId);

      const controller = new AbortController();
      const loops = [
        (async () => {
          while (!controller.signal.aborted) {
            await dispatcher.runOnce().catch(() => false);
            await sleep(20);
          }
        })(),
        ...workers.map((worker) =>
          (async () => {
            while (!controller.signal.aborted) {
              await worker.runOnce().catch(() => false);
              await sleep(20);
            }
          })(),
        ),
      ];

      try {
        let parent:
          | { status: string; output: { output?: string } | null }
          | undefined;
        const deadline = Date.now() + 30_000;
        while (Date.now() < deadline) {
          parent = await db.one(`select status, output from runs where id = $1`, [parentRunId]);
          if (parent?.status === "completed" || parent?.status === "failed") break;
          await sleep(50);
        }
        expect(parent?.status).toBe("completed");
        expect(parent?.output?.output).toBe("parent done");

        const child = await db.one<{
          id: string;
          parent_run_id: string;
          status: string;
          output: { output?: string } | null;
        }>(
          `select id, parent_run_id, status, output from runs where parent_run_id = $1`,
          [parentRunId],
        );
        expect(child?.parent_run_id).toBe(parentRunId);
        expect(child?.status).toBe("completed");
        expect(child?.output?.output).toBe("child done");
      } finally {
        controller.abort();
        await Promise.allSettled(loops);
      }
    } finally {
      for (const fn of cleanup.reverse()) await fn().catch(() => undefined);
    }
  }, 60_000);
});
