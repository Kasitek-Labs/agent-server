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

export interface Session {
  id: string;
  sessionId?: string;
  activeAgentId?: string;
  deploymentId?: string;
  model?: string | null;
  title?: string | null;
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

export interface KnowledgeBase {
  id: string;
  name: string;
  description?: string | null;
  embedding_model?: string;
  embedding_dim?: number;
  citation_mode?: "none" | "document" | "link" | "detailed";
  status?: string;
  document_count?: number;
  chunk_count?: number;
  [key: string]: unknown;
}

export interface McpConnection {
  id: string;
  name: string;
  description?: string | null;
  server_url: string;
  transport: "streamable_http" | "sse";
  auth_type: "none" | "bearer" | "oauth";
  status: "pending" | "connected" | "needs_auth" | "error" | "disabled";
  tool_count: number;
  last_error?: string | null;
  tools?: McpTool[];
  [key: string]: unknown;
}

export interface McpTool {
  name: string;
  title?: string | null;
  description?: string | null;
  input_schema: Record<string, unknown>;
  output_schema?: Record<string, unknown> | null;
  annotations?: Record<string, unknown>;
  security_schemes?: Record<string, unknown>[];
  [key: string]: unknown;
}

export interface McpCatalogueEntry {
  id: string;
  name: string;
  description: string;
  category: string;
  serverUrl: string;
  auth: "oauth" | "none";
  registration: "auto" | "pre_registered";
  scopes?: string[];
  docsUrl?: string;
  risk: "low" | "medium" | "high";
  requiresSetup: boolean;
  setupNote?: string;
  icon: { text: string; color: string };
  connection?: McpConnection | null;
  [key: string]: unknown;
}

export interface McpConnectionInput {
  name: string;
  serverUrl: string;
  authType: "none" | "bearer" | "oauth";
  description?: string;
  iconData?: string;
  transport?: "streamable_http" | "sse";
  catalogueId?: string;
  scope?: string;
  headers?: Record<string, string>;
  token?: string;
  clientId?: string;
  clientSecret?: string;
  requiresApproval?: boolean;
  includeTools?: string[];
}

export interface KnowledgeDocument {
  id: string;
  kb_id: string;
  filename: string;
  mime_type: string;
  current_version: number;
  status: string;
  [key: string]: unknown;
}

export interface KnowledgeJob {
  id: string;
  type: string;
  status: string;
  progress?: number;
  stage?: string | null;
  error?: string | null;
  [key: string]: unknown;
}

export interface KnowledgeCitation {
  id: string;
  source: string;
  title?: string;
  uri?: string;
  page?: number;
  section?: string;
  score?: number;
}

export interface KnowledgeSearchResult {
  snippets: Array<{
    id: string;
    source: string;
    title?: string;
    uri?: string;
    content: string;
    score?: number;
    metadata?: Record<string, unknown>;
  }>;
  citations: KnowledgeCitation[];
  provenance?: Array<Record<string, unknown>>;
  noEvidence: boolean;
  latencyMs: number;
  cacheHit: boolean;
  candidates: number;
  diagnostics?: Record<string, unknown>;
}

export interface ActivityEvent {
  id: string;
  kind: string;
  type: string;
  summary: string;
  visibility: "user" | "internal";
  runId?: string;
  parentRunId?: string;
  sessionId?: string;
  agentId?: string;
  attempt?: number;
  data?: Record<string, unknown>;
  createdAt: string;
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

