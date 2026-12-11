import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { z } from "zod";
import type { AgentVersionConfig, RunRow, ToolConfig } from "../../../packages/contracts/src/types.js";
import type { Database } from "../../../packages/db/src/db.js";
import type { ServerConfig } from "../../../packages/core/src/config.js";
import { authenticate, hashApiKey } from "../../../packages/core/src/auth.js";
import {
  AccountError,
  acceptInvitation,
  countAccounts,
  createAccount,
  createInvitation,
  createLoginKey,
  findAccountByEmail,
  findAccountByPrincipal,
  listAccounts,
  listPendingInvitations,
  verifyPassword,
} from "../../../packages/core/src/accounts.js";
import {
  getMaskedProvider,
  getProviderCredential,
  listProviderModels,
  listProviderPresets,
  saveProviderCredential,
  secretsKeyFor,
  testProviderConnection,
} from "../../../packages/core/src/providers.js";
import { buildAgentDefinition, createSessionPort, type ModelFactory } from "../../../packages/core/src/runtime.js";
import { PgAgentSessionStore } from "../../../packages/core/src/session-store.js";
import { PgSessionTranscriptStore } from "../../../packages/core/src/session-transcript.js";
import { WebSearchService } from "../../../packages/core/src/web-search/service.js";
import {
  ApprovalPolicyValidationError,
  approvalScopeKeyForPending,
  escalatePendingApprovals,
  expirePendingApprovals,
  type ApprovalClassifier,
  resolveApprovalPolicy,
  validateApprovalPolicy,
  withApprovalPolicy,
} from "../../../packages/core/src/approvals/index.js";
import type {
  AgentMessage,
  AgentSessionDescriptor,
  ApprovalDecision,
  ApprovalPolicy,
  ApprovalScope,
  JsonObject,
  PendingApproval,
  ToolAnnotations,
  ToolRisk,
  ToolSource,
} from "@kasitek/runtime";
import { approvalScopesFor, evaluateApproval } from "@kasitek/runtime";
import { LocalRunExecutor } from "../../../packages/core/src/executor.js";
import { createEngineClientForTenant } from "../../../packages/core/src/engine-executor.js";
import { EngineSessionPort } from "../../../packages/core/src/engine-session.js";
import { FixedWindowRateLimiter, PgRateLimiter, type RateLimiter } from "../../../packages/core/src/rate-limit.js";
import { QuotaExceededError, checkQuota } from "../../../packages/core/src/quotas.js";
import { redactSecrets } from "../../../packages/core/src/security.js";
import {
  createSpanId,
  createTraceId,
  createTraceparent,
  parseTraceparent,
  type ServerSpan,
  type ServerTracer,
} from "../../../packages/core/src/telemetry.js";
import { PgToolEffectStore, toolEffectMetrics } from "../../../packages/core/src/tool-effects.js";
import { providerMetrics } from "../../../packages/core/src/resilience.js";
import { bindInlineToolsWithClient, bindToolsWithClient } from "../../../packages/core/src/app-bind.js";
import { cancelDescendantSessions } from "../../../packages/core/src/cancellation.js";
import {
  UiSessionService,
  parseCookies,
  safeTokenEqual,
  serializeSessionCookie,
  sessionCookieName,
} from "../../../packages/core/src/ui-auth.js";
import {
  ActivityStore,
  KnowledgeNoEvidenceError,
  KnowledgeQuotaError,
  createKnowledgeService,
  type CitationMode,
  type KnowledgeService,
} from "../../../packages/core/src/knowledge/index.js";
import {
  McpClientRegistrationRequired,
  McpError,
  createMcpConnectionService,
  mcpToolMetrics,
  type McpConnectionInput,
  type McpConnectionPatch,
  type McpConnectionService,
} from "../../../packages/core/src/mcp/index.js";

export interface AppDependencies {
  db: Database;
  config: ServerConfig;
  modelFactory: ModelFactory;
  logger?: boolean;
  tracer?: ServerTracer;
  knowledge?: KnowledgeService;
  mcp?: McpConnectionService;
  approvalClassifier?: ApprovalClassifier;
  generateSessionTitles?: boolean;
  webSearch?: WebSearchService;
}

interface AgentBody {
  name: string;
  config: AgentVersionConfig;
}

interface ToolBody {
  name: string;
  kind: ToolConfig["kind"];
  inputSchema: ToolConfig["inputSchema"];
  config?: Record<string, unknown>;
}

const toolSchema = z.object({
  name: z.string().min(1),
  description: z.string().min(1),
  inputSchema: z.record(z.string(), z.unknown()),
  kind: z.enum(["echo", "http", "mcp", "custom"]).optional(),
  url: z.string().url().optional(),
  requiredGrants: z.array(z.string()).optional(),
  requiresApproval: z.boolean().optional(),
  timeoutMs: z.number().positive().optional(),
  secretRef: z.string().optional(),
}).passthrough();

const sessionPolicySchema = z.object({
  maxDepth: z.number().int().positive().optional(),
  maxFanOut: z.number().int().positive().optional(),
  maxConcurrentSessions: z.number().int().positive().optional(),
  maxHandoffs: z.number().int().positive().optional(),
  maxMessageBytes: z.number().int().positive().optional(),
  maxMailbox: z.number().int().positive().optional(),
  reserveRatio: z.number().min(0).max(1).optional(),
  reserveCapTokens: z.number().int().positive().optional(),
  delivery: z.enum(["next-turn", "interrupt", "manual"]).optional(),
  allowedAgentIds: z.array(z.string()).optional(),
}).optional();

const agentConfigSchema = z.object({
  instructions: z.string().min(1),
  tuning: z.string().optional(),
  builtinTools: z.array(z.enum(["system_health", "web_search", "web_fetch"])).optional(),
  webSearchProvider: z.enum(["tavily", "brave", "exa"]).optional(),
  model: z.object({ model: z.string().min(1) }).passthrough(),
  sessionPolicy: sessionPolicySchema,
  tools: z.array(toolSchema).optional(),
  toolIds: z.array(z.string()).optional(),
  knowledgeBaseIds: z.array(z.string().min(1)).optional(),
  citationMode: z.enum(["none", "document", "link", "detailed"]).optional(),
  limits: z.record(z.string(), z.unknown()).optional(),
  context: z.record(z.string(), z.unknown()).optional(),
  retrieval: z.record(z.string(), z.unknown()).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  handoffs: z.array(z.object({ agentId: z.string().min(1), description: z.string().min(1) }).passthrough()).optional(),
  delegates: z.array(z.object({ agentId: z.string().min(1) }).passthrough()).optional(),
}).passthrough();

function applyUiSecurityHeaders(reply: FastifyReply): void {
  reply.header("cache-control", "no-store");
  reply.header(
    "content-security-policy",
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  );
  reply.header("x-content-type-options", "nosniff");
  reply.header("referrer-policy", "no-referrer");
  reply.header("x-frame-options", "DENY");
  reply.header("permissions-policy", "camera=(), microphone=(), geolocation=()");
}

async function readUiAsset(name: string): Promise<string> {
  const candidates = [
    new URL(`../../../ui/${name}`, import.meta.url),
    new URL(`../../../../ui/${name}`, import.meta.url),
  ];
  for (const candidate of candidates) {
    try {
      return await readFile(candidate, "utf8");
    } catch {
      // try the dist-relative path
    }
  }
  throw new Error(`UI asset not found: ${name}`);
}

function uiError(reply: FastifyReply, status: number, code: string, message: string): { error: { code: string; message: string; requestId: string } } {
  reply.code(status);
  return { error: { code, message, requestId: reply.request.id } };
}

function parseApiKeyExpiry(value: string | undefined): Date | undefined {
  if (!value) return undefined;
  const expiry = new Date(value);
  if (Number.isNaN(expiry.getTime()) || expiry.getTime() <= Date.now()) {
    throw new Error("expiresAt must be a future ISO timestamp");
  }
  return expiry;
}

function hashConfig(config: unknown): string {
  return createHash("sha256").update(JSON.stringify(config)).digest("hex");
}

async function resolveAgentVersion(
  db: Database,
  tenantId: string,
  agentId: string,
  versionId?: string,
): Promise<{ id: string; config: AgentVersionConfig } | undefined> {
  if (versionId) {
    return db.one<{ id: string; config: AgentVersionConfig }>(
      `select av.id, av.config
       from agent_versions av join agents a on a.id = av.agent_id
       where av.id = $1 and av.agent_id = $2 and a.tenant_id = $3`,
      [versionId, agentId, tenantId],
    );
  }
  return db.one<{ id: string; config: AgentVersionConfig }>(
    `select av.id, av.config
     from agent_versions av join agents a on a.id = av.agent_id
     where a.tenant_id = $1 and av.agent_id = $2
     order by av.version desc limit 1`,
    [tenantId, agentId],
  );
}

async function agentKnowledgeFor(
  knowledge: KnowledgeService,
  tenantId: string,
  agentVersionId: string,
  config: AgentVersionConfig,
): Promise<{
  port?: import("@kasitek/runtime").KnowledgePort;
  retrieval?: import("@kasitek/runtime").RetrievalConfig;
  citationMode?: CitationMode;
}> {
  const attachment = await knowledge.agentKnowledgeConfig(tenantId, agentVersionId);
  const targets = [...attachment.targets];
  for (const kbId of config.knowledgeBaseIds ?? []) {
    if (!targets.some((target) => target.knowledgeBaseId === kbId)) {
      targets.push({ knowledgeBaseId: kbId });
    }
  }
  const citationMode = config.citationMode ?? attachment.citationMode;
  const retrieval = config.retrieval ?? attachment.retrieval;
  if (targets.length === 0) {
    return {
      ...(retrieval ? { retrieval } : {}),
      ...(citationMode ? { citationMode } : {}),
    };
  }
  return {
    port: knowledge.knowledgePort(tenantId, targets, { citationMode }),
    ...(retrieval ? { retrieval } : {}),
    ...(citationMode ? { citationMode } : {}),
  };
}

function knowledgeError(
  reply: FastifyReply,
  error: unknown,
): { error: { code: string; message: string } } {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof KnowledgeQuotaError) {
    reply.code(429);
    return { error: { code: error.code, message } };
  }
  if (error instanceof KnowledgeNoEvidenceError) {
    reply.code(422);
    return { error: { code: "NO_EVIDENCE", message } };
  }
  if (/not found|no longer exists/i.test(message)) {
    reply.code(404);
    return { error: { code: "NOT_FOUND", message } };
  }
  if (
    /required|invalid|unsupported|checksum|expired|incomplete|cancelled|exceeds|must be|empty|not pending/i.test(
      message,
    )
  ) {
    reply.code(400);
    return { error: { code: "INVALID_KNOWLEDGE_REQUEST", message } };
  }
  reply.code(500);
  return { error: { code: "KNOWLEDGE_ERROR", message } };
}

function mcpError(
  reply: FastifyReply,
  error: unknown,
): { error: { code: string; message: string; details?: unknown } } {
  if (error instanceof McpClientRegistrationRequired) {
    reply.code(409);
    return {
      error: {
        code: error.code,
        message: error.message,
        ...(error.discovered ? { details: error.discovered } : {}),
      },
    };
  }
  if (error instanceof McpError) {
    reply.code(error.statusCode);
    return { error: { code: error.code, message: error.message } };
  }
  const message = error instanceof Error ? error.message : String(error);
  reply.code(502);
  return { error: { code: "MCP_ERROR", message } };
}

async function audit(
  db: Database,
  auth: { tenantId: string; principalId: string },
  action: string,
  resourceType: string,
  resourceId?: string,
  metadata: Record<string, unknown> = {},
): Promise<void> {
  await db.query(
    `insert into audit_log(tenant_id, principal_id, action, resource_type, resource_id, metadata)
     values ($1, $2, $3, $4, $5, $6::jsonb)`,
    [auth.tenantId, auth.principalId, action, resourceType, resourceId ?? null, JSON.stringify(metadata)],
  );
}

async function requireAuth(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const auth = await authenticate((request.server as unknown as { db: Database }).db, request.headers.authorization);
  if (!auth) {
    reply.code(401).send({ error: { code: "UNAUTHORIZED", message: "A valid bearer API key is required", requestId: request.id } });
    return;
  }
  request.auth = auth;
}

async function sessionHandle(
  deps: AppDependencies & { knowledge: KnowledgeService },
  auth: { tenantId: string; principalId: string; grants: readonly string[]; role: "admin" | "user" },
  sessionId: string,
) {
  const row = await deps.db.one<{
    descriptor: AgentSessionDescriptor;
    root_session_id: string | null;
  }>(
    `select descriptor, root_session_id from sessions where session_id = $1 and tenant_id = $2`,
    [sessionId, auth.tenantId],
  );
  if (!row) return undefined;
  const version = await deps.db.one<{ id: string; config: AgentVersionConfig }>(
    `select av.id, av.config from agent_versions av join agents a on a.id = av.agent_id
     where a.tenant_id = $1 and av.agent_id = $2 and av.published = true
     order by av.version desc limit 1`,
    [auth.tenantId, row.descriptor.agentId],
  );
  if (!version) return undefined;
  const store = new PgAgentSessionStore(deps.db, auth.tenantId);
  if (deps.config.executionMode === "engine") {
    const port = new EngineSessionPort(
      deps.db,
      createEngineClientForTenant(deps.config, auth.tenantId),
      {
        tenantId: auth.tenantId,
        rootSessionId: row.root_session_id ?? sessionId,
      },
    );
    const handle = await port.attach(sessionId);
    return { handle, store, descriptor: row.descriptor, sessionId };
  }
  const model = await deps.modelFactory(version.config, auth.tenantId);
  const agentKnowledge = await agentKnowledgeFor(
    deps.knowledge,
    auth.tenantId,
    version.id,
    version.config,
  );
  const sessionPolicy = await resolveApprovalPolicy(deps.db, auth.tenantId, {
    agentId: row.descriptor.agentId,
    sessionId: row.root_session_id ?? sessionId,
  });
  const agent = buildAgentDefinition(
    row.descriptor.agentId,
    withApprovalPolicy(version.config, sessionPolicy),
    version.config.tools ?? [],
    [],
    undefined,
    new PgToolEffectStore(deps.db, auth.tenantId, { owner: sessionId }),
    {
      ...(agentKnowledge.port ? { knowledge: agentKnowledge.port } : {}),
      ...(agentKnowledge.retrieval ? { retrieval: agentKnowledge.retrieval } : {}),
      ...(agentKnowledge.citationMode ? { citationMode: agentKnowledge.citationMode } : {}),
      ...(deps.webSearch
        ? { webSearch: deps.webSearch, tenantId: auth.tenantId }
        : {}),
    },
    [],
    version.config.contextPolicy,
  );
  const port = createSessionPort({
    model,
    agents: { [row.descriptor.agentId]: agent },
    store,
    tenantId: auth.tenantId,
    principalId: auth.principalId,
    grants: auth.grants,
    ...(version.config.sessionPolicy ? { policy: version.config.sessionPolicy } : {}),
    ...(agentKnowledge.port ? { knowledge: agentKnowledge.port } : {}),
  });
  const handle = await port.attach(sessionId);
  return { handle, store, descriptor: row.descriptor, sessionId };
}

function idempotencyKey(request: FastifyRequest): string | undefined {
  const value = request.headers["idempotency-key"];
  return typeof value === "string" ? value : Array.isArray(value) ? value[0] : undefined;
}

function normalizeModel(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") return undefined;
  const model = value.trim();
  if (!model || model.length > 200) return undefined;
  return model;
}

function sessionMessage(sessionId: string, agentId: string, content: string, type: AgentMessage["type"] = "message"): AgentMessage {
  return {
    id: crypto.randomUUID(),
    sessionId,
    from: { sessionId, agentId: "parent", kind: "agent" },
    to: { sessionId, agentId, kind: "agent" },
    type,
    content,
    createdAtMs: Date.now(),
  };
}

