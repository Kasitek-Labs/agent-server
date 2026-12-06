import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  createScriptedModelAdapter,
  type ModelProviderPort,
} from "kasitek-agent-runtime";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import { LocalRunExecutor } from "../packages/core/src/executor.js";
import {
  createEngineClient,
  createEngineClientForTenant,
  EngineWorker,
} from "../packages/core/src/engine-executor.js";
import { EngineDispatcher } from "../packages/core/src/engine-dispatcher.js";
import { WorkerCrashError } from "../packages/core/src/run-executor.js";
import { ApprovalDispatcher } from "../packages/core/src/approval-dispatcher.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import type { AgentVersionConfig, ToolConfig } from "../packages/contracts/src/types.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for engine API tests");

const engineBinary = join(process.cwd(), "..", "kasitek-execution-engine", "target", "debug", "kasitek-engine-server");
const engineRequired = process.env.ENGINE_BINARY_REQUIRED === "true";
if (!existsSync(engineBinary) && engineRequired) {
  throw new Error(`engine binary is required: ${engineBinary}`);
}

const token = "api-e2e-token";
const tenant = "tenant-engine-api";

const suite = existsSync(engineBinary) ? describe : describe.skip;

let engine: ChildProcess;
let engineDirectory: string;
let engineUrl: string;
let db: Database;
let app: FastifyInstance;
let currentModel: ModelProviderPort;

const config = (): ServerConfig => ({
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: tenant,
  principalId: "principal-engine",
  executionMode: "engine",
  model: { apiKey: "", model: "scripted" },
  workerId: "engine-api-worker",
  rateLimitPerMinute: 10_000,
  engine: { baseUrl: engineUrl, token, tenantId: tenant },
});

async function waitForEngine(): Promise<void> {
  for (let attempt = 0; attempt < 150; attempt += 1) {
    try {
      const response = await fetch(`${engineUrl}/health`);
      if (response.ok) return;
    } catch {
      // starting
    }
    await sleep(100);
  }
  throw new Error(`engine did not become healthy: ${engineUrl}`);
}

async function request(method: string, url: string, payload?: unknown) {
  const response = await app.inject({
    method: method as never,
    url,
    ...(payload !== undefined ? { payload } : {}),
    headers: { authorization: "Bearer test-key" },
  });
  return { status: response.statusCode, body: response.json() as Record<string, any> };
}

async function createAgent(name: string, agentConfig: AgentVersionConfig) {
  const created = await request("POST", "/v1/agents", { name, config: agentConfig });
  expect(created.status).toBe(200);
  const deployed = await request("POST", `/v1/agents/${created.body.id}/deploy`, {});
  expect(deployed.status).toBe(200);
  return { agentId: created.body.id as string, deploymentId: deployed.body.id as string };
}

async function createConversation(deploymentId: string): Promise<string> {
  const created = await request("POST", "/v1/conversations", { deploymentId });
  expect(created.status).toBe(200);
  return created.body.id as string;
}

async function dispatchAndWork(): Promise<void> {
  const dispatcher = new EngineDispatcher(
    db,
    (tenantId) => createEngineClientForTenant(config(), tenantId),
    "api-e2e-dispatcher",
  );
  expect(await dispatcher.runOnce()).toBe(true);
  const executor = new LocalRunExecutor({
    db,
    config: config(),
    modelFactory: () => currentModel,
  });
  const worker = new EngineWorker(
    createEngineClient(config()),
    db,
    executor,
    "api-e2e-worker",
  );
  await worker.runOnce();
}

async function dispatchApproval(): Promise<void> {
  const dispatcher = new ApprovalDispatcher(
    db,
    (tenantId) => createEngineClientForTenant(config(), tenantId),
    "api-e2e-approval-dispatcher",
  );
  expect(await dispatcher.runOnce()).toBe(true);
}

async function waitForRun(runId: string, expected: string): Promise<Record<string, any>> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const result = await request("GET", `/v1/runs/${runId}`);
    if (result.body.run.status === expected) return result.body;
    await sleep(50);
  }
  const latest = await request("GET", `/v1/runs/${runId}`);
  throw new Error(`run ${runId} did not reach ${expected}; last ${latest.body.run.status}`);
}