  createKnowledgeBase(name: string, options: {
    description?: string;
    embeddingProvider?: string;
    embeddingModel?: string;
    embeddingDim?: number;
    chunkSize?: number;
    chunkOverlap?: number;
    retrievalDefaults?: Record<string, unknown>;
    citationMode?: "none" | "document" | "link" | "detailed";
    indexBackend?: "pgvector" | "qdrant";
    redactionConfig?: Record<string, unknown>;
  } = {}) {
    return this.request<{ knowledgeBase: KnowledgeBase }>("POST", "/v1/knowledge-bases", { name, ...options });
  }
  listKnowledgeBases() { return this.request<{ knowledgeBases: KnowledgeBase[] }>("GET", "/v1/knowledge-bases"); }
  ensureDefaultKnowledgeBase() { return this.request<{ knowledgeBase: KnowledgeBase }>("POST", "/v1/knowledge-bases/ensure-default", {}); }
  getKnowledgeBase(id: string) { return this.request<{ knowledgeBase: KnowledgeBase; stats: Record<string, unknown> }>("GET", `/v1/knowledge-bases/${encodeURIComponent(id)}`); }
  updateKnowledgeBase(id: string, patch: Record<string, unknown>) { return this.request<{ knowledgeBase: KnowledgeBase }>("PATCH", `/v1/knowledge-bases/${encodeURIComponent(id)}`, patch); }
  deleteKnowledgeBase(id: string) { return this.request<{ deleted: boolean }>("DELETE", `/v1/knowledge-bases/${encodeURIComponent(id)}`); }

  listMcpCatalogue() { return this.request<{ entries: McpCatalogueEntry[] }>("GET", "/v1/mcp/catalogue"); }
  listMcpConnections() { return this.request<{ connections: McpConnection[] }>("GET", "/v1/mcp/connections"); }
  createMcpConnection(input: McpConnectionInput) { return this.request<{ connection: McpConnection }>("POST", "/v1/mcp/connections", input); }
  getMcpConnection(id: string) { return this.request<{ connection: McpConnection }>("GET", `/v1/mcp/connections/${encodeURIComponent(id)}`); }
  updateMcpConnection(id: string, patch: Record<string, unknown>) { return this.request<{ connection: McpConnection }>("PATCH", `/v1/mcp/connections/${encodeURIComponent(id)}`, patch); }
  deleteMcpConnection(id: string) { return this.request<{ deleted: boolean; disabled: boolean; references: number }>("DELETE", `/v1/mcp/connections/${encodeURIComponent(id)}`); }
  discoverMcpConnection(id: string) { return this.request<{ connection: McpConnection }>("POST", `/v1/mcp/connections/${encodeURIComponent(id)}/discover`, {}); }
  listMcpConnectionTools(id: string) { return this.request<{ tools: McpTool[] }>("GET", `/v1/mcp/connections/${encodeURIComponent(id)}/tools`); }
  startMcpOAuth(id: string) { return this.request<{ status: string; authorizationUrl?: string; connection: McpConnection }>("POST", `/v1/mcp/connections/${encodeURIComponent(id)}/oauth/start`, {}); }
  updateMcpOAuthClient(id: string, input: { clientId?: string; clientSecret?: string; scope?: string }) { return this.request<{ connection: McpConnection }>("PATCH", `/v1/mcp/connections/${encodeURIComponent(id)}/oauth/client`, input); }
  disconnectMcpOAuth(id: string) { return this.request<{ connection: McpConnection }>("POST", `/v1/mcp/connections/${encodeURIComponent(id)}/oauth/disconnect`, {}); }
  getMcpHealth() { return this.request<{ health: Record<string, unknown> }>("GET", "/v1/mcp/health"); }

