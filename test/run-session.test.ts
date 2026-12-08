import { describe, expect, it } from "vitest";
import { BudgetExceededError } from "@kasitek/agent-runtime";
import { EngineExecutionAdapter } from "../packages/core/src/engine-executor.js";
import { EngineRunSession, type EngineRunSessionClient } from "../packages/core/src/engine-run-session.js";
import type { EngineLease, EngineStepRecord } from "../packages/core/src/engine-client.js";

const lease: EngineLease = {
  execution_id: "exec-1",
  attempt_id: "attempt-1",
  worker_id: "worker-1",
  fencing_token: 1,
  expires_at: Date.now() + 60_000,
};

class FakeClient implements EngineRunSessionClient {
  steps = new Map<string, EngineStepRecord>();
  heartbeats = 0;
  completed = 0;
  failed = 0;
  suspended: string[] = [];
  charged: Array<{ tokens: number; costMicros: number }> = [];
  chargeExceeded = false;

  async getStep(_id: string, key: string) {
    return this.steps.get(key) ?? null;
  }
  async runSessionCommitStep(_lease: EngineLease, key: string, kind: string, input: unknown, output: unknown) {
    const record = { key, kind, input: input as never, output: output as never, committed_at: Date.now() };
    this.steps.set(key, record);
    return record;
  }
  async runSessionHeartbeat() { this.heartbeats += 1; return lease; }
  async runSessionComplete() { this.completed += 1; return {}; }
  async runSessionFail() { this.failed += 1; return {}; }
  async runSessionSuspend(_lease: EngineLease, opId: string) { this.suspended.push(opId); return {}; }
  async charge(_lease: EngineLease, tokens: number, costMicros: number) {
    this.charged.push({ tokens, costMicros });
    return { budget_exceeded: this.chargeExceeded };
  }
}

describe("EngineRunSession", () => {
  it("journals steps, replays committed steps, heartbeats, and completes", async () => {
    const client = new FakeClient();
    const session = new EngineRunSession(client, lease, 10);
    let executions = 0;
    const first = await session.step("op-1", "tool", { input: 1 }, async () => {
      executions += 1;
      return { output: 2 };
    });
    const second = await session.step("op-1", "tool", { input: 1 }, async () => {
      executions += 1;
      return { output: 99 };
    });
    expect(first).toEqual({ output: 2 });
    expect(second).toEqual({ output: 2 });
    expect(executions).toBe(1);
    expect(client.steps.size).toBe(1);

    session.startHeartbeat();
    await new Promise((resolve) => setTimeout(resolve, 25));
    session.stopHeartbeat();
    expect(client.heartbeats).toBeGreaterThan(0);

    await session.suspend("op-2", { kind: "approval" });
    expect(client.suspended).toEqual(["op-2"]);
    await session.complete({ status: "completed" });
    expect(client.completed).toBe(1);
    await session.fail({ code: "X", message: "x", retryable: false });
    expect(client.failed).toBe(1);
  });

  it("charges model usage and stops when the engine budget is exceeded", async () => {
    const client = new FakeClient();
    client.chargeExceeded = true;
    const session = new EngineRunSession(client, lease, 10);
    const adapter = new EngineExecutionAdapter(session);

    await expect(
      adapter.executeStep(
        { opId: "model-1", runId: "run-1", turn: 1, kind: "model" },
        async () => ({ usage: { totalTokens: 25, costUsd: 0.5 } }),
      ),
    ).rejects.toBeInstanceOf(BudgetExceededError);
    expect(client.charged).toEqual([{ tokens: 25, costMicros: 500_000 }]);
  });

});
