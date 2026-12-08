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
import { EngineSessionPort } from "../packages/core/src/engine-session.js";
import type { ModelFactory } from "../packages/core/src/runtime.js";
import type { ServerConfig } from "../packages/core/src/config.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for interactive session tests");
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

interface Seed {
  conversationId: string;
  parentRunId: string;
  parentVersionId: string;
  childVersionId: string;
}

async function seedAgents(): Promise<Seed> {
  const parentAgentId = randomUUID();
  const childAgentId = randomUUID();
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
    `insert into agents(id, tenant_id, name) values ($1, 'tenant-a', 'parent'), ($2, 'tenant-a', 'specialist')`,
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
        delegates: [{ agentId: childAgentId, mode: "session" }],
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
      JSON.stringify({ prompt: "delegate a session" }),
    ],
  );
  return { conversationId, parentRunId, parentVersionId, childVersionId };
}

async function startEngine() {
  const directory = await mkdtemp(join(tmpdir(), "kasitek-session-e2e-"));
  const port = 23_000 + Math.floor(Math.random() * 10_000);
  const address = `127.0.0.1:${port}`;
  const token = "session-e2e-token";
  const tenant = "session-e2e-tenant";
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
    client: new EngineHttpClient({ baseUrl: `http://${address}`, token, tenantId: tenant }),
    token,
    tenant,
    cleanup: async () => {
      server.kill("SIGTERM");
      await rm(directory, { recursive: true, force: true });
    },
  };
}

function configFor(engine: { baseUrl: string; token: string; tenant: string }): ServerConfig {
  return {
    port: 0,
    databaseUrl,
    apiKey: "test-key",
    tenantId: "tenant-a",
    principalId: "principal-a",
    executionMode: "engine",
    model: { apiKey: "", model: "scripted" },
    workerId: "session-e2e",
    rateLimitPerMinute: 1000,
    engine: {
      baseUrl: engine.baseUrl,
      token: engine.token,
      tenantId: engine.tenant,
    },
  };
}

async function pumpInfrastructure(
  engine: { client: EngineHttpClient },
  config: ServerConfig,
  modelFactory: ModelFactory,
  until: () => Promise<boolean>,
  timeoutMs = 20_000,
): Promise<void> {
  const executor = new LocalRunExecutor({ db, config, modelFactory });
  const dispatcher = new EngineDispatcher(db, engine.client, "session-e2e-dispatcher");
  const workers = [
    new EngineWorker(engine.client, db, executor, "session-e2e-worker-1", 50),
    new EngineWorker(engine.client, db, executor, "session-e2e-worker-2", 50),
  ];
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
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await until()) return;
      await sleep(50);
    }
    throw new Error("timed out waiting for engine session work");
  } finally {
    controller.abort();
    await Promise.allSettled(loops);
  }
}

