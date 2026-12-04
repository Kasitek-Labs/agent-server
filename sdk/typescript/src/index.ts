export interface AgentServerClientOptions {
  baseUrl: string;
  apiKey: string;
  fetchImpl?: typeof fetch;
}

export interface AgentServerError extends Error {
  status: number;
  body: unknown;
}

export class AgentServerClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: AgentServerClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, "");
    this.apiKey = options.apiKey;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      const error = new Error(`agent server ${response.status}`) as AgentServerError;
      error.status = response.status;
      error.body = payload;
      throw error;
    }
    return payload as T;
  }

  listAgents() { return this.request("GET", "/v1/agents"); }
  getAgent(id: string) { return this.request("GET", `/v1/agents/${encodeURIComponent(id)}`); }
  createAgent(name: string, config: Record<string, unknown>) { return this.request("POST", "/v1/agents", { name, config }); }
  createVersion(id: string, config: Record<string, unknown>) { return this.request("POST", `/v1/agents/${encodeURIComponent(id)}/versions`, { config }); }
  deploy(id: string, body: { versionId?: string; name?: string } = {}) { return this.request("POST", `/v1/agents/${encodeURIComponent(id)}/deploy`, body); }
  createConversation(deploymentId: string) { return this.request("POST", "/v1/conversations", { deploymentId }); }
  getConversation(id: string) { return this.request("GET", `/v1/conversations/${encodeURIComponent(id)}`); }
  getTree(id: string) { return this.request("GET", `/v1/conversations/${encodeURIComponent(id)}/tree`); }
  sendMessage(id: string, content: string, idempotencyKey?: string) { return this.request("POST", `/v1/conversations/${encodeURIComponent(id)}/messages`, { content, ...(idempotencyKey ? { idempotencyKey } : {}) }); }
  getRun(id: string) { return this.request("GET", `/v1/runs/${encodeURIComponent(id)}`); }
  getRunEvents(id: string) { return this.request("GET", `/v1/runs/${encodeURIComponent(id)}/events`); }
  cancelRun(id: string, reason?: string) { return this.request("POST", `/v1/runs/${encodeURIComponent(id)}/cancel`, { ...(reason ? { reason } : {}) }); }
  approveRun(id: string, approved: boolean, reason?: string) { return this.request("POST", `/v1/runs/${encodeURIComponent(id)}/approve`, { approved, ...(reason ? { reason } : {}) }); }
}

export * from "./generated.js";