export function buildApp(deps: AppDependencies): FastifyInstance {
  const configuredUiSecret = deps.config.ui?.sessionSecret;
  if (
    process.env.NODE_ENV === "production" &&
    (!configuredUiSecret || configuredUiSecret === "dev-ui-session-secret-change-me")
  ) {
    throw new Error("UI_SESSION_SECRET (32+ characters) is required in production");
  }
  const app = Fastify({ logger: deps.logger ?? false, bodyLimit: 1024 * 1024 });
  const knowledge =
    deps.knowledge ??
    createKnowledgeService(deps.db, deps.config, { workerId: deps.config.workerId });
  const mcp =
    deps.mcp ??
    createMcpConnectionService(deps.db, deps.config, {
      ...(deps.tracer ? { tracer: deps.tracer } : {}),
    });
  const activity = new ActivityStore(deps.db);
  app.addContentTypeParser(
    ["application/octet-stream", "application/pdf"],
    {
      parseAs: "buffer",
      bodyLimit: deps.config.knowledge?.maxFileBytes ?? 104_857_600,
    },
    (_request, body, done) => {
      done(null, body);
    },
  );
  app.server.requestTimeout = deps.config.requestTimeoutMs ?? 30_000;
  app.server.headersTimeout = deps.config.requestTimeoutMs ?? 30_000;
  app.server.timeout = deps.config.requestTimeoutMs ?? 30_000;
  app.server.maxRequestsPerSocket = deps.config.maxRequestsPerSocket ?? 1_000;
  app.setErrorHandler((error, request, reply) => {
    request.log.error({ error: redactSecrets(error instanceof Error ? error.message : String(error)) }, "request failed");
    const statusCode = (error as { statusCode?: number }).statusCode;
    if (statusCode === 413) {
      reply.code(413).send({
        error: {
          code: "PAYLOAD_TOO_LARGE",
          message: "Request body exceeds the configured limit",
          requestId: request.id,
        },
      });
      return;
    }
    if (statusCode && statusCode >= 400 && statusCode < 500) {
      reply.code(statusCode).send({
        error: {
          code: "REQUEST_ERROR",
          message: redactSecrets(error instanceof Error ? error.message : String(error)),
          requestId: request.id,
        },
      });
      return;
    }
    reply.code(500).send({
      error: {
        code: "INTERNAL_ERROR",
        message:
          process.env.NODE_ENV === "production"
            ? "Internal server error"
            : redactSecrets(error instanceof Error ? error.message : String(error)),
        requestId: request.id,
      },
    });
  });
  // Uniform envelope normalization: stamp requestId into any JSON error
  // envelope that lacks one (route-level { error: { code, message } }
  // returns, uiError, auth shortcuts), so every API error carries all of
  // code + message + requestId. Non-JSON payloads (SSE, assets) untouched.
  app.addHook("onSend", (request, reply, payload, done) => {
    try {
      const contentType = String(reply.getHeader("content-type") ?? "");
      if (typeof payload === "string" && contentType.includes("application/json")) {
        const parsed = JSON.parse(payload) as { error?: { code?: unknown; requestId?: unknown } };
        if (
          parsed &&
          typeof parsed === "object" &&
          parsed.error &&
          typeof parsed.error === "object" &&
          typeof parsed.error.code === "string" &&
          parsed.error.requestId === undefined
        ) {
          parsed.error.requestId = request.id;
          done(null, JSON.stringify(parsed));
          return;
        }
      }
    } catch {
      // Fall through with the original payload.
    }
    done();
  });

  // Uniform envelope for unmatched routes (Fastify's default 404 is not
  // shaped like our other errors).
  app.setNotFoundHandler((request, reply) => {
    reply.code(404).send({
      error: {
        code: "NOT_FOUND",
        message: `Route ${request.method} ${request.url} not found`,
        requestId: request.id,
      },
    });
  });
  (app as unknown as { db: Database }).db = deps.db;
  (app as unknown as { knowledge: KnowledgeService }).knowledge = knowledge;
  (app as unknown as { mcp: McpConnectionService }).mcp = mcp;
  const webSearch =
    deps.webSearch ?? new WebSearchService(deps.db, secretsKeyFor(deps.config));
  const executor = new LocalRunExecutor({
    db: deps.db,
    config: deps.config,
    modelFactory: deps.modelFactory,
    ...(deps.tracer ? { tracer: deps.tracer } : {}),
    ...(deps.config.runSource ? { runSource: deps.config.runSource } : {}),
    knowledge,
    mcp,
    ...(deps.approvalClassifier ? { approvalClassifier: deps.approvalClassifier } : {}),
    ...(deps.generateSessionTitles ? { generateSessionTitles: true } : {}),
    webSearch,
    logger: app.log,
  });
  const limiter: RateLimiter =
    (deps.config.rateLimitStore ?? "memory") === "postgres"
      ? new PgRateLimiter(deps.db)
      : new FixedWindowRateLimiter();
  const uiLoginLimiter = new FixedWindowRateLimiter();
  const approvalDecisionLimiter = new FixedWindowRateLimiter();
  const maxConcurrentRequests = deps.config.maxConcurrentRequests ?? 200;
  let activeRequests = 0;
  const metrics = {
    requests: 0,
    errors: 0,
    durationMs: 0,
    sseConnections: 0,
    rateLimited: 0,
    quotaRejected: 0,
    busy: 0,
  };
  const requestSpans = new WeakMap<object, ServerSpan>();
  const annotateRequest = (request: FastifyRequest, key: string, value: string): void => {
    requestSpans.get(request)?.setAttribute(key, value);
  };
  app.addHook("onRequest", async (request, reply) => {
    metrics.requests += 1;
    if (activeRequests >= maxConcurrentRequests) {
      metrics.busy += 1;
      reply.code(503).send({
        error: { code: "SERVER_BUSY", message: "Too many concurrent requests" },
      });
      return;
    }
    activeRequests += 1;
    (request as unknown as { activeCounted?: boolean }).activeCounted = true;
    const incoming = typeof request.headers.traceparent === "string"
      ? parseTraceparent(request.headers.traceparent)
      : undefined;
    const traceId = incoming?.traceId ?? createTraceId();
    const span = deps.tracer?.startSpan(
      "http.request",
      { method: request.method, url: request.url },
      { traceId, ...(incoming?.parentSpanId ? { parentSpanId: incoming.parentSpanId } : {}) },
    );
    request.headers.traceparent = createTraceparent(traceId, span?.spanId ?? createSpanId());
    if (span) requestSpans.set(request, span);
  });
  app.addHook("onResponse", async (request, reply) => {
    if ((request as unknown as { activeCounted?: boolean }).activeCounted) {
      activeRequests = Math.max(0, activeRequests - 1);
    }
    metrics.durationMs += reply.elapsedTime;
    if (reply.statusCode >= 400) metrics.errors += 1;
    const span = requestSpans.get(request);
    if (span) {
      span.setAttribute("http.status_code", reply.statusCode);
      span.end();
      requestSpans.delete(request);
    }
  });

  const uiSessions = new UiSessionService(deps.db, {
    secret: configuredUiSecret ?? "dev-ui-session-secret-change-me",
    ttlSeconds: deps.config.ui?.sessionTtlSeconds ?? 28_800,
  });
  const uiSecureCookies = deps.config.ui?.secureCookies ?? false;
  const sessionPayload = (
    session: { csrfToken: string; expiresAt: Date },
    auth: { tenantId: string; principalId: string; role: "admin" | "user" },
    account?: { email: string; display_name: string | null },
  ) => ({
    authenticated: true,
    tenantId: auth.tenantId,
    principalId: auth.principalId,
    role: auth.role,
    ...(account ? { email: account.email, displayName: account.display_name } : {}),
    csrfToken: session.csrfToken,
    expiresAt: session.expiresAt.toISOString(),
  });
  const loginLimited = (request: FastifyRequest, key: string) =>
    uiLoginLimiter.check(`ui-login:${request.ip}:${key}`, 10, 60_000);
  const uiSessionCleanup = setInterval(() => {
    void uiSessions.cleanupExpired().catch(() => undefined);
  }, 3_600_000);
  (uiSessionCleanup as unknown as { unref?: () => void }).unref?.();
  app.addHook("onClose", async () => clearInterval(uiSessionCleanup));

  const quotaRejected = (reply: FastifyReply, error: QuotaExceededError) => {
    metrics.quotaRejected += 1;
    reply.code(429);
    return {
      error: {
        code: "QUOTA_EXCEEDED",
        message: error.message,
        resource: error.resource,
        limit: error.limit,
      },
    };
  };

  // First-party OAuth bridge for local evaluation clients.
  const oauthTokenScopes = new Map<string, Set<string>>();
  const requiredOAuthScope = (method: string, rawUrl: string): string | undefined => {
    const path = new URL(rawUrl, "http://local").pathname;
    if (path === "/v1/auth/me") return undefined;
    if (path.startsWith("/v1/agents")) return method === "GET" ? "agents:read" : "agents:write";
    if (path.startsWith("/v1/tools")) return method === "GET" ? "tools:read" : "tools:write";
    if (path.startsWith("/v1/knowledge")) return method === "GET" ? "knowledge:read" : "knowledge:write";
    if (path.startsWith("/v1/mcp")) return method === "GET" ? "tools:read" : "tools:write";
    if (path.startsWith("/v1/sessions") || path.startsWith("/v1/runs")) return method === "GET" ? "runs:read" : "sessions:write";
    if (path.startsWith("/v1/approvals")) return "approvals:write";
    return undefined;
  };
  const oauthCodes = new Map<string, {
    tenantId: string;
    principalId: string;
    redirectUri: string;
    challenge: string;
    scopes: string[];
    expiresAt: number;
  }>();
  const oauthScopes = new Set([
    "agents:read",
    "agents:write",
    "tools:read",
    "tools:write",
    "knowledge:read",
    "knowledge:write",
    "sessions:write",
    "runs:read",
    "approvals:write",
  ]);
  const oauthLoginScript = `(function () {
    const form = document.getElementById("oauth-login-form");
    if (!form) return;
    const error = document.getElementById("oauth-login-error");
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const email = document.getElementById("oauth-email").value;
      const password = document.getElementById("oauth-password").value;
      const apiKey = document.getElementById("oauth-api-key").value;
      const response = email
        ? await fetch("/ui/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password }) })
        : await fetch("/ui/session", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ apiKey }) });
      if (response.ok) {
        location.reload();
        return;
      }
      const payload = await response.json().catch(() => ({}));
      error.textContent = payload?.error?.message || "Sign-in failed";
    });
  })();`;
  const oauthStyles = `body{font:15px/1.45 Inter,Arial,sans-serif;color:#172b39;background:#f4f6f7;margin:0}main{max-width:560px;margin:8vh auto;background:#fff;border:1px solid #d9e1e5;border-radius:10px;padding:28px}h1{font-size:24px;margin:0 0 6px}p{color:#536773}label{display:block;font-size:11px;text-transform:uppercase;letter-spacing:.08em;color:#536773;margin-top:16px}input{width:100%;box-sizing:border-box;margin-top:5px;padding:9px 10px;border:1px solid #c4d0d7;border-radius:5px;font:inherit}button{margin-top:20px;padding:10px 14px;border:0;border-radius:5px;background:#245f88;color:#fff;font:inherit;cursor:pointer}.secondary{background:transparent;color:#245f88;border:1px solid #c4d0d7;margin-left:8px}.error{color:#a12b1c}.scope{font-family:monospace;font-size:12px;background:#f4f6f7;padding:2px 5px;border-radius:4px}.note{font-size:12px;color:#536773}`;

  app.get("/ui/oauth/styles.css", async (_request, reply) => {
    reply.type("text/css; charset=utf-8");
    return oauthStyles;
  });
  app.get("/ui/oauth/login.js", async (_request, reply) => {
    reply.type("application/javascript; charset=utf-8");
    return oauthLoginScript;
  });

  app.get("/ui/oauth/authorize", async (request, reply) => {
    applyUiSecurityHeaders(reply);
    const query = request.query as Record<string, string | undefined>;
    const redirectUri = query.redirect_uri ?? "";
    const clientId = query.client_id ?? "";
    const challenge = query.code_challenge ?? "";
    const responseType = query.response_type ?? "";
    const method = query.code_challenge_method ?? "";
    if (clientId !== "evals") return reply.code(400).type("text/plain").send("unknown oauth client");
    if (responseType !== "code") return reply.code(400).type("text/plain").send("response_type must be code");
    if (method !== "S256" || !challenge) return reply.code(400).type("text/plain").send("PKCE S256 is required");
    if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+\/oauth\/callback$/.test(redirectUri)) {
      return reply.code(400).type("text/plain").send("redirect_uri must be a loopback callback");
    }
    const token = parseCookies(request.headers.cookie)[sessionCookieName()];
    const session = token ? await uiSessions.verify(token) : undefined;
    if (!session) {
      reply.type("text/html; charset=utf-8");
      return `<!doctype html><html><head><meta charset="utf-8"><title>Authorize KasiTek Evals</title><link rel="stylesheet" href="/ui/oauth/styles.css"></head><body><main><h1>Connect KasiTek Evals</h1><p>Sign in to authorize KasiTek Evals to create and run eval agents in this workspace.</p><form id="oauth-login-form"><label>Email<input id="oauth-email" type="email" autocomplete="username"></label><label>Password<input id="oauth-password" type="password" autocomplete="current-password"></label><button type="submit">Sign in</button><p class="error" id="oauth-login-error"></p><p class="note">Or use an API key</p><label>API key<input id="oauth-api-key" type="password"></label></form><script src="/ui/oauth/login.js" defer></script></main></body></html>`;
    }
    if (query.consent !== "1") {
      reply.type("text/html; charset=utf-8");
      const scopes = String(query.scope ?? "").split(/\s+/).filter(Boolean);
      const params = new URLSearchParams({ ...query, consent: "1" } as Record<string, string>);
      return `<!doctype html><html><head><meta charset="utf-8"><title>Authorize KasiTek Evals</title><link rel="stylesheet" href="/ui/oauth/styles.css"></head><body><main><h1>Authorize KasiTek Evals</h1><p>Signed in as <strong>${String(session.principalId).replace(/</g, "&lt;")}</strong> in tenant <strong>${String(session.tenantId).replace(/</g, "&lt;")}</strong>.</p><p>This will allow the evaluation harness to:</p><p>${scopes.map((scope) => `<span class="scope">${scope.replace(/</g, "&lt;")}</span>`).join(" ")}</p><p class="note">The harness will create eval agents, tools, and knowledge bases in this tenant.</p><a href="/ui/oauth/authorize?${params.toString()}"><button>Authorize</button></a><a class="secondary" href="/ui"><button class="secondary">Cancel</button></a></main></body></html>`;
    }
    const code = randomUUID().replace(/-/g, "");
    const scopes = String(query.scope ?? "").split(/\s+/).filter((scope) => oauthScopes.has(scope));
    oauthCodes.set(code, {
      tenantId: session.tenantId,
      principalId: session.principalId,
      redirectUri,
      challenge,
      scopes,
      expiresAt: Date.now() + 5 * 60_000,
    });
    const redirect = new URL(redirectUri);
    redirect.searchParams.set("code", code);
    if (query.state) redirect.searchParams.set("state", query.state);
    return reply.redirect(redirect.toString());
  });

  app.post("/oauth/token", async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const code = String(body.code ?? "");
    const clientId = String(body.client_id ?? "");
    const redirectUri = String(body.redirect_uri ?? "");
    const verifier = String(body.code_verifier ?? "");
    if (clientId !== "evals") return reply.code(400).send({ error: "invalid_client" });
    const grant = oauthCodes.get(code);
    if (!grant || grant.expiresAt <= Date.now()) {
      oauthCodes.delete(code);
      return reply.code(400).send({ error: "invalid_grant" });
    }
    if (grant.redirectUri !== redirectUri) return reply.code(400).send({ error: "invalid_grant" });
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    if (challenge !== grant.challenge) return reply.code(400).send({ error: "invalid_grant" });
    oauthCodes.delete(code);
    const raw = `sk_eval_${randomUUID().replace(/-/g, "")}${randomUUID().replace(/-/g, "")}`;
    const tokenHash = hashApiKey(raw);
    oauthTokenScopes.set(tokenHash, new Set(grant.scopes));
    const expiresAt = new Date(Date.now() + 30 * 24 * 3600_000);
    await deps.db.query(
      `insert into api_keys(key_hash, tenant_id, principal_id, label, expires_at)
       values ($1, $2, $3, $4, $5)`,
      [tokenHash, grant.tenantId, grant.principalId, "oauth:evals", expiresAt],
    );
    reply.header("cache-control", "no-store");
    return {
      access_token: raw,
      token_type: "Bearer",
      expires_in: Math.floor((expiresAt.getTime() - Date.now()) / 1000),
      scope: grant.scopes.join(" "),
    };
  });

  app.post("/oauth/revoke", async (request) => {
    const header = request.headers.authorization;
    if (header?.startsWith("Bearer ")) {
      const key = header.slice("Bearer ".length).trim();
      if (key) {
        const keyHash = hashApiKey(key);
        oauthTokenScopes.delete(keyHash);
        await deps.db.query(`update api_keys set revoked_at = now() where key_hash = $1 and label = 'oauth:evals'`, [keyHash]);
      }
    }
    return { revoked: true };
  });

  app.get("/ui", async (_request, reply) => {
    applyUiSecurityHeaders(reply);
    reply.type("text/html; charset=utf-8");
    return readUiAsset("index.html");
  });
  app.get("/ui/app.js", async (_request, reply) => {
    applyUiSecurityHeaders(reply);
    reply.type("application/javascript; charset=utf-8");
    return readUiAsset("app.js");
  });
  app.get("/ui/styles.css", async (_request, reply) => {
    applyUiSecurityHeaders(reply);
    reply.type("text/css; charset=utf-8");
    return readUiAsset("styles.css");
  });
  app.get("/ui/vendor/:file", async (request, reply) => {
    const { file } = request.params as { file: string };
    if (file !== "marked.umd.js" && file !== "purify.min.js") {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "asset not found" } };
    }
    applyUiSecurityHeaders(reply);
    reply.type("application/javascript; charset=utf-8");
    return readUiAsset(`vendor/${file}`);
  });

  app.get("/ui/auth/config", async (_request, reply) => {
    reply.header("cache-control", "no-store");
    const mode = deps.config.registrationMode ?? "setup";
    const accountCount = await countAccounts(deps.db, deps.config.tenantId);
    return {
      registrationMode: mode,
      registrationOpen: mode === "open",
      setupRequired: mode === "setup" && accountCount === 0,
      bootstrapAvailable: Boolean(deps.config.bootstrapAdminEmail),
    };
  });

  app.post("/ui/login", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const body = (request.body ?? {}) as { email?: string; password?: string };
    const email = String(body.email ?? "").trim();
    const password = String(body.password ?? "");
    if (!email || !password) {
      return uiError(reply, 400, "INVALID_CREDENTIALS", "Email and password are required");
    }
    const limit = loginLimited(request, email.toLowerCase());
    if (!limit.allowed) {
      reply.header("retry-after", String(limit.retryAfterSeconds));
      return uiError(reply, 429, "RATE_LIMITED", "Too many sign-in attempts");
    }
    const account = await findAccountByEmail(deps.db, deps.config.tenantId, email);
    if (
      !account ||
      account.status !== "active" ||
      !(await verifyPassword(password, account.password_hash))
    ) {
      return uiError(reply, 401, "UNAUTHORIZED", "Invalid email or password");
    }
    const ttl = deps.config.ui?.sessionTtlSeconds ?? 28_800;
    const { apiKey, auth } = await createLoginKey(deps.db, account, ttl);
    const session = await uiSessions.create(apiKey, auth);
    await audit(deps.db, auth, "ui.login", "ui_session", account.id);
    reply.header(
      "set-cookie",
      serializeSessionCookie(session.token, {
        maxAgeSeconds: ttl,
        secure: uiSecureCookies,
      }),
    );
    return sessionPayload(session, auth, account);
  });

  app.post("/ui/register", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const body = (request.body ?? {}) as {
      email?: string;
      password?: string;
      name?: string;
      inviteToken?: string;
    };
    const email = String(body.email ?? "").trim();
    const password = String(body.password ?? "");
    if (!email || !password) {
      return uiError(reply, 400, "INVALID_REGISTRATION", "Email and password are required");
    }
    const limit = loginLimited(request, `register:${email.toLowerCase()}`);
    if (!limit.allowed) {
      reply.header("retry-after", String(limit.retryAfterSeconds));
      return uiError(reply, 429, "RATE_LIMITED", "Too many registration attempts");
    }
    try {
      let account;
      if (body.inviteToken) {
        account = await acceptInvitation(deps.db, {
          token: body.inviteToken,
          email,
          password,
          ...(body.name ? { displayName: body.name } : {}),
        });
      } else {
        const mode = deps.config.registrationMode ?? "setup";
        const accountCount = await countAccounts(deps.db, deps.config.tenantId);
        if (mode !== "open" && !(mode === "setup" && accountCount === 0)) {
          return uiError(
            reply,
            403,
            "REGISTRATION_CLOSED",
            mode === "invite"
              ? "Registration requires an invitation"
              : "Registration is closed on this server",
          );
        }
        account = await createAccount(deps.db, {
          tenantId: deps.config.tenantId,
          email,
          password,
          ...(body.name ? { displayName: body.name } : {}),
          role: accountCount === 0 ? "admin" : "user",
        });
      }
      const ttl = deps.config.ui?.sessionTtlSeconds ?? 28_800;
      const { apiKey, auth } = await createLoginKey(deps.db, account, ttl);
      const session = await uiSessions.create(apiKey, auth);
      await audit(deps.db, auth, "ui.register", "ui_session", account.id);
      reply.header(
        "set-cookie",
        serializeSessionCookie(session.token, {
          maxAgeSeconds: ttl,
          secure: uiSecureCookies,
        }),
      );
      return sessionPayload(session, auth, account);
    } catch (error) {
      if (error instanceof AccountError) {
        const status =
          error.code === "ACCOUNT_EXISTS" ? 409 : error.code === "INVALID_INVITATION" ? 400 : 400;
        return uiError(reply, status, error.code, error.message);
      }
      throw error;
    }
  });

  app.post("/ui/session", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const loginLimit = uiLoginLimiter.check(`ui-login:${request.ip}`, 10, 60_000);
    if (!loginLimit.allowed) {
      reply.header("retry-after", String(loginLimit.retryAfterSeconds));
      return uiError(reply, 429, "RATE_LIMITED", "Too many sign-in attempts");
    }
    const body = (request.body ?? {}) as { apiKey?: string };
    const apiKey = body.apiKey?.trim();
    if (!apiKey) return uiError(reply, 400, "INVALID_SESSION", "apiKey is required");
    const auth = await authenticate(deps.db, `Bearer ${apiKey}`);
    if (!auth) return uiError(reply, 401, "UNAUTHORIZED", "A valid API key is required");
    const session = await uiSessions.create(apiKey, auth);
    await uiSessions.cleanupExpired();
    await audit(deps.db, auth, "ui.login", "ui_session", session.token.slice(0, 8));
    const account = await findAccountByPrincipal(deps.db, auth.tenantId, auth.principalId);
    reply.header(
      "set-cookie",
      serializeSessionCookie(session.token, {
        maxAgeSeconds: deps.config.ui?.sessionTtlSeconds ?? 28_800,
        secure: uiSecureCookies,
      }),
    );
    return sessionPayload(session, auth, account);
  });

  app.get("/ui/session", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const token = parseCookies(request.headers.cookie)[sessionCookieName()];
    const session = token ? await uiSessions.verify(token) : undefined;
    if (!session) return uiError(reply, 401, "UNAUTHORIZED", "No active UI session");
    const account = await findAccountByPrincipal(deps.db, session.tenantId, session.principalId);
    return sessionPayload(session, session, account);
  });

  app.get("/ui/activity/stream", async (request, reply) => {
    const token = parseCookies(request.headers.cookie)[sessionCookieName()];
    const session = token ? await uiSessions.verify(token) : undefined;
    if (!session) {
      reply.code(401);
      return { error: { code: "UNAUTHORIZED", message: "No active UI session" } };
    }
    const query = request.query as {
      runId?: string;
      sessionId?: string;
      includeInternal?: string;
    };
    return streamActivityEvents(
      request,
      reply,
      deps.db,
      session.tenantId,
      {
        ...(query.runId ? { runId: query.runId } : {}),
        ...(query.sessionId ? { sessionId: query.sessionId } : {}),
        includeInternal: session.role === "admin" && query.includeInternal === "true",
      },
      metrics,
    );
  });

  app.get("/ui/run-events/stream", async (request, reply) => {
    const token = parseCookies(request.headers.cookie)[sessionCookieName()];
    const session = token ? await uiSessions.verify(token) : undefined;
    if (!session) {
      reply.code(401);
      return { error: { code: "UNAUTHORIZED", message: "No active UI session" } };
    }
    const query = request.query as { runId?: string };
    if (!query.runId) {
      reply.code(400);
      return { error: { code: "INVALID_RUN", message: "runId is required" } };
    }
    return streamEvents(request, reply, deps.db, session.tenantId, "run_id", query.runId, metrics);
  });

  app.delete("/ui/session", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const token = parseCookies(request.headers.cookie)[sessionCookieName()];
    const session = token ? await uiSessions.verify(token) : undefined;
    if (session) {
      const csrfToken = request.headers["x-csrf-token"];
      if (typeof csrfToken !== "string" || !safeTokenEqual(csrfToken, session.csrfToken)) {
        return uiError(reply, 403, "CSRF_FAILED", "A valid CSRF token is required");
      }
      await uiSessions.destroy(token!);
      await deps.db.query(`delete from api_keys where key_hash = $1`, [hashApiKey(session.apiKey)]);
      await audit(deps.db, session, "ui.logout", "ui_session", session.id);
    }
    reply.header("set-cookie", serializeSessionCookie("", { maxAgeSeconds: 0, secure: uiSecureCookies }));
    reply.code(204);
    return "";
  });

  app.all("/ui/api/*", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const token = parseCookies(request.headers.cookie)[sessionCookieName()];
    const session = token ? await uiSessions.verify(token) : undefined;
    if (!session) return uiError(reply, 401, "UNAUTHORIZED", "No active UI session");
    if (!["GET", "HEAD", "OPTIONS"].includes(request.method)) {
      const csrfToken = request.headers["x-csrf-token"];
      if (typeof csrfToken !== "string" || !safeTokenEqual(csrfToken, session.csrfToken)) {
        return uiError(reply, 403, "CSRF_FAILED", "A valid CSRF token is required");
      }
    }
    const target = request.url.slice("/ui/api".length);
    if (!target.startsWith("/v1/")) return uiError(reply, 404, "NOT_FOUND", "Unsupported UI API path");
    const headers: Record<string, string> = {
      authorization: `Bearer ${session.apiKey}`,
    };
    const contentType = request.headers["content-type"];
    if (typeof contentType === "string") headers["content-type"] = contentType;
    const accept = request.headers.accept;
    if (typeof accept === "string") headers.accept = accept;
    const injected = await app.inject({
      method: request.method as "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS",
      url: target,
      headers,
      ...(request.body !== undefined && request.body !== null ? { payload: request.body as object } : {}),
    });
    reply.code(injected.statusCode);
    const responseType = injected.headers["content-type"];
    if (typeof responseType === "string") reply.type(responseType);
    return injected.body;
  });
  app.get("/health", async () => ({ status: "ok" }));
  app.get("/metrics", async (request, reply) => {
    const auth = await authenticate(deps.db, request.headers.authorization);
    if (!auth) {
      reply.code(401);
      return { error: { code: "UNAUTHORIZED", message: "A valid bearer API key is required" } };
    }
    const runs = await deps.db.query<{ status: string; count: string }>(
      `select status, count(*)::text as count from runs where tenant_id = $1 group by status`,
      [auth.tenantId],
    );
    const [
      queue,
      rootSessions,
      sessions,
      queueStats,
      approvals,
      toolEffects,
      deadJobs,
      expiredLeases,
      knowledgePending,
      knowledgeDead,
      knowledgeFailed,
      knowledgeOldest,
      knowledgeSearches,
      knowledgeNoEvidence,
      knowledgeLatency,
      mcpConnections,
    ] = await Promise.all([
      deps.db.one<{ count: string }>(`select count(*)::text as count from outbox_jobs where tenant_id = $1 and status = 'pending'`, [auth.tenantId]),
      deps.db.one<{ count: string }>(
        `select count(*)::text as count from sessions
         where tenant_id = $1 and visibility = 'user' and kind in ('root', 'fork')`,
        [auth.tenantId],
      ),
      deps.db.one<{ count: string }>(`select count(*)::text as count from sessions where tenant_id = $1`, [auth.tenantId]),
      deps.db.one<{ age: string }>(`select coalesce(max(extract(epoch from now() - created_at)), 0)::text as age from outbox_jobs where tenant_id = $1 and status = 'pending'`, [auth.tenantId]),
      deps.db.one<{ count: string }>(`select count(*)::text as count from approval_dispatch where tenant_id = $1 and status = 'pending'`, [auth.tenantId]),
      deps.db.query<{ status: string; count: string }>(`select status, count(*)::text as count from tool_effects where tenant_id = $1 group by status`, [auth.tenantId]),
      deps.db.one<{ count: string }>(`select count(*)::text as count from outbox_jobs where tenant_id = $1 and status = 'dead'`, [auth.tenantId]),
      deps.db.one<{ count: string }>(`select count(*)::text as count from outbox_jobs where tenant_id = $1 and status = 'running' and lease_expires_at < now()`, [auth.tenantId]),
      deps.db.one<{ count: string }>(`select count(*)::text as count from knowledge_jobs where tenant_id = $1 and status in ('pending', 'running')`, [auth.tenantId]),
      deps.db.one<{ count: string }>(`select count(*)::text as count from knowledge_jobs where tenant_id = $1 and status = 'dead'`, [auth.tenantId]),
      deps.db.one<{ count: string }>(`select count(*)::text as count from knowledge_documents where tenant_id = $1 and status = 'failed'`, [auth.tenantId]),
      deps.db.one<{ age: string }>(`select coalesce(max(extract(epoch from now() - created_at)), 0)::text as age from knowledge_jobs where tenant_id = $1 and status = 'pending'`, [auth.tenantId]),
      deps.db.one<{ count: string }>(`select count(*)::text as count from knowledge_retrieval_logs where tenant_id = $1 and created_at >= date_trunc('day', now())`, [auth.tenantId]),
      deps.db.one<{ count: string }>(`select count(*)::text as count from knowledge_retrieval_logs where tenant_id = $1 and created_at >= date_trunc('day', now()) and selected_chunk_ids = '[]'::jsonb`, [auth.tenantId]),
      deps.db.one<{ avg: string | null }>(`select avg(latency_ms)::text as avg from knowledge_retrieval_logs where tenant_id = $1 and created_at >= now() - interval '1 day'`, [auth.tenantId]),
      deps.db.query<{ status: string; count: string }>(
        `select status, count(*)::text as count from mcp_connections where tenant_id = $1 group by status`,
        [auth.tenantId],
      ),
    ]);
    const lines = [
      "# HELP kasitek_runs_total Runs by status",
      "# TYPE kasitek_runs_total gauge",
      ...runs.map((row) => `kasitek_runs_total{status="${row.status}"} ${row.count}`),
      `kasitek_queue_depth ${queue?.count ?? "0"}`,
      `kasitek_queue_oldest_pending_seconds ${queueStats?.age ?? "0"}`,
      `kasitek_pending_approvals ${approvals?.count ?? "0"}`,
      `kasitek_dead_jobs ${deadJobs?.count ?? "0"}`,
      `kasitek_expired_leases ${expiredLeases?.count ?? "0"}`,
      ...toolEffects.map((row) => `kasitek_tool_effects{status="${row.status}"} ${row.count}`),
      `kasitek_root_sessions ${rootSessions?.count ?? "0"}`,
      `kasitek_sessions ${sessions?.count ?? "0"}`,
      `kasitek_http_requests_total ${metrics.requests}`,
      `kasitek_http_errors_total ${metrics.errors}`,
      `kasitek_http_rate_limited_total ${metrics.rateLimited}`,
      `kasitek_http_quota_rejected_total ${metrics.quotaRejected}`,
      `kasitek_http_busy_total ${metrics.busy}`,
      `kasitek_http_active_requests ${activeRequests}`,
      `kasitek_http_duration_ms_sum ${metrics.durationMs}`,
      `kasitek_sse_connections ${metrics.sseConnections}`,
      `kasitek_tool_effect_claims_total ${toolEffectMetrics.claims}`,
      `kasitek_tool_effect_replays_total ${toolEffectMetrics.replays}`,
      `kasitek_tool_effect_stale_reclaims_total ${toolEffectMetrics.staleReclaims}`,
      `kasitek_tool_effect_failures_total ${toolEffectMetrics.failures}`,
      `kasitek_tool_effect_latency_ms_avg ${
        toolEffectMetrics.latencySamples === 0
          ? 0
          : (toolEffectMetrics.latencyMsTotal / toolEffectMetrics.latencySamples).toFixed(2)
      }`,
      `kasitek_provider_requests_total ${providerMetrics.requests}`,
      `kasitek_provider_failures_total ${providerMetrics.failures}`,
      `kasitek_provider_retries_total ${providerMetrics.retries}`,
      `kasitek_provider_timeouts_total ${providerMetrics.timeouts}`,
      `kasitek_provider_circuit_opens_total ${providerMetrics.circuitOpens}`,
      `kasitek_provider_fallbacks_total ${providerMetrics.fallbacks}`,
      `kasitek_knowledge_jobs_pending ${knowledgePending?.count ?? "0"}`,
      `kasitek_knowledge_jobs_dead ${knowledgeDead?.count ?? "0"}`,
      `kasitek_knowledge_documents_failed ${knowledgeFailed?.count ?? "0"}`,
      `kasitek_knowledge_oldest_pending_job_seconds ${knowledgeOldest?.age ?? "0"}`,
      `kasitek_knowledge_searches_today ${knowledgeSearches?.count ?? "0"}`,
      `kasitek_knowledge_no_evidence_today ${knowledgeNoEvidence?.count ?? "0"}`,
      `kasitek_knowledge_search_latency_ms_avg ${knowledgeLatency?.avg ? Number(knowledgeLatency.avg).toFixed(2) : "0"}`,
      `kasitek_knowledge_cache_entries ${knowledge.cacheStats().size}`,
      `kasitek_knowledge_cache_hits ${knowledge.cacheStats().hits}`,
      `kasitek_knowledge_cache_misses ${knowledge.cacheStats().misses}`,
      ...mcpConnections.map((row) => `kasitek_mcp_connections{status="${row.status}"} ${row.count}`),
      `kasitek_mcp_connections_total ${mcpConnections.reduce((sum, row) => sum + Number(row.count), 0)}`,
      `kasitek_mcp_tool_calls_total ${mcpToolMetrics.calls}`,
      `kasitek_mcp_tool_failures_total ${mcpToolMetrics.failures}`,
      `kasitek_mcp_tool_latency_ms_avg ${
        mcpToolMetrics.samples === 0
          ? 0
          : (mcpToolMetrics.latencyMs / mcpToolMetrics.samples).toFixed(2)
      }`,
    ];
    reply.type("text/plain; version=0.0.4");
    return lines.join("\n") + "\n";
  });
  app.get("/ready", async () => {
    await deps.db.one("select 1 as ok");
    return { status: "ready" };
  });

  app.addHook("preHandler", async (request, reply) => {
    if (request.url.startsWith("/v1/mcp/oauth/callback")) return;
    if (!request.url.startsWith("/v1/")) return;
    await requireAuth(request, reply);
    if (!request.auth) return;
    const authorization = request.headers.authorization;
    if (authorization?.startsWith("Bearer ")) {
      const tokenHash = hashApiKey(authorization.slice("Bearer ".length).trim());
      const scopes = oauthTokenScopes.get(tokenHash);
      const required = requiredOAuthScope(request.method, request.url);
      if (scopes && required && !scopes.has(required)) {
        return reply.code(403).send({
          error: { code: "FORBIDDEN", message: `OAuth token is missing scope ${required}` },
        });
      }
    }
    const result = await limiter.check(
      `${request.auth.tenantId}:${request.auth.principalId}`,
      deps.config.rateLimitPerMinute,
    );
    reply.header("x-ratelimit-remaining", String(result.remaining));
    if (!result.allowed) {
      metrics.rateLimited += 1;
      reply.header("retry-after", String(result.retryAfterSeconds));
      reply.code(429).send({
        error: { code: "RATE_LIMITED", message: "Too many requests", retryAfterSeconds: result.retryAfterSeconds },
      });
    }
  });

  app.get("/v1/auth/me", async (request) => {
    const auth = request.auth!;
    return {
      tenantId: auth.tenantId,
      principalId: auth.principalId,
      role: auth.role,
      grants: auth.grants,
      serverVersion: process.env.npm_package_version ?? "0.0.0",
    };
  });

  app.post("/v1/agents", async (request, reply) => {
    const auth = request.auth!;
    try {
      await checkQuota(deps.db, auth.tenantId, "agents");
    } catch (error) {
      if (error instanceof QuotaExceededError) return quotaRejected(reply, error);
      throw error;
    }
    const body = request.body as AgentBody;
    if (!body?.name) {
      return { error: { code: "INVALID_AGENT", message: "name is required" } };
    }
    const parsed = agentConfigSchema.safeParse(body.config);
    if (!parsed.success) {
      return { error: { code: "INVALID_AGENT", message: parsed.error.issues.map((issue) => issue.message).join("; ") } };
    }
    const config = parsed.data as AgentVersionConfig;
    const agentId = randomUUID();
    const versionId = randomUUID();
    try {
      await deps.db.tx(async (client) => {
        await client.query(
          `insert into agents(id, tenant_id, name) values ($1, $2, $3)`,
          [agentId, auth.tenantId, body.name],
        );
        await client.query(
          `insert into agent_versions(id, agent_id, version, config, config_hash)
           values ($1, $2, 1, $3::jsonb, $4)`,
          [versionId, agentId, JSON.stringify(config), hashConfig(config)],
        );
        await bindToolsWithClient(client, auth.tenantId, versionId, config);
        await bindInlineToolsWithClient(client, auth.tenantId, versionId, config);
      });
    } catch (error) {
      return { error: { code: "INVALID_TOOL_REFERENCE", message: error instanceof Error ? error.message : String(error) } };
    }
    await audit(deps.db, auth, "agent.create", "agent", agentId, { versionId });
    return { id: agentId, versionId, version: 1, tenantId: auth.tenantId };
  });

  app.get("/v1/agents", async (request) => {
    const auth = request.auth!;
    const rows = await deps.db.query(
      `select a.id, a.name, a.created_at,
        v.version as latest_version, v.id as latest_version_id,
        v.config->'model'->>'model' as model,
        v.config->'role'->>'description' as description,
        d.id as deployment_id
       from agents a
       left join lateral (
         select av.id, av.version, av.config from agent_versions av
         where av.agent_id = a.id order by av.version desc limit 1
       ) v on true
       left join lateral (
         select dep.id from deployments dep
         where dep.agent_id = a.id order by dep.created_at desc limit 1
       ) d on true
       where a.tenant_id = $1 order by a.created_at desc`,
      [auth.tenantId],
    );
    return { agents: rows };
  });

  app.get("/v1/agents/:id", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const agent = await deps.db.one(
      `select id, name, created_at, updated_at from agents where id = $1 and tenant_id = $2`,
      [id, auth.tenantId],
    );
    if (!agent) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "agent not found" } };
    }
    const versions = await deps.db.query(
      `select id, version, config, config_hash, published, created_at from agent_versions
       where agent_id = $1 order by version desc`,
      [id],
    );
    const deployments = await deps.db.query(
      `select id, name, version_id, created_at from deployments
       where tenant_id = $1 and agent_id = $2 order by created_at desc`,
      [auth.tenantId, id],
    );
    return { agent, versions, deployments };
  });

  app.patch("/v1/agents/:id", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const body = request.body as { name?: string; expectedUpdatedAt?: string };
    if (!body?.name?.trim()) {
      reply.code(400);
      return { error: { code: "INVALID_AGENT", message: "name is required" } };
    }
    let updated: Record<string, unknown> | undefined;
    try {
      updated = await deps.db.tx(async (client) => {
        await client.query(`select pg_advisory_xact_lock(hashtext($1))`, [id]);
        const current = await client.query(
          `select id, updated_at from agents where id = $1 and tenant_id = $2 for update`,
          [id, auth.tenantId],
        );
        if (current.rows.length === 0) return undefined;
        if (body.expectedUpdatedAt && new Date(current.rows[0].updated_at).toISOString() !== new Date(body.expectedUpdatedAt).toISOString()) {
          throw new Error("agent was updated concurrently");
        }
        const result = await client.query(
          `update agents set name = $3, updated_at = now() where id = $1 and tenant_id = $2
           returning id, name, updated_at`,
          [id, auth.tenantId, body.name!.trim()],
        );
        return result.rows[0];
      });
    } catch (error) {
      reply.code(409);
      return { error: { code: "AGENT_CONFLICT", message: error instanceof Error ? error.message : String(error) } };
    }
    if (!updated) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "agent not found" } };
    }
    return { agent: updated };
  });

  app.post("/v1/agents/:id/versions", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const body = request.body as { config: AgentVersionConfig };
    const parsed = agentConfigSchema.safeParse(body?.config);
    if (!parsed.success) {
      reply.code(400);
      return { error: { code: "INVALID_VERSION", message: parsed.error.issues.map((issue) => issue.message).join("; ") } };
    }
    const agent = await deps.db.one<{ id: string }>(
      `select id from agents where id = $1 and tenant_id = $2`,
      [id, auth.tenantId],
    );
    if (!agent) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "agent not found" } };
    }
    const config = parsed.data as AgentVersionConfig;
    const expectedVersion = (request.body as { expectedVersion?: number })?.expectedVersion;
    let version = 0;
    const versionId = randomUUID();
    try {
      await deps.db.tx(async (client) => {
        await client.query(`select pg_advisory_xact_lock(hashtext($1))`, [id]);
        const latest = await client.query<{ version: number }>(
          `select coalesce(max(version), 0) as version from agent_versions where agent_id = $1`,
          [id],
        );
        version = (latest.rows[0]?.version ?? 0) + 1;
        if (expectedVersion !== undefined && version !== expectedVersion + 1) {
          throw new Error(`version conflict: expected ${expectedVersion}, latest ${version - 1}`);
        }
        await client.query(
          `insert into agent_versions(id, agent_id, version, config, config_hash)
           values ($1, $2, $3, $4::jsonb, $5)`,
          [versionId, id, version, JSON.stringify(config), hashConfig(config)],
        );
        const { bindInlineToolsWithClient, bindToolsWithClient } = await import("../../../packages/core/src/app-bind.js");
        await bindToolsWithClient(client, auth.tenantId, versionId, config);
        await bindInlineToolsWithClient(client, auth.tenantId, versionId, config);
      });
    } catch (error) {
      reply.code(409);
      return { error: { code: "VERSION_CONFLICT", message: error instanceof Error ? error.message : String(error) } };
    }
    return { id: versionId, agentId: id, version };
  });

  app.post("/v1/agents/:id/deploy", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { versionId?: string; name?: string };
    const version = body.versionId
      ? await deps.db.one<{ id: string; agent_id: string }>(
          `select av.id, av.agent_id from agent_versions av join agents a on a.id = av.agent_id
           where av.id = $1 and a.tenant_id = $2`,
          [body.versionId, auth.tenantId],
        )
      : await deps.db.one<{ id: string; agent_id: string }>(
          `select av.id, av.agent_id from agent_versions av join agents a on a.id = av.agent_id
           where av.agent_id = $1 and a.tenant_id = $2 order by av.version desc limit 1`,
          [id, auth.tenantId],
        );
    if (!version) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "agent version not found" } };
    }
    const deploymentId = randomUUID();
    await deps.db.query(
      `insert into deployments(id, tenant_id, agent_id, version_id, name)
       values ($1, $2, $3, $4, $5)`,
      [deploymentId, auth.tenantId, version.agent_id, version.id, body.name ?? "default"],
    );
    return { id: deploymentId, agentId: version.agent_id, versionId: version.id };
  });

  app.post("/v1/tools", async (request) => {
    const auth = request.auth!;
    const body = request.body as ToolBody;
    if (!body?.name || !body.inputSchema) {
      return { error: { code: "INVALID_TOOL", message: "name and inputSchema are required" } };
    }
    const id = randomUUID();
    const versionId = randomUUID();
    const config = body.config ?? {};
    await deps.db.tx(async (client) => {
      await client.query(
        `insert into tools(id, tenant_id, name, kind, schema, config)
         values ($1, $2, $3, $4, $5::jsonb, $6::jsonb)`,
        [id, auth.tenantId, body.name, body.kind, JSON.stringify(body.inputSchema), JSON.stringify(config)],
      );
      await client.query(
        `insert into tool_versions(id, tool_id, version, schema, config, config_hash)
         values ($1, $2, 1, $3::jsonb, $4::jsonb, $5)`,
        [versionId, id, JSON.stringify(body.inputSchema), JSON.stringify(config), hashConfig({ schema: body.inputSchema, config })],
      );
    });
    await audit(deps.db, auth, "tool.create", "tool", id, { versionId });
    return { id, versionId, name: body.name, kind: body.kind, version: 1 };
  });

  app.post("/v1/tools/:id/versions", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const body = request.body as { schema?: ToolConfig["inputSchema"]; config?: Record<string, unknown> };
    const tool = await deps.db.one<{ id: string; kind: ToolConfig["kind"] }>(
      `select id, kind from tools where id = $1 and tenant_id = $2`,
      [id, auth.tenantId],
    );
    if (!tool) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "tool not found" } };
    }
    if (!body?.schema) {
      reply.code(400);
      return { error: { code: "INVALID_TOOL", message: "schema is required" } };
    }
    const latest = await deps.db.one<{ version: number }>(
      `select coalesce(max(version), 0) as version from tool_versions where tool_id = $1`,
      [id],
    );
    const version = (latest?.version ?? 0) + 1;
    const versionId = randomUUID();
    await deps.db.query(
      `insert into tool_versions(id, tool_id, version, schema, config, config_hash)
       values ($1, $2, $3, $4::jsonb, $5::jsonb, $6)`,
      [versionId, id, version, JSON.stringify(body.schema), JSON.stringify(body.config ?? {}), hashConfig({ schema: body.schema, config: body.config ?? {} })],
    );
    return { id: versionId, toolId: id, version };
  });

  app.get("/v1/tools", async (request) => {
    const auth = request.auth!;
    const tools = await deps.db.query<{ config: unknown }>(
      `select t.id, t.name, t.kind, t.schema, t.config,
         (select max(version) from tool_versions tv where tv.tool_id = t.id) as latest_version
       from tools t where t.tenant_id = $1 order by t.name`,
      [auth.tenantId],
    );
    return {
      tools: tools.map((tool) => ({
        ...tool,
        config: JSON.parse(redactSecrets(JSON.stringify(tool.config))),
      })),
    };
  });

  app.get("/v1/tools/:id", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const tool = await deps.db.one(`select id, name, kind, schema, config from tools where id = $1 and tenant_id = $2`, [id, auth.tenantId]);
    if (!tool) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "tool not found" } };
    }
    const versions = await deps.db.query<{ config: unknown }>(
      `select id, version, schema, config, config_hash, published, created_at
       from tool_versions where tool_id = $1 order by version desc`,
      [id],
    );
    return {
      tool: {
        ...(tool as object),
        config: JSON.parse(redactSecrets(JSON.stringify((tool as { config: unknown }).config))),
      },
      versions: versions.map((version) => ({
        ...version,
        config: JSON.parse(redactSecrets(JSON.stringify(version.config))),
      })),
    };
  });

  app.get("/v1/mcp/catalogue", async (request) => {
    const auth = request.auth!;
    return { entries: await mcp.catalogue(auth.tenantId) };
  });

  app.get("/v1/mcp/connections", async (request) => {
    const auth = request.auth!;
    return { connections: await mcp.list(auth.tenantId) };
  });

  app.post("/v1/mcp/connections", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const body = request.body as McpConnectionInput;
    try {
      const connection = await mcp.create(auth.tenantId, auth.principalId, body);
      await audit(deps.db, auth, "mcp.connection.create", "mcp_connection", connection.id, {
        name: connection.name,
        catalogueId: connection.catalogue_id,
        authType: connection.auth_type,
      });
      reply.code(201);
      return { connection };
    } catch (error) {
      return mcpError(reply, error);
    }
  });

  app.get("/v1/mcp/connections/:id", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const connection = await mcp.get(auth.tenantId, id);
    if (!connection) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "MCP connection not found" } };
    }
    return { connection };
  });

  app.patch("/v1/mcp/connections/:id", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const { id } = request.params as { id: string };
    try {
      const connection = await mcp.update(auth.tenantId, id, request.body as McpConnectionPatch);
      if (!connection) {
        reply.code(404);
        return { error: { code: "NOT_FOUND", message: "MCP connection not found" } };
      }
      await audit(deps.db, auth, "mcp.connection.update", "mcp_connection", id);
      return { connection };
    } catch (error) {
      return mcpError(reply, error);
    }
  });

  app.delete("/v1/mcp/connections/:id", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const { id } = request.params as { id: string };
    try {
      const result = await mcp.delete(auth.tenantId, id);
      await audit(deps.db, auth, "mcp.connection.delete", "mcp_connection", id, result);
      return result;
    } catch (error) {
      return mcpError(reply, error);
    }
  });

  app.post("/v1/mcp/connections/:id/discover", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const { id } = request.params as { id: string };
    try {
      const connection = await mcp.discover(auth.tenantId, id);
      await audit(deps.db, auth, "mcp.tools.discover", "mcp_connection", id, {
        toolCount: connection.tool_count,
      });
      return { connection };
    } catch (error) {
      return mcpError(reply, error);
    }
  });

  app.get("/v1/mcp/connections/:id/tools", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const connection = await mcp.get(auth.tenantId, id);
    if (!connection) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "MCP connection not found" } };
    }
    return { tools: connection.tools ?? [] };
  });

  app.post("/v1/mcp/connections/:id/oauth/start", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const { id } = request.params as { id: string };
    try {
      const result = await mcp.startOAuth(auth.tenantId, auth.principalId, id);
      await audit(deps.db, auth, "mcp.oauth.start", "mcp_connection", id, {
        status: result.status,
      });
      return result;
    } catch (error) {
      return mcpError(reply, error);
    }
  });

  app.patch("/v1/mcp/connections/:id/oauth/client", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const { id } = request.params as { id: string };
    const body = request.body as { clientId?: string; clientSecret?: string; scope?: string };
    try {
      const connection = await mcp.updateOAuthClient(auth.tenantId, id, body ?? {});
      if (!connection) {
        reply.code(404);
        return { error: { code: "NOT_FOUND", message: "MCP connection not found" } };
      }
      await audit(deps.db, auth, "mcp.oauth.client.update", "mcp_connection", id);
      return { connection };
    } catch (error) {
      return mcpError(reply, error);
    }
  });

  app.post("/v1/mcp/connections/:id/oauth/disconnect", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const { id } = request.params as { id: string };
    const connection = await mcp.disconnect(auth.tenantId, id);
    if (!connection) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "MCP connection not found" } };
    }
    await audit(deps.db, auth, "mcp.oauth.disconnect", "mcp_connection", id);
    return { connection };
  });

  app.get("/v1/mcp/health", async (request) => {
    const auth = request.auth!;
    return { health: await mcp.health(auth.tenantId) };
  });

  app.get("/v1/mcp/oauth/callback", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const query = request.query as {
      code?: string;
      state?: string;
      error?: string;
      error_description?: string;
      iss?: string;
    };
    const baseUrl = (deps.config.publicBaseUrl ?? `http://localhost:${deps.config.port}`).replace(/\/$/, "");
    if (query.error) {
      const message = query.error_description ?? query.error;
      return reply.redirect(`${baseUrl}/ui?mcp=error&message=${encodeURIComponent(message)}`);
    }
    if (!query.code || !query.state) {
      reply.code(400);
      return { error: { code: "MCP_OAUTH_CALLBACK", message: "code and state are required" } };
    }
    try {
      const result = await mcp.finishOAuth(query.state, query.code, query.iss);
      await audit(
        deps.db,
        { tenantId: result.tenantId, principalId: "mcp-oauth" },
        "mcp.oauth.callback",
        "mcp_connection",
        result.connectionId,
        { connectionName: result.connectionName },
      );
      return reply.redirect(
        `${baseUrl}/ui?mcp=connected&connection=${encodeURIComponent(result.connectionId)}&name=${encodeURIComponent(result.connectionName)}`,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return reply.redirect(`${baseUrl}/ui?mcp=error&message=${encodeURIComponent(message)}`);
    }
  });

  app.get("/oauth/client-metadata.json", async (_request, reply) => {
    const document = mcp.clientMetadataDocument();
    if (!document) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "CIMD is only available over HTTPS" } };
    }
    reply.header("cache-control", "public, max-age=3600");
    reply.type("application/json");
    return document;
  });

  app.post("/v1/api-keys", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const body = (request.body ?? {}) as { label?: string; expiresAt?: string };
    let expiresAt: Date | undefined;
    try {
      expiresAt = parseApiKeyExpiry(body.expiresAt);
    } catch (error) {
      return uiError(reply, 400, "INVALID_EXPIRY", error instanceof Error ? error.message : String(error));
    }
    const raw = `sk_${crypto.randomUUID().replace(/-/g, "")}`;
    const hash = hashApiKey(raw);
    await deps.db.query(
      `insert into api_keys(key_hash, tenant_id, principal_id, label, expires_at)
       values ($1, $2, $3, $4, $5)`,
      [hash, auth.tenantId, auth.principalId, body.label ?? "api-key", expiresAt ?? null],
    );
    await audit(deps.db, auth, "api_key.create", "api_key", hash, {
      label: body.label ?? "api-key",
      expiresAt: expiresAt?.toISOString() ?? null,
    });
    return {
      key: raw,
      hash,
      label: body.label ?? "api-key",
      expiresAt: expiresAt?.toISOString() ?? null,
    };
  });

  app.get("/v1/api-keys", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    return {
      keys: await deps.db.query(
        `select key_hash, label, created_at, revoked_at, expires_at, last_used_at
         from api_keys where tenant_id = $1 and label <> 'ui-login'
         order by created_at desc`,
        [auth.tenantId],
      ),
    };
  });

  app.post("/v1/api-keys/:hash/rotate", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const { hash } = request.params as { hash: string };
    const existing = await deps.db.one<{ principal_id: string; label: string | null; expires_at: Date | null }>(
      `select principal_id, label, expires_at from api_keys
       where key_hash = $1 and tenant_id = $2 and revoked_at is null`,
      [hash, auth.tenantId],
    );
    if (!existing) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "api key not found" } };
    }
    const raw = `sk_${crypto.randomUUID().replace(/-/g, "")}`;
    const newHash = hashApiKey(raw);
    await deps.db.tx(async (client) => {
      await client.query(`update api_keys set revoked_at = now() where key_hash = $1`, [hash]);
      await client.query(
        `insert into api_keys(key_hash, tenant_id, principal_id, label, expires_at)
         values ($1, $2, $3, $4, $5)`,
        [newHash, auth.tenantId, existing.principal_id, existing.label ?? "rotated", existing.expires_at],
      );
    });
    return {
      key: raw,
      hash: newHash,
      rotatedFrom: hash,
      expiresAt: existing.expires_at?.toISOString() ?? null,
    };
  });

  app.delete("/v1/api-keys/:hash", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const { hash } = request.params as { hash: string };
    const updated = await deps.db.one(
      `update api_keys set revoked_at = now() where key_hash = $1 and tenant_id = $2 returning key_hash`,
      [hash, auth.tenantId],
    );
    if (!updated) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "api key not found" } };
    }
    await audit(deps.db, auth, "api_key.revoke", "api_key", hash);
    return { revoked: true, hash };
  });

  app.post("/v1/secret-refs", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const body = request.body as { name?: string; provider?: string; reference?: string };
    if (!body?.name || !body.provider || !body.reference) {
      return { error: { code: "INVALID_SECRET_REF", message: "name, provider, and reference are required" } };
    }
    if (!["env", "file", "vault"].includes(body.provider)) {
      return { error: { code: "UNSUPPORTED_SECRET_PROVIDER", message: "provider must be env, file, or vault" } };
    }
    const id = randomUUID();
    await deps.db.query(
      `insert into secret_refs(id, tenant_id, name, provider, reference) values ($1, $2, $3, $4, $5)`,
      [id, auth.tenantId, body.name, body.provider, body.reference],
    );
    return { id, name: body.name, provider: body.provider };
  });

  app.get("/v1/secret-refs", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    return {
      secretRefs: await deps.db.query(
        `select id, name, provider, reference, created_at from secret_refs where tenant_id = $1 order by name`,
        [auth.tenantId],
      ),
    };
  });

  app.post("/v1/sessions/:id/sessions", async (request, reply) => {
    const auth = request.auth!;
    try {
      await checkQuota(deps.db, auth.tenantId, "sessions");
    } catch (error) {
      if (error instanceof QuotaExceededError) return quotaRejected(reply, error);
      throw error;
    }
    const { id } = request.params as { id: string };
    const body = request.body as { agentId?: string; message?: string };
    if (!body?.agentId || !body.message?.trim()) {
      reply.code(400);
      return { error: { code: "INVALID_SESSION", message: "agentId and message are required" } };
    }
    const agentId = body.agentId;
    const sessionContent = body.message.trim();
    const parent = await deps.db.one<{
      kind: string;
      root_session_id: string | null;
      deployment_id: string | null;
    }>(
      `select kind, root_session_id, deployment_id
       from sessions where session_id = $1 and tenant_id = $2`,
      [id, auth.tenantId],
    );
    if (!parent) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "session not found" } };
    }
    const version = await deps.db.one<{ id: string; config: AgentVersionConfig }>(
      `select av.id, av.config from agent_versions av join agents a on a.id = av.agent_id
       where a.tenant_id = $1 and av.agent_id = $2 and av.published = true
       order by av.version desc limit 1`,
      [auth.tenantId, agentId],
    );
    if (!version) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "agent version not found" } };
    }
    const store = new PgAgentSessionStore(deps.db, auth.tenantId);
    const rootSessionId = parent.root_session_id ?? id;
    const engineMode = deps.config.executionMode === "engine";
    const handle = engineMode
      ? await new EngineSessionPort(
          deps.db,
          createEngineClientForTenant(deps.config, auth.tenantId),
          {
            tenantId: auth.tenantId,
            rootSessionId,
            principalId: auth.principalId,
          },
        ).spawn({
          agentId,
          mode: "session",
          task: sessionMessage(id, agentId, "Specialist session started.", "task"),
          context: version.config.handoffContext ?? version.config.context ?? { mode: "summary" },
          parentSessionId: id,
          rootSessionId,
          identity: {
            tenantId: auth.tenantId,
            principalId: auth.principalId,
            grants: auth.grants,
          },
        })
      : await (async () => {
          const model = await deps.modelFactory(version.config, auth.tenantId);
          const agentKnowledge = await agentKnowledgeFor(
            knowledge,
            auth.tenantId,
            version.id,
            version.config,
          );
          const sessionPolicy = await resolveApprovalPolicy(deps.db, auth.tenantId, {
            agentId,
            sessionId: rootSessionId,
          });
          const agent = buildAgentDefinition(
            agentId,
            withApprovalPolicy(version.config, sessionPolicy),
            version.config.tools ?? [],
            [],
            undefined,
            new PgToolEffectStore(deps.db, auth.tenantId),
            {
              ...(agentKnowledge.port ? { knowledge: agentKnowledge.port } : {}),
              ...(agentKnowledge.retrieval ? { retrieval: agentKnowledge.retrieval } : {}),
              ...(agentKnowledge.citationMode ? { citationMode: agentKnowledge.citationMode } : {}),
              webSearch,
              tenantId: auth.tenantId,
            },
            [],
            version.config.contextPolicy,
          );
          const port = createSessionPort({
            model,
            agents: { [agentId]: agent },
            store,
            tenantId: auth.tenantId,
            principalId: auth.principalId,
            grants: auth.grants,
            ...(version.config.sessionPolicy ? { policy: version.config.sessionPolicy } : {}),
            ...(agentKnowledge.port ? { knowledge: agentKnowledge.port } : {}),
          });
          return port.spawn({
            agentId,
            agent,
            mode: "session",
            task: sessionMessage(id, agentId, "Specialist session started.", "task"),
            context: version.config.handoffContext ?? version.config.context ?? { mode: "summary" },
            parentSessionId: id,
            rootSessionId,
          });
        })();
    await deps.db.query(
      `update sessions
       set kind = 'child', visibility = 'internal', parent_session_id = $2, root_session_id = $3,
           deployment_id = $4, active_agent_id = $5, updated_at = now()
       where session_id = $1 and tenant_id = $6`,
      [handle.descriptor.sessionId, id, rootSessionId, parent.deployment_id, agentId, auth.tenantId],
    );
    await handle.send(sessionMessage(handle.descriptor.sessionId, agentId, sessionContent));
    return { sessionId: handle.descriptor.sessionId, status: handle.descriptor.status };
  });

  app.post("/v1/sessions", async (request, reply) => {
    const auth = request.auth!;
    const body = request.body as {
      deploymentId?: string;
      agentId?: string;
      model?: string | null;
      title?: string | null;
    };
    if (!body?.deploymentId && !body?.agentId) {
      reply.code(400);
      return {
        error: { code: "INVALID_SESSION", message: "deploymentId or agentId is required" },
      };
    }
    if (body.model !== undefined && body.model !== null && !normalizeModel(body.model)) {
      reply.code(400);
      return { error: { code: "INVALID_MODEL", message: "model must be a non-empty string" } };
    }
    if (body.title !== undefined && body.title !== null && typeof body.title !== "string") {
      reply.code(400);
      return { error: { code: "INVALID_TITLE", message: "title must be a string" } };
    }
    try {
      await checkQuota(deps.db, auth.tenantId, "sessions");
    } catch (error) {
      if (error instanceof QuotaExceededError) return quotaRejected(reply, error);
      throw error;
    }
    let deployment = body.deploymentId
      ? await deps.db.one<{ id: string; agent_id: string }>(
          `select id, agent_id from deployments where id = $1 and tenant_id = $2`,
          [body.deploymentId, auth.tenantId],
        )
      : await deps.db.one<{ id: string; agent_id: string }>(
          `select id, agent_id from deployments
           where tenant_id = $1 and agent_id = $2
           order by created_at desc limit 1`,
          [auth.tenantId, body.agentId],
        );
    if (!deployment && body.agentId) {
      const version = await deps.db.one<{ id: string; agent_id: string }>(
        `select av.id, av.agent_id from agent_versions av
         join agents a on a.id = av.agent_id
         where a.tenant_id = $1 and av.agent_id = $2
         order by av.version desc limit 1`,
        [auth.tenantId, body.agentId],
      );
      if (version) {
        const deploymentId = randomUUID();
        await deps.db.query(
          `insert into deployments(id, tenant_id, agent_id, version_id, name)
           values ($1, $2, $3, $4, 'default')`,
          [deploymentId, auth.tenantId, version.agent_id, version.id],
        );
        deployment = { id: deploymentId, agent_id: version.agent_id };
      }
    }
    if (!deployment) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "deployment not found" } };
    }
    const sessionId = randomUUID();
    const model = normalizeModel(body.model);
    const session = await new PgSessionTranscriptStore(deps.db, auth.tenantId).createRootSession({
      sessionId,
      deploymentId: deployment.id,
      activeAgentId: deployment.agent_id,
      model: model ?? null,
      title: body.title ?? null,
    });
    await audit(deps.db, auth, "session.create", "session", sessionId, {
      deploymentId: deployment.id,
      agentId: deployment.agent_id,
    });
    return {
      id: sessionId,
      sessionId,
      kind: session.kind,
      visibility: session.visibility,
      activeAgentId: deployment.agent_id,
      deploymentId: deployment.id,
      model: model ?? null,
      title: body.title ?? null,
    };
  });

  app.get("/v1/sessions", async (request) => {
    const auth = request.auth!;
    const query = request.query as {
      limit?: string;
      agentId?: string;
      includeChildren?: string;
    };
    const limit = Math.min(Math.max(Number(query.limit ?? 50), 1), 200);
    const includeChildren = query.includeChildren === "true";
    const sessions = await deps.db.query(
      `select s.session_id as id, s.session_id, s.kind, s.visibility,
              s.parent_session_id, s.root_session_id, s.deployment_id,
              s.active_agent_id, s.parent_agent_id, s.model, s.title,
              s.head_sequence, s.created_at, s.updated_at,
              a.name as agent_name,
              last.payload->>'content' as last_message,
              last.created_at as last_message_at,
              first.payload->>'content' as first_message,
              (select status from runs latest_run
                 where latest_run.session_id = s.session_id
                 order by latest_run.created_at desc limit 1) as latest_run_status,
              (select count(*) from session_transcript msg
                 where msg.session_id = s.session_id and msg.ui_visible = true)::int as message_count
       from sessions s
       join agents a on a.id = s.active_agent_id
       left join lateral (
         select payload, created_at from session_transcript
         where session_id = s.session_id and ui_visible = true
         order by sequence desc limit 1
       ) last on true
       left join lateral (
         select payload from session_transcript
         where session_id = s.session_id and ui_visible = true and role = 'user'
         order by sequence asc limit 1
       ) first on true
       where s.tenant_id = $1
         and ($2::text is null or s.active_agent_id = $2)
         and (
           ($3::boolean and s.visibility in ('user', 'internal'))
           or (not $3::boolean and s.visibility = 'user' and s.kind in ('root', 'fork'))
         )
       order by coalesce(last.created_at, s.updated_at) desc
       limit $4`,
      [auth.tenantId, query.agentId ?? null, includeChildren, limit],
    );
    return { sessions };
  });

  app.get("/v1/sessions/:id", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    annotateRequest(request, "sessionId", id);
    const row = await deps.db.one<
      Record<string, unknown> & {
        session_id: string;
        descriptor: AgentSessionDescriptor;
        kind: string;
      }
    >(
      `select s.*, s.session_id as id, a.name as agent_name
       from sessions s
       left join agents a on a.id = s.active_agent_id
       where s.session_id = $1 and s.tenant_id = $2`,
      [id, auth.tenantId],
    );
    if (!row) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "session not found" } };
    }
    if (row.kind !== "root" && row.kind !== "fork") {
      const messages = await new PgAgentSessionStore(deps.db, auth.tenantId).listMessages(id);
      return { session: row.descriptor, sessionId: id, messages };
    }
    const query = request.query as { limit?: string; before?: string };
    const store = new PgSessionTranscriptStore(deps.db, auth.tenantId);
    const messages = await store.listUiMessages(id, {
      limit: Number(query.limit ?? 100),
      ...(query.before ? { before: Number(query.before) } : {}),
    });
    const latestRun = await deps.db.one(
      `select id, status, error, pending_approvals, created_at, updated_at
       from runs where session_id = $1 and tenant_id = $2
       order by created_at desc limit 1`,
      [id, auth.tenantId],
    );
    return { session: row, messages, latestRun: latestRun ?? null };
  });

  app.patch("/v1/sessions/:id", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const body = request.body as { model?: string | null; title?: string | null };
    if (body.model === undefined && body.title === undefined) {
      reply.code(400);
      return { error: { code: "INVALID_SESSION", message: "model or title is required" } };
    }
    if (body.model !== undefined && body.model !== null && !normalizeModel(body.model)) {
      reply.code(400);
      return { error: { code: "INVALID_MODEL", message: "model must be a non-empty string" } };
    }
    if (body.title !== undefined && body.title !== null && typeof body.title !== "string") {
      reply.code(400);
      return { error: { code: "INVALID_TITLE", message: "title must be a string" } };
    }
    const row = await deps.db.one<{ kind: string }>(
      `select kind from sessions where session_id = $1 and tenant_id = $2`,
      [id, auth.tenantId],
    );
    if (!row) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "session not found" } };
    }
    if (row.kind !== "root" && row.kind !== "fork") {
      reply.code(400);
      return { error: { code: "INVALID_SESSION", message: "child sessions are managed by their parent" } };
    }
    const session = await deps.db.one(
      `update sessions set
         model = case when $3::boolean then $2::text else model end,
         title = case when $5::boolean then $4::text else title end,
         updated_at = now()
       where session_id = $1 and tenant_id = $6
       returning *`,
      [
        id,
        normalizeModel(body.model) ?? null,
        body.model !== undefined,
        body.title ?? null,
        body.title !== undefined,
        auth.tenantId,
      ],
    );
    return { session };
  });

  app.get("/v1/sessions/:id/activity", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const row = await deps.db.one(
      `select session_id from sessions where session_id = $1 and tenant_id = $2`,
      [id, auth.tenantId],
    );
    if (!row) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "session not found" } };
    }
    const query = request.query as { after?: string; limit?: string; includeInternal?: string };
    return {
      events: await activity.list(auth.tenantId, {
        sessionId: id,
        ...(query.after ? { after: query.after } : {}),
        ...(query.limit ? { limit: Number(query.limit) } : {}),
        includeInternal: auth.role === "admin" && query.includeInternal === "true",
      }),
    };
  });

  app.post("/v1/sessions/:id/messages", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    annotateRequest(request, "sessionId", id);
    const body = request.body as { content?: string; idempotencyKey?: string; model?: string };
    if (!body?.content?.trim()) {
      reply.code(400);
      return { error: { code: "INVALID_MESSAGE", message: "content is required" } };
    }
    if (body.model !== undefined && body.model !== null && !normalizeModel(body.model)) {
      reply.code(400);
      return { error: { code: "INVALID_MODEL", message: "model must be a non-empty string" } };
    }
    const session = await deps.db.one<{
      session_id: string;
      kind: string;
      active_agent_id: string;
      deployment_id: string;
      model: string | null;
    }>(
      `select session_id, kind, active_agent_id, deployment_id, model
       from sessions where session_id = $1 and tenant_id = $2`,
      [id, auth.tenantId],
    );
    if (!session) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "session not found" } };
    }
    if (session.kind !== "root" && session.kind !== "fork") {
      const loaded = await sessionHandle({ db: deps.db, config: deps.config, modelFactory: deps.modelFactory, knowledge, webSearch }, auth, id);
      if (!loaded) {
        reply.code(404);
        return { error: { code: "NOT_FOUND", message: "session not found" } };
      }
      await loaded.handle.send(
        sessionMessage(loaded.sessionId, loaded.descriptor.agentId, body.content.trim()),
      );
      return { sessionId: id, status: loaded.handle.descriptor.status };
    }
    const runModel = normalizeModel(body.model) ?? session.model ?? undefined;
    const transcriptStore = new PgSessionTranscriptStore(deps.db, auth.tenantId);
    const idempotencyScope = `session:${id}`;

    if (body.idempotencyKey) {
      const existing = await deps.db.one<{ run_id: string }>(
        `select run_id from run_idempotency where tenant_id = $1 and scope = $2 and key = $3`,
        [auth.tenantId, idempotencyScope, body.idempotencyKey],
      );
      if (existing) return { runId: existing.run_id, idempotent: true };
    }
    try {
      await checkQuota(deps.db, auth.tenantId, "runs");
    } catch (error) {
      if (error instanceof QuotaExceededError) return quotaRejected(reply, error);
      throw error;
    }

    const deployment = await deps.db.one<{ id: string; version_id: string }>(
      `select id, version_id from deployments
       where tenant_id = $1 and agent_id = $2 order by created_at desc limit 1`,
      [auth.tenantId, session.active_agent_id],
    );
    if (!deployment) {
      reply.code(409);
      return { error: { code: "NO_DEPLOYMENT", message: `No deployment for active agent ${session.active_agent_id}` } };
    }

    const runId = randomUUID();
    const promptMessageId = `message:${runId}:user`;
    await deps.db.tx(async (client) => {
      if (runModel && runModel !== session.model) {
        await client.query(
          `update sessions set model = $2, updated_at = now()
           where session_id = $1 and tenant_id = $3`,
          [id, runModel, auth.tenantId],
        );
      }
      await client.query(
        `insert into runs(
           id, tenant_id, principal_id, session_id,
           agent_id, agent_version_id, status, input, idempotency_key
         )
         values ($1, $2, $3, $4, $5, $6, 'accepted', $7::jsonb, $8)`,
        [
          runId,
          auth.tenantId,
          auth.principalId,
          id,
          session.active_agent_id,
          deployment.version_id,
          JSON.stringify({
            prompt: body.content!.trim(),
            ...(runModel ? { model: runModel } : {}),
            ...(typeof request.headers.traceparent === "string"
              ? { traceparent: request.headers.traceparent }
              : {}),
          }),
          body.idempotencyKey ?? null,
        ],
      );
      const prompt = await transcriptStore.appendUserPrompt(client, {
        sessionId: id,
        runId,
        messageId: promptMessageId,
        content: body.content!.trim(),
        agentId: session.active_agent_id,
      });
      await client.query(
        `update runs set base_sequence = $2 where id = $1`,
        [runId, prompt.sequence],
      );
      await client.query(
        `insert into outbox_jobs(tenant_id, run_id) values ($1, $2)`,
        [auth.tenantId, runId],
      );
      if (deps.config.executionMode === "queue" || deps.config.executionMode === "engine") {
        await client.query(
          `update runs set status = 'queued', updated_at = now() where id = $1`,
          [runId],
        );
      }
      if (body.idempotencyKey) {
        await client.query(
          `insert into run_idempotency(tenant_id, scope, key, run_id) values ($1, $2, $3, $4)`,
          [auth.tenantId, idempotencyScope, body.idempotencyKey, runId],
        );
      }
    });

    if (deps.config.executionMode === "inline") {
      await executor.executeRun(runId);
    }
    await audit(deps.db, auth, "run.submit", "run", runId, { sessionId: id });
    request.log.info({ runId, sessionId: id, agentId: session.active_agent_id }, "run.accepted");
    const run = await deps.db.one<RunRow>(`select * from runs where id = $1`, [runId]);
    return {
      runId,
      status: deps.config.executionMode === "inline" ? run?.status ?? "accepted" : "accepted",
      runStatus: run?.status ?? "accepted",
      model: runModel ?? null,
    };
  });

  app.post("/v1/sessions/:id/steer", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const body = request.body as { content?: string };
    if (!body?.content?.trim()) {
      reply.code(400);
      return { error: { code: "INVALID_MESSAGE", message: "content is required" } };
    }
    const loaded = await sessionHandle({ db: deps.db, config: deps.config, modelFactory: deps.modelFactory, knowledge, webSearch }, auth, id);
    if (!loaded) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "session not found" } };
    }
    await loaded.handle.steer(body.content.trim());
    return { sessionId: id, status: loaded.handle.descriptor.status };
  });

  app.post("/v1/sessions/:id/ask", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const body = request.body as { question?: string; timeoutMs?: number };
    if (!body?.question?.trim()) {
      reply.code(400);
      return { error: { code: "INVALID_QUESTION", message: "question is required" } };
    }
    const loaded = await sessionHandle({ db: deps.db, config: deps.config, modelFactory: deps.modelFactory, knowledge, webSearch }, auth, id);
    if (!loaded) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "session not found" } };
    }
    const response = await loaded.handle.ask(body.question.trim(), body.timeoutMs ?? 30_000);
    return { sessionId: id, message: response };
  });

  app.post("/v1/sessions/:id/wait", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { for?: "message" | "completion"; timeoutMs?: number };
    const loaded = await sessionHandle({ db: deps.db, config: deps.config, modelFactory: deps.modelFactory, knowledge, webSearch }, auth, id);
    if (!loaded) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "session not found" } };
    }
    const result = await loaded.handle.wait({
      ...(body.for ? { for: body.for } : {}),
      ...(body.timeoutMs ? { timeoutMs: body.timeoutMs } : {}),
    });
    return { sessionId: id, result };
  });

  app.post("/v1/sessions/:id/resume", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const body = request.body as { approved?: boolean; reason?: string };
    if (typeof body?.approved !== "boolean") {
      reply.code(400);
      return { error: { code: "INVALID_DECISION", message: "approved must be boolean" } };
    }
    const loaded = await sessionHandle({ db: deps.db, config: deps.config, modelFactory: deps.modelFactory, knowledge, webSearch }, auth, id);
    if (!loaded) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "session not found" } };
    }
    await loaded.handle.resume({ approved: body.approved, ...(body.reason ? { reason: body.reason } : {}) });
    return { sessionId: id, status: loaded.handle.descriptor.status };
  });

  app.post("/v1/sessions/:id/close", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const loaded = await sessionHandle({ db: deps.db, config: deps.config, modelFactory: deps.modelFactory, knowledge, webSearch }, auth, id);
    if (!loaded) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "session not found" } };
    }
    await loaded.handle.close();
    return { sessionId: id, status: "closed" };
  });

  app.post("/v1/sessions/:id/cancel", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { reason?: string };
    const loaded = await sessionHandle({ db: deps.db, config: deps.config, modelFactory: deps.modelFactory, knowledge, webSearch }, auth, id);
    if (!loaded) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "session not found" } };
    }
    await loaded.handle.cancel(body.reason ?? "Cancelled by client");
    return { sessionId: id, status: "cancelled" };
  });

  app.get("/v1/models", async (request, reply) => {
    const auth = request.auth!;
    const credential = await getProviderCredential(deps.db, auth.tenantId, secretsKeyFor(deps.config));
    if (!credential) return { provider: null, current: null, models: [] };
    try {
      const models = await listProviderModels(credential);
      return { provider: credential.provider, current: credential.model, models };
    } catch (error) {
      reply.code(502);
      return {
        error: {
          code: "MODEL_LIST_FAILED",
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  });

  app.get("/v1/providers", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    return {
      provider: await getMaskedProvider(deps.db, auth.tenantId),
      presets: listProviderPresets(),
    };
  });

  app.put("/v1/providers", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const body = (request.body ?? {}) as {
      provider?: string;
      baseUrl?: string;
      model?: string;
      apiKey?: string;
    };
    if (!body.provider) {
      reply.code(400);
      return { error: { code: "INVALID_PROVIDER", message: "provider is required" } };
    }
    try {
      const provider = await saveProviderCredential(
        deps.db,
        auth.tenantId,
        {
          provider: body.provider,
          ...(body.baseUrl ? { baseUrl: body.baseUrl } : {}),
          ...(body.model ? { model: body.model } : {}),
          ...(body.apiKey ? { apiKey: body.apiKey } : {}),
        },
        secretsKeyFor(deps.config),
      );
      await audit(deps.db, auth, "provider.update", "provider", auth.tenantId, {
        provider: provider.provider,
      });
      return { provider };
    } catch (error) {
      reply.code(400);
      return { error: { code: "INVALID_PROVIDER", message: error instanceof Error ? error.message : String(error) } };
    }
  });

  app.post("/v1/providers/test", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const body = (request.body ?? {}) as {
      provider?: string;
      baseUrl?: string;
      model?: string;
      apiKey?: string;
    };
    const saved = await getProviderCredential(deps.db, auth.tenantId, secretsKeyFor(deps.config));
    const provider = body.provider || saved?.provider;
    const baseUrl = body.baseUrl || saved?.baseUrl;
    const apiKey = body.apiKey || saved?.apiKey;
    if (!provider || !baseUrl || !apiKey) {
      reply.code(400);
      return { error: { code: "PROVIDER_NOT_CONFIGURED", message: "baseUrl and apiKey are required" } };
    }
    try {
      return await testProviderConnection({ provider, baseUrl, apiKey });
    } catch (error) {
      reply.code(502);
      return {
        error: {
          code: "PROVIDER_TEST_FAILED",
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  });

  app.get("/v1/web-search", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const view = await webSearch.masked(auth.tenantId);
    return { ...view.settings, providers: view.providers, usage: view.usage };
  });

  app.put("/v1/web-search", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const body = (request.body ?? {}) as Record<string, unknown>;
    try {
      const view = await webSearch.save(auth.tenantId, body);
      await audit(deps.db, auth, "web_search.update", "tenant", auth.tenantId, {
        provider: view.settings.provider,
        enabled: view.settings.enabled,
      });
      return { ...view.settings, providers: view.providers, usage: view.usage };
    } catch (error) {
      reply.code(400);
      return {
        error: {
          code: "INVALID_WEB_SEARCH",
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  });

  app.post("/v1/web-search/test", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const body = (request.body ?? {}) as {
      provider?: string;
      apiKey?: string;
      baseUrl?: string;
    };
    try {
      const result = await webSearch.test(auth.tenantId, body);
      await audit(deps.db, auth, "web_search.test", "tenant", auth.tenantId, {
        provider: result.provider,
        resultCount: result.resultCount,
      });
      return result;
    } catch (error) {
      reply.code(502);
      return {
        error: {
          code: "WEB_SEARCH_TEST_FAILED",
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  });

  app.get("/v1/web-search/usage", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const view = await webSearch.masked(auth.tenantId);
    return { usage: view.usage, settings: view.settings };
  });

  app.delete("/v1/web-search/credentials/:provider", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const { provider } = request.params as { provider: string };
    try {
      const view = await webSearch.deleteCredential(auth.tenantId, provider);
      await audit(deps.db, auth, "web_search.credential.delete", "tenant", auth.tenantId, {
        provider,
      });
      return { ...view.settings, providers: view.providers, usage: view.usage };
    } catch (error) {
      reply.code(400);
      return {
        error: {
          code: "INVALID_WEB_SEARCH_CREDENTIAL",
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  });

  app.get("/v1/system", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const [migrations, accounts, provider] = await Promise.all([
      deps.db.one<{ count: string }>(`select count(*)::text as count from schema_migrations`),
      deps.db.one<{ count: string }>(`select count(*)::text as count from user_accounts where tenant_id = $1`, [auth.tenantId]),
      getMaskedProvider(deps.db, auth.tenantId),
    ]);
    return {
      database: "ok",
      migrations: Number(migrations?.count ?? 0),
      accounts: Number(accounts?.count ?? 0),
      provider: provider ? { provider: provider.provider, model: provider.model, hasApiKey: provider.hasApiKey } : null,
      engine: deps.config.engine
        ? { configured: true, tenantId: deps.config.engine.tenantId ?? null }
        : { configured: false },
      executionMode: deps.config.executionMode,
    };
  });

  app.get("/v1/users", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    return { users: await listAccounts(deps.db, auth.tenantId) };
  });

  app.get("/v1/users/invitations", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    return { invitations: await listPendingInvitations(deps.db, auth.tenantId) };
  });

  app.post("/v1/users/invitations", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const body = (request.body ?? {}) as { email?: string; role?: string };
    if (!body.email) {
      reply.code(400);
      return { error: { code: "INVALID_INVITATION", message: "email is required" } };
    }
    const role = body.role === "admin" ? "admin" : "user";
    try {
      const invitation = await createInvitation(deps.db, {
        tenantId: auth.tenantId,
        email: body.email,
        role,
        invitedBy: auth.principalId,
      });
      const baseUrl = (deps.config.publicBaseUrl ?? "http://localhost:3100").replace(/\/$/, "");
      const inviteUrl = `${baseUrl}/ui?invite=${encodeURIComponent(invitation.token)}&email=${encodeURIComponent(invitation.email)}`;
      await audit(deps.db, auth, "user.invite", "user_invitation", invitation.id, {
        email: invitation.email,
        role: invitation.role,
      });
      return {
        id: invitation.id,
        email: invitation.email,
        role: invitation.role,
        expiresAt: invitation.expiresAt.toISOString(),
        inviteUrl,
        inviteToken: invitation.token,
      };
    } catch (error) {
      if (error instanceof AccountError) {
        reply.code(error.code === "ACCOUNT_EXISTS" ? 409 : 400);
        return { error: { code: error.code, message: error.message } };
      }
      throw error;
    }
  });

  app.get("/v1/quotas", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    return {
      quota: await deps.db.one(
        `select max_agents, max_conversations, max_runs, max_sessions, max_tool_calls,
           max_knowledge_bases, max_knowledge_documents, max_knowledge_storage_bytes,
           max_knowledge_queries_per_day, max_knowledge_embedding_cost_usd, updated_at
         from tenant_quotas where tenant_id = $1`,
        [auth.tenantId],
      ) ?? null,
    };
  });

  app.put("/v1/quotas", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const body = (request.body ?? {}) as Record<string, unknown>;
    const value = (key: string): number | null => {
      const raw = body[key];
      if (raw === undefined || raw === null) return null;
      const number = Number(raw);
      if (!Number.isInteger(number) || number < 0) throw new Error(`${key} must be a non-negative integer`);
      return number === 0 ? null : number;
    };
    const cost = (key: string): number | null => {
      const raw = body[key];
      if (raw === undefined || raw === null) return null;
      const number = Number(raw);
      if (!Number.isFinite(number) || number < 0) {
        throw new Error(`${key} must be a non-negative number`);
      }
      return number === 0 ? null : number;
    };
    let limits: Record<string, number | null>;
    try {
      limits = {
        max_agents: value("maxAgents"),
        max_conversations: value("maxConversations"),
        max_runs: value("maxRuns"),
        max_sessions: value("maxSessions"),
        max_tool_calls: value("maxToolCalls"),
        max_knowledge_bases: value("maxKnowledgeBases"),
        max_knowledge_documents: value("maxKnowledgeDocuments"),
        max_knowledge_storage_bytes: value("maxKnowledgeStorageBytes"),
        max_knowledge_queries_per_day: value("maxKnowledgeQueriesPerDay"),
        max_knowledge_embedding_cost_usd: cost("maxKnowledgeEmbeddingCostUsd"),
      };
    } catch (error) {
      reply.code(400);
      return { error: { code: "INVALID_QUOTA", message: error instanceof Error ? error.message : String(error) } };
    }
    const saved = await deps.db.one(
      `insert into tenant_quotas(
         tenant_id, max_agents, max_conversations, max_runs, max_sessions, max_tool_calls,
         max_knowledge_bases, max_knowledge_documents, max_knowledge_storage_bytes,
         max_knowledge_queries_per_day, max_knowledge_embedding_cost_usd
       ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       on conflict (tenant_id) do update
         set max_agents = excluded.max_agents,
             max_conversations = excluded.max_conversations,
             max_runs = excluded.max_runs,
             max_sessions = excluded.max_sessions,
             max_tool_calls = excluded.max_tool_calls,
             max_knowledge_bases = excluded.max_knowledge_bases,
             max_knowledge_documents = excluded.max_knowledge_documents,
             max_knowledge_storage_bytes = excluded.max_knowledge_storage_bytes,
             max_knowledge_queries_per_day = excluded.max_knowledge_queries_per_day,
             max_knowledge_embedding_cost_usd = excluded.max_knowledge_embedding_cost_usd,
             updated_at = now()
       returning max_agents, max_conversations, max_runs, max_sessions, max_tool_calls,
         max_knowledge_bases, max_knowledge_documents, max_knowledge_storage_bytes,
         max_knowledge_queries_per_day, max_knowledge_embedding_cost_usd, updated_at`,
      [
        auth.tenantId,
        limits.max_agents,
        limits.max_conversations,
        limits.max_runs,
        limits.max_sessions,
        limits.max_tool_calls,
        limits.max_knowledge_bases,
        limits.max_knowledge_documents,
        limits.max_knowledge_storage_bytes,
        limits.max_knowledge_queries_per_day,
        limits.max_knowledge_embedding_cost_usd,
      ],
    );
    await audit(deps.db, auth, "quota.update", "tenant_quota", auth.tenantId, limits);
    return { quota: saved };
  });

  app.get("/v1/outbox", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const query = request.query as { status?: string };
    return {
      jobs: await deps.db.query(
        `select id, run_id, status, attempts, lease_owner, lease_expires_at,
                available_at, created_at, updated_at
         from outbox_jobs
         where tenant_id = $1 and ($2::text is null or status = $2)
         order by id desc limit 200`,
        [auth.tenantId, query.status ?? null],
      ),
    };
  });

  app.post("/v1/outbox/:id/replay", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const { id } = request.params as { id: string };
    const replayed = await deps.db.tx(async (client) => {
      const job = await client.query<{ run_id: string }>(
        `update outbox_jobs
         set status = 'pending', attempts = 0, lease_owner = null,
             lease_expires_at = null, last_error = null, available_at = now(), updated_at = now()
         where id = $1 and tenant_id = $2 and status in ('dead', 'failed')
         returning run_id`,
        [id, auth.tenantId],
      );
      if (job.rows.length === 0) return undefined;
      await client.query(
        `update runs
         set status = 'accepted', error = null, updated_at = now()
         where id = $1 and status = 'failed'`,
        [job.rows[0]!.run_id],
      );
      return job.rows[0];
    });
    if (!replayed) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "replayable outbox job not found" } };
    }
    await audit(deps.db, auth, "outbox.replay", "outbox_job", id);
    return { id, runId: replayed.run_id, status: "pending" };
  });

  app.post("/v1/outbox/reclaim", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const jobs = await deps.db.query<{ run_id: string }>(
      `update outbox_jobs
       set status = 'pending', lease_owner = null, lease_expires_at = null,
           last_error = null, available_at = now(), updated_at = now()
       where tenant_id = $1 and status = 'running'
         and lease_expires_at is not null and lease_expires_at < now()
       returning run_id`,
      [auth.tenantId],
    );
    for (const job of jobs) {
      await deps.db.query(
        `update runs set status = 'retrying', updated_at = now()
         where id = $1 and status = 'running'`,
        [job.run_id],
      );
    }
    await audit(deps.db, auth, "outbox.reclaim", "outbox_job", undefined, { count: jobs.length });
    return { reclaimed: jobs.length };
  });

  app.get("/v1/approval-dispatch", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const query = request.query as { status?: string };
    return {
      entries: await deps.db.query(
        `select id, run_id, request_id, status, attempts, available_at, last_error, created_at, updated_at
         from approval_dispatch
         where tenant_id = $1 and ($2::text is null or status = $2)
         order by id desc limit 200`,
        [auth.tenantId, query.status ?? null],
      ),
    };
  });

  app.post("/v1/approval-dispatch/:id/replay", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const { id } = request.params as { id: string };
    const replayed = await deps.db.one(
      `update approval_dispatch
       set status = 'pending', attempts = 0, available_at = now(),
           last_error = null, updated_at = now()
       where id = $1 and tenant_id = $2 and status in ('failed', 'pending')
       returning id, run_id, status`,
      [id, auth.tenantId],
    );
    if (!replayed) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "replayable approval outbox entry not found" } };
    }
    await audit(deps.db, auth, "approval.replay", "approval_dispatch", id);
    return replayed;
  });

  app.get("/v1/tenant", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    return {
      tenant: await deps.db.one(
        `select id, name, legal_hold, created_at from tenants where id = $1`,
        [auth.tenantId],
      ),
    };
  });

  app.put("/v1/tenant/legal-hold", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const body = request.body as { enabled?: boolean };
    if (typeof body?.enabled !== "boolean") {
      reply.code(400);
      return { error: { code: "INVALID_LEGAL_HOLD", message: "enabled must be boolean" } };
    }
    const tenant = await deps.db.one(
      `update tenants set legal_hold = $2 where id = $1
       returning id, legal_hold`,
      [auth.tenantId, body.enabled],
    );
    await audit(deps.db, auth, "tenant.legal_hold", "tenant", auth.tenantId, { enabled: body.enabled });
    return { tenant };
  });

  app.get("/v1/tenant/export", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const limit = Math.min(Math.max(Number((request.query as { limit?: string }).limit ?? 1000), 1), 5000);
    const tables: Array<[string, string]> = [
      ["agents", `select * from agents where tenant_id = $1 order by created_at limit $2`],
      ["agentVersions", `select av.* from agent_versions av join agents a on a.id = av.agent_id where a.tenant_id = $1 order by av.created_at limit $2`],
      ["deployments", `select * from deployments where tenant_id = $1 order by created_at limit $2`],
      ["tools", `select * from tools where tenant_id = $1 order by created_at limit $2`],
      ["toolVersions", `select tv.* from tool_versions tv join tools t on t.id = tv.tool_id where t.tenant_id = $1 order by tv.created_at limit $2`],
      ["sessionTranscript", `select t.* from session_transcript t join sessions s on s.session_id = t.session_id where s.tenant_id = $1 order by t.session_id, t.sequence limit $2`],
      ["runs", `select * from runs where tenant_id = $1 order by created_at limit $2`],
      ["runEvents", `select * from run_events where tenant_id = $1 order by id limit $2`],
      ["approvalRequests", `select * from approval_requests where tenant_id = $1 order by created_at limit $2`],
      ["sessions", `select * from sessions where tenant_id = $1 order by updated_at limit $2`],
      ["sessionMessages", `select sm.* from session_messages sm join sessions s on s.session_id = sm.session_id where s.tenant_id = $1 order by sm.sequence limit $2`],
      ["sessionState", `select ss.* from session_state ss join sessions s on s.session_id = ss.session_id where s.tenant_id = $1 limit $2`],
      ["outboxJobs", `select * from outbox_jobs where tenant_id = $1 order by id limit $2`],
      ["approvalDispatch", `select * from approval_dispatch where tenant_id = $1 order by id limit $2`],
      ["toolEffects", `select * from tool_effects where tenant_id = $1 order by updated_at limit $2`],
      ["runIdempotency", `select * from run_idempotency where tenant_id = $1 order by created_at limit $2`],
      ["auditLog", `select * from audit_log where tenant_id = $1 order by id limit $2`],
      ["secretRefs", `select * from secret_refs where tenant_id = $1 order by name limit $2`],
      ["toolSecretRefs", `select tsr.* from tool_secret_refs tsr join tools t on t.id = tsr.tool_id where t.tenant_id = $1 limit $2`],
      ["uiSessions", `select id, tenant_id, principal_id, role, expires_at, created_at, last_used_at from ui_sessions where tenant_id = $1 order by created_at limit $2`],
      ["quotas", `select * from tenant_quotas where tenant_id = $1 limit $2`],
      ["knowledgeBases", `select * from knowledge_bases where tenant_id = $1 order by created_at limit $2`],
      ["knowledgeDocuments", `select * from knowledge_documents where tenant_id = $1 order by created_at limit $2`],
      ["knowledgeDocumentVersions", `select * from knowledge_document_versions where tenant_id = $1 order by created_at limit $2`],
      ["knowledgeChunks", `select id, tenant_id, kb_id, document_id, document_version_id, parent_chunk_id, ordinal, content, token_count, metadata, index_version, content_hash, source_span, section_path, language from knowledge_chunks where tenant_id = $1 order by document_id, ordinal limit $2`],
      ["knowledgeJobs", `select * from knowledge_jobs where tenant_id = $1 order by created_at limit $2`],
      ["agentKnowledgeBases", `select akb.* from agent_knowledge_bases akb join agent_versions av on av.id = akb.agent_version_id join agents a on a.id = av.agent_id where a.tenant_id = $1 limit $2`],
      ["knowledgeRetrievalLogs", `select * from knowledge_retrieval_logs where tenant_id = $1 order by id limit $2`],
      ["knowledgeFeedback", `select * from knowledge_feedback where tenant_id = $1 order by id limit $2`],
      ["knowledgeEvaluations", `select * from knowledge_evaluations where tenant_id = $1 order by created_at limit $2`],
      ["knowledgeEvents", `select * from knowledge_events where tenant_id = $1 order by id limit $2`],
      ["activityEvents", `select * from activity_events where tenant_id = $1 order by id limit $2`],
    ];
    const data: Record<string, unknown[]> = {};
    for (const [name, sql] of tables) {
      try {
        data[name] = await deps.db.query(sql, [auth.tenantId, limit]);
      } catch (error) {
        reply.code(500);
        return {
          error: {
            code: "EXPORT_FAILED",
            table: name,
            message: error instanceof Error ? error.message : String(error),
          },
        };
      }
    }
    await audit(deps.db, auth, "tenant.export", "tenant", auth.tenantId);
    return { tenantId: auth.tenantId, exportedAt: new Date().toISOString(), limit, data };
  });

  app.delete("/v1/tenant", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const tenant = await deps.db.one<{ legal_hold: boolean }>(
      `select legal_hold from tenants where id = $1`,
      [auth.tenantId],
    );
    if (!tenant) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "tenant not found" } };
    }
    if (tenant.legal_hold) {
      reply.code(409);
      return { error: { code: "LEGAL_HOLD", message: "tenant is under legal hold" } };
    }
    const active = await deps.db.one<{ count: string }>(
      `select count(*)::text as count from runs
       where tenant_id = $1 and status in ('accepted', 'queued', 'running', 'waiting', 'retrying', 'paused')`,
      [auth.tenantId],
    );
    if (Number(active?.count ?? 0) > 0) {
      reply.code(409);
      return { error: { code: "ACTIVE_RUNS", message: "tenant has active runs" } };
    }
    for (const knowledgeBase of await knowledge.listKnowledgeBases(auth.tenantId)) {
      await knowledge.deleteKnowledgeBase(auth.tenantId, knowledgeBase.id).catch(() => undefined);
    }
    await deps.db.query(`delete from tenants where id = $1`, [auth.tenantId]);
    return { deleted: true, tenantId: auth.tenantId };
  });

  app.get("/v1/audit", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    return {
      entries: await deps.db.query(
        `select id, action, resource_type, resource_id, metadata, created_at
         from audit_log where tenant_id = $1 order by id desc limit 200`,
        [auth.tenantId],
      ),
    };
  });

  app.get("/v1/sessions/:id/tree", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const row = await deps.db.one<{ kind: string }>(
      `select kind from sessions where session_id = $1 and tenant_id = $2`,
      [id, auth.tenantId],
    );
    if (!row) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "session not found" } };
    }
    const sessions = await new PgSessionTranscriptStore(
      deps.db,
      auth.tenantId,
    ).getSessionTree(id);
    return { sessions: sessions.map((entry) => entry.descriptor) };
  });

  app.get("/v1/sessions/:id/transcript", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const session = await deps.db.one<{ session_id: string }>(
      `select session_id from sessions where session_id = $1 and tenant_id = $2`,
      [id, auth.tenantId],
    );
    if (!session) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "session not found" } };
    }
    const query = request.query as { limit?: string; before?: string };
    const limit = Math.min(Math.max(Number(query.limit ?? 200), 1), 500);
    return {
      sessionId: id,
      messages: await deps.db.query(
        `select sequence, message_id, run_id, agent_id, role, payload,
                ui_visible, include_in_context, metadata, created_at
         from session_transcript
         where session_id = $1
           and ($2::bigint is null or sequence < $2)
         order by sequence desc limit $3`,
        [id, query.before ?? null, limit],
      ),
    };
  });

  app.post("/v1/sessions/:id/fork", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const body = request.body as { atSequence?: number; title?: string } | undefined;
    const source = await deps.db.one<{
      session_id: string;
      root_session_id: string | null;
      deployment_id: string | null;
      active_agent_id: string | null;
      parent_agent_id: string | null;
      model: string | null;
      head_sequence: string;
    }>(
      `select session_id, root_session_id, deployment_id, active_agent_id,
              parent_agent_id, model, head_sequence
       from sessions where session_id = $1 and tenant_id = $2`,
      [id, auth.tenantId],
    );
    if (!source) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "session not found" } };
    }
    const boundary = Math.max(
      0,
      Math.min(Number(body?.atSequence ?? source.head_sequence), Number(source.head_sequence)),
    );
    const forkId = randomUUID();
    await deps.db.tx(async (client) => {
      await client.query(
        `insert into sessions(
           session_id, tenant_id, kind, visibility, parent_session_id, root_session_id,
           fork_session_id, fork_boundary_sequence, deployment_id, active_agent_id,
           parent_agent_id, model, title, head_sequence, descriptor
         ) values (
           $1, $2, 'fork', 'user', $3, $4, $3, $5, $6, $7, $8, $9, $10, $5, $11::jsonb
         )`,
        [
          forkId,
          auth.tenantId,
          source.session_id,
          source.root_session_id ?? source.session_id,
          boundary,
          source.deployment_id,
          source.active_agent_id,
          source.parent_agent_id,
          source.model,
          body?.title ?? null,
          JSON.stringify({
            sessionId: forkId,
            agentId: source.active_agent_id,
            status: "idle",
            rootSessionId: source.root_session_id ?? source.session_id,
            parentSessionId: source.session_id,
            createdAtMs: Date.now(),
            updatedAtMs: Date.now(),
          }),
        ],
      );
      await client.query(
        `insert into session_transcript(
           session_id, sequence, message_id, run_id, agent_id, role, payload,
           ui_visible, include_in_context, metadata, created_at
         )
         select $1, sequence, message_id, run_id, agent_id, role, payload,
                ui_visible, include_in_context, metadata, created_at
         from session_transcript
         where session_id = $2 and sequence <= $3
         order by sequence`,
        [forkId, source.session_id, boundary],
      );
    });
    await audit(deps.db, auth, "session.fork", "session", forkId, {
      sourceSessionId: id,
      atSequence: boundary,
    });
    return { sessionId: forkId, sourceSessionId: id, atSequence: boundary };
  });

  app.get("/v1/runs/:id", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const run = await deps.db.one<RunRow>(
      `select * from runs where id = $1 and tenant_id = $2`,
      [id, auth.tenantId],
    );
    if (!run) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "run not found" } };
    }
    const events = await deps.db.query(
      `select id, type, data, created_at from run_events
       where run_id = $1 and type <> 'text.delta' order by id asc`,
      [id],
    );
    return { run, events };
  });

  app.post("/v1/runs/:id/cancel", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { reason?: string };
    const run = await deps.db.one<RunRow>(`select * from runs where id = $1 and tenant_id = $2`, [id, auth.tenantId]);
    if (!run) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "run not found" } };
    }
    if (["completed", "failed", "cancelled", "handoff"].includes(run.status)) {
      reply.code(409);
      return { error: { code: "RUN_TERMINAL", message: `run is already ${run.status}`, status: run.status } };
    }
    const reason = body.reason ?? "Cancelled by client";
    const cancelled = await deps.db.tx(async (client) => {
      const updated = await client.query(
        `update runs set status = 'cancelled', pending_approvals = '[]'::jsonb, updated_at = now()
         where id = $1 and status not in ('completed', 'failed', 'cancelled', 'handoff')
         returning id`,
        [id],
      );
      if (updated.rows.length === 0) return false;
      await client.query(
        `update approval_requests set status = 'cancelled', updated_at = now()
         where run_id = $1 and status = 'pending'`,
        [id],
      );
      await client.query(
        `update outbox_jobs
         set status = 'cancelled', lease_owner = null, lease_expires_at = null, updated_at = now()
         where run_id = $1 and status in ('pending', 'running')`,
        [id],
      );
      return true;
    });
    if (!cancelled) {
      reply.code(409);
      return { error: { code: "RUN_TERMINAL", message: "run finished before cancellation", status: run.status } };
    }
    if (deps.config.executionMode === "engine") {
      await createEngineClientForTenant(deps.config, auth.tenantId).cancel(id, reason);
    } else {
      await executor.cancelRun(id, reason);
    }
    await cancelDescendantSessions(deps.db, run, reason);
    await audit(deps.db, auth, "run.cancel", "run", id, { reason });
    return { runId: id, status: "cancelled" };
  });

  app.get("/v1/approvals", async (request) => {
    const auth = request.auth!;
    await expirePendingApprovals(deps.db, auth.tenantId);
    await escalatePendingApprovals(deps.db, auth.tenantId);
    const query = request.query as {
      status?: string;
      runId?: string;
      limit?: string;
      agentId?: string;
      sessionId?: string;
      risk?: string;
      requester?: string;
      source?: string;
      connectionId?: string;
    };
    const limit = Math.min(Math.max(Number(query.limit ?? 100), 1), 500);
    const approvals = await deps.db.query(
      `select ar.*, r.status as run_status, r.principal_id, a.name as agent_name,
              coalesce(s.root_session_id, s.session_id) as session_id,
              d.scope as decision_scope, d.decided_by, d.decided_at,
              d.reason as decision_reason, d.auto_reviewed, d.policy_rule_id,
              d.edited_arguments
       from approval_requests ar
       join runs r on r.id = ar.run_id
       join agents a on a.id = r.agent_id
       join sessions s on s.session_id = r.session_id
       left join lateral (
         select scope, decided_by, decided_at, reason, auto_reviewed,
                policy_rule_id, edited_arguments
         from approval_decisions decision
         where decision.tenant_id = ar.tenant_id
           and decision.request_id = ar.request_id
         order by decision.decided_at desc
         limit 1
       ) d on true
       where ar.tenant_id = $1
         and (
           $2::text is null
           or ($2::text = 'history' and ar.status in ('approved', 'denied', 'expired', 'cancelled'))
           or ar.status = $2
         )
         and ($3::text is null or ar.run_id = $3)
         and ($5::text is null or r.agent_id = $5)
         and (
           $6::text is null
           or s.session_id = $6
           or s.root_session_id = $6
           or s.parent_session_id = $6
         )
         and ($7::text is null or ar.risk = $7)
         and ($8::text is null or r.principal_id = $8)
         and ($9::text is null or ar.source = $9)
         and ($10::text is null or ar.connection_id = $10)
       order by ar.created_at desc
       limit $4`,
      [
        auth.tenantId,
        query.status ?? null,
        query.runId ?? null,
        limit,
        query.agentId ?? null,
        query.sessionId ?? null,
        query.risk ?? null,
        query.requester ?? null,
        query.source ?? null,
        query.connectionId ?? null,
      ],
    );
    return { approvals };
  });

  app.post("/v1/approvals/revoke-all", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const revoked = await deps.db.query<{
      id: string;
      run_id: string;
      request_id: string;
    }>(
      `update approval_requests
       set status = 'cancelled', updated_at = now()
       where tenant_id = $1 and status = 'pending'
       returning id, run_id, request_id`,
      [auth.tenantId],
    );
    for (const row of revoked) {
      await deps.db.query(
        `insert into run_events(tenant_id, run_id, session_id, type, data)
         select tenant_id, id, session_id, 'approval.expired',
                jsonb_build_object('requestId', $2::text, 'revoked', true)
         from runs where id = $1`,
        [row.run_id, row.request_id],
      );
      await deps.db.query(
        `update runs
         set status = 'failed',
             error = jsonb_build_object(
               'code', 'APPROVAL_REVOKED',
               'message', 'Approval was revoked by an administrator',
               'requestId', $2::text
             ),
             pending_approvals = '[]'::jsonb,
             updated_at = now()
         where id = $1 and status = 'waiting'`,
        [row.run_id, row.request_id],
      );
    }
    await deps.db.query(
      `update approval_dispatch
       set status = 'failed', last_error = 'revoked by administrator', updated_at = now()
       where tenant_id = $1 and status in ('pending', 'dispatching')`,
      [auth.tenantId],
    );
    await audit(deps.db, auth, "approval.revoke_all", "approval_request", undefined, {
      count: revoked.length,
    });
    return { revoked: revoked.length };
  });

  app.get("/v1/approvals/audit", async (request, reply) => {
    const auth = request.auth!;
    const query = request.query as { from?: string; to?: string; format?: string };
    if (auth.role !== "admin" && query.format === "csv") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required for export" } };
    }
    const rows = await deps.db.query<{
      id: string;
      run_id: string | null;
      request_id: string;
      scope: string;
      approved: boolean;
      reason: string | null;
      edited_arguments: unknown;
      decided_by: string | null;
      auto_reviewed: boolean;
      policy_rule_id: string | null;
      fingerprint: string | null;
      decided_at: Date;
      tool_name: string | null;
      risk: string | null;
      source: string | null;
      request_status: string | null;
    }>(
      `select d.id, d.run_id, d.request_id, d.scope, d.approved, d.reason,
              d.edited_arguments, d.decided_by, d.auto_reviewed, d.policy_rule_id,
              d.fingerprint, d.decided_at,
              ar.tool_name, ar.risk, ar.source, ar.status as request_status
       from approval_decisions d
       left join approval_requests ar
         on ar.tenant_id = d.tenant_id and ar.request_id = d.request_id
       where d.tenant_id = $1
         and ($2::timestamptz is null or d.decided_at >= $2)
         and ($3::timestamptz is null or d.decided_at <= $3)
       order by d.decided_at desc
       limit 5000`,
      [auth.tenantId, query.from ?? null, query.to ?? null],
    );
    if (query.format !== "csv") {
      return { decisions: rows };
    }
    const escape = (value: unknown): string => {
      const text = value === null || value === undefined ? "" : String(value);
      return `"${text.replaceAll('"', '""')}"`;
    };
    const header = [
      "id",
      "request_id",
      "run_id",
      "tool_name",
      "source",
      "risk",
      "scope",
      "approved",
      "reason",
      "decided_by",
      "auto_reviewed",
      "policy_rule_id",
      "fingerprint",
      "decided_at",
    ];
    const lines = [
      header.join(","),
      ...rows.map((row) =>
        [
          row.id,
          row.request_id,
          row.run_id,
          row.tool_name,
          row.source,
          row.risk,
          row.scope,
          row.approved,
          row.reason,
          row.decided_by,
          row.auto_reviewed,
          row.policy_rule_id,
          row.fingerprint,
          row.decided_at.toISOString(),
        ].map(escape).join(","),
      ),
    ];
    reply.type("text/csv; charset=utf-8");
    reply.header("content-disposition", "attachment; filename=approval-audit.csv");
    return `${lines.join("\n")}\n`;
  });

  app.get("/v1/approvals/:id", async (request, reply) => {
    const auth = request.auth!;
    await expirePendingApprovals(deps.db, auth.tenantId);
    await escalatePendingApprovals(deps.db, auth.tenantId);
    const { id } = request.params as { id: string };
    const approval = await deps.db.one(
      `select ar.*, r.status as run_status, r.principal_id, a.name as agent_name,
              coalesce(s.root_session_id, s.session_id) as session_id,
              d.scope as decision_scope, d.decided_by, d.decided_at,
              d.reason as decision_reason, d.auto_reviewed, d.policy_rule_id,
              d.edited_arguments
       from approval_requests ar
       join runs r on r.id = ar.run_id
       join agents a on a.id = r.agent_id
       join sessions s on s.session_id = r.session_id
       left join lateral (
         select scope, decided_by, decided_at, reason, auto_reviewed,
                policy_rule_id, edited_arguments
         from approval_decisions decision
         where decision.tenant_id = ar.tenant_id
           and decision.request_id = ar.request_id
         order by decision.decided_at desc
         limit 1
       ) d on true
       where ar.tenant_id = $1 and ar.id = $2`,
      [auth.tenantId, id],
    );
    if (!approval) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "approval request not found" } };
    }
    return { approval };
  });

  app.post("/v1/approvals/preview", async (request, reply) => {
    const auth = request.auth!;
    const body = request.body as {
      agentId?: string;
      sessionId?: string;
      toolName?: string;
      arguments?: JsonObject;
      source?: ToolSource;
      risk?: ToolRisk;
      connectionId?: string;
      target?: string;
      annotations?: ToolAnnotations;
      policy?: unknown;
    };
    if (!body?.toolName) {
      reply.code(400);
      return { error: { code: "INVALID_REQUEST", message: "toolName is required" } };
    }
    const row = await deps.db.one<{
      name: string;
      kind: string;
      schema: { type?: string };
      config: {
        description?: string;
        risk?: ToolRisk;
        source?: ToolSource;
        connectionId?: string;
        target?: string;
        displayName?: string;
        annotations?: ToolAnnotations;
      } | null;
    }>(
      `select name, kind, schema, config from tools
       where tenant_id = $1 and name = $2`,
      [auth.tenantId, body.toolName],
    );
    let inlinePolicy: ApprovalPolicy | undefined;
    if (body.policy !== undefined) {
      try {
        inlinePolicy = validateApprovalPolicy(body.policy);
      } catch (error) {
        if (error instanceof ApprovalPolicyValidationError) {
          reply.code(400);
          return { error: { code: error.code, message: error.message } };
        }
        throw error;
      }
    }
    let resolvedPolicy = await resolveApprovalPolicy(deps.db, auth.tenantId, {
      ...(body.agentId ? { agentId: body.agentId } : {}),
      ...(body.sessionId ? { sessionId: body.sessionId } : {}),
    });
    if (!resolvedPolicy && body.agentId) {
      const version = await deps.db.one<{ config: AgentVersionConfig }>(
        `select av.config from agent_versions av
         join agents a on a.id = av.agent_id
         where a.tenant_id = $1 and av.agent_id = $2 and av.published = true
         order by av.version desc limit 1`,
        [auth.tenantId, body.agentId],
      );
      resolvedPolicy = version?.config.approvalPolicy as ApprovalPolicy | undefined;
    }
    const tool = {
      name: row?.name ?? body.toolName,
      description: row?.config?.description ?? row?.name ?? body.toolName,
      inputSchema: (row?.schema ?? { type: "object", properties: {} }) as {
        type?: string;
        properties?: Record<string, unknown>;
      },
      source:
        body.source ??
        row?.config?.source ??
        (row?.kind === "mcp" ? "mcp" : row?.kind === "http" ? "http" : "custom"),
      ...(body.risk ?? row?.config?.risk
        ? { risk: body.risk ?? row?.config?.risk }
        : {}),
      ...(body.connectionId ?? row?.config?.connectionId
        ? { connectionId: body.connectionId ?? row?.config?.connectionId }
        : {}),
      ...(body.target ?? row?.config?.target
        ? { target: body.target ?? row?.config?.target }
        : {}),
      ...(row?.config?.displayName !== undefined
        ? { displayName: row.config.displayName }
        : {}),
      ...(body.annotations ?? row?.config?.annotations
        ? { annotations: body.annotations ?? row?.config?.annotations }
        : {}),
    } as never;
    const effective = inlinePolicy ?? resolvedPolicy;
    const evaluation = evaluateApproval({
      tool,
      args: body.arguments ?? {},
      identity: {
        tenantId: auth.tenantId,
        principalId: auth.principalId,
        grants: auth.grants ?? [],
      },
      ...(effective ? { policy: effective } : {}),
    });
    return {
      evaluation,
      policyMode: effective?.mode ?? null,
      scopes: approvalScopesFor(tool),
      source: inlinePolicy ? "inline" : resolvedPolicy ? "database" : "none",
    };
  });

  type ApprovalDecisionInput = {
    requestId?: string;
    approved?: boolean;
    scope?: ApprovalScope;
    reason?: string;
    editedArguments?: JsonObject;
  };

  const approvalDecisionsForRun = async (
    tenantId: string,
    runId: string,
  ): Promise<ApprovalDecision[]> => {
    const rows = await deps.db.query<{
      request_id: string;
      scope: string;
      approved: boolean;
      reason: string | null;
      edited_arguments: JsonObject | null;
      decided_by: string | null;
      auto_reviewed: boolean;
      policy_rule_id: string | null;
      decided_at: Date;
    }>(
      `select distinct on (d.request_id)
         d.request_id, d.scope, d.approved, d.reason, d.edited_arguments,
         d.decided_by, d.auto_reviewed, d.policy_rule_id, d.decided_at
       from approval_decisions d
       join approval_requests ar
         on ar.tenant_id = d.tenant_id and ar.request_id = d.request_id
       where ar.tenant_id = $1 and ar.run_id = $2
       order by d.request_id, d.decided_at desc`,
      [tenantId, runId],
    );
    return rows.map((row) => ({
      approved: row.approved,
      requestId: row.request_id,
      scope: row.scope as ApprovalScope,
      decidedAtMs: row.decided_at.getTime(),
      ...(row.reason ? { reason: row.reason } : {}),
      ...(row.edited_arguments ? { editedArguments: row.edited_arguments } : {}),
      ...(row.decided_by ? { decidedBy: row.decided_by } : {}),
      ...(row.auto_reviewed ? { autoReviewed: true } : {}),
      ...(row.policy_rule_id ? { matchedRuleId: row.policy_rule_id } : {}),
    }));
  };

  const resumeRunIfReady = async (
    tenantId: string,
    runId: string,
  ): Promise<{ resumed: boolean; pending: number }> => {
    const pendingRow = await deps.db.one<{ count: string }>(
      `select count(*)::text as count from approval_requests
       where tenant_id = $1 and run_id = $2 and status = 'pending'`,
      [tenantId, runId],
    );
    const pending = Number(pendingRow?.count ?? 0);
    if (pending > 0) return { resumed: false, pending };
    const decisions = await approvalDecisionsForRun(tenantId, runId);
    if (decisions.length === 0) return { resumed: false, pending: 0 };
    await executor.resumeRun(runId, decisions);
    return { resumed: true, pending: 0 };
  };

  const decideApproval = async (
    auth: { tenantId: string; principalId: string; role: string; grants?: readonly string[] },
    item: ApprovalDecisionInput,
  ): Promise<
    | { ok: true; result: { requestId: string; runId: string; status: string } }
    | { ok: false; status: number; error: { code: string; message: string } }
  > => {
    if (!item.requestId || typeof item.approved !== "boolean") {
      return {
        ok: false,
        status: 400,
        error: { code: "INVALID_DECISION", message: "requestId and approved are required" },
      };
    }
    const decisionLimit = await approvalDecisionLimiter.check(
      `approval:${auth.tenantId}:${auth.principalId}`,
      deps.config.approvalDecisionsPerMinute ?? 120,
    );
    if (!decisionLimit.allowed) {
      return {
        ok: false,
        status: 429,
        error: {
          code: "RATE_LIMITED",
          message: `Too many approval decisions; retry in ${decisionLimit.retryAfterSeconds}s.`,
        },
      };
    }
    const row = await deps.db.one<{
      id: string;
      run_id: string;
      request_id: string;
      tool_name: string;
      source: string;
      matched_rule_id: string | null;
      fingerprint: string;
      scopes: string[];
      status: string;
      principal_id: string;
      pending_approvals: PendingApproval[];
      approvals_required: number;
      approvals_count: number;
      escalated: boolean;
      escalation_role: string | null;
    }>(
      `select ar.id, ar.run_id, ar.request_id, ar.tool_name, ar.source, ar.matched_rule_id,
              ar.fingerprint, ar.scopes, ar.status, ar.approvals_required,
              ar.approvals_count, ar.escalated, ar.escalation_role,
              r.principal_id, r.pending_approvals
       from approval_requests ar join runs r on r.id = ar.run_id
       where ar.tenant_id = $1 and ar.request_id = $2 and ar.status = 'pending'`,
      [auth.tenantId, item.requestId],
    );
    if (!row) {
      return {
        ok: true,
        result: { requestId: item.requestId, runId: "", status: "not_pending" },
      };
    }
    if (auth.role !== "admin" && row.principal_id !== auth.principalId) {
      return {
        ok: false,
        status: 403,
        error: { code: "FORBIDDEN", message: "not allowed to approve this run" },
      };
    }
    if (row.escalated && row.escalation_role) {
      const grants = auth.grants ?? [];
      const allowed =
        auth.role === "admin" ||
        grants.includes(row.escalation_role) ||
        grants.includes("approvals:decide");
      if (!allowed) {
        return {
          ok: false,
          status: 403,
          error: {
            code: "ESCALATION_ROLE_REQUIRED",
            message: `Approval is escalated to role "${row.escalation_role}".`,
          },
        };
      }
    }
    const requestedScope = (item.scope ?? "once") as string;
    // The runtime renamed the conversation scope to session. Accept the old
    // name from existing clients and stored approval requests.
    const scope = (requestedScope === "conversation" ? "session" : requestedScope) as ApprovalScope;
    const availableScopes = row.scopes.map((value) => (value === "conversation" ? "session" : value));
    if (!availableScopes.includes(scope)) {
      return {
        ok: false,
        status: 400,
        error: {
          code: "INVALID_SCOPE",
          message: `scope must be one of ${availableScopes.join(", ")}`,
        },
      };
    }
    const pending =
      row.pending_approvals?.find(
        (candidate) =>
          candidate.requestId === row.request_id || candidate.opId === row.request_id,
      ) ?? ({ requestId: row.request_id } as PendingApproval);
    const scopeKey = approvalScopeKeyForPending(pending, row.run_id, scope);
    const decision = {
      approved: item.approved,
      requestId: row.request_id,
      scope,
      decidedBy: auth.principalId,
      decidedAtMs: Date.now(),
      ...(item.reason ? { reason: item.reason } : {}),
      ...(item.editedArguments ? { editedArguments: item.editedArguments } : {}),
    };
    const claimed = await deps.db.tx(async (client) => {
      if (item.approved && row.approvals_required > 1) {
        const signoff = await client.query(
          `insert into approval_signoffs(id, tenant_id, request_id, principal_id, approved, reason)
           values ($1, $2, $3, $4, true, $5)
           on conflict (tenant_id, request_id, principal_id) do nothing
           returning id`,
          [randomUUID(), auth.tenantId, row.request_id, auth.principalId, item.reason ?? null],
        );
        if ((signoff.rowCount ?? 0) === 0) return { kind: "duplicate" as const };
        const nextCount = row.approvals_count + 1;
        if (nextCount < row.approvals_required) {
          await client.query(
            `update approval_requests set approvals_count = $2, updated_at = now()
             where id = $1 and status = 'pending'`,
            [row.id, nextCount],
          );
          return { kind: "awaiting" as const, count: nextCount };
        }
      }
      const updated = await client.query(
        `update approval_requests set status = $2, updated_at = now()
         where id = $1 and status = 'pending'`,
        [row.id, item.approved ? "approved" : "denied"],
      );
      if ((updated.rowCount ?? 0) === 0) return { kind: "not_pending" as const };
      await client.query(
        `update runs
         set pending_approvals = coalesce(
           (select jsonb_agg(entry)
            from jsonb_array_elements(pending_approvals) entry
            where entry->>'requestId' <> $2 and entry->>'opId' <> $2),
           '[]'::jsonb
         ), updated_at = now()
         where id = $1`,
        [row.run_id, row.request_id],
      );
      {
        await client.query(
          `insert into approval_decisions(
             id, tenant_id, run_id, request_id, scope, scope_key, approved, reason,
             edited_arguments, decided_by, auto_reviewed, policy_rule_id, fingerprint,
             decided_at
           ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, false, $11, $12, now())
           on conflict (tenant_id, scope_key) do update set
             approved = excluded.approved, reason = excluded.reason,
             edited_arguments = excluded.edited_arguments,
             decided_by = excluded.decided_by, policy_rule_id = excluded.policy_rule_id,
             fingerprint = excluded.fingerprint, decided_at = excluded.decided_at`,
          [
            randomUUID(), auth.tenantId, row.run_id, row.request_id, scope, scopeKey,
            item.approved, item.reason ?? null,
            JSON.stringify(item.editedArguments ?? null), auth.principalId,
            row.matched_rule_id, row.fingerprint,
          ],
        );
      }
      if (deps.config.executionMode === "engine") {
        await client.query(
          `insert into approval_dispatch(tenant_id, run_id, request_id, decision)
           values ($1, $2, $3, $4::jsonb)
           on conflict (run_id, request_id) do update set
             decision = excluded.decision, status = 'pending', attempts = 0,
             available_at = now(), last_error = null, updated_at = now()`,
          [auth.tenantId, row.run_id, row.request_id, JSON.stringify(decision)],
        );
      }
      return { kind: "decided" as const };
    });
    if (claimed.kind === "duplicate") {
      return {
        ok: false,
        status: 409,
        error: {
          code: "ALREADY_SIGNED_OFF",
          message: "This approver already signed off on the request.",
        },
      };
    }
    if (claimed.kind === "awaiting") {
      return {
        ok: true,
        result: {
          requestId: row.request_id,
          runId: row.run_id,
          status: `awaiting_second_approver:${claimed.count}/${row.approvals_required}`,
        },
      };
    }
    if (claimed.kind === "not_pending") {
      return {
        ok: true,
        result: { requestId: item.requestId, runId: row.run_id, status: "not_pending" },
      };
    }
    return {
      ok: true,
      result: {
        requestId: row.request_id,
        runId: row.run_id,
        status: item.approved ? "approved" : "denied",
      },
    };
  };

  app.post("/v1/approvals/:id/decision", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const body = request.body as Omit<ApprovalDecisionInput, "requestId">;
    if (typeof body?.approved !== "boolean") {
      reply.code(400);
      return { error: { code: "INVALID_DECISION", message: "approved must be boolean" } };
    }
    const row = await deps.db.one<{ request_id: string }>(
      `select request_id from approval_requests where tenant_id = $1 and id = $2`,
      [auth.tenantId, id],
    );
    if (!row) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "approval request not found" } };
    }
    const outcome = await decideApproval(auth, { ...body, requestId: row.request_id });
    if (!outcome.ok) {
      reply.code(outcome.status);
      return { error: outcome.error };
    }
    if (outcome.result.status === "not_pending") {
      reply.code(409);
      return { error: { code: "APPROVAL_NOT_PENDING", message: "approval request is no longer pending" } };
    }
    if (deps.config.executionMode !== "engine") {
      await resumeRunIfReady(auth.tenantId, outcome.result.runId);
    }
    await audit(deps.db, auth, "approval.decide", "approval_request", id, {
      requestId: row.request_id,
      approved: body.approved,
      scope: body.scope ?? "once",
    });
    return outcome.result;
  });

  app.post("/v1/approvals/decide", async (request, reply) => {
    const auth = request.auth!;
    await expirePendingApprovals(deps.db, auth.tenantId);
    await escalatePendingApprovals(deps.db, auth.tenantId);
    const body = request.body as { decisions?: ApprovalDecisionInput[] };
    if (!Array.isArray(body?.decisions) || body.decisions.length === 0) {
      reply.code(400);
      return { error: { code: "INVALID_DECISION", message: "decisions must be a non-empty array" } };
    }
    const results: Array<{ requestId: string; runId: string; status: string }> = [];
    for (const item of body.decisions) {
      const outcome = await decideApproval(auth, item);
      if (!outcome.ok) {
        reply.code(outcome.status);
        return { error: outcome.error };
      }
      results.push(outcome.result);
    }
    if (deps.config.executionMode !== "engine") {
      for (const runId of new Set(results.map((result) => result.runId).filter(Boolean))) {
        await resumeRunIfReady(auth.tenantId, runId);
      }
    }
    await audit(deps.db, auth, "approval.decide", "approval_request", undefined, {
      count: results.length,
    });
    return { results };
  });

  app.get("/v1/approval-policies", async (request) => {
    const auth = request.auth!;
    const query = request.query as { scopeType?: string; scopeId?: string };
    return {
      policies: await deps.db.query(
        `select * from approval_policies
         where tenant_id = $1
           and ($2::text is null or scope_type = $2)
           and ($3::text is null or scope_id = $3)
         order by created_at desc`,
        [auth.tenantId, query.scopeType ?? null, query.scopeId ?? null],
      ),
    };
  });

  app.put("/v1/approval-policies", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const body = request.body as {
      scopeType?: "org" | "agent" | "session";
      scopeId?: string;
      mode?: "ask" | "auto" | "full" | "custom";
      rules?: unknown[];
      autoReview?: Record<string, unknown> | null;
      locked?: boolean;
      escalation?: Record<string, unknown> | null;
    };
    if (!body.scopeType || !body.scopeId || !body.mode) {
      reply.code(400);
      return { error: { code: "INVALID_POLICY", message: "scopeType, scopeId, and mode are required" } };
    }
    if (!["org", "agent", "session"].includes(body.scopeType)) {
      reply.code(400);
      return { error: { code: "INVALID_POLICY", message: "invalid scopeType" } };
    }
    if (!["ask", "auto", "full", "custom"].includes(body.mode)) {
      reply.code(400);
      return { error: { code: "INVALID_POLICY", message: "invalid mode" } };
    }
    if (body.scopeType !== "org") {
      const locked = await deps.db.one<{ id: string }>(
        `select id from approval_policies
         where tenant_id = $1 and scope_type = 'org' and locked = true
         limit 1`,
        [auth.tenantId],
      );
      if (locked) {
        reply.code(403);
        return {
          error: {
            code: "POLICY_LOCKED",
            message: "The organization approval policy is locked; narrower scopes cannot override it.",
          },
        };
      }
    }
    let validated: ApprovalPolicy;
    try {
      validated = validateApprovalPolicy({
        mode: body.mode,
        rules: body.rules ?? [],
        ...(body.autoReview !== undefined ? { autoReview: body.autoReview } : {}),
        ...(body.locked !== undefined ? { locked: body.locked } : {}),
        ...(body.escalation !== undefined && body.escalation !== null
          ? { escalation: body.escalation }
          : {}),
      });
    } catch (error) {
      if (error instanceof ApprovalPolicyValidationError) {
        reply.code(400);
        return { error: { code: error.code, message: error.message } };
      }
      throw error;
    }
    const policy = await deps.db.one(
      `insert into approval_policies(
         id, tenant_id, scope_type, scope_id, mode, rules, auto_review,
         locked, escalation_after_seconds, escalation_role, require_second_approver,
         updated_by
       ) values ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9, $10, $11, $12)
       on conflict (tenant_id, scope_type, scope_id) do update set
         mode = excluded.mode, rules = excluded.rules, auto_review = excluded.auto_review,
         locked = excluded.locked,
         escalation_after_seconds = excluded.escalation_after_seconds,
         escalation_role = excluded.escalation_role,
         require_second_approver = excluded.require_second_approver,
         version = approval_policies.version + 1, updated_by = excluded.updated_by,
         updated_at = now()
       returning *`,
      [
        randomUUID(), auth.tenantId, body.scopeType, body.scopeId, validated.mode,
        JSON.stringify(validated.rules),
        JSON.stringify(validated.autoReview ?? null),
        validated.locked ?? false,
        validated.escalation?.afterSeconds ?? null,
        validated.escalation?.role ?? null,
        validated.escalation?.requireSecondApprover ?? false,
        auth.principalId,
      ],
    );
    if (validated.locked) {
      await deps.db.query(
        `update approval_policies set locked = false, updated_at = now()
         where tenant_id = $1 and scope_type = 'org' and scope_id <> $2 and locked = true`,
        [auth.tenantId, body.scopeId],
      );
    }
    await audit(deps.db, auth, "approval.policy.update", "approval_policy", body.scopeId, {
      scopeType: body.scopeType,
      mode: body.mode,
      locked: Boolean(validated.locked),
    });
    return { policy };
  });

  app.post("/v1/runs/:id/approve", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const body = request.body as {
      approved?: boolean;
      requestId?: string;
      reason?: string;
      scope?: ApprovalScope;
      editedArguments?: JsonObject;
    };
    if (typeof body?.approved !== "boolean") {
      reply.code(400);
      return { error: { code: "INVALID_DECISION", message: "approved must be boolean" } };
    }
    const run = await deps.db.one<RunRow>(`select * from runs where id = $1 and tenant_id = $2`, [id, auth.tenantId]);
    if (!run) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "run not found" } };
    }
    if (auth.role !== "admin" && run.principal_id !== auth.principalId) {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "not allowed to approve this run" } };
    }
    if (["completed", "failed", "cancelled", "handoff"].includes(run.status)) {
      reply.code(409);
      return { error: { code: "RUN_TERMINAL", message: `run is already ${run.status}`, status: run.status } };
    }
    const pendingList = (run.pending_approvals ?? []) as unknown as PendingApproval[];
    const pending = pendingList.find(
      (candidate) =>
        !body.requestId ||
        candidate.requestId === body.requestId ||
        candidate.opId === body.requestId,
    );
    if (!pending) {
      reply.code(409);
      return { error: { code: "NO_PENDING_APPROVAL", message: "run has no pending approval" } };
    }
    const requestId = pending.requestId ?? pending.opId;
    const approvalRequest = await deps.db.one<{
      id: string;
      request_id: string;
      matched_rule_id: string | null;
      fingerprint: string;
      scopes: string[];
    }>(
      `select id, request_id, matched_rule_id, fingerprint, scopes from approval_requests
       where tenant_id = $1 and run_id = $2 and request_id = $3 and status = 'pending'`,
      [auth.tenantId, id, requestId],
    );
    if (!approvalRequest) {
      reply.code(409);
      return { error: { code: "APPROVAL_NOT_PENDING", message: "approval request is no longer pending" } };
    }
    const scopes = (Array.isArray(approvalRequest.scopes) ? approvalRequest.scopes : ["once"]).map(
      (value) => (value === "conversation" ? "session" : value),
    );
    const requestedScope = (body.scope ?? "once") as string;
    const scope = (requestedScope === "conversation" ? "session" : requestedScope) as ApprovalScope;
    if (!scopes.includes(scope)) {
      reply.code(400);
      return { error: { code: "INVALID_SCOPE", message: `scope must be one of ${scopes.join(", ")}` } };
    }
    const decision = {
      approved: body.approved,
      requestId,
      scope,
      decidedBy: auth.principalId,
      decidedAtMs: Date.now(),
      ...(body.reason ? { reason: body.reason } : {}),
      ...(body.editedArguments ? { editedArguments: body.editedArguments } : {}),
    };
    const scopeKey = approvalScopeKeyForPending(pending, id, scope);
    const approved = await deps.db.tx(async (client) => {
      const claimed = await client.query(
        `update approval_requests
         set status = $2, updated_at = now()
         where id = $1 and status = 'pending'`,
        [approvalRequest.id, body.approved ? "approved" : "denied"],
      );
      if ((claimed.rowCount ?? 0) === 0) return false;
      await client.query(
        `update runs
         set pending_approvals = coalesce(
           (select jsonb_agg(entry)
            from jsonb_array_elements(pending_approvals) entry
            where entry->>'requestId' <> $2 and entry->>'opId' <> $2),
           '[]'::jsonb
         ), updated_at = now()
         where id = $1`,
        [id, requestId],
      );
      {
        await client.query(
          `insert into approval_decisions(
             id, tenant_id, run_id, request_id, scope, scope_key, approved, reason,
             edited_arguments, decided_by, auto_reviewed, policy_rule_id, fingerprint,
             decided_at
           ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, false, $11, $12, now())
           on conflict (tenant_id, scope_key) do update set
             approved = excluded.approved,
             reason = excluded.reason,
             edited_arguments = excluded.edited_arguments,
             decided_by = excluded.decided_by,
             policy_rule_id = excluded.policy_rule_id,
             fingerprint = excluded.fingerprint,
             decided_at = excluded.decided_at`,
          [
            randomUUID(),
            auth.tenantId,
            id,
            requestId,
            scope,
            scopeKey,
            body.approved,
            body.reason ?? null,
            JSON.stringify(body.editedArguments ?? null),
            auth.principalId,
            approvalRequest.matched_rule_id,
            approvalRequest.fingerprint,
          ],
        );
      }
      if (deps.config.executionMode === "engine") {
        await client.query(
          `insert into approval_dispatch(tenant_id, run_id, request_id, decision)
           values ($1, $2, $3, $4::jsonb)
           on conflict (run_id, request_id) do update set
             decision = excluded.decision,
             status = 'pending',
             attempts = 0,
             available_at = now(),
             last_error = null,
             updated_at = now()`,
          [auth.tenantId, id, requestId, JSON.stringify(decision)],
        );
      }
      return true;
    });
    if (!approved) {
      reply.code(409);
      return { error: { code: "APPROVAL_NOT_PENDING", message: "approval request is no longer pending" } };
    }
    if (deps.config.executionMode === "engine") {
      await audit(deps.db, auth, "run.approve", "run", id, {
        approved: body.approved,
        requestId,
        scope,
        dispatch: "approval_dispatch",
      });
      return { runId: id, requestId, scope, status: "resuming" };
    }
    await resumeRunIfReady(auth.tenantId, id);
    await audit(deps.db, auth, "run.approve", "run", id, {
      approved: body.approved,
      requestId,
      scope,
    });
    const updated = await deps.db.one<RunRow>(`select * from runs where id = $1`, [id]);
    return { runId: id, requestId, scope, status: updated?.status };
  });

  app.get("/v1/runs/:id/events", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const run = await deps.db.one(`select id from runs where id = $1 and tenant_id = $2`, [id, auth.tenantId]);
    if (!run) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "run not found" } };
    }
    return {
      events: await deps.db.query(
        `select id, type, data, created_at from run_events
         where run_id = $1 and type <> 'text.delta' order by id asc`,
        [id],
      ),
    };
  });

  app.get("/v1/runs/:id/events/stream", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const run = await deps.db.one(`select id from runs where id = $1 and tenant_id = $2`, [id, auth.tenantId]);
    if (!run) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "run not found" } };
    }
    return streamEvents(request, reply, deps.db, auth.tenantId, "run_id", id, metrics);
  });

  app.get("/v1/sessions/:id/events/stream", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const session = await deps.db.one(
      `select session_id from sessions where session_id = $1 and tenant_id = $2`,
      [id, auth.tenantId],
    );
    if (!session) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "session not found" } };
    }
    return streamEvents(request, reply, deps.db, auth.tenantId, "session_id", id, metrics);
  });

  // ---------------------------------------------------------------------------
  // Knowledge API
  // ---------------------------------------------------------------------------

  app.post("/v1/knowledge-bases", async (request, reply) => {
    const auth = request.auth!;
    const body = request.body as {
      name?: string;
      description?: string;
      embeddingProvider?: string;
      embeddingModel?: string;
      embeddingDim?: number;
      chunkSize?: number;
      chunkOverlap?: number;
      retrievalDefaults?: JsonObject;
      citationMode?: CitationMode;
      indexBackend?: "pgvector" | "qdrant";
      redactionConfig?: JsonObject;
      isDefault?: boolean;
    };
    if (!body?.name?.trim()) {
      reply.code(400);
      return { error: { code: "INVALID_KNOWLEDGE_BASE", message: "name is required" } };
    }
    try {
      const knowledgeBase = await knowledge.createKnowledgeBase(auth.tenantId, {
        name: body.name,
        ...(body.description !== undefined ? { description: body.description } : {}),
        ...(body.embeddingProvider ? { embeddingProvider: body.embeddingProvider } : {}),
        ...(body.embeddingModel ? { embeddingModel: body.embeddingModel } : {}),
        ...(body.embeddingDim ? { embeddingDim: body.embeddingDim } : {}),
        ...(body.chunkSize ? { chunkSize: body.chunkSize } : {}),
        ...(body.chunkOverlap !== undefined ? { chunkOverlap: body.chunkOverlap } : {}),
        ...(body.retrievalDefaults ? { retrievalDefaults: body.retrievalDefaults } : {}),
        ...(body.citationMode ? { citationMode: body.citationMode } : {}),
        ...(body.indexBackend ? { indexBackend: body.indexBackend } : {}),
        ...(body.redactionConfig ? { redactionConfig: body.redactionConfig } : {}),
        ...(body.isDefault ? { isDefault: true } : {}),
      });
      await audit(deps.db, auth, "knowledge_base.create", "knowledge_base", knowledgeBase.id);
      reply.code(201);
      return { knowledgeBase };
    } catch (error) {
      return knowledgeError(reply, error);
    }
  });

  app.get("/v1/knowledge-bases", async (request) => {
    const auth = request.auth!;
    return { knowledgeBases: await knowledge.listKnowledgeBases(auth.tenantId) };
  });

  app.post("/v1/knowledge-bases/ensure-default", async (request, reply) => {
    const auth = request.auth!;
    try {
      const knowledgeBase = await knowledge.ensureDefaultCollection(auth.tenantId);
      return { knowledgeBase };
    } catch (error) {
      return knowledgeError(reply, error);
    }
  });

  app.get("/v1/knowledge/health", async () => ({ health: await knowledge.health() }));

  app.get("/v1/knowledge/dashboard", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    return { dashboard: await knowledge.dashboard(auth.tenantId) };
  });

  app.post("/v1/knowledge/webhooks", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const body = request.body as {
      url?: string;
      kbId?: string;
      secret?: string;
      events?: string[];
    };
    if (!body?.url) {
      reply.code(400);
      return { error: { code: "INVALID_WEBHOOK", message: "url is required" } };
    }
    try {
      const webhook = await knowledge.createWebhook(auth.tenantId, {
        url: body.url,
        ...(body.kbId ? { kbId: body.kbId } : {}),
        ...(body.secret ? { secret: body.secret } : {}),
        ...(body.events ? { events: body.events } : {}),
      });
      await audit(deps.db, auth, "knowledge.webhook.create", "knowledge_webhook", String(webhook.id));
      reply.code(201);
      return { webhook };
    } catch (error) {
      return knowledgeError(reply, error);
    }
  });

  app.get("/v1/knowledge/webhooks", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    return { webhooks: await knowledge.listWebhooks(auth.tenantId) };
  });

  app.delete("/v1/knowledge/webhooks/:webhookId", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const { webhookId } = request.params as { webhookId: string };
    const deleted = await knowledge.deleteWebhook(auth.tenantId, webhookId);
    if (deleted) {
      await audit(deps.db, auth, "knowledge.webhook.delete", "knowledge_webhook", webhookId);
    }
    return { deleted };
  });

  app.get("/v1/knowledge/webhooks/:webhookId/deliveries", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const { webhookId } = request.params as { webhookId: string };
    const query = request.query as { limit?: string };
    return {
      deliveries: await knowledge.listWebhookDeliveries(
        auth.tenantId,
        webhookId,
        query.limit ? Number(query.limit) : 100,
      ),
    };
  });

  app.post("/v1/knowledge/retention", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const body = request.body as { days?: number };
    const result = await knowledge.cleanupRetention(
      body?.days && body.days > 0 ? body.days : undefined,
    );
    await audit(deps.db, auth, "knowledge.retention", "tenant", auth.tenantId, result);
    return { retention: result };
  });

  app.get("/v1/knowledge-bases/:id", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const knowledgeBase = await knowledge.getKnowledgeBase(auth.tenantId, id);
    if (!knowledgeBase) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "knowledge base not found" } };
    }
    return { knowledgeBase, stats: await knowledge.stats(auth.tenantId, id) };
  });

  app.patch("/v1/knowledge-bases/:id", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const body = request.body as {
      name?: string;
      description?: string;
      retrievalDefaults?: JsonObject;
      citationMode?: CitationMode;
      chunkSize?: number;
      chunkOverlap?: number;
      redactionConfig?: JsonObject;
      status?: string;
      isDefault?: boolean;
    };
    try {
      const knowledgeBase = await knowledge.updateKnowledgeBase(auth.tenantId, id, {
        ...(body?.name !== undefined ? { name: body.name } : {}),
        ...(body?.description !== undefined ? { description: body.description } : {}),
        ...(body?.retrievalDefaults ? { retrievalDefaults: body.retrievalDefaults } : {}),
        ...(body?.citationMode ? { citationMode: body.citationMode } : {}),
        ...(body?.chunkSize ? { chunkSize: body.chunkSize } : {}),
        ...(body?.chunkOverlap !== undefined ? { chunkOverlap: body.chunkOverlap } : {}),
        ...(body?.redactionConfig ? { redactionConfig: body.redactionConfig } : {}),
        ...(body?.status ? { status: body.status } : {}),
        ...(body?.isDefault !== undefined ? { isDefault: body.isDefault } : {}),
      });
      if (!knowledgeBase) {
        reply.code(404);
        return { error: { code: "NOT_FOUND", message: "knowledge base not found" } };
      }
      await audit(deps.db, auth, "knowledge_base.update", "knowledge_base", id);
      return { knowledgeBase };
    } catch (error) {
      return knowledgeError(reply, error);
    }
  });

  app.delete("/v1/knowledge-bases/:id", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const knowledgeBase = await knowledge.getKnowledgeBase(auth.tenantId, id);
    if (!knowledgeBase) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "collection not found" } };
    }
    if (knowledgeBase.is_default) {
      reply.code(409);
      return {
        error: {
          code: "DEFAULT_COLLECTION",
          message: "Set another collection as default before deleting this one",
        },
      };
    }
    const deleted = await knowledge.deleteKnowledgeBase(auth.tenantId, id);
    if (deleted) await audit(deps.db, auth, "knowledge_base.delete", "knowledge_base", id);
    return { deleted };
  });

  app.get("/v1/knowledge-bases/:id/health", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const knowledgeBase = await knowledge.getKnowledgeBase(auth.tenantId, id);
    if (!knowledgeBase) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "knowledge base not found" } };
    }
    return { health: await knowledge.health() };
  });

  app.post("/v1/knowledge-bases/:id/upload-sessions", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const body = request.body as {
      filename?: string;
      mimeType?: string;
      sizeBytes?: number;
      documentId?: string;
      partsTotal?: number;
      checksum?: string;
      metadata?: JsonObject;
    };
    if (!body?.filename || !body.mimeType || !body.sizeBytes) {
      reply.code(400);
      return {
        error: {
          code: "INVALID_UPLOAD",
          message: "filename, mimeType, and sizeBytes are required",
        },
      };
    }
    try {
      const uploadSession = await knowledge.createUploadSession(auth.tenantId, id, {
        filename: body.filename,
        mimeType: body.mimeType,
        sizeBytes: body.sizeBytes,
        ...(body.documentId ? { documentId: body.documentId } : {}),
        ...(body.partsTotal ? { partsTotal: body.partsTotal } : {}),
        ...(body.checksum ? { checksum: body.checksum } : {}),
        ...(body.metadata ? { metadata: body.metadata } : {}),
      });
      await audit(deps.db, auth, "knowledge.upload.start", "knowledge_base", id, {
        sessionId: uploadSession.id,
        filename: body.filename,
      });
      reply.code(201);
      return { uploadSession };
    } catch (error) {
      return knowledgeError(reply, error);
    }
  });

  app.get("/v1/knowledge-bases/:id/upload-sessions/:sessionId", async (request, reply) => {
    const auth = request.auth!;
    const { id, sessionId } = request.params as { id: string; sessionId: string };
    const uploadSession = await knowledge.getUploadSession(auth.tenantId, id, sessionId);
    if (!uploadSession) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "upload session not found" } };
    }
    return { uploadSession };
  });

  app.put(
    "/v1/knowledge-bases/:id/upload-sessions/:sessionId",
    { bodyLimit: deps.config.knowledge?.maxFileBytes ?? 104_857_600 },
    async (request, reply) => {
      const auth = request.auth!;
      const { id, sessionId } = request.params as { id: string; sessionId: string };
      const part = Number((request.query as { part?: string }).part ?? 1);
      const body = request.body;
      const data = Buffer.isBuffer(body)
        ? body
        : body instanceof Uint8Array
          ? Buffer.from(body)
          : Buffer.from(JSON.stringify(body ?? {}));
      try {
        await knowledge.writeUpload(auth.tenantId, id, sessionId, data, part);
        reply.code(204);
        return reply.send();
      } catch (error) {
        return knowledgeError(reply, error);
      }
    },
  );

  app.post("/v1/knowledge-bases/:id/upload-sessions/:sessionId/complete", async (request, reply) => {
    const auth = request.auth!;
    const { id, sessionId } = request.params as { id: string; sessionId: string };
    const body = request.body as { metadata?: JsonObject; checksum?: string };
    try {
      const result = await knowledge.completeUpload(auth.tenantId, id, sessionId, {
        ...(body?.metadata ? { metadata: body.metadata } : {}),
        ...(body?.checksum ? { checksum: body.checksum } : {}),
        ...(idempotencyKey(request) ? { idempotencyKey: idempotencyKey(request) } : {}),
      });
      await audit(deps.db, auth, "knowledge.upload.complete", "knowledge_document", result.document.id, {
        sessionId,
        deduplicated: result.deduplicated,
      });
      reply.code(201);
      return result;
    } catch (error) {
      return knowledgeError(reply, error);
    }
  });

  app.post("/v1/knowledge-bases/:id/upload-sessions/:sessionId/cancel", async (request) => {
    const auth = request.auth!;
    const { id, sessionId } = request.params as { id: string; sessionId: string };
    return { cancelled: await knowledge.cancelUpload(auth.tenantId, id, sessionId) };
  });

  app.delete("/v1/knowledge-bases/:id/upload-sessions/:sessionId", async (request) => {
    const auth = request.auth!;
    const { id, sessionId } = request.params as { id: string; sessionId: string };
    return { cancelled: await knowledge.cancelUpload(auth.tenantId, id, sessionId) };
  });

  app.get("/v1/knowledge-bases/:id/documents", async (request) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const query = request.query as { limit?: string; cursor?: string; status?: string; q?: string };
    return knowledge.listDocuments(auth.tenantId, id, {
      ...(query.limit ? { limit: Number(query.limit) } : {}),
      ...(query.cursor ? { cursor: query.cursor } : {}),
      ...(query.status ? { status: query.status } : {}),
      ...(query.q ? { q: query.q } : {}),
    });
  });

  app.get("/v1/knowledge-bases/:id/documents/:documentId", async (request, reply) => {
    const auth = request.auth!;
    const { id, documentId } = request.params as { id: string; documentId: string };
    const document = await knowledge.getDocument(auth.tenantId, id, documentId);
    if (!document) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "document not found" } };
    }
    return {
      document,
      versions: await knowledge.listDocumentVersions(auth.tenantId, id, documentId),
    };
  });

  app.get("/v1/knowledge-bases/:id/documents/:documentId/chunks", async (request) => {
    const auth = request.auth!;
    const { id, documentId } = request.params as { id: string; documentId: string };
    const query = request.query as { limit?: string; cursor?: string; includeParents?: string };
    return knowledge.getDocumentChunks(auth.tenantId, id, documentId, {
      ...(query.limit ? { limit: Number(query.limit) } : {}),
      ...(query.cursor ? { cursor: Number(query.cursor) } : {}),
      ...(query.includeParents ? { includeParents: query.includeParents === "true" } : {}),
    });
  });

  app.get("/v1/knowledge-bases/:id/documents/:documentId/download", async (request, reply) => {
    const auth = request.auth!;
    const { id, documentId } = request.params as { id: string; documentId: string };
    const content = await knowledge.getDocumentContent(auth.tenantId, id, documentId);
    if (!content) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "document not found" } };
    }
    await audit(deps.db, auth, "knowledge.document.download", "knowledge_document", documentId);
    reply
      .header(
        "content-disposition",
        `attachment; filename="${encodeURIComponent(content.filename)}"`,
      )
      .type(content.mimeType)
      .send(content.data);
    return reply;
  });

  app.patch(
    "/v1/knowledge-bases/:id/documents/:documentId/acl",
    async (request, reply) => {
      const auth = request.auth!;
      const { id, documentId } = request.params as { id: string; documentId: string };
      const body = request.body as { acl?: JsonObject };
      if (!body?.acl || typeof body.acl !== "object" || Array.isArray(body.acl)) {
        reply.code(400);
        return { error: { code: "INVALID_ACL", message: "acl must be an object" } };
      }
      const document = await knowledge.updateDocumentAcl(
        auth.tenantId,
        id,
        documentId,
        body.acl,
      );
      if (!document) {
        reply.code(404);
        return { error: { code: "NOT_FOUND", message: "document not found" } };
      }
      await audit(deps.db, auth, "knowledge.document.acl", "knowledge_document", documentId, {
        acl: body.acl,
      });
      return { document };
    },
  );

  app.get("/v1/knowledge-bases/:id/retrieval-logs", async (request) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const query = request.query as { limit?: string; cursor?: string };
    return knowledge.listRetrievalLogs(auth.tenantId, id, {
      ...(query.limit ? { limit: Number(query.limit) } : {}),
      ...(query.cursor ? { cursor: query.cursor } : {}),
    });
  });

  app.delete("/v1/knowledge-bases/:id/documents/:documentId", async (request) => {
    const auth = request.auth!;
    const { id, documentId } = request.params as { id: string; documentId: string };
    const deleted = await knowledge.deleteDocument(auth.tenantId, id, documentId);
    if (deleted) {
      await audit(deps.db, auth, "knowledge.document.delete", "knowledge_document", documentId);
    }
    return { deleted };
  });

  app.post("/v1/knowledge-bases/:id/documents/:documentId/reindex", async (request, reply) => {
    const auth = request.auth!;
    const { id, documentId } = request.params as { id: string; documentId: string };
    try {
      const job = await knowledge.reindexDocument(auth.tenantId, id, documentId, {
        ...(idempotencyKey(request) ? { idempotencyKey: idempotencyKey(request) } : {}),
      });
      if (!job) {
        reply.code(404);
        return { error: { code: "NOT_FOUND", message: "document not found" } };
      }
      await audit(deps.db, auth, "knowledge.document.reindex", "knowledge_document", documentId);
      reply.code(202);
      return { job };
    } catch (error) {
      return knowledgeError(reply, error);
    }
  });

  app.get("/v1/knowledge-bases/:id/jobs", async (request) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const query = request.query as { limit?: string; cursor?: string; status?: string; type?: string };
    return knowledge.listJobs(auth.tenantId, id, {
      ...(query.limit ? { limit: Number(query.limit) } : {}),
      ...(query.cursor ? { cursor: query.cursor } : {}),
      ...(query.status ? { status: query.status } : {}),
      ...(query.type ? { type: query.type } : {}),
    });
  });

  app.post("/v1/knowledge-bases/:id/jobs/:jobId/cancel", async (request) => {
    const auth = request.auth!;
    const { id, jobId } = request.params as { id: string; jobId: string };
    return { cancelled: await knowledge.cancelJob(auth.tenantId, id, jobId) };
  });

  app.post("/v1/knowledge-bases/:id/compact", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const knowledgeBase = await knowledge.getKnowledgeBase(auth.tenantId, id);
    if (!knowledgeBase) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "knowledge base not found" } };
    }
    const result = await knowledge.compactKnowledgeBase(auth.tenantId, id);
    await audit(deps.db, auth, "knowledge.compact", "knowledge_base", id, result);
    return { compacted: result };
  });

  app.post("/v1/knowledge-bases/:id/reembed", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const body = request.body as {
      embeddingModel?: string;
      embeddingProvider?: string;
      dimensions?: number;
    };
    try {
      const job = await knowledge.reembedKnowledgeBase(auth.tenantId, id, {
        ...(body?.embeddingModel ? { embeddingModel: body.embeddingModel } : {}),
        ...(body?.embeddingProvider ? { embeddingProvider: body.embeddingProvider } : {}),
        ...(body?.dimensions ? { dimensions: body.dimensions } : {}),
        ...(idempotencyKey(request) ? { idempotencyKey: idempotencyKey(request) } : {}),
      });
      if (!job) {
        reply.code(404);
        return { error: { code: "NOT_FOUND", message: "knowledge base not found" } };
      }
      reply.code(202);
      return { job };
    } catch (error) {
      return knowledgeError(reply, error);
    }
  });

  app.post(
    "/v1/knowledge-bases/:id/index-versions/:version/activate",
    async (request, reply) => {
      const auth = request.auth!;
      const { id, version } = request.params as { id: string; version: string };
      try {
        const knowledgeBase = await knowledge.rollbackIndexVersion(
          auth.tenantId,
          id,
          Number(version),
        );
        if (!knowledgeBase) {
          reply.code(404);
          return { error: { code: "NOT_FOUND", message: "knowledge base not found" } };
        }
        await audit(deps.db, auth, "knowledge.index.activate", "knowledge_base", id, {
          indexVersion: Number(version),
        });
        return { knowledgeBase };
      } catch (error) {
        return knowledgeError(reply, error);
      }
    },
  );

  app.post("/v1/knowledge-bases/:id/search", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const body = request.body as {
      query?: string;
      limit?: number;
      filter?: JsonObject;
      citationMode?: CitationMode;
      rerank?: boolean;
      diversity?: number;
      tokenBudget?: number;
      debug?: boolean;
      noEvidenceThreshold?: number;
    };
    if (!body?.query?.trim()) {
      reply.code(400);
      return { error: { code: "INVALID_QUERY", message: "query is required" } };
    }
    try {
      await knowledge.assertQueryQuota(auth.tenantId);
      const result = await knowledge.search(auth.tenantId, [id], body.query, {
        ...(body.limit ? { limit: body.limit } : {}),
        ...(body.filter ? { filter: body.filter } : {}),
        ...(body.citationMode ? { citationMode: body.citationMode } : {}),
        ...(body.rerank !== undefined ? { rerank: body.rerank } : {}),
        ...(body.diversity !== undefined ? { diversity: body.diversity } : {}),
        ...(body.tokenBudget ? { tokenBudget: body.tokenBudget } : {}),
        ...(body.noEvidenceThreshold !== undefined
          ? { noEvidenceThreshold: body.noEvidenceThreshold }
          : {}),
        debug: body.debug === true,
        identity: { principalId: auth.principalId, grants: auth.grants },
        emitActivity: body.debug === true,
      });
      await audit(deps.db, auth, "knowledge.search", "knowledge_base", id, {
        queryLength: body.query.length,
        noEvidence: result.noEvidence,
        citations: result.citations.length,
      });
      if (body.debug === true) return result;
      const { provenance: _provenance, diagnostics: _diagnostics, ...publicResult } = result;
      return publicResult;
    } catch (error) {
      return knowledgeError(reply, error);
    }
  });

  app.post("/v1/knowledge-bases/:id/retrieve", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const body = request.body as {
      query?: string;
      limit?: number;
      filter?: JsonObject;
      citationMode?: CitationMode;
      rerank?: boolean;
    };
    if (!body?.query?.trim()) {
      reply.code(400);
      return { error: { code: "INVALID_QUERY", message: "query is required" } };
    }
    try {
      await knowledge.assertQueryQuota(auth.tenantId);
      const result = await knowledge.search(auth.tenantId, [id], body.query, {
        ...(body.limit ? { limit: body.limit } : {}),
        ...(body.filter ? { filter: body.filter } : {}),
        ...(body.citationMode ? { citationMode: body.citationMode } : {}),
        ...(body.rerank !== undefined ? { rerank: body.rerank } : {}),
        identity: { principalId: auth.principalId, grants: auth.grants },
      });
      await audit(deps.db, auth, "knowledge.retrieve", "knowledge_base", id, {
        queryLength: body.query.length,
        noEvidence: result.noEvidence,
      });
      return {
        snippets: result.snippets,
        citations: result.citations,
        noEvidence: result.noEvidence,
        latencyMs: result.latencyMs,
      };
    } catch (error) {
      return knowledgeError(reply, error);
    }
  });

  app.get("/v1/knowledge-bases/:id/stats", async (request) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    return { stats: await knowledge.stats(auth.tenantId, id) };
  });

  app.get("/v1/knowledge-bases/:id/events", async (request) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const query = request.query as { after?: string; limit?: string };
    return {
      events: await knowledge.listEvents(auth.tenantId, {
        kbId: id,
        ...(query.after ? { after: query.after } : {}),
        ...(query.limit ? { limit: Number(query.limit) } : {}),
      }),
    };
  });

  app.get("/v1/knowledge-bases/:id/events/stream", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const knowledgeBase = await knowledge.getKnowledgeBase(auth.tenantId, id);
    if (!knowledgeBase) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "knowledge base not found" } };
    }
    return streamKnowledgeEvents(request, reply, deps.db, auth.tenantId, id, metrics);
  });

  app.post("/v1/knowledge-bases/:id/evaluate", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const body = request.body as {
      name?: string;
      dataset?: unknown[];
      gate?: Record<string, number>;
      topK?: number;
      rerank?: boolean;
      datasetVersion?: string;
    };
    if (!body?.name || !Array.isArray(body.dataset) || body.dataset.length === 0) {
      reply.code(400);
      return {
        error: {
          code: "INVALID_EVALUATION",
          message: "name and a non-empty dataset are required",
        },
      };
    }
    try {
      const evaluation = await knowledge.evaluate(auth.tenantId, id, {
        name: body.name,
        dataset: body.dataset as never,
        ...(body.gate ? { gate: body.gate as never } : {}),
        ...(body.topK ? { topK: body.topK } : {}),
        ...(body.rerank !== undefined ? { rerank: body.rerank } : {}),
        ...(body.datasetVersion ? { datasetVersion: body.datasetVersion } : {}),
        identity: { principalId: auth.principalId, grants: auth.grants },
      });
      await audit(deps.db, auth, "knowledge.evaluate", "knowledge_base", id, {
        evaluationId: evaluation.id,
        passed: evaluation.passed,
      });
      return { evaluation };
    } catch (error) {
      return knowledgeError(reply, error);
    }
  });

  app.get("/v1/knowledge-bases/:id/evaluations", async (request) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const query = request.query as { limit?: string };
    return {
      evaluations: await knowledge.listEvaluations(
        auth.tenantId,
        id,
        query.limit ? Number(query.limit) : 50,
      ),
    };
  });

  app.get("/v1/knowledge-bases/:id/evaluations/:evaluationId", async (request, reply) => {
    const auth = request.auth!;
    const { id, evaluationId } = request.params as { id: string; evaluationId: string };
    const evaluation = await knowledge.getEvaluation(auth.tenantId, id, evaluationId);
    if (!evaluation) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "evaluation not found" } };
    }
    return { evaluation };
  });

  app.post("/v1/knowledge-bases/:id/feedback", async (request) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const body = request.body as {
      runId?: string;
      rating?: number;
      comment?: string;
      answerId?: string;
      citationIds?: string[];
    };
    return {
      feedback: await knowledge.submitFeedback(auth.tenantId, {
        kbId: id,
        principalId: auth.principalId,
        ...(body?.runId ? { runId: body.runId } : {}),
        ...(body?.rating !== undefined ? { rating: body.rating } : {}),
        ...(body?.comment ? { comment: body.comment } : {}),
        ...(body?.answerId ? { answerId: body.answerId } : {}),
        ...(body?.citationIds ? { citationIds: body.citationIds } : {}),
      }),
    };
  });

  app.patch(
    "/v1/knowledge-bases/:id/feedback/:feedbackId",
    async (request, reply) => {
      const auth = request.auth!;
      if (auth.role !== "admin") {
        reply.code(403);
        return { error: { code: "FORBIDDEN", message: "admin role required" } };
      }
      const { id, feedbackId } = request.params as { id: string; feedbackId: string };
      const body = request.body as { status?: string };
      if (!body?.status) {
        reply.code(400);
        return { error: { code: "INVALID_FEEDBACK", message: "status is required" } };
      }
      const feedback = await knowledge.updateFeedback(
        auth.tenantId,
        id,
        feedbackId,
        body.status,
      );
      if (!feedback) {
        reply.code(404);
        return { error: { code: "NOT_FOUND", message: "feedback not found" } };
      }
      await audit(deps.db, auth, "knowledge.feedback.triage", "knowledge_feedback", feedbackId, {
        status: body.status,
      });
      return { feedback };
    },
  );

  app.get("/v1/knowledge-bases/:id/feedback", async (request) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const query = request.query as { limit?: string; cursor?: string };
    return {
      feedback: await knowledge.listFeedback(auth.tenantId, {
        kbId: id,
        ...(query.limit ? { limit: Number(query.limit) } : {}),
        ...(query.cursor ? { cursor: query.cursor } : {}),
      }),
    };
  });

  app.get("/v1/agents/:id/knowledge-bases", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const query = request.query as { versionId?: string };
    const version = await resolveAgentVersion(deps.db, auth.tenantId, id, query.versionId);
    if (!version) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "agent version not found" } };
    }
    return {
      versionId: version.id,
      knowledgeBases: await knowledge.listAgentKnowledgeBases(auth.tenantId, version.id),
    };
  });

  app.post("/v1/agents/:id/knowledge-bases", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const body = request.body as {
      kbId?: string;
      versionId?: string;
      limit?: number;
      filters?: JsonObject;
      required?: boolean;
      citationMode?: CitationMode;
      retrievalConfig?: JsonObject;
    };
    if (!body?.kbId) {
      reply.code(400);
      return { error: { code: "INVALID_ATTACHMENT", message: "kbId is required" } };
    }
    const version = await resolveAgentVersion(deps.db, auth.tenantId, id, body.versionId);
    if (!version) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "agent version not found" } };
    }
    try {
      const attachment = await knowledge.attachKnowledgeBase(
        auth.tenantId,
        version.id,
        body.kbId,
        {
          ...(body.limit ? { limit: body.limit } : {}),
          ...(body.filters ? { filters: body.filters } : {}),
          ...(body.required !== undefined ? { required: body.required } : {}),
          ...(body.citationMode ? { citationMode: body.citationMode } : {}),
          ...(body.retrievalConfig ? { retrievalConfig: body.retrievalConfig } : {}),
        },
      );
      await audit(deps.db, auth, "knowledge.attach", "agent_version", version.id, {
        kbId: body.kbId,
      });
      return { versionId: version.id, attachment };
    } catch (error) {
      return knowledgeError(reply, error);
    }
  });

  app.delete("/v1/agents/:id/knowledge-bases/:kbId", async (request, reply) => {
    const auth = request.auth!;
    const { id, kbId } = request.params as { id: string; kbId: string };
    const query = request.query as { versionId?: string };
    const version = await resolveAgentVersion(deps.db, auth.tenantId, id, query.versionId);
    if (!version) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "agent version not found" } };
    }
    const detached = await knowledge.detachKnowledgeBase(auth.tenantId, version.id, kbId);
    if (detached) {
      await audit(deps.db, auth, "knowledge.detach", "agent_version", version.id, { kbId });
    }
    return { detached };
  });

  app.get("/v1/runs/:id/activity", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const run = await deps.db.one(`select id from runs where id = $1 and tenant_id = $2`, [
      id,
      auth.tenantId,
    ]);
    if (!run) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "run not found" } };
    }
    const query = request.query as { after?: string; limit?: string; includeInternal?: string };
    return {
      events: await activity.list(auth.tenantId, {
        runId: id,
        ...(query.after ? { after: query.after } : {}),
        ...(query.limit ? { limit: Number(query.limit) } : {}),
        includeInternal: auth.role === "admin" && query.includeInternal === "true",
      }),
    };
  });

  app.get("/v1/activity", async (request) => {
    const auth = request.auth!;
    const query = request.query as {
      runId?: string;
      sessionId?: string;
      kind?: string;
      after?: string;
      limit?: string;
      includeInternal?: string;
    };
    return {
      events: await activity.list(auth.tenantId, {
        ...(query.runId ? { runId: query.runId } : {}),
        ...(query.sessionId ? { sessionId: query.sessionId } : {}),
        ...(query.kind ? { kind: query.kind as never } : {}),
        ...(query.after ? { after: query.after } : {}),
        ...(query.limit ? { limit: Number(query.limit) } : {}),
        includeInternal: auth.role === "admin" && query.includeInternal === "true",
      }),
    };
  });

  app.get("/v1/activity/stream", async (request, reply) => {
    const auth = request.auth!;
    const query = request.query as {
      runId?: string;
      sessionId?: string;
      includeInternal?: string;
    };
    return streamActivityEvents(request, reply, deps.db, auth.tenantId, {
      ...(query.runId ? { runId: query.runId } : {}),
      ...(query.sessionId ? { sessionId: query.sessionId } : {}),
      includeInternal: auth.role === "admin" && query.includeInternal === "true",
    }, metrics);
  });

  return app;
}

