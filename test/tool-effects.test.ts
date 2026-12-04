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