  createKnowledgeUploadSession(kbId: string, input: {
    filename: string;
    mimeType: string;
    sizeBytes: number;
    documentId?: string;
    partsTotal?: number;
    checksum?: string;
    metadata?: Record<string, unknown>;
  }) {
    return this.request<{
      uploadSession: {
        id: string;
        uploadUrl?: string;
        parts: Array<{ partNumber: number; uploadUrl?: string }>;
        expiresAt: string;
      };
    }>("POST", `/v1/knowledge-bases/${encodeURIComponent(kbId)}/upload-sessions`, input);
  }
  async uploadKnowledgeBytes(kbId: string, sessionId: string, data: Uint8Array, partNumber = 1, options: RequestOptions = {}) {
    const path = `/v1/knowledge-bases/${encodeURIComponent(kbId)}/upload-sessions/${encodeURIComponent(sessionId)}?part=${partNumber}`;
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: "PUT",
      headers: {
        authorization: await this.authorization(),
        "content-type": "application/octet-stream",
        ...(options.idempotencyKey ? { "idempotency-key": options.idempotencyKey } : {}),
      },
      body: new Uint8Array(data),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (!response.ok) throw new Error(`knowledge upload failed: HTTP ${response.status}`);
  }
  completeKnowledgeUpload(kbId: string, sessionId: string, body: { metadata?: Record<string, unknown>; checksum?: string } = {}, idempotencyKey?: string) {
    return this.request<{ document: KnowledgeDocument; job: KnowledgeJob; deduplicated: boolean }>(
      "POST",
      `/v1/knowledge-bases/${encodeURIComponent(kbId)}/upload-sessions/${encodeURIComponent(sessionId)}/complete`,
      body,
      { ...(idempotencyKey ? { idempotencyKey } : {}) },
    );
  }
  cancelKnowledgeUpload(kbId: string, sessionId: string) { return this.request<{ cancelled: boolean }>("POST", `/v1/knowledge-bases/${encodeURIComponent(kbId)}/upload-sessions/${encodeURIComponent(sessionId)}/cancel`, {}); }
  listKnowledgeDocuments(kbId: string, options: { limit?: number; cursor?: string; status?: string; q?: string } = {}) {
    const query = new URLSearchParams();
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    if (options.cursor) query.set("cursor", options.cursor);
    if (options.status) query.set("status", options.status);
    if (options.q) query.set("q", options.q);
    return this.request<{ documents: KnowledgeDocument[]; nextCursor?: string }>("GET", `/v1/knowledge-bases/${encodeURIComponent(kbId)}/documents${query.size ? `?${query}` : ""}`);
  }
  getKnowledgeDocument(kbId: string, documentId: string) { return this.request<{ document: KnowledgeDocument; versions: Array<Record<string, unknown>> }>("GET", `/v1/knowledge-bases/${encodeURIComponent(kbId)}/documents/${encodeURIComponent(documentId)}`); }
  getKnowledgeDocumentChunks(kbId: string, documentId: string, options: { limit?: number; cursor?: number; includeParents?: boolean } = {}) {
    const query = new URLSearchParams();
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    if (options.cursor !== undefined) query.set("cursor", String(options.cursor));
    if (options.includeParents) query.set("includeParents", "true");
    return this.request<{ chunks: Array<Record<string, unknown>>; nextCursor?: number }>("GET", `/v1/knowledge-bases/${encodeURIComponent(kbId)}/documents/${encodeURIComponent(documentId)}/chunks${query.size ? `?${query}` : ""}`);
  }
  deleteKnowledgeDocument(kbId: string, documentId: string) { return this.request<{ deleted: boolean }>("DELETE", `/v1/knowledge-bases/${encodeURIComponent(kbId)}/documents/${encodeURIComponent(documentId)}`); }
  updateKnowledgeDocumentAcl(kbId: string, documentId: string, acl: Record<string, unknown>) { return this.request<{ document: KnowledgeDocument }>("PATCH", `/v1/knowledge-bases/${encodeURIComponent(kbId)}/documents/${encodeURIComponent(documentId)}/acl`, { acl }); }
  listKnowledgeRetrievalLogs(kbId: string, options: { limit?: number; cursor?: string } = {}) {
    const query = new URLSearchParams();
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    if (options.cursor) query.set("cursor", options.cursor);
    return this.request<{ logs: Array<Record<string, unknown>>; nextCursor?: string }>("GET", `/v1/knowledge-bases/${encodeURIComponent(kbId)}/retrieval-logs${query.size ? `?${query}` : ""}`);
  }
  reindexKnowledgeDocument(kbId: string, documentId: string, idempotencyKey?: string) { return this.request<{ job: KnowledgeJob }>("POST", `/v1/knowledge-bases/${encodeURIComponent(kbId)}/documents/${encodeURIComponent(documentId)}/reindex`, {}, { ...(idempotencyKey ? { idempotencyKey } : {}) }); }
  listKnowledgeJobs(kbId: string, options: { limit?: number; cursor?: string; status?: string; type?: string } = {}) {
    const query = new URLSearchParams();
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    if (options.cursor) query.set("cursor", options.cursor);
    if (options.status) query.set("status", options.status);
    if (options.type) query.set("type", options.type);
    return this.request<{ jobs: KnowledgeJob[]; nextCursor?: string }>("GET", `/v1/knowledge-bases/${encodeURIComponent(kbId)}/jobs${query.size ? `?${query}` : ""}`);
  }
  cancelKnowledgeJob(kbId: string, jobId: string) { return this.request<{ cancelled: boolean }>("POST", `/v1/knowledge-bases/${encodeURIComponent(kbId)}/jobs/${encodeURIComponent(jobId)}/cancel`, {}); }
  compactKnowledgeBase(kbId: string) { return this.request<{ compacted: { staleChunks: number; orphanParents: number } }>("POST", `/v1/knowledge-bases/${encodeURIComponent(kbId)}/compact`, {}); }
  reembedKnowledgeBase(kbId: string, body: { embeddingModel?: string; embeddingProvider?: string; dimensions?: number } = {}, idempotencyKey?: string) { return this.request<{ job: KnowledgeJob }>("POST", `/v1/knowledge-bases/${encodeURIComponent(kbId)}/reembed`, body, { ...(idempotencyKey ? { idempotencyKey } : {}) }); }
  activateKnowledgeIndexVersion(kbId: string, version: number) { return this.request<{ knowledgeBase: KnowledgeBase }>("POST", `/v1/knowledge-bases/${encodeURIComponent(kbId)}/index-versions/${version}/activate`, {}); }
  searchKnowledge(kbId: string, query: string, options: Omit<Record<string, unknown>, "query"> = {}) { return this.request<KnowledgeSearchResult>("POST", `/v1/knowledge-bases/${encodeURIComponent(kbId)}/search`, { query, ...options }); }
  retrieveKnowledge(kbId: string, query: string, options: Omit<Record<string, unknown>, "query"> = {}) { return this.request<{ snippets: KnowledgeSearchResult["snippets"]; citations: KnowledgeCitation[]; noEvidence: boolean; latencyMs: number }>("POST", `/v1/knowledge-bases/${encodeURIComponent(kbId)}/retrieve`, { query, ...options }); }
  getKnowledgeStats(kbId: string) { return this.request<{ stats: Record<string, unknown> }>("GET", `/v1/knowledge-bases/${encodeURIComponent(kbId)}/stats`); }
  listKnowledgeEvents(kbId: string, options: { after?: string; limit?: number } = {}) {
    const query = new URLSearchParams();
    if (options.after) query.set("after", options.after);
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    return this.request<{ events: Array<Record<string, unknown>> }>("GET", `/v1/knowledge-bases/${encodeURIComponent(kbId)}/events${query.size ? `?${query}` : ""}`);
  }
  evaluateKnowledge(kbId: string, body: { name: string; dataset: Array<Record<string, unknown>>; gate?: Record<string, number>; topK?: number; rerank?: boolean; datasetVersion?: string }) { return this.request<{ evaluation: Record<string, unknown> }>("POST", `/v1/knowledge-bases/${encodeURIComponent(kbId)}/evaluate`, body); }
  listKnowledgeEvaluations(kbId: string) { return this.request<{ evaluations: Array<Record<string, unknown>> }>("GET", `/v1/knowledge-bases/${encodeURIComponent(kbId)}/evaluations`); }
  getKnowledgeEvaluation(kbId: string, evaluationId: string) { return this.request<{ evaluation: Record<string, unknown> }>("GET", `/v1/knowledge-bases/${encodeURIComponent(kbId)}/evaluations/${encodeURIComponent(evaluationId)}`); }
  getKnowledgeDashboard() { return this.request<{ dashboard: Record<string, unknown> }>("GET", "/v1/knowledge/dashboard"); }
  updateKnowledgeFeedback(kbId: string, feedbackId: string, status: string) { return this.request<{ feedback: Record<string, unknown> }>("PATCH", `/v1/knowledge-bases/${encodeURIComponent(kbId)}/feedback/${encodeURIComponent(feedbackId)}`, { status }); }
  submitKnowledgeFeedback(kbId: string, body: { runId?: string; rating?: number; comment?: string; answerId?: string; citationIds?: string[] }) { return this.request<{ feedback: Record<string, unknown> }>("POST", `/v1/knowledge-bases/${encodeURIComponent(kbId)}/feedback`, body); }
  listKnowledgeFeedback(kbId: string) { return this.request<{ feedback: Array<Record<string, unknown>> }>("GET", `/v1/knowledge-bases/${encodeURIComponent(kbId)}/feedback`); }
  listAgentKnowledgeBases(agentId: string, versionId?: string) { return this.request<{ versionId: string; knowledgeBases: Array<Record<string, unknown>> }>("GET", `/v1/agents/${encodeURIComponent(agentId)}/knowledge-bases${versionId ? `?versionId=${encodeURIComponent(versionId)}` : ""}`); }
  attachKnowledgeBase(agentId: string, body: { kbId: string; versionId?: string; limit?: number; filters?: Record<string, unknown>; required?: boolean; citationMode?: "none" | "document" | "link" | "detailed"; retrievalConfig?: Record<string, unknown> }) { return this.request<{ versionId: string; attachment: Record<string, unknown> }>("POST", `/v1/agents/${encodeURIComponent(agentId)}/knowledge-bases`, body); }
  detachKnowledgeBase(agentId: string, kbId: string, versionId?: string) { return this.request<{ detached: boolean }>("DELETE", `/v1/agents/${encodeURIComponent(agentId)}/knowledge-bases/${encodeURIComponent(kbId)}${versionId ? `?versionId=${encodeURIComponent(versionId)}` : ""}`); }

