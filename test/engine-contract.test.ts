import { afterAll, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { mkdtemp, rm, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  createAgentRuntime,
  createScriptedModelAdapter,
  createSessionTaskTool,
  InMemoryAgentSessionStore,
  TerminalRunError,
  type AgentDefinition,
  type ToolDefinition,
} from "kasitek-agent-runtime";
import { EngineHttpClient, EngineApiError } from "../packages/core/src/engine-client.js";
import { EngineExecutionAdapter } from "../packages/core/src/engine-executor.js";
import { EngineRunSession } from "../packages/core/src/engine-run-session.js";
import { createSessionPort } from "../packages/core/src/runtime.js";

const engineBinary = join(process.cwd(), "..", "kasitek-execution-engine", "target", "debug", "kasitek-engine-server");
const token = "contract-token";
const tenant = "contract-tenant";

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

describe("engine worker contract", () => {
  const cleanup: Array<() => Promise<void>> = [];
  afterAll(async () => {
    for (const fn of cleanup.reverse()) await fn().catch(() => undefined);
  });

  it("replays committed steps, re-leases a crashed run, and rejects stale fencing", async () => {
    try {
      await access(engineBinary);
    } catch {
      if (process.env.ENGINE_BINARY_REQUIRED === "true") {
        throw new Error(`engine binary is required: ${engineBinary}`);
      }
      // Local contract test requires the built Rust engine.
      return;
    }
    const directory = await mkdtemp(join(tmpdir(), "kasitek-engine-contract-"));
    const port = 21_000 + Math.floor(Math.random() * 10_000);
    const address = `127.0.0.1:${port}`;
    const { DATABASE_URL: _serverDatabase, ...baseEnv } = process.env;
    const server = spawn(engineBinary, [], {
      env: {
        ...baseEnv,
        ENGINE_ADDR: address,
        ENGINE_DB: join(directory, "engine.sqlite"),
        ENGINE_AUTH_TOKEN: token,
        ENGINE_TENANT_ID: tenant,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    cleanup.push(async () => {
      server.kill("SIGTERM");
      await rm(directory, { recursive: true, force: true });
    });
    await waitForHealth(`http://${address}`);

    const client = new EngineHttpClient({ baseUrl: `http://${address}`, token, tenantId: tenant });
    await client.submit("exec-contract", "run-contract");

    let toolCalls = 0;
    const model = createScriptedModelAdapter([
      { toolCalls: [{ callId: "c1", name: "echo", arguments: { value: 7 } }] },
      { content: "done" },
    ]);
    const echo: ToolDefinition = {
      name: "echo",
      description: "echo",
      inputSchema: { type: "object", properties: { value: { type: "number" } } },
      async execute(args) {
        toolCalls += 1;
        return { echo: args.value };
      },
    };
    const agent: AgentDefinition = {
      id: "durable-agent",
      instructions: "Use echo once.",
      model: { model: "scripted" },
      tools: [echo],
    };

    const firstLease = await client.lease("worker-1", 60_000);
    expect(firstLease).not.toBeNull();
    const firstSession = new EngineRunSession(client, firstLease!);
    const firstAdapter = new EngineExecutionAdapter(firstSession, {
      crashAfterSteps: 2,
      crashError: () => new TerminalRunError("simulated worker crash"),
    });
    const first = await createAgentRuntime({ model, executionAdapter: firstAdapter }).run(agent, {
      runId: "run-contract",
      prompt: "go",
    });
    expect(first.status).toBe("Failed");
    await client.fail(firstLease!, {
      code: "WORKER_CRASH",
      message: "simulated worker crash",
      retryable: true,
    });
    await sleep(20);
    await client.tick().catch(() => undefined);

    const secondLease = await client.lease("worker-2", 60_000);
    expect(secondLease).not.toBeNull();
    expect(secondLease!.fencing_token).toBeGreaterThan(firstLease!.fencing_token);
    await expect(
      client.commitStep(firstLease!, "stale-step", "tool", {}, { stale: true }),
    ).rejects.toBeInstanceOf(EngineApiError);

    const secondAdapter = new EngineExecutionAdapter(new EngineRunSession(client, secondLease!));
    const second = await createAgentRuntime({ model, executionAdapter: secondAdapter }).run(agent, {
      runId: "run-contract",
      prompt: "go",
    });
    expect(second.status).toBe("Completed");
    if (second.status === "Completed") expect(second.output).toBe("done");
    expect(model.calls.length).toBe(2);
    expect(toolCalls).toBe(1);
    await client.complete(secondLease!, { status: "completed" });

    const execution = await client.get("exec-contract");
    expect(execution.status).toBe("completed");
    expect(execution.input).toEqual({ runId: "run-contract" });
    expect(Object.keys((execution as unknown as { steps: Record<string, unknown> }).steps).length).toBeGreaterThanOrEqual(2);
  }, 30_000);

  it("suspends and resumes approval through run-scoped engine endpoints", async () => {
    try {
      await access(engineBinary);
    } catch {
      if (process.env.ENGINE_BINARY_REQUIRED === "true") {
        throw new Error(`engine binary is required: ${engineBinary}`);
      }
      return;
    }
    const directory = await mkdtemp(join(tmpdir(), "kasitek-engine-approval-"));
    const port = 22_000 + Math.floor(Math.random() * 10_000);
    const address = `127.0.0.1:${port}`;
    const server = spawn(engineBinary, [], {
      env: {
        ...(() => { const { DATABASE_URL: _db, ...base } = process.env; return base; })(),
        ENGINE_ADDR: address,
        ENGINE_DB: join(directory, "engine.sqlite"),
        ENGINE_AUTH_TOKEN: token,
        ENGINE_TENANT_ID: tenant,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    cleanup.push(async () => {
      server.kill("SIGTERM");
      await rm(directory, { recursive: true, force: true });
    });
    await waitForHealth(`http://${address}`);
    const client = new EngineHttpClient({ baseUrl: `http://${address}`, token, tenantId: tenant });
    await client.submit("exec-approval", "run-approval");
    let toolCalls = 0;
    const model = createScriptedModelAdapter([
      { toolCalls: [{ callId: "a1", name: "charge", arguments: { amount: 10 } }] },
      { content: "approved done" },
    ]);
    const agent: AgentDefinition = {
      id: "approval-agent",
      instructions: "Charge once.",
      model: { model: "scripted" },
      tools: [{
        name: "charge",
        description: "charge",
        inputSchema: { type: "object", properties: { amount: { type: "number" } } },
        requiresApproval: true,
        async execute() { toolCalls += 1; return { charged: true }; },
      }],
    };
    const firstLease = await client.runSessionLease("worker-1", 60_000);
    expect(firstLease).not.toBeNull();
    const first = await createAgentRuntime({ model, executionAdapter: new EngineExecutionAdapter(new EngineRunSession(client, firstLease!)) }).run(agent, {
      runId: "run-approval",
      prompt: "charge",
    });
    expect(first.status).toBe("Waiting");
    expect(toolCalls).toBe(0);
    const pending = first.status === "Waiting" ? first.pendingApprovals[0] : undefined;
    expect(pending?.opId).toBeTruthy();
    const execution = await client.get("exec-approval");
    expect(execution.wait?.id).toBeTruthy();
    await client.resolveWait("exec-approval", execution.wait!.id, {
      resolution: "approved",
      data: { approved: true },
    });
    const secondLease = await client.runSessionLease("worker-2", 60_000);
    expect(secondLease).not.toBeNull();
    const second = await createAgentRuntime({ model, executionAdapter: new EngineExecutionAdapter(new EngineRunSession(client, secondLease!)) }).run(agent, {
      runId: "run-approval",
      prompt: "charge",
    });
    expect(second.status).toBe("Completed");
    if (second.status === "Completed") expect(second.output).toBe("approved done");
    expect(toolCalls).toBe(1);
    await client.runSessionComplete(secondLease!, { status: "completed" });
  }, 30_000);

  it("journals delegated task-session steps in the parent engine execution", async () => {
    try {
      await access(engineBinary);
    } catch {
      if (process.env.ENGINE_BINARY_REQUIRED === "true") {
        throw new Error(`engine binary is required: ${engineBinary}`);
      }
      return;
    }
    const directory = await mkdtemp(join(tmpdir(), "kasitek-engine-child-session-"));
    const port = 23_000 + Math.floor(Math.random() * 10_000);
    const address = `127.0.0.1:${port}`;
    const server = spawn(engineBinary, [], {
      env: {
        ...(() => { const { DATABASE_URL: _db, ...base } = process.env; return base; })(),
        ENGINE_ADDR: address,
        ENGINE_DB: join(directory, "engine.sqlite"),
        ENGINE_AUTH_TOKEN: token,
        ENGINE_TENANT_ID: tenant,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    cleanup.push(async () => {
      server.kill("SIGTERM");
      await rm(directory, { recursive: true, force: true });
    });
    await waitForHealth(`http://${address}`);

    const client = new EngineHttpClient({ baseUrl: `http://${address}`, token, tenantId: tenant });
    await client.submit("exec-child-session", "run-child-session");
    const lease = await client.runSessionLease("worker-1", 60_000);
    expect(lease).not.toBeNull();
    const adapter = new EngineExecutionAdapter(new EngineRunSession(client, lease!));

    const childAgent: AgentDefinition = {
      id: "child",
      instructions: "Complete the delegated task.",
      model: { model: "scripted", maxOutputTokens: 256 },
      context: { contextWindow: 10_000 },
    };
    const childModel = createScriptedModelAdapter([{ content: "child result" }]);
    const sessionPort = createSessionPort({
      model: childModel,
      agents: { child: childAgent },
      store: new InMemoryAgentSessionStore(),
      tenantId: tenant,
      principalId: "contract-principal",
      grants: [],
      executionAdapter: adapter,
    });
    const delegateTool = createSessionTaskTool({
      port: sessionPort,
      agentId: "child",
      agent: childAgent,
      name: "delegate_task",
    });
    const parentAgent: AgentDefinition = {
      id: "parent",
      instructions: "Delegate once, then answer.",
      model: { model: "scripted", maxOutputTokens: 256 },
      context: { contextWindow: 10_000 },
      tools: [delegateTool],
    };
    const parentModel = createScriptedModelAdapter([
      { toolCalls: [{ callId: "c-child", name: "delegate_task", arguments: { message: "do it" } }] },
      { content: "parent done" },
    ]);
    const runtime = createAgentRuntime({ model: parentModel, executionAdapter: adapter });
    const outcome = await runtime.run(
      parentAgent,
      { runId: "run-child-session", prompt: "delegate" },
      { identity: { tenantId: tenant, principalId: "contract-principal", grants: [] } },
    );
    expect(outcome.status).toBe("Completed");

    const execution = await client.get("exec-child-session");
    const steps = (execution as unknown as { steps: Record<string, unknown> }).steps;
    const keys = Object.keys(steps);
    const modelKeys = keys.filter((key) => key.endsWith(":model"));
    expect(modelKeys.length).toBeGreaterThanOrEqual(3);
    expect(keys.some((key) => key.includes("run-child-session"))).toBe(true);
    expect(keys.some((key) => !key.includes("run-child-session") && key.endsWith(":model"))).toBe(true);
    await client.runSessionComplete(lease!, { status: "completed" });
  }, 30_000);

});
