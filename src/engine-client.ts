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
}

export interface EngineClientOptions {
  baseUrl: string;
  token?: string;
  tenantId?: string;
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

  constructor(options: EngineClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, "");
    this.token = options.token;
    this.tenantId = options.tenantId ?? "default";
  }

  private headers(contentType = false): Headers {
    const headers = new Headers({ "x-tenant-id": this.tenantId });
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

  async submit(executionId: string, runId: string): Promise<EngineExecution> {
    return this.post("/v1/executions", {
      execution_id: executionId,
      workload: { name: "agent-run", version: "1" },
      input: { runId },
      idempotency_key: runId,
      retry_policy: { max_attempts: 5, initial_delay_ms: 1, multiplier: 1, max_delay_ms: 1 },
    });
  }

  async get(id: string): Promise<EngineExecution> {
    return this.getJson(`/v1/executions/${encodeURIComponent(id)}`);
  }

  async lease(workerId: string, leaseMs: number): Promise<EngineLease | null> {
    return this.post("/v1/worker/lease", { worker_id: workerId, lease_ms: leaseMs });
  }

  async heartbeat(lease: EngineLease, leaseMs: number): Promise<EngineLease> {
    return this.post("/v1/worker/heartbeat", { lease, lease_ms: leaseMs });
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

  async resolveWait(id: string, waitId: string, resolution: JsonValue): Promise<EngineExecution> {
    return this.post(`/v1/executions/${encodeURIComponent(id)}/waits/${encodeURIComponent(waitId)}/resolve`, resolution);
  }
}