  createKnowledgeWebhook(input: { url: string; kbId?: string; secret?: string; events?: string[] }) { return this.request<{ webhook: Record<string, unknown> }>("POST", "/v1/knowledge/webhooks", input); }
  listKnowledgeWebhooks() { return this.request<{ webhooks: Array<Record<string, unknown>> }>("GET", "/v1/knowledge/webhooks"); }
  deleteKnowledgeWebhook(webhookId: string) { return this.request<{ deleted: boolean }>("DELETE", `/v1/knowledge/webhooks/${encodeURIComponent(webhookId)}`); }
  listKnowledgeWebhookDeliveries(webhookId: string, limit = 100) { return this.request<{ deliveries: Array<Record<string, unknown>> }>("GET", `/v1/knowledge/webhooks/${encodeURIComponent(webhookId)}/deliveries?limit=${limit}`); }
  runKnowledgeRetention(days?: number) { return this.request<{ retention: Record<string, unknown> }>("POST", "/v1/knowledge/retention", days ? { days } : {}); }

  getRunActivity(runId: string, options: { after?: string; limit?: number; includeInternal?: boolean } = {}) {
    const query = new URLSearchParams();
    if (options.after) query.set("after", options.after);
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    if (options.includeInternal) query.set("includeInternal", "true");
    return this.request<{ events: ActivityEvent[] }>("GET", `/v1/runs/${encodeURIComponent(runId)}/activity${query.size ? `?${query}` : ""}`);
  }
  getSessionActivity(sessionId: string, options: { after?: string; limit?: number; includeInternal?: boolean } = {}) {
    const query = new URLSearchParams();
    if (options.after) query.set("after", options.after);
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    if (options.includeInternal) query.set("includeInternal", "true");
    return this.request<{ events: ActivityEvent[] }>("GET", `/v1/sessions/${encodeURIComponent(sessionId)}/activity${query.size ? `?${query}` : ""}`);
  }
  listActivity(options: { runId?: string; sessionId?: string; kind?: string; after?: string; limit?: number; includeInternal?: boolean } = {}) {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(options)) {
      if (value !== undefined && value !== false) query.set(key, String(value));
    }
    return this.request<{ events: ActivityEvent[] }>("GET", `/v1/activity${query.size ? `?${query}` : ""}`);
  }
  async *streamActivity(options: { runId?: string; sessionId?: string; includeInternal?: boolean; lastEventId?: string; signal?: AbortSignal } = {}): AsyncGenerator<ActivityEvent> {
    const query = new URLSearchParams();
    if (options.runId) query.set("runId", options.runId);
    if (options.sessionId) query.set("sessionId", options.sessionId);
    if (options.includeInternal) query.set("includeInternal", "true");
    const response = await this.fetchImpl(`${this.baseUrl}/v1/activity/stream${query.size ? `?${query}` : ""}`, {
      headers: {
        authorization: await this.authorization(),
        accept: "text/event-stream",
        ...(options.lastEventId ? { "last-event-id": options.lastEventId } : {}),
      },
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (!response.ok || !response.body) throw new Error(`activity stream failed: HTTP ${response.status}`);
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
        let data: unknown;
        let type: string | undefined;
        for (const line of block.split("\n")) {
          if (line.startsWith("event: ")) type = line.slice(7);
          else if (line.startsWith("data: ")) {
            try { data = JSON.parse(line.slice(6)); } catch { data = line.slice(6); }
          }
        }
        if (type === "activity" && data && typeof data === "object") {
          yield data as ActivityEvent;
        }
        index = buffer.indexOf("\n\n");
      }
    }
  }
  getAgent(id: string) { return this.request<{ agent: Agent; versions: unknown[]; deployments: Deployment[] }>("GET", `/v1/agents/${encodeURIComponent(id)}`); }
  createAgent(name: string, config: Record<string, unknown>) { return this.request<Agent>("POST", "/v1/agents", { name, config }); }
  createVersion(id: string, config: Record<string, unknown>) { return this.request<{ id: string; version: number }>("POST", `/v1/agents/${encodeURIComponent(id)}/versions`, { config }); }
  deploy(id: string, body: { versionId?: string; name?: string } = {}) { return this.request<Deployment>("POST", `/v1/agents/${encodeURIComponent(id)}/deploy`, body); }
  async createSession(deploymentId: string, options: { model?: string; title?: string } = {}) {
    return this.request<Session & { sessionId: string }>("POST", "/v1/sessions", {
      deploymentId,
      ...(options.model ? { model: options.model } : {}),
      ...(options.title ? { title: options.title } : {}),
    });
  }