function streamEvents(
  request: FastifyRequest,
  reply: FastifyReply,
  db: Database,
  tenantId: string,
  column: "run_id" | "session_id",
  value: string,
  metrics: { sseConnections: number },
): void {
  const query = request.query as { after?: string };
  let lastId = Number(request.headers["last-event-id"] ?? query.after ?? 0);
  reply.raw.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  reply.raw.write(`retry: 1000\n\n`);
  metrics.sseConnections += 1;
  let closed = false;
  const send = async () => {
    if (closed) return;
    const events = await db.query<{ id: string; type: string; data: unknown; created_at: Date }>(
      `select id, type, data, created_at from run_events
       where tenant_id = $1 and ${column} = $2 and id > $3 order by id asc limit 100`,
      [tenantId, value, lastId],
    );
    for (const event of events) {
      lastId = Number(event.id);
      reply.raw.write(`id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    }
  };
  void send();
  const timer = setInterval(() => { void send(); }, 250);
  const heartbeat = setInterval(() => { if (!closed) reply.raw.write(": ping\n\n"); }, 15000);
  request.raw.on("close", () => {
    if (closed) return;
    closed = true;
    metrics.sseConnections = Math.max(0, metrics.sseConnections - 1);
    clearInterval(timer);
    clearInterval(heartbeat);
    reply.raw.end();
  });
}

function streamKnowledgeEvents(
  request: FastifyRequest,
  reply: FastifyReply,
  db: Database,
  tenantId: string,
  kbId: string,
  metrics: { sseConnections: number },
): void {
  const query = request.query as { after?: string };
  let lastId = Number(request.headers["last-event-id"] ?? query.after ?? 0);
  reply.raw.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  reply.raw.write(`retry: 1000\n\n`);
  metrics.sseConnections += 1;
  let closed = false;
  const send = async () => {
    if (closed) return;
    const events = await db.query<{ id: string; type: string; summary: string; data: unknown; created_at: Date }>(
      `select id, type, summary, data, created_at from knowledge_events
       where tenant_id = $1 and kb_id = $2 and id > $3 order by id asc limit 100`,
      [tenantId, kbId, lastId],
    );
    for (const event of events) {
      lastId = Number(event.id);
      reply.raw.write(
        `id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
      );
    }
  };
  void send();
  const timer = setInterval(() => {
    void send();
  }, 500);
  const heartbeat = setInterval(() => {
    if (!closed) reply.raw.write(": ping\n\n");
  }, 15000);
  request.raw.on("close", () => {
    if (closed) return;
    closed = true;
    metrics.sseConnections = Math.max(0, metrics.sseConnections - 1);
    clearInterval(timer);
    clearInterval(heartbeat);
    reply.raw.end();
  });
}

