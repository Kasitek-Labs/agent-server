import { createHmac } from "node:crypto";

export const ENGINE_PROTOCOL_VERSION = 1;

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export interface EngineLease {
  execution_id: string;
  attempt_id: string;
  worker_id: string;
  fencing_token: number;
  expires_at: number;
}

export interface EngineStepRecord {
  key: string;
  kind: string;
  input: JsonValue;
  output: JsonValue;
  committed_at: number;
}

export interface EngineExecution {
  id: string;
  status: string;
  input: JsonValue;
  result?: JsonValue | null;
  wait?: { id: string; op_id?: string } | null;
  budget_exceeded?: boolean;
  usage?: { tokens: number; cost_micros: number };
}

export interface EngineBudget {
  max_tokens?: number;
  max_cost_micros?: number;
}

export interface EngineContract {
  compatible_with?: string[];
  steps?: Array<{ key: string; kind: string }>;
  dynamic_keys?: boolean;
  allowed_kinds?: string[];
}

export interface EngineEventRecord {
  sequence: number;
  type: string;
  data: JsonValue;
}

export interface EngineClientOptions {
  baseUrl: string;
  token?: string;
  tenantId?: string;
  workerSecret?: string;
}

export class EngineApiError extends Error {
  constructor(readonly status: number, readonly body: string) {
    super(`engine API ${status}: ${body}`);
    this.name = "EngineApiError";
  }
}

export class EngineHttpClient {
  private readonly baseUrl: string;
  private readonly token?: string;
  private readonly tenantId: string;
  private readonly workerSecret?: string;

