import { describe, expect, it } from "vitest";
import { EngineRunExecutor } from "../packages/core/src/engine-executor.js";

describe("EngineRunExecutor", () => {
  it("submits, resumes an approval wait, and cancels", async () => {
    const calls: Array<{ op: string; args: unknown[] }> = [];
    const client = {
      async submit(...args: unknown[]) { calls.push({ op: "submit", args }); return {}; },
      async get(...args: unknown[]) { calls.push({ op: "get", args }); return { wait: { id: "wait-1" } }; },
      async cancel(...args: unknown[]) { calls.push({ op: "cancel", args }); return {}; },
      async resolveWait(...args: unknown[]) { calls.push({ op: "resolveWait", args }); return {}; },
    };
    const db = {
      async one() { return { pending_approvals: [{ opId: "approval-op-1" }] }; },
    };
    const executor = new EngineRunExecutor(client, db);
    await executor.executeRun("run-1");
    await executor.resumeRun("run-1", { approved: true, reason: "ok" });
    executor.cancelRun("run-1", "stop");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls.map((call) => call.op)).toEqual(["submit", "get", "resolveWait", "cancel"]);
    expect(calls[2]?.args[0]).toBe("run-1");
    expect(calls[2]?.args[1]).toBe("wait-1");
    expect((calls[2]?.args[2] as { resolution: string }).resolution).toBe("approved");
  });

  it("rejects resume when no approval is pending", async () => {
    const client = {
      async submit() { return {}; },
      async get() { return { wait: null }; },
      async cancel() { return {}; },
      async resolveWait() { return {}; },
    };
    const db = { async one() { return { pending_approvals: [] }; } };
    const executor = new EngineRunExecutor(client, db);
    await expect(executor.resumeRun("run-1", { approved: true })).rejects.toThrow(/no pending approval/);
  });
});
