import { describe, expect, it } from "vitest";
import {
  createScriptedModelAdapter,
  InMemoryAgentSessionStore,
  type AgentDefinition,
  type AgentMessage,
  type ExecutionAdapter,
  type ExecutionStepContext,
} from "@kasitek/agent-runtime";
import { createSessionPort } from "../packages/core/src/runtime.js";

interface RecordedStep {
  runId: string;
  opId: string;
  kind: string;
}

class RecordingExecutionAdapter implements ExecutionAdapter {
  readonly id = "recording";
  readonly steps: RecordedStep[] = [];

  async executeStep<T>(context: ExecutionStepContext, fn: () => Promise<T>): Promise<T> {
    this.steps.push({
      runId: context.runId,
      opId: context.opId,
      kind: context.kind,
    });
    return fn();
  }

  async awaitApproval() {
    return { approved: true };
  }
}

function taskMessage(parentId: string, agentId: string): AgentMessage {
  return {
    id: "task-1",
    sessionId: parentId,
    from: { sessionId: parentId, agentId: "parent", kind: "agent" },
    to: { sessionId: parentId, agentId, kind: "agent" },
    type: "task",
    content: "do the child task",
    createdAtMs: Date.now(),
  };
}

describe("engine-backed session port", () => {
  it("routes delegated task steps through the supplied execution adapter", async () => {
    const adapter = new RecordingExecutionAdapter();
    const model = createScriptedModelAdapter([{ content: "child done" }]);
    const childAgent: AgentDefinition = {
      id: "child",
      instructions: "Complete the task.",
      model: { model: "scripted", maxOutputTokens: 256 },
      context: { contextWindow: 10_000 },
    };

    const port = createSessionPort({
      model,
      agents: { child: childAgent },
      store: new InMemoryAgentSessionStore(),
      tenantId: "tenant-1",
      principalId: "principal-1",
      executionAdapter: adapter,
    });

    const handle = await port.spawn({
      agentId: "child",
      mode: "task",
      task: taskMessage("parent-run", "child"),
      parentSessionId: "parent-run",
      identity: { tenantId: "tenant-1", principalId: "principal-1", grants: [] },
    });
    const outcome = await handle.wait({ for: "completion", timeoutMs: 5_000 });
    await handle.close();

    expect("status" in outcome && outcome.status).toBe("Completed");
    const childSteps = adapter.steps.filter((step) => step.runId !== "parent-run");
    expect(childSteps.length).toBeGreaterThan(0);
    expect(childSteps.some((step) => step.kind === "model")).toBe(true);
    expect(childSteps.every((step) => step.opId.length > 0)).toBe(true);
  });
});