function streamActivityEvents(
  request: FastifyRequest,
  reply: FastifyReply,
  db: Database,
  tenantId: string,
  filter: { runId?: string; sessionId?: string; includeInternal?: boolean },
  metrics: { sseConnections: number },
): void {
  const query = request.query as { after?: string };
  let lastId = Number(request.headers["last-event-id"] ?? query.after ?? 0);
  reply.raw.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  reply.raw.write(`retry: 1000\n\n`);
  metrics.sseConnections += 1;
  let closed = false;
  const send = async () => {
    if (closed) return;
    const events = await db.query<{
      id: string;
      run_id: string | null;
      parent_run_id: string | null;
      session_id: string | null;
      agent_id: string | null;
      attempt: number | null;
      kind: string;
      type: string;
      summary: string;
      visibility: string;
      data: unknown;
      created_at: Date;
    }>(
      `select id, run_id, parent_run_id, session_id, agent_id, attempt,
              kind, type, summary, visibility, data, created_at
       from activity_events
       where tenant_id = $1 and id > $2
         and ($3::text is null or run_id = $3)
         and (
           $4::text is null
           or session_id in (
             select session_id from sessions
             where tenant_id = $1
               and (session_id = $4 or root_session_id = $4 or parent_session_id = $4)
           )
         )
         and ($5::boolean or visibility = 'user')
       order by id asc limit 100`,
      [
        tenantId,
        lastId,
        filter.runId ?? null,
        filter.sessionId ?? null,
        filter.includeInternal ?? false,
      ],
    );
    for (const event of events) {
      lastId = Number(event.id);
      reply.raw.write(
        `id: ${event.id}\nevent: activity\ndata: ${JSON.stringify({
          id: String(event.id),
          ...(event.run_id ? { runId: event.run_id } : {}),
          ...(event.parent_run_id ? { parentRunId: event.parent_run_id } : {}),
          ...(event.session_id ? { sessionId: event.session_id } : {}),
          ...(event.agent_id ? { agentId: event.agent_id } : {}),
          ...(event.attempt !== null ? { attempt: event.attempt } : {}),
          kind: event.kind,
          type: event.type,
          summary: event.summary,
          visibility: event.visibility,
          data: event.data,
          createdAt: event.created_at.toISOString(),
        })}\n\n`,
      );
    }
  };
  void send();
  const timer = setInterval(() => {
    void send();
  }, 500);
  const heartbeat = setInterval(() => {
    if (!closed) reply.raw.write(": ping\n\n");
  }, 15000);
  request.raw.on("close", () => {
    if (closed) return;
    closed = true;
    metrics.sseConnections = Math.max(0, metrics.sseConnections - 1);
    clearInterval(timer);
    clearInterval(heartbeat);
    reply.raw.end();
  });
}
