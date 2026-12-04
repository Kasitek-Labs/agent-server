import type { EngineHttpClient, EngineLease, EngineStepRecord, JsonValue } from "./engine-client.js";

export interface EngineRunSessionClient {
  getStep(id: string, key: string): Promise<EngineStepRecord | null>;
  runSessionCommitStep(lease: EngineLease, key: string, kind: string, input: JsonValue, output: JsonValue): Promise<EngineStepRecord>;
  runSessionHeartbeat(lease: EngineLease, leaseMs: number): Promise<EngineLease>;
  runSessionComplete(lease: EngineLease, output: JsonValue): Promise<unknown>;
  runSessionFail(lease: EngineLease, error: { code: string; message: string; retryable: boolean }): Promise<unknown>;
  runSessionSuspend(lease: EngineLease, opId: string, wait: JsonValue): Promise<unknown>;
  charge?(lease: EngineLease, tokens: number, costMicros: number): Promise<{ budget_exceeded?: boolean }>;
}

/**
 * Run-oriented worker session over the engine worker protocol.
 *
 * The current engine transport is step-based; this session is the single
 * run-scoped object the worker/adapter use for heartbeat, journal, completion,
 * failure, and suspension. It can be backed by a future batched/streaming
 * transport without changing the runtime adapter.
 */
export class EngineRunSession {
  private timer?: ReturnType<typeof setInterval>;

  constructor(
    readonly client: EngineRunSessionClient,
    readonly lease: EngineLease,
    private readonly heartbeatMs = 10_000,
  ) {}

  get executionId(): string {
    return this.lease.execution_id;
  }

  async step<T>(opId: string, kind: string, input: JsonValue, fn: () => Promise<T>): Promise<T> {
    const existing = await this.client.getStep(this.executionId, opId);
    if (existing) return existing.output as T;
    const output = await fn();
    await this.client.runSessionCommitStep(this.lease, opId, kind, input, output as JsonValue);
    return output;
  }

  startHeartbeat(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.client.runSessionHeartbeat(this.lease, this.heartbeatMs).catch(() => undefined);
    }, this.heartbeatMs);
    (this.timer as unknown as { unref?: () => void }).unref?.();
  }

  stopHeartbeat(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  async suspend(opId: string, wait: JsonValue): Promise<unknown> {
    return this.client.runSessionSuspend(this.lease, opId, wait);
  }

  async complete(output: JsonValue): Promise<unknown> {
    return this.client.runSessionComplete(this.lease, output);
  }

  async fail(error: { code: string; message: string; retryable: boolean }): Promise<unknown> {
    return this.client.runSessionFail(this.lease, error);
  }

  async charge(tokens: number, costMicros: number): Promise<boolean> {
    if (!this.client.charge) return false;
    const execution = await this.client.charge(this.lease, tokens, costMicros);
    return execution.budget_exceeded === true;
  }
}

export type { EngineHttpClient };