describe("engine interactive sessions", () => {
  it("runs a session turn as a linked engine child execution", async () => {
    try {
      await access(engineBinary);
    } catch {
      return;
    }
    const engine = await startEngine();
    try {
      const seed = await seedAgents();
      const config = configFor(engine);
      const modelFactory: ModelFactory = (version) =>
        version.instructions.includes("Parent")
          ? createScriptedModelAdapter([{ content: "parent done" }])
          : createScriptedModelAdapter([{ content: "session reply" }]);
      // Make the parent execution exist and stay ready while the session turn
      // is submitted as a child.
      await engine.client.submit(seed.parentRunId, seed.parentRunId);
      const port = new EngineSessionPort(db, engine.client, {
        tenantId: "tenant-a",
        rootSessionId: seed.conversationId,
        principalId: "principal-a",
      });
      const handle = await port.spawn({
        requestId: "session-linked-1",
        agentId: (
          await db.one<{ agent_id: string }>(
            `select agent_id from agent_versions where id = $1`,
            [seed.childVersionId],
          )
        )!.agent_id,
        mode: "session",
        task: {
          id: "initial-message",
          sessionId: "session-linked-1",
          from: { sessionId: seed.parentRunId, agentId: "parent", kind: "agent" },
          to: { sessionId: "session-linked-1", agentId: "specialist", kind: "agent" },
          type: "task",
          content: "open the session",
          createdAtMs: Date.now(),
        },
        parentSessionId: seed.parentRunId,
      });
      await handle.send({
        id: "turn-1-message",
        sessionId: "session-linked-1",
        from: { sessionId: seed.parentRunId, agentId: "parent", kind: "agent" },
        to: { sessionId: "session-linked-1", agentId: "specialist", kind: "agent" },
        type: "message",
        content: "do the first turn",
        createdAtMs: Date.now(),
      });
      // Submit the child while the parent execution is still active.
      const dispatcher = new EngineDispatcher(db, engine.client, "linked-dispatcher");
      expect(await dispatcher.runOnce()).toBe(true);

      await pumpInfrastructure(engine, config, modelFactory, async () => {
        const run = await db.one<{ status: string }>(
          `select status from runs where session_id = 'session-linked-1'`,
        );
        return run?.status === "completed";
      });

      const run = await db.one<{
        id: string;
        parent_run_id: string | null;
        session_turn: number;
        status: string;
        output: { output?: string };
      }>(`select id, parent_run_id, session_turn, status, output from runs where session_id = $1`, [
        "session-linked-1",
      ]);
      expect(run).toMatchObject({
        parent_run_id: seed.parentRunId,
        session_turn: 1,
        status: "completed",
      });
      expect(run?.output.output).toBe("session reply");

      const descriptor = await db.one<{ descriptor: Record<string, unknown> }>(
        `select descriptor from sessions where session_id = $1`,
        ["session-linked-1"],
      );
      expect(descriptor?.descriptor.parentSessionId).toBe(seed.parentRunId);
      expect(descriptor?.descriptor.depth).toBe(1);
      expect(descriptor?.descriptor.status).toBe("idle");

      const messages = await db.query<{ message_id: string; payload: { content: string } }>(
        `select message_id, payload from session_messages where session_id = $1 order by sequence`,
        ["session-linked-1"],
      );
      expect(messages.at(-1)?.message_id).toBe(
        "session:session-linked-1:turn:1:assistant",
      );
      expect(messages.at(-1)?.payload.content).toBe("session reply");
    } finally {
      await engine.cleanup();
    }
  }, 60_000);

  it("executes standalone session turns and keeps history", async () => {
    try {
      await access(engineBinary);
    } catch {
      return;
    }
    const engine = await startEngine();
    try {
      const seed = await seedAgents();
      const config = configFor(engine);
      const model = createScriptedModelAdapter([
        { content: "first turn" },
        { content: "second turn" },
      ]);
      const modelFactory: ModelFactory = () => model;
      const agentId = (
        await db.one<{ agent_id: string }>(`select agent_id from agent_versions where id = $1`, [
          seed.childVersionId,
        ])
      )!.agent_id;
      const port = new EngineSessionPort(db, engine.client, {
        tenantId: "tenant-a",
        rootSessionId: seed.conversationId,
        principalId: "principal-a",
      });
      const handle = await port.spawn({
        requestId: "session-root-1",
        agentId,
        mode: "session",
        task: {
          id: "root-initial",
          sessionId: "session-root-1",
          from: { sessionId: seed.conversationId, agentId: "user", kind: "user" },
          to: { sessionId: "session-root-1", agentId, kind: "agent" },
          type: "task",
          content: "start",
          createdAtMs: Date.now(),
        },
      });
      await handle.send({
        id: "root-turn-1",
        sessionId: "session-root-1",
        from: { sessionId: seed.conversationId, agentId: "user", kind: "user" },
        to: { sessionId: "session-root-1", agentId, kind: "agent" },
        type: "message",
        content: "first question",
        createdAtMs: Date.now(),
      });
      await pumpInfrastructure(engine, config, modelFactory, async () => {
        const run = await db.one<{ status: string }>(
          `select status from runs where session_id = 'session-root-1'`,
        );
        return run?.status === "completed";
      });

      await handle.send({
        id: "root-turn-2",
        sessionId: "session-root-1",
        from: { sessionId: seed.conversationId, agentId: "user", kind: "user" },
        to: { sessionId: "session-root-1", agentId, kind: "agent" },
        type: "message",
        content: "second question",
        createdAtMs: Date.now(),
      });
      await pumpInfrastructure(engine, config, modelFactory, async () => {
        const row = await db.one<{ count: string }>(
          `select count(*)::text as count from runs
           where session_id = 'session-root-1' and status = 'completed'`,
        );
        return Number(row?.count ?? 0) === 2;
      });

      const runs = await db.query<{
        id: string;
        session_turn: number;
        parent_run_id: string | null;
        status: string;
      }>(
        `select id, session_turn, parent_run_id, status from runs
         where session_id = 'session-root-1' order by session_turn`,
      );
      expect(runs).toHaveLength(2);
      expect(runs.map((row) => row.session_turn)).toEqual([1, 2]);
      expect(runs.every((row) => row.status === "completed")).toBe(true);
      expect(runs.every((row) => row.parent_run_id === null)).toBe(true);

      const messages = await db.query<{ payload: { content: string; type: string } }>(
        `select payload from session_messages where session_id = $1 order by sequence`,
        ["session-root-1"],
      );
      expect(messages.map((row) => row.payload.content)).toEqual([
        "start",
        "first question",
        "first turn",
        "second question",
        "second turn",
      ]);
      const descriptor = await db.one<{ descriptor: Record<string, unknown> }>(
        `select descriptor from sessions where session_id = $1`,
        ["session-root-1"],
      );
      expect(descriptor?.descriptor.status).toBe("idle");
    } finally {
      await engine.cleanup();
    }
  }, 60_000);

  it("opens an interactive session from agent delegation and completes its turn", async () => {
    try {
      await access(engineBinary);
    } catch {
      return;
    }
    const engine = await startEngine();
    try {
      const seed = await seedAgents();
      const config = configFor(engine);
      const childAgent = await db.one<{ agent_id: string }>(
        `select agent_id from agent_versions where id = $1`,
        [seed.childVersionId],
      );
      const toolName = `delegate_${childAgent!.agent_id.replace(/[^a-zA-Z0-9_]/g, "_")}`;
      const parentModel = createScriptedModelAdapter([
        {
          toolCalls: [
            {
              callId: "session-call-1",
              name: toolName,
              arguments: { mode: "session", message: "open a specialist session" },
            },
          ],
        },
        { content: "parent done" },
      ]);
      const childModel = createScriptedModelAdapter([{ content: "session reply" }]);
      const modelFactory: ModelFactory = (version) =>
        version.instructions.includes("Parent") ? parentModel : childModel;
      await db.query(`insert into outbox_jobs(tenant_id, run_id) values ('tenant-a', $1)`, [
        seed.parentRunId,
      ]);

      await pumpInfrastructure(engine, config, modelFactory, async () => {
        const parent = await db.one<{ status: string }>(
          `select status from runs where id = $1`,
          [seed.parentRunId],
        );
        const session = await db.one<{ id: string }>(
          `select id from runs
           where session_id is not null and parent_run_id is not null and status = 'completed'`,
        );
        return parent?.status === "completed" && Boolean(session);
      }, 30_000);

      const parent = await db.one<{ status: string; output: { output?: string } }>(
        `select status, output from runs where id = $1`,
        [seed.parentRunId],
      );
      expect(parent?.status).toBe("completed");
      expect(parent?.output.output).toBe("parent done");

      const sessionRuns = await db.query<{
        id: string;
        session_id: string;
        session_turn: number;
        status: string;
      }>(
        `select id, session_id, session_turn, status from runs
         where session_id is not null and parent_run_id is not null`,
      );
      expect(sessionRuns).toHaveLength(1);
      expect(sessionRuns[0]?.session_turn).toBe(1);
      expect(sessionRuns[0]?.status).toBe("completed");
      const execution = await engine.client.get(sessionRuns[0]!.id);
      expect(execution.status).toBe("completed");

      const descriptor = await db.one<{ descriptor: Record<string, unknown> }>(
        `select descriptor from sessions where session_id = $1`,
        [sessionRuns[0]!.session_id],
      );
      expect(descriptor?.descriptor.parentSessionId).toBe(seed.parentRunId);
      expect(descriptor?.descriptor.mode).toBe("session");
      expect(descriptor?.descriptor.status).toBe("idle");

      const messages = await db.query<{ payload: { content: string; type: string } }>(
        `select payload from session_messages where session_id = $1 order by sequence`,
        [sessionRuns[0]!.session_id],
      );
      expect(messages.at(-1)?.payload).toMatchObject({
        type: "result",
        content: "session reply",
      });
    } finally {
      await engine.cleanup();
    }
  }, 60_000);

});
