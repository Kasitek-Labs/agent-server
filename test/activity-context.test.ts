import { describe, expect, it } from "vitest";
import type { RunEvent } from "@kasitek/agent-runtime";
import { activityFromRunEvent } from "../packages/core/src/knowledge/activity.js";

const context = { tenantId: "tenant-a", sessionId: "session-a", agentId: "agent-a" };

describe("context activity projection", () => {
  it("projects context usage for the chat meter", () => {
    const event = {
      type: "context.usage",
      runId: "run-a",
      turn: 1,
      contextWindow: 1_048_576,
      effectiveContextWindow: 1_048_576,
      usageRatio: 0.00027,
      usableTokens: 900_000,
      estimatedInputTokens: 243,
      trigger: "none",
    } as RunEvent;
    const record = activityFromRunEvent(event, context);
    expect(record?.type).toBe("context.usage");
    expect(record?.summary).toBe("Context <1% used");
    expect((record?.data as { contextWindow?: number }).contextWindow).toBe(1_048_576);
  });

  it("projects maintenance and compaction as user-visible activity", () => {
    const maintained = activityFromRunEvent(
      {
        type: "context.maintained",
        runId: "run-a",
        turn: 1,
        prunedToolOutputs: 3,
        tokensBefore: 9000,
        tokensAfter: 5000,
      } as RunEvent,
      context,
    );
    expect(maintained?.summary).toBe("Pruned 3 old tool outputs");

    const compacted = activityFromRunEvent(
      {
        type: "context.compacted",
        runId: "run-a",
        turn: 1,
        droppedTurns: 4,
        prunedToolOutputs: 0,
        tokensBefore: 720_000,
        tokensAfter: 400_000,
        summary: true,
        strategy: "llm",
        truncated: false,
      } as RunEvent,
      context,
    );
    expect(compacted?.summary).toContain("Context compacted");
    expect(compacted?.summary).toContain("720");
  });
});