  async createAgentSession(agentId: string, options: { model?: string; title?: string } = {}) {
    return this.request<Session & { sessionId: string }>("POST", "/v1/sessions", {
      agentId,
      ...(options.model ? { model: options.model } : {}),
      ...(options.title ? { title: options.title } : {}),
    });
  }

  async listSessions(options: { limit?: number; agentId?: string; includeChildren?: boolean } = {}) {
    const query = new URLSearchParams();
    if (options.limit) query.set("limit", String(options.limit));
    if (options.agentId) query.set("agentId", options.agentId);
    if (options.includeChildren) query.set("includeChildren", "true");
    const suffix = query.size ? `?${query}` : "";
    const payload = await this.request<{ sessions: Session[] }>("GET", `/v1/sessions${suffix}`);
    return { sessions: payload.sessions };
  }

  getSession(id: string, options: { limit?: number; before?: string } = {}) {
    const query = new URLSearchParams();
    if (options.limit) query.set("limit", String(options.limit));
    if (options.before) query.set("before", options.before);
    const suffix = query.size ? `?${query}` : "";
    return this.request<{ session: Session; messages: Message[] }>(
      "GET",
      `/v1/sessions/${encodeURIComponent(id)}${suffix}`,
    );
  }

  updateSession(id: string, patch: { model?: string | null; title?: string | null }) {
    return this.request<{ session: Session }>("PATCH", `/v1/sessions/${encodeURIComponent(id)}`, patch);
  }

