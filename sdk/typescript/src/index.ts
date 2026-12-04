import type { paths } from "./schema.js";

export type OpenAPIPaths = paths;

export interface Agent {
  id: string;
  name: string;
  latest_version?: number;
  versionId?: string;
  [key: string]: unknown;
}

export interface Deployment {
  id: string;
  agentId?: string;
  versionId?: string;
  [key: string]: unknown;
}

export interface Conversation {
  id: string;
  activeAgentId: string;
  deploymentId?: string;
  [key: string]: unknown;
}

export interface Message {
  id: string;
  role: string;
  content: string;
  sequence?: number;
  metadata?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface Run {
  id: string;
  status: string;
  output?: { output?: string; counters?: Record<string, unknown>; [key: string]: unknown } | null;
  error?: Record<string, unknown> | null;
  [key: string]: unknown;
}

export interface RunEvent {
  id: string;
  type: string;
  data: unknown;
  created_at?: string;
}

export interface AgentServerClientOptions {
  baseUrl: string;
  apiKey?: string;
  tokenProvider?: () => string | Promise<string>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxRetries?: number;
  allowInsecureHttp?: boolean;
  allowBrowser?: boolean;
}

export interface AgentServerError extends Error {
  status: number;
  body: unknown;
  code?: string;
  requestId?: string;
}

export interface RequestOptions {
  idempotencyKey?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxRetries?: number;
}

export interface StreamOptions {
  lastEventId?: string;
  signal?: AbortSignal;
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export class AgentServerClient {
  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly tokenProvider?: () => string | Promise<string>;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;

  constructor(options: AgentServerClientOptions) {
    if (typeof window !== "undefined" && !options.allowBrowser) {
      throw new Error("AgentServerClient is server-only; use the UI/BFF for browser access");
    }
    if (!options.apiKey && !options.tokenProvider) {
      throw new Error("AgentServerClient requires apiKey or tokenProvider");
    }
    const parsed = new URL(options.baseUrl);
    if (
      parsed.protocol !== "https:" &&
      !LOCAL_HOSTS.has(parsed.hostname) &&
      !options.allowInsecureHttp
    ) {
      throw new Error("AgentServerClient requires HTTPS outside localhost");
    }
    this.baseUrl = options.baseUrl.replace(/\/$/, "");
    this.apiKey = options.apiKey;
    this.tokenProvider = options.tokenProvider;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.maxRetries = options.maxRetries ?? 0;
  }

  private async authorization(): Promise<string> {
    const token = this.tokenProvider ? await this.tokenProvider() : this.apiKey!;
    if (!token) throw new Error("AgentServerClient token provider returned an empty token");
    return `Bearer ${token}`;
  }

  private async request<T>(method: string, path: string, body?: unknown, options: RequestOptions = {}): Promise<T> {
    const attempts = Math.max(0, options.maxRetries ?? this.maxRetries);
    let lastError: unknown;
    for (let attempt = 0; attempt <= attempts; attempt += 1) {
      const controller = new AbortController();
      const timeout = setTimeout(
        () => controller.abort(new Error("request timeout")),
        options.timeoutMs ?? this.timeoutMs,
      );
      const signal = options.signal
        ? AbortSignal.any([options.signal, controller.signal])
        : controller.signal;
      try {
        const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
          method,
          headers: {
            authorization: await this.authorization(),
            ...(body !== undefined ? { "content-type": "application/json" } : {}),
            ...(options.idempotencyKey ? { "idempotency-key": options.idempotencyKey } : {}),
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          signal,
        });
        const payload = await response.json().catch(() => null);
        if (response.ok) return payload as T;
        const error = new Error(`agent server ${response.status}`) as AgentServerError;
        error.status = response.status;
        error.body = payload;
        error.code =
          typeof payload === "object" && payload && "error" in payload
            ? ((payload as { error?: { code?: string } }).error?.code)
            : undefined;
        error.requestId =
          typeof payload === "object" && payload && "error" in payload
            ? ((payload as { error?: { requestId?: string } }).error?.requestId)
            : undefined;
        lastError = error;
        const retryable =
          (method === "GET" || method === "HEAD") &&
          (response.status === 429 || response.status >= 500);
        if (!retryable || attempt === attempts) throw error;
        const retryAfter = Number(response.headers.get("retry-after") ?? 0);
        await new Promise((resolve) => setTimeout(resolve, retryAfter > 0 ? retryAfter * 1000 : 250 * (attempt + 1)));
      } catch (error) {
        lastError = error;
        if (options.signal?.aborted || attempt === attempts) throw error;
      } finally {
        clearTimeout(timeout);
      }
    }
    throw lastError instanceof Error ? lastError : new Error("agent server request failed");
  }

