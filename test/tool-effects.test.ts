import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ToolExecutionContext } from "kasitek-agent-runtime";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { PgToolEffectStore } from "../packages/core/src/tool-effects.js";
import { buildAgentDefinition } from "../packages/core/src/runtime.js";
import type { ToolConfig } from "../packages/contracts/src/types.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for tool effect tests");

let db: Database;

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
});

afterAll(async () => {
  if (db) await db.pool.end();
});

async function seedTenant(): Promise<void> {
  await resetDatabase(db);
  await db.query(`insert into tenants(id, name) values ('tenant-a', 'Tenant A')`);
}

function context(runId: string, callId: string): ToolExecutionContext {
  return {
    runId,
    turn: 1,
    callId,
    identity: { tenantId: "tenant-a", principalId: "principal-a", grants: [] },
    signal: new AbortController().signal,
  };
}

describe("tool-boundary idempotency", () => {
  it("prevents duplicate side effects for the same idempotency key", async () => {
    await seedTenant();
    let executions = 0;
    const tool: ToolConfig = {
      name: "charge_card",
      description: "Charge a card",
      kind: "custom",
      inputSchema: { type: "object", properties: { amount: { type: "number" } } },
      async execute(args) {
        executions += 1;
        return { charged: true, amount: args.amount as number, receipt: `r-${executions}` };
      },
    };
    const agent = buildAgentDefinition(
      "billing-agent",
      { instructions: "Charge once.", model: { model: "scripted" } },
      [tool],
      [],
      undefined,
      new PgToolEffectStore(db, "tenant-a"),
    );
    const definition = agent.tools?.[0];
    expect(definition).toBeDefined();

    const first = await definition!.execute({ amount: 10 }, context("run-1", "call-1"));
    const duplicate = await definition!.execute({ amount: 10 }, context("run-1", "call-1"));
    const differentCall = await definition!.execute({ amount: 10 }, context("run-1", "call-2"));

    expect(executions).toBe(2);
    expect(duplicate).toEqual(first);
    expect((duplicate as { output: { receipt: string } }).output.receipt).toBe("r-1");
    expect((differentCall as { output: { receipt: string } }).output.receipt).toBe("r-2");

    const row = await db.one<{ status: string; output: { output: { receipt: string } } }>(
      `select status, output from tool_effects
       where tenant_id = 'tenant-a' and scope = 'charge_card' and key = 'run-1:call-1'`,
    );
    expect(row?.status).toBe("completed");
    expect(row?.output.output.receipt).toBe("r-1");
  });

  it("reclaims an expired in-progress claim", async () => {
    await seedTenant();
    const store = new PgToolEffectStore(db, "tenant-a", { owner: "worker-1", leaseMs: 1000 });
    await db.query(
      `insert into tool_effects(tenant_id, scope, key, status, input, lease_owner, lease_expires_at, attempts)
       values ('tenant-a', 'slow_tool', 'run:call', 'in_progress', '{}'::jsonb,
               'dead-worker', now() - interval '1 minute', 1)`,
    );
    const claim = await store.begin("slow_tool", "run:call", {});
    expect(claim.state).toBe("new");
    await store.complete("slow_tool", "run:call", { recovered: true });
    const row = await db.one<{ status: string; attempts: number }>(
      `select status, attempts from tool_effects where tenant_id = 'tenant-a' and scope = 'slow_tool'`,
    );
    expect(row).toMatchObject({ status: "completed", attempts: 2 });
  });

  it("recovers a claim left after provider success but before completion", async () => {
    await seedTenant();
    let externalEffects = 0;
    const first = new PgToolEffectStore(db, "tenant-a", { owner: "worker-1", leaseMs: 1000 });
    const claim = await first.begin("provider_charge", "run-crash:call", {});
    expect(claim.state).toBe("new");
    externalEffects += 1;
    await db.query(
      `update tool_effects set lease_expires_at = now() - interval '1 minute'
       where tenant_id = 'tenant-a' and scope = 'provider_charge'`,
    );
    const second = new PgToolEffectStore(db, "tenant-a", { owner: "worker-2" });
    const reclaimed = await second.begin("provider_charge", "run-crash:call", {});
    expect(reclaimed.state).toBe("new");
    externalEffects += 1;
    await second.complete("provider_charge", "run-crash:call", { recovered: true });
    expect(externalEffects).toBe(2);
    const row = await db.one<{ status: string; attempts: number }>(
      `select status, attempts from tool_effects where tenant_id = 'tenant-a' and scope = 'provider_charge'`,
    );
    expect(row).toMatchObject({ status: "completed", attempts: 2 });
  });

  it("serializes concurrent duplicates to one execution", async () => {
    await seedTenant();
    let executions = 0;
    const tool: ToolConfig = {
      name: "concurrent_charge",
      description: "Charge once",
      kind: "custom",
      inputSchema: { type: "object", properties: {} },
      async execute() {
        executions += 1;
        await new Promise((resolve) => setTimeout(resolve, 50));
        return { receipt: "one" };
      },
    };
    const agent = buildAgentDefinition(
      "concurrent-agent",
      { instructions: "Charge once.", model: { model: "scripted" } },
      [tool],
      [],
      undefined,
      new PgToolEffectStore(db, "tenant-a", { owner: "worker-1" }),
    );
    const definition = agent.tools?.[0];
    const [first, second] = await Promise.all([
      definition!.execute({}, context("run-concurrent", "call-1")),
      definition!.execute({}, context("run-concurrent", "call-1")),
    ]);
    expect(executions).toBe(1);
    expect(first).toEqual(second);
  });

  it("retries a failed claim instead of stranding it", async () => {
    await seedTenant();
    let attempts = 0;
    const tool: ToolConfig = {
      name: "flaky_once",
      description: "Fails once",
      kind: "custom",
      inputSchema: { type: "object", properties: {} },
      async execute() {
        attempts += 1;
        if (attempts === 1) throw new Error("provider unavailable");
        return { ok: true };
      },
    };
    const agent = buildAgentDefinition(
      "flaky-agent",
      { instructions: "Retry.", model: { model: "scripted" } },
      [tool],
      [],
      undefined,
      new PgToolEffectStore(db, "tenant-a"),
    );
    const definition = agent.tools?.[0];
    await expect(definition!.execute({}, context("run-2", "call-1"))).rejects.toThrow(/provider unavailable/);
    const second = await definition!.execute({}, context("run-2", "call-1"));
    expect(second).toEqual({ trust: "untrusted", source: "flaky_once", output: { ok: true } });
    expect(attempts).toBe(2);
  });
});