  constructor(options: EngineClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, "");
    this.token = options.token;
    this.tenantId = options.tenantId ?? "default";
    this.workerSecret = options.workerSecret;
  }

  private headers(contentType = false): Headers {
    const headers = new Headers({
      "x-tenant-id": this.tenantId,
      "x-engine-api-version": String(ENGINE_PROTOCOL_VERSION),
    });
    if (this.token) headers.set("authorization", `Bearer ${this.token}`);
    if (contentType) headers.set("content-type", "application/json");
    return headers;
  }

  private async parse<T>(response: Response): Promise<T> {
    if (!response.ok) throw new EngineApiError(response.status, await response.text());
    return (await response.json()) as T;
  }

  private async post<T>(path: string, body: unknown): Promise<T> {
    const response = await fetch(`${this.baseUrl}${path}`, {
      method: "POST",
      headers: this.headers(true),
      body: JSON.stringify(body),
    });
    return this.parse<T>(response);
  }

  private async getJson<T>(path: string): Promise<T> {
    const response = await fetch(`${this.baseUrl}${path}`, { headers: this.headers() });
    return this.parse<T>(response);
  }

  async submit(
    executionId: string,
    runId: string,
    budget?: EngineBudget,
    workloadVersion = "1",
    traceparent?: string,
  ): Promise<EngineExecution> {
    return this.post("/v1/executions", {
      execution_id: executionId,
      workload: { name: "agent-run", version: workloadVersion },
      input: { runId, ...(traceparent ? { traceparent } : {}) },
      idempotency_key: runId,
      retry_policy: { max_attempts: 5, initial_delay_ms: 1, multiplier: 1, max_delay_ms: 1 },
      ...(budget ? { budget } : {}),
    });
  }

  async submitChild(
    parentExecutionId: string,
    executionId: string,
    runId: string,
    budget?: EngineBudget,
    workloadVersion = "1",
    traceparent?: string,
  ): Promise<EngineExecution> {
    return this.post(`/v1/executions/${encodeURIComponent(parentExecutionId)}/children`, {
      execution_id: executionId,
      workload: { name: "agent-run", version: workloadVersion },
      input: { runId, ...(traceparent ? { traceparent } : {}) },
      idempotency_key: executionId,
      retry_policy: { max_attempts: 5, initial_delay_ms: 1, multiplier: 1, max_delay_ms: 1 },
      ...(budget ? { budget } : {}),
    });
  }

  async submitChildReserved(
    parentExecutionId: string,
    executionId: string,
    runId: string,
    budget: EngineBudget,
    workloadVersion = "1",
    traceparent?: string,
  ): Promise<EngineExecution> {
    return this.post(`/v1/executions/${encodeURIComponent(parentExecutionId)}/children/reserved`, {
      command: {
        execution_id: executionId,
        workload: { name: "agent-run", version: workloadVersion },
        input: { runId, ...(traceparent ? { traceparent } : {}) },
        idempotency_key: executionId,
        retry_policy: { max_attempts: 5, initial_delay_ms: 1, multiplier: 1, max_delay_ms: 1 },
      },
      budget,
    });
  }

  async get(id: string): Promise<EngineExecution> {
    return this.getJson(`/v1/executions/${encodeURIComponent(id)}`);
  }

  async eventsAfter(id: string, after = 0): Promise<EngineEventRecord[]> {
    const headers = this.headers();
    headers.set("accept", "text/event-stream");
    const response = await fetch(
      `${this.baseUrl}/v1/executions/${encodeURIComponent(id)}/events?after=${after}`,
      { headers },
    );
    if (!response.ok) {
      throw new EngineApiError(response.status, await response.text());
    }
    const text = await response.text();
    const events: EngineEventRecord[] = [];
    let sequence = after;
    for (const line of text.split("\n")) {
      if (line.startsWith("id:")) {
        const value = Number(line.slice(3).trim());
        if (Number.isFinite(value)) sequence = value;
      } else if (line.startsWith("data:")) {
        const data = line.slice(5).trim();
        if (!data) continue;
        const parsed = JSON.parse(data) as { type?: string };
        events.push({
          sequence,
          type: parsed.type ?? "engine_event",
          data: parsed as JsonValue,
        });
      }
    }
    return events;
  }

  private async workerPost<T>(path: string, workerId: string, body: unknown): Promise<T> {
    const headers = this.headers(true);
    if (this.workerSecret) {
      const timestamp = Date.now();
      const signature = createHmac("sha256", this.workerSecret)
        .update(`${timestamp}\nPOST\n${path}\n${workerId}`)
        .digest("hex");
      headers.set("x-worker-id", workerId);
      headers.set("x-worker-timestamp", String(timestamp));
      headers.set("x-worker-signature", signature);
    }
    const response = await fetch(`${this.baseUrl}${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    return this.parse<T>(response);
  }

  async lease(workerId: string, leaseMs: number): Promise<EngineLease | null> {
    return this.workerPost("/v1/worker/lease", workerId, { worker_id: workerId, lease_ms: leaseMs });
  }

  async runSessionLease(
    workerId: string,
    leaseMs: number,
    waitMs = 25_000,
  ): Promise<EngineLease | null> {
    return this.workerPost("/v1/worker/run-sessions/lease", workerId, {
      worker_id: workerId,
      lease_ms: leaseMs,
      wait_ms: waitMs,
    });
  }

  async register(
    workerId: string,
    capabilities: string[] = ["run-session", "long-poll", "batch-journal"],
  ): Promise<{ protocol_version: number }> {
    return this.workerPost("/v1/worker/register", workerId, {
      worker_id: workerId,
      capabilities,
    });
  }

  async runSessionCommitSteps(
    lease: EngineLease,
    steps: Array<{ key: string; kind: string; input: JsonValue; output: JsonValue }>,
  ): Promise<EngineStepRecord[]> {
    return this.workerPost(
      `/v1/worker/run-sessions/${encodeURIComponent(lease.execution_id)}/steps/batch`,
      lease.worker_id,
      { lease, steps },
    );
  }

  async runSessionHeartbeat(lease: EngineLease, leaseMs: number): Promise<EngineLease> {
    return this.workerPost(`/v1/worker/run-sessions/${encodeURIComponent(lease.execution_id)}/heartbeat`, lease.worker_id, { lease, lease_ms: leaseMs });
  }

  async runSessionCommitStep(
    lease: EngineLease,
    key: string,
    kind: string,
    input: JsonValue,
    output: JsonValue,
  ): Promise<EngineStepRecord> {
    return this.workerPost(
      `/v1/worker/run-sessions/${encodeURIComponent(lease.execution_id)}/steps`,
      lease.worker_id,
      { lease, key, kind, input, output },
    );
  }

  async runSessionComplete(lease: EngineLease, output: JsonValue): Promise<EngineExecution> {
    return this.workerPost(`/v1/worker/run-sessions/${encodeURIComponent(lease.execution_id)}/complete`, lease.worker_id, { lease, output });
  }

  async runSessionFail(lease: EngineLease, error: { code: string; message: string; retryable: boolean }): Promise<EngineExecution> {
    return this.workerPost(`/v1/worker/run-sessions/${encodeURIComponent(lease.execution_id)}/fail`, lease.worker_id, { lease, error });
  }

  async runSessionSuspend(lease: EngineLease, opId: string, wait: JsonValue): Promise<unknown> {
    return this.workerPost(`/v1/worker/run-sessions/${encodeURIComponent(lease.execution_id)}/suspend`, lease.worker_id, { lease, op_id: opId, wait });
  }

  async heartbeat(lease: EngineLease, leaseMs: number): Promise<EngineLease> {
    return this.workerPost("/v1/worker/heartbeat", lease.worker_id, { lease, lease_ms: leaseMs });
  }

  async getStep(id: string, key: string): Promise<EngineStepRecord | null> {
    return this.getJson(`/v1/executions/${encodeURIComponent(id)}/steps/${encodeURIComponent(key)}`);
  }

  async commitStep(
    lease: EngineLease,
    key: string,
    kind: string,
    input: JsonValue,
    output: JsonValue,
  ): Promise<EngineStepRecord> {
    return this.post("/v1/worker/steps", { lease, key, kind, input, output });
  }

  async cancel(id: string, reason: string): Promise<EngineExecution> {
    return this.post(`/v1/executions/${encodeURIComponent(id)}/cancel`, { reason });
  }

  async complete(lease: EngineLease, output: JsonValue): Promise<EngineExecution> {
    return this.post("/v1/worker/complete", { lease, output });
  }

  async fail(lease: EngineLease, error: { code: string; message: string; retryable: boolean }): Promise<EngineExecution> {
    return this.post("/v1/worker/fail", { lease, error });
  }

  async suspend(lease: EngineLease, opId: string, wait: JsonValue): Promise<unknown> {
    return this.post("/v1/worker/suspend", { lease, op_id: opId, wait });
  }

  async tick(): Promise<unknown> {
    return this.post("/v1/admin/tick", {});
  }

  async registerContract(
    workload: string,
    version: string,
    contract: EngineContract,
  ): Promise<unknown> {
    return this.post(
      `/v1/workloads/${encodeURIComponent(workload)}/versions/${encodeURIComponent(version)}/contract`,
      { steps: [], ...contract },
    );
  }

  async setBudget(id: string, budget: EngineBudget): Promise<EngineExecution> {
    return this.post(`/v1/executions/${encodeURIComponent(id)}/budget`, budget);
  }

  async charge(lease: EngineLease, tokens: number, costMicros: number): Promise<EngineExecution> {
    return this.workerPost("/v1/worker/usage", lease.worker_id, {
      lease,
      tokens,
      cost_micros: costMicros,
    });
  }

  async resolveWait(id: string, waitId: string, resolution: JsonValue): Promise<EngineExecution> {
    return this.post(`/v1/executions/${encodeURIComponent(id)}/waits/${encodeURIComponent(waitId)}/resolve`, resolution);
  }
}