  listAgents() { return this.request<{ agents: Agent[] }>("GET", "/v1/agents"); }
  getAgent(id: string) { return this.request<{ agent: Agent; versions: unknown[]; deployments: Deployment[] }>("GET", `/v1/agents/${encodeURIComponent(id)}`); }
  createAgent(name: string, config: Record<string, unknown>) { return this.request<Agent>("POST", "/v1/agents", { name, config }); }
  createVersion(id: string, config: Record<string, unknown>) { return this.request<{ id: string; version: number }>("POST", `/v1/agents/${encodeURIComponent(id)}/versions`, { config }); }
  deploy(id: string, body: { versionId?: string; name?: string } = {}) { return this.request<Deployment>("POST", `/v1/agents/${encodeURIComponent(id)}/deploy`, body); }
  createConversation(deploymentId: string) { return this.request<Conversation>("POST", "/v1/conversations", { deploymentId }); }
  getConversation(id: string, options: { limit?: number; before?: string } = {}) {
    const query = new URLSearchParams();
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    if (options.before) query.set("before", options.before);
    const suffix = query.size > 0 ? `?${query.toString()}` : "";
    return this.request<{ conversation: Conversation; messages: Message[] }>("GET", `/v1/conversations/${encodeURIComponent(id)}${suffix}`);
  }
  getTree(id: string) { return this.request<{ sessions: Array<Record<string, unknown>> }>("GET", `/v1/conversations/${encodeURIComponent(id)}/tree`); }
  sendMessage(id: string, content: string, idempotencyKey?: string) {
    return this.request<{ runId: string; status: string }>(
      "POST",
      `/v1/conversations/${encodeURIComponent(id)}/messages`,
      { content, ...(idempotencyKey ? { idempotencyKey } : {}) },
      { idempotencyKey },
    );
  }
  getRun(id: string) { return this.request<{ run: Run; events: RunEvent[] }>("GET", `/v1/runs/${encodeURIComponent(id)}`); }
  getRunEvents(id: string) { return this.request<{ events: RunEvent[] }>("GET", `/v1/runs/${encodeURIComponent(id)}/events`); }
  cancelRun(id: string, reason?: string) { return this.request<{ runId: string; status: string }>("POST", `/v1/runs/${encodeURIComponent(id)}/cancel`, { ...(reason ? { reason } : {}) }); }
  approveRun(id: string, approved: boolean, reason?: string) { return this.request<{ runId: string; status: string }>("POST", `/v1/runs/${encodeURIComponent(id)}/approve`, { approved, ...(reason ? { reason } : {}) }); }

  async *streamRunEvents(id: string, options: StreamOptions = {}): AsyncGenerator<RunEvent> {
    yield* this.streamEvents(`/v1/runs/${encodeURIComponent(id)}/events/stream`, options);
  }

  async *streamConversationEvents(id: string, options: StreamOptions = {}): AsyncGenerator<RunEvent> {
    yield* this.streamEvents(`/v1/conversations/${encodeURIComponent(id)}/events/stream`, options);
  }

  private async *streamEvents(path: string, options: StreamOptions): AsyncGenerator<RunEvent> {
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      headers: {
        authorization: await this.authorization(),
        accept: "text/event-stream",
        ...(options.lastEventId ? { "last-event-id": options.lastEventId } : {}),
      },
      signal: options.signal,
    });
    if (!response.ok || !response.body) {
      throw new Error(`agent server stream failed: HTTP ${response.status}`);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      let index = buffer.indexOf("\n\n");
      while (index >= 0) {
        const block = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const event: Partial<RunEvent> = {};
        for (const line of block.split("\n")) {
          if (line.startsWith("id: ")) event.id = line.slice(4);
          else if (line.startsWith("event: ")) event.type = line.slice(7);
          else if (line.startsWith("data: ")) {
            try { event.data = JSON.parse(line.slice(6)); } catch { event.data = line.slice(6); }
          }
        }
        if (event.type) yield event as RunEvent;
        index = buffer.indexOf("\n\n");
      }
    }
  }
}

export * from "./typed.js";