beforeAll(async () => {
  if (!existsSync(engineBinary)) return;
  engineDirectory = await mkdtemp(join(tmpdir(), "kasitek-engine-api-"));
  const port = 23_000 + Math.floor(Math.random() * 10_000);
  engineUrl = `http://127.0.0.1:${port}`;
  const { DATABASE_URL: _serverDatabase, ...baseEnv } = process.env;
  engine = spawn(engineBinary, [], {
    env: {
      ...baseEnv,
      ENGINE_ADDR: `127.0.0.1:${port}`,
      ENGINE_DB: join(engineDirectory, "engine.sqlite"),
      ENGINE_AUTH_TOKEN: token,
      ENGINE_TENANT_ID: tenant,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  await waitForEngine();
  db = createDatabase(databaseUrl);
  await migrate(db);
});

afterEach(async () => {
  if (app) {
    await app.close();
    app = undefined as never;
  }
});

afterAll(async () => {
  if (engine) {
    engine.kill("SIGTERM");
    await rm(engineDirectory, { recursive: true, force: true });
  }
  if (db) await db.pool.end();
});

async function startApp(turns: Parameters<typeof createScriptedModelAdapter>[0]) {
  await resetDatabase(db);
  await seedIdentity(db, {
    tenantId: tenant,
    principalId: "principal-engine",
    apiKey: "test-key",
    grants: ["tools:echo"],
    role: "admin",
  });
  currentModel = createScriptedModelAdapter(turns);
  app = buildApp({
    db,
    config: config(),
    modelFactory: () => currentModel,
  });
  await app.ready();
}

suite("public API engine mode", () => {
  it("submits, streams, and completes a run through the engine", async () => {
    await startApp([{ content: "engine api result" }]);
    const { deploymentId } = await createAgent("engine-api-agent", {
      instructions: "Answer.",
      model: { model: "scripted" },
    });
    const conversationId = await createConversation(deploymentId);
    const submitted = await request("POST", `/v1/conversations/${conversationId}/messages`, {
      content: "run through engine",
    });
    expect(submitted.status).toBe(200);
    expect(submitted.body.runStatus).toBe("queued");

    await dispatchAndWork();
    const run = await waitForRun(submitted.body.runId, "completed");
    expect(run.run.output.output).toBe("engine api result");

    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address() as { port: number };
    const controller = new AbortController();
    const stream = await fetch(
      `http://127.0.0.1:${address.port}/v1/runs/${submitted.body.runId}/events/stream`,
      { headers: { authorization: "Bearer test-key" }, signal: controller.signal },
    );
    const reader = stream.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    while (!text.includes("event: run.completed")) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += decoder.decode(chunk.value);
    }
    controller.abort();
    expect(text).toContain("event: run.completed");

    const execution = await createEngineClient(config()).get(submitted.body.runId);
    expect(execution.status).toBe("completed");
    expect(execution.input).toMatchObject({ runId: submitted.body.runId });
    expect((execution.input as { traceparent?: string }).traceparent).toMatch(
      /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/,
    );
  });

  it("approves a waiting run through the public API and resumes the engine", async () => {
    await startApp([
      { toolCalls: [{ callId: "approve", name: "charge", arguments: { amount: 5 } }] },
      { content: "approved through api" },
    ]);
    const tool: ToolConfig = {
      name: "charge",
      description: "Charge",
      kind: "echo",
      inputSchema: { type: "object", properties: { amount: { type: "number" } } },
      requiresApproval: true,
    };
    const { deploymentId } = await createAgent("engine-approval-agent", {
      instructions: "Charge once.",
      model: { model: "scripted" },
      tools: [tool],
    });
    const conversationId = await createConversation(deploymentId);
    const submitted = await request("POST", `/v1/conversations/${conversationId}/messages`, {
      content: "charge",
    });
    await dispatchAndWork();
    await waitForRun(submitted.body.runId, "waiting");

    const approved = await request("POST", `/v1/runs/${submitted.body.runId}/approve`, {
      approved: true,
    });
    expect(approved.status).toBe(200);
    expect(approved.body.status).toBe("resuming");
    await dispatchApproval();

    const executor = new LocalRunExecutor({
      db,
      config: config(),
      modelFactory: () => currentModel,
    });
    const worker = new EngineWorker(createEngineClient(config()), db, executor, "api-e2e-worker-2");
    await worker.runOnce();
    const run = await waitForRun(submitted.body.runId, "completed");
    expect(run.run.output.output).toBe("approved through api");
  });

  it("replays a crashed engine worker through the public API", async () => {
    await startApp([
      { toolCalls: [{ callId: "crash-tool", name: "echo_crash", arguments: { value: "x" } }] },
      { content: "after crash" },
    ]);
    const tool: ToolConfig = {
      name: "echo_crash",
      description: "Echo",
      kind: "echo",
      inputSchema: { type: "object", properties: { value: { type: "string" } } },
    };
    const { deploymentId } = await createAgent("engine-crash-agent", {
      instructions: "Use tool.",
      model: { model: "scripted" },
      tools: [tool],
    });
    const conversationId = await createConversation(deploymentId);
    const submitted = await request("POST", `/v1/conversations/${conversationId}/messages`, {
      content: "crash then recover",
    });
    const dispatcher = new EngineDispatcher(
      db,
      (tenantId) => createEngineClientForTenant(config(), tenantId),
      "api-e2e-crash-dispatcher",
    );
    expect(await dispatcher.runOnce()).toBe(true);
    const run = await request("GET", `/v1/runs/${submitted.body.runId}`);
    expect(run.body.run.status).not.toBe("completed");

    const executor = new LocalRunExecutor({
      db,
      config: config(),
      modelFactory: () => currentModel,
    });
    const worker = new EngineWorker(
      createEngineClient(config()),
      db,
      executor,
      "api-e2e-crash-worker",
      25_000,
      { crashAfterSteps: 1, crashError: () => new WorkerCrashError() },
    );
    await worker.runOnce();
    const crashed = await request("GET", `/v1/runs/${submitted.body.runId}`);
    expect(crashed.body.run.status).not.toBe("completed");

    const recoveryClient = createEngineClient(config());
    const recovering = new EngineWorker(
      recoveryClient,
      db,
      executor,
      "api-e2e-recovery-worker",
      0,
    );
    let recovered: Record<string, any> | undefined;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      await recoveryClient.tick().catch(() => undefined);
      await recovering.runOnce();
      const current = await request("GET", `/v1/runs/${submitted.body.runId}`);
      if (current.body.run.status === "completed") {
        recovered = current.body;
        break;
      }
      await sleep(50);
    }
    expect(recovered?.run.status).toBe("completed");
    expect(recovered?.run.output.output).toBe("after crash");
  }, 30_000);

  it("denies a waiting run through the public API and continues without the tool", async () => {
    await startApp([
      { toolCalls: [{ callId: "deny", name: "charge_denied", arguments: {} }] },
      { content: "denied path completed" },
    ]);
    const tool: ToolConfig = {
      name: "charge_denied",
      description: "Charge",
      kind: "echo",
      inputSchema: { type: "object", properties: {} },
      requiresApproval: true,
    };
    const { deploymentId } = await createAgent("engine-deny-agent", {
      instructions: "Charge once.",
      model: { model: "scripted" },
      tools: [tool],
    });
    const conversationId = await createConversation(deploymentId);
    const submitted = await request("POST", `/v1/conversations/${conversationId}/messages`, {
      content: "charge",
    });
    await dispatchAndWork();
    await waitForRun(submitted.body.runId, "waiting");
    const denied = await request("POST", `/v1/runs/${submitted.body.runId}/approve`, {
      approved: false,
      reason: "not allowed",
    });
    expect(denied.status).toBe(200);
    expect(denied.body.status).toBe("resuming");
    await dispatchApproval();
    const executor = new LocalRunExecutor({
      db,
      config: config(),
      modelFactory: () => currentModel,
    });
    const worker = new EngineWorker(createEngineClient(config()), db, executor, "api-e2e-worker-deny");
    await worker.runOnce();
    const run = await waitForRun(submitted.body.runId, "completed");
    expect(run.run.output.output).toBe("denied path completed");
  });

  it("lets cancellation win over a pending approval outbox entry", async () => {
    await startApp([
      { toolCalls: [{ callId: "race", name: "race_tool", arguments: {} }] },
      { content: "race content" },
    ]);
    const tool: ToolConfig = {
      name: "race_tool",
      description: "Race",
      kind: "echo",
      inputSchema: { type: "object", properties: {} },
      requiresApproval: true,
    };
    const { deploymentId } = await createAgent("engine-race-agent", {
      instructions: "Race.",
      model: { model: "scripted" },
      tools: [tool],
    });
    const conversationId = await createConversation(deploymentId);
    const submitted = await request("POST", `/v1/conversations/${conversationId}/messages`, {
      content: "race",
    });
    await dispatchAndWork();
    await waitForRun(submitted.body.runId, "waiting");
    const approved = await request("POST", `/v1/runs/${submitted.body.runId}/approve`, {
      approved: true,
    });
    expect(approved.status).toBe(200);
    const cancelled = await request("POST", `/v1/runs/${submitted.body.runId}/cancel`, {
      reason: "cancel wins",
    });
    expect(cancelled.status).toBe(200);
    await dispatchApproval();
    const row = await db.one<{ status: string }>(
      `select status from approval_dispatch where run_id = $1`,
      [submitted.body.runId],
    );
    expect(row?.status).toBe("delivered");
    const run = await request("GET", `/v1/runs/${submitted.body.runId}`);
    expect(run.body.run.status).toBe("cancelled");
  });

  it("cancels a dispatched run through the public API", async () => {
    await startApp([{ content: "should not complete" }]);
    const { deploymentId } = await createAgent("engine-cancel-agent", {
      instructions: "Cancel.",
      model: { model: "scripted" },
    });
    const conversationId = await createConversation(deploymentId);
    const submitted = await request("POST", `/v1/conversations/${conversationId}/messages`, {
      content: "cancel me",
    });
    const dispatcher = new EngineDispatcher(
      db,
      (tenantId) => createEngineClientForTenant(config(), tenantId),
      "api-e2e-dispatcher-cancel",
    );
    expect(await dispatcher.runOnce()).toBe(true);
    const cancelled = await request("POST", `/v1/runs/${submitted.body.runId}/cancel`, {
      reason: "stop",
    });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.status).toBe("cancelled");
    const execution = await createEngineClient(config()).get(submitted.body.runId);
    expect(execution.status).toBe("cancelled");
    const run = await request("GET", `/v1/runs/${submitted.body.runId}`);
    expect(run.body.run.status).toBe("cancelled");
  });
});