  sendSessionMessage(id: string, content: string, options: { idempotencyKey?: string; model?: string } = {}) {
    return this.request<{ runId: string; status?: string; runStatus?: string }>(
      "POST",
      `/v1/sessions/${encodeURIComponent(id)}/messages`,
      {
        content,
        ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
        ...(options.model ? { model: options.model } : {}),
      },
    );
  }

  getSessionTranscript(id: string, options: { limit?: number; before?: string } = {}) {
    const query = new URLSearchParams();
    if (options.limit) query.set("limit", String(options.limit));
    if (options.before) query.set("before", options.before);
    const suffix = query.size ? `?${query}` : "";
    return this.request<{ sessionId: string; messages: Array<Record<string, unknown>> }>(
      "GET",
      `/v1/sessions/${encodeURIComponent(id)}/transcript${suffix}`,
    );
  }

  getSessionTree(id: string) {
    return this.request<{ sessions: Array<Record<string, unknown>> }>(
      "GET",
      `/v1/sessions/${encodeURIComponent(id)}/tree`,
    );
  }

  forkSession(id: string, atSequence?: number, title?: string) {
    return this.request<{ sessionId: string; sourceSessionId: string; atSequence: number }>(
      "POST",
      `/v1/sessions/${encodeURIComponent(id)}/fork`,
      { ...(atSequence !== undefined ? { atSequence } : {}), ...(title ? { title } : {}) },
    );
  }

