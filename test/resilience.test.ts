import { beforeEach, describe, expect, it } from "vitest";
import type {
  ModelProviderPort,
  ModelRequest,
  ModelResponse,
} from "@kasitek/agent-runtime";
import { ResilientModelProvider, providerMetrics } from "../packages/core/src/resilience.js";

function response(content: string): ModelResponse {
  return {
    content,
    toolCalls: [],
    finishReason: "stop",
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, cachedInputTokens: 0 },
  };
}

function provider(
  id: string,
  generate: (request: ModelRequest) => Promise<ModelResponse>,
): ModelProviderPort {
  return { id, generate };
}

const request: ModelRequest = {
  model: "primary",
  systemInstructions: "test",
  messages: [{ id: "m1", role: "user", content: "hi", createdAtMs: 1, sessionId: "s" }],
  tools: [],
};

beforeEach(() => {
  for (const key of Object.keys(providerMetrics) as Array<keyof typeof providerMetrics>) {
    providerMetrics[key] = 0;
  }
});

describe("provider resilience", () => {
  it("retries a transient failure", async () => {
    let calls = 0;
    const wrapper = new ResilientModelProvider(
      provider("primary", async () => {
        calls += 1;
        if (calls === 1) throw new Error("transient");
        return response("ok");
      }),
      { maxRetries: 1, retryBaseMs: 1 },
    );
    expect((await wrapper.generate(request)).content).toBe("ok");
    expect(calls).toBe(2);
    expect(providerMetrics.retries).toBe(1);
  });

  it("times out a slow provider", async () => {
    const wrapper = new ResilientModelProvider(
      provider("primary", async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return response("late");
      }),
      { timeoutMs: 10, maxRetries: 0 },
    );
    await expect(wrapper.generate(request)).rejects.toThrow(/timeout|abort/i);
    expect(providerMetrics.timeouts).toBe(1);
  });

  it("stops retries when the budget guard is exhausted", async () => {
    let calls = 0;
    const wrapper = new ResilientModelProvider(
      provider("primary", async () => {
        calls += 1;
        throw new Error("transient");
      }),
      { maxRetries: 3, retryBaseMs: 1 },
    );
    wrapper.setBudgetGuard(() => false);
    await expect(wrapper.generate(request)).rejects.toThrow(/budget exhausted/);
    expect(calls).toBe(1);
  });

  it("opens the circuit and uses a fallback model", async () => {
    const models: string[] = [];
    const wrapper = new ResilientModelProvider(
      provider("primary", async (req) => {
        models.push(req.model);
        if (req.model === "primary") throw new Error("down");
        return response("fallback");
      }),
      {
        maxRetries: 0,
        circuitFailureThreshold: 1,
        circuitCooldownMs: 60_000,
        fallbackModel: "fallback",
      },
    );
    expect((await wrapper.generate(request)).content).toBe("fallback");
    expect((await wrapper.generate(request)).content).toBe("fallback");
    expect(models).toEqual(["primary", "fallback", "fallback"]);
    expect(models.filter((model) => model === "fallback")).toHaveLength(2);
    expect(providerMetrics.circuitOpens).toBe(1);
    expect(providerMetrics.fallbacks).toBe(2);
  });
});