  getWebSearch() { return this.request<Record<string, unknown>>("GET", "/v1/web-search"); }
  updateWebSearch(input: Record<string, unknown>) { return this.request<Record<string, unknown>>("PUT", "/v1/web-search", input); }
  testWebSearch(input: Record<string, unknown> = {}) { return this.request<{ ok: boolean; provider: string; resultCount: number; latencyMs: number }>("POST", "/v1/web-search/test", input); }
  getWebSearchUsage() { return this.request<{ usage: Record<string, number>; settings: Record<string, unknown> }>("GET", "/v1/web-search/usage"); }
  deleteWebSearchCredential(provider: string) { return this.request<Record<string, unknown>>("DELETE", `/v1/web-search/credentials/${encodeURIComponent(provider)}`); }

  getRun(id: string) { return this.request<{ run: Run; events: RunEvent[] }>("GET", `/v1/runs/${encodeURIComponent(id)}`); }
  getRunEvents(id: string) { return this.request<{ events: RunEvent[] }>("GET", `/v1/runs/${encodeURIComponent(id)}/events`); }
  cancelRun(id: string, reason?: string) { return this.request<{ runId: string; status: string }>("POST", `/v1/runs/${encodeURIComponent(id)}/cancel`, { ...(reason ? { reason } : {}) }); }
  approveRun(id: string, approved: boolean, reason?: string) { return this.request<{ runId: string; status: string }>("POST", `/v1/runs/${encodeURIComponent(id)}/approve`, { approved, ...(reason ? { reason } : {}) }); }

  async *streamRunEvents(id: string, options: StreamOptions = {}): AsyncGenerator<RunEvent> {
    yield* this.streamEvents(`/v1/runs/${encodeURIComponent(id)}/events/stream`, options);
  }

  async *streamSessionEvents(id: string, options: StreamOptions = {}): AsyncGenerator<RunEvent> {
    yield* this.streamEvents(`/v1/sessions/${encodeURIComponent(id)}/events/stream`, options);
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
