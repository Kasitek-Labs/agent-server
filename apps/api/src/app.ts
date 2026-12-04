import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { z } from "zod";
import type { AgentVersionConfig, RunRow, ToolConfig } from "../../../packages/contracts/src/types.js";
import type { Database } from "../../../packages/db/src/db.js";
import type { ServerConfig } from "../../../packages/core/src/config.js";
import { authenticate, hashApiKey } from "../../../packages/core/src/auth.js";
import { buildAgentDefinition, createSessionPort, type ModelFactory } from "../../../packages/core/src/runtime.js";
import { PgAgentSessionStore } from "../../../packages/core/src/session-store.js";
import type { AgentMessage, AgentSessionDescriptor } from "kasitek-agent-runtime";
import { LocalRunExecutor } from "../../../packages/core/src/executor.js";
import {
  createEngineClientForTenant,
  resolveEngineApproval,
} from "../../../packages/core/src/engine-executor.js";
import { EngineSessionPort } from "../../../packages/core/src/engine-session.js";
import { FixedWindowRateLimiter } from "../../../packages/core/src/rate-limit.js";
import { redactSecrets } from "../../../packages/core/src/security.js";
import type { ServerSpan, ServerTracer } from "../../../packages/core/src/telemetry.js";
import { PgToolEffectStore } from "../../../packages/core/src/tool-effects.js";
import { bindToolsWithClient } from "../../../packages/core/src/app-bind.js";
import { cancelDescendantSessions } from "../../../packages/core/src/cancellation.js";
import {
  UiSessionService,
  parseCookies,
  safeTokenEqual,
  serializeSessionCookie,
  sessionCookieName,
} from "../../../packages/core/src/ui-auth.js";

export interface AppDependencies {
  db: Database;
  config: ServerConfig;
  modelFactory: ModelFactory;
  logger?: boolean;
  tracer?: ServerTracer;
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
  inputSchema: z.record(z.unknown()),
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
  model: z.object({ model: z.string().min(1) }).passthrough(),
  sessionPolicy: sessionPolicySchema,
  tools: z.array(toolSchema).optional(),
  toolIds: z.array(z.string()).optional(),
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

function uiError(reply: FastifyReply, status: number, code: string, message: string): { error: { code: string; message: string } } {
  reply.code(status);
  return { error: { code, message } };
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
    reply.code(401).send({ error: { code: "UNAUTHORIZED", message: "A valid bearer API key is required" } });
    return;
  }
  request.auth = auth;
}

async function sessionHandle(
  deps: AppDependencies,
  auth: { tenantId: string; principalId: string; grants: readonly string[]; role: "admin" | "user" },
  sessionId: string,
) {
  const row = await deps.db.one<{ descriptor: AgentSessionDescriptor; conversation_id: string | null }>(
    `select descriptor, conversation_id from sessions where session_id = $1 and tenant_id = $2`,
    [sessionId, auth.tenantId],
  );
  if (!row) return undefined;
  const version = await deps.db.one<{ config: AgentVersionConfig }>(
    `select av.config from agent_versions av join agents a on a.id = av.agent_id
     where a.tenant_id = $1 and av.agent_id = $2 and av.published = true
     order by av.version desc limit 1`,
    [auth.tenantId, row.descriptor.agentId],
  );
  if (!version) return undefined;
  const store = new PgAgentSessionStore(deps.db, auth.tenantId, row.conversation_id ?? undefined);
  if (deps.config.executionMode === "engine") {
    const port = new EngineSessionPort(
      deps.db,
      createEngineClientForTenant(deps.config, auth.tenantId),
      {
        tenantId: auth.tenantId,
        ...(row.conversation_id ? { conversationId: row.conversation_id } : {}),
      },
    );
    const handle = await port.attach(sessionId);
    return { handle, store, descriptor: row.descriptor, conversationId: row.conversation_id };
  }
  const model = await deps.modelFactory(version.config, auth.tenantId);
  const agent = buildAgentDefinition(
    row.descriptor.agentId,
    version.config,
    version.config.tools ?? [],
    [],
    undefined,
    new PgToolEffectStore(deps.db, auth.tenantId),
  );
  const port = createSessionPort({
    model,
    agents: { [row.descriptor.agentId]: agent },
    store,
    tenantId: auth.tenantId,
    principalId: auth.principalId,
    grants: auth.grants,
    ...(version.config.sessionPolicy ? { policy: version.config.sessionPolicy } : {}),
  });
  const handle = await port.attach(sessionId);
  return { handle, store, descriptor: row.descriptor, conversationId: row.conversation_id };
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
  app.setErrorHandler((error, request, reply) => {
    request.log.error({ error: redactSecrets(error instanceof Error ? error.message : String(error)) }, "request failed");
    reply.code(500).send({
      error: { code: "INTERNAL_ERROR", message: "Internal server error", requestId: request.id },
    });
  });
  (app as unknown as { db: Database }).db = deps.db;
  const executor = new LocalRunExecutor({
    db: deps.db,
    config: deps.config,
    modelFactory: deps.modelFactory,
    ...(deps.tracer ? { tracer: deps.tracer } : {}),
    ...(deps.config.runSource ? { runSource: deps.config.runSource } : {}),
    logger: app.log,
  });
  const limiter = new FixedWindowRateLimiter();
  const uiLoginLimiter = new FixedWindowRateLimiter();
  const metrics = { requests: 0, errors: 0, durationMs: 0, sseConnections: 0 };
  const requestSpans = new WeakMap<object, ServerSpan>();
  app.addHook("onRequest", async (request) => {
    metrics.requests += 1;
    const span = deps.tracer?.startSpan("http.request", {
      method: request.method,
      url: request.url,
    });
    if (span) requestSpans.set(request, span);
  });
  app.addHook("onResponse", async (request, reply) => {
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
  const uiSessionCleanup = setInterval(() => {
    void uiSessions.cleanupExpired().catch(() => undefined);
  }, 3_600_000);
  (uiSessionCleanup as unknown as { unref?: () => void }).unref?.();
  app.addHook("onClose", async () => clearInterval(uiSessionCleanup));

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
    reply.header(
      "set-cookie",
      serializeSessionCookie(session.token, {
        maxAgeSeconds: deps.config.ui?.sessionTtlSeconds ?? 28_800,
        secure: uiSecureCookies,
      }),
    );
    return {
      authenticated: true,
      tenantId: auth.tenantId,
      principalId: auth.principalId,
      role: auth.role,
      csrfToken: session.csrfToken,
      expiresAt: session.expiresAt.toISOString(),
    };
  });

  app.get("/ui/session", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const token = parseCookies(request.headers.cookie)[sessionCookieName()];
    const session = token ? await uiSessions.verify(token) : undefined;
    if (!session) return uiError(reply, 401, "UNAUTHORIZED", "No active UI session");
    return {
      authenticated: true,
      tenantId: session.tenantId,
      principalId: session.principalId,
      role: session.role,
      csrfToken: session.csrfToken,
      expiresAt: session.expiresAt.toISOString(),
    };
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
    const [queue, conversations, sessions] = await Promise.all([
      deps.db.one<{ count: string }>(`select count(*)::text as count from outbox_jobs where tenant_id = $1 and status = 'pending'`, [auth.tenantId]),
      deps.db.one<{ count: string }>(`select count(*)::text as count from conversations where tenant_id = $1`, [auth.tenantId]),
      deps.db.one<{ count: string }>(`select count(*)::text as count from sessions where tenant_id = $1`, [auth.tenantId]),
    ]);
    const lines = [
      "# HELP kasitek_runs_total Runs by status",
      "# TYPE kasitek_runs_total gauge",
      ...runs.map((row) => `kasitek_runs_total{status="${row.status}"} ${row.count}`),
      `kasitek_queue_depth ${queue?.count ?? "0"}`,
      `kasitek_conversations ${conversations?.count ?? "0"}`,
      `kasitek_sessions ${sessions?.count ?? "0"}`,
      `kasitek_http_requests_total ${metrics.requests}`,
      `kasitek_http_errors_total ${metrics.errors}`,
      `kasitek_http_duration_ms_sum ${metrics.durationMs}`,
      `kasitek_sse_connections ${metrics.sseConnections}`,
    ];
    reply.type("text/plain; version=0.0.4");
    return lines.join("\n") + "\n";
  });
  app.get("/ready", async () => {
    await deps.db.one("select 1 as ok");
    return { status: "ready" };
  });

  app.addHook("preHandler", async (request, reply) => {
    if (!request.url.startsWith("/v1/")) return;
    await requireAuth(request, reply);
    if (!request.auth) return;
    const result = limiter.check(
      `${request.auth.tenantId}:${request.auth.principalId}`,
      deps.config.rateLimitPerMinute,
    );
    if (!result.allowed) {
      reply.header("retry-after", String(result.retryAfterSeconds));
      reply.code(429).send({
        error: { code: "RATE_LIMITED", message: "Too many requests", retryAfterSeconds: result.retryAfterSeconds },
      });
    }
  });

  app.post("/v1/agents", async (request) => {
    const auth = request.auth!;
    const body = request.body as AgentBody;
    if (!body?.name) {
      return { error: { code: "INVALID_AGENT", message: "name is required" } };
    }
    const parsed = agentConfigSchema.safeParse(body.config);
    if (!parsed.success) {
      return { error: { code: "INVALID_AGENT", message: parsed.error.issues.map((issue) => issue.message).join("; ") } };
    }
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
          [versionId, agentId, JSON.stringify(parsed.data), hashConfig(parsed.data)],
        );
        await bindToolsWithClient(client, auth.tenantId, versionId, parsed.data as AgentVersionConfig);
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
        (select max(version) from agent_versions av where av.agent_id = a.id) as latest_version
       from agents a where a.tenant_id = $1 order by a.created_at desc`,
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
      `select id, version, config_hash, published, created_at from agent_versions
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
          [versionId, id, version, JSON.stringify(parsed.data), hashConfig(parsed.data)],
        );
        const { bindToolsWithClient } = await import("../../../packages/core/src/app-bind.js");
        await bindToolsWithClient(client, auth.tenantId, versionId, parsed.data as AgentVersionConfig);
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
         from api_keys where tenant_id = $1 order by created_at desc`,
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
    if (body.provider !== "env") {
      return { error: { code: "UNSUPPORTED_SECRET_PROVIDER", message: "V1 supports only env secret references" } };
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

  app.post("/v1/conversations/:id/sessions", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const body = request.body as { agentId?: string; message?: string };
    if (!body?.agentId || !body.message?.trim()) {
      reply.code(400);
      return { error: { code: "INVALID_SESSION", message: "agentId and message are required" } };
    }
    const agentId = body.agentId;
    const sessionContent = body.message.trim();
    const conversation = await deps.db.one(`select id from conversations where id = $1 and tenant_id = $2`, [id, auth.tenantId]);
    if (!conversation) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "conversation not found" } };
    }
    const version = await deps.db.one<{ config: AgentVersionConfig }>(
      `select av.config from agent_versions av join agents a on a.id = av.agent_id
       where a.tenant_id = $1 and av.agent_id = $2 and av.published = true
       order by av.version desc limit 1`,
      [auth.tenantId, agentId],
    );
    if (!version) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "agent version not found" } };
    }
    const store = new PgAgentSessionStore(deps.db, auth.tenantId, id);
    const engineMode = deps.config.executionMode === "engine";
    const handle = engineMode
      ? await new EngineSessionPort(
          deps.db,
          createEngineClientForTenant(deps.config, auth.tenantId),
          {
            tenantId: auth.tenantId,
            conversationId: id,
            principalId: auth.principalId,
          },
        ).spawn({
          agentId,
          mode: "session",
          task: sessionMessage(id, agentId, "Specialist session started.", "task"),
          context: version.config.context ?? { mode: "summary" },
          identity: {
            tenantId: auth.tenantId,
            principalId: auth.principalId,
            grants: auth.grants,
          },
        })
      : await (async () => {
          const model = await deps.modelFactory(version.config, auth.tenantId);
          const agent = buildAgentDefinition(
            agentId,
            version.config,
            version.config.tools ?? [],
            [],
            undefined,
            new PgToolEffectStore(deps.db, auth.tenantId),
          );
          const port = createSessionPort({
            model,
            agents: { [agentId]: agent },
            store,
            tenantId: auth.tenantId,
            principalId: auth.principalId,
            grants: auth.grants,
            ...(version.config.sessionPolicy ? { policy: version.config.sessionPolicy } : {}),
          });
          return port.spawn({
            agentId,
            agent,
            mode: "session",
            task: sessionMessage(id, agentId, "Specialist session started.", "task"),
            context: version.config.context ?? { mode: "summary" },
          });
        })();
    await handle.send(sessionMessage(id, agentId, sessionContent));
    return { sessionId: handle.descriptor.sessionId, status: handle.descriptor.status };
  });

  app.get("/v1/sessions/:id", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const row = await deps.db.one<{ descriptor: AgentSessionDescriptor; conversation_id: string | null }>(
      `select descriptor, conversation_id from sessions where session_id = $1 and tenant_id = $2`,
      [id, auth.tenantId],
    );
    if (!row) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "session not found" } };
    }
    const messages = await new PgAgentSessionStore(deps.db, auth.tenantId).listMessages(id);
    return { session: row.descriptor, conversationId: row.conversation_id, messages };
  });

  app.post("/v1/sessions/:id/messages", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const body = request.body as { content?: string };
    if (!body?.content?.trim()) {
      reply.code(400);
      return { error: { code: "INVALID_MESSAGE", message: "content is required" } };
    }
    const loaded = await sessionHandle({ db: deps.db, config: deps.config, modelFactory: deps.modelFactory }, auth, id);
    if (!loaded) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "session not found" } };
    }
    await loaded.handle.send(sessionMessage(loaded.conversationId ?? id, loaded.descriptor.agentId, body.content.trim()));
    return { sessionId: id, status: loaded.handle.descriptor.status };
  });

  app.post("/v1/sessions/:id/steer", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const body = request.body as { content?: string };
    if (!body?.content?.trim()) {
      reply.code(400);
      return { error: { code: "INVALID_MESSAGE", message: "content is required" } };
    }
    const loaded = await sessionHandle({ db: deps.db, config: deps.config, modelFactory: deps.modelFactory }, auth, id);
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
    const loaded = await sessionHandle({ db: deps.db, config: deps.config, modelFactory: deps.modelFactory }, auth, id);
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
    const loaded = await sessionHandle({ db: deps.db, config: deps.config, modelFactory: deps.modelFactory }, auth, id);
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
    const loaded = await sessionHandle({ db: deps.db, config: deps.config, modelFactory: deps.modelFactory }, auth, id);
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
    const loaded = await sessionHandle({ db: deps.db, config: deps.config, modelFactory: deps.modelFactory }, auth, id);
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
    const loaded = await sessionHandle({ db: deps.db, config: deps.config, modelFactory: deps.modelFactory }, auth, id);
    if (!loaded) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "session not found" } };
    }
    await loaded.handle.cancel(body.reason ?? "Cancelled by client");
    return { sessionId: id, status: "cancelled" };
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

  app.post("/v1/conversations", async (request, reply) => {
    const auth = request.auth!;
    const body = request.body as { deploymentId?: string };
    if (!body?.deploymentId) {
      reply.code(400);
      return { error: { code: "INVALID_CONVERSATION", message: "deploymentId is required" } };
    }
    const deployment = await deps.db.one<{ id: string; agent_id: string }>(
      `select id, agent_id from deployments where id = $1 and tenant_id = $2`,
      [body.deploymentId, auth.tenantId],
    );
    if (!deployment) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "deployment not found" } };
    }
    const conversationId = randomUUID();
    await deps.db.tx(async (client) => {
      await client.query(
        `insert into conversations(id, tenant_id, deployment_id, active_agent_id)
         values ($1, $2, $3, $4)`,
        [conversationId, auth.tenantId, deployment.id, deployment.agent_id],
      );
      await client.query(
        `insert into conversation_routes(conversation_id, active_agent_id)
         values ($1, $2)`,
        [conversationId, deployment.agent_id],
      );
    });
    return { id: conversationId, activeAgentId: deployment.agent_id, deploymentId: deployment.id };
  });

  app.post("/v1/conversations/:id/messages", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const body = request.body as { content?: string; idempotencyKey?: string };
    if (!body?.content?.trim()) {
      reply.code(400);
      return { error: { code: "INVALID_MESSAGE", message: "content is required" } };
    }
    const conversation = await deps.db.one<{
      id: string;
      active_agent_id: string;
      deployment_id: string;
    }>(
      `select id, active_agent_id, deployment_id from conversations where id = $1 and tenant_id = $2`,
      [id, auth.tenantId],
    );
    if (!conversation) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "conversation not found" } };
    }

    if (body.idempotencyKey) {
      const existing = await deps.db.one<{ run_id: string }>(
        `select run_id from run_idempotency where tenant_id = $1 and scope = $2 and key = $3`,
        [auth.tenantId, `conversation:${id}`, body.idempotencyKey],
      );
      if (existing) return { runId: existing.run_id, idempotent: true };
    }

    const deployment = await deps.db.one<{ id: string; version_id: string }>(
      `select id, version_id from deployments
       where tenant_id = $1 and agent_id = $2 order by created_at desc limit 1`,
      [auth.tenantId, conversation.active_agent_id],
    );
    if (!deployment) {
      reply.code(409);
      return { error: { code: "NO_DEPLOYMENT", message: `No deployment for active agent ${conversation.active_agent_id}` } };
    }

    const runId = randomUUID();
    await deps.db.tx(async (client) => {
      await client.query(
        `insert into messages(id, conversation_id, role, content, metadata)
         values ($1, $2, 'user', $3, $4::jsonb)
         on conflict (id) do nothing`,
        [`message:${runId}:user`, id, body.content!.trim(), JSON.stringify({ runId })],
      );
      await client.query(
        `insert into runs(id, tenant_id, principal_id, conversation_id, agent_id, agent_version_id, status, input, idempotency_key)
         values ($1, $2, $3, $4, $5, $6, 'accepted', $7::jsonb, $8)`,
        [
          runId,
          auth.tenantId,
          auth.principalId,
          id,
          conversation.active_agent_id,
          deployment.version_id,
          JSON.stringify({ prompt: body.content!.trim() }),
          body.idempotencyKey ?? null,
        ],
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
          [auth.tenantId, `conversation:${id}`, body.idempotencyKey, runId],
        );
      }
    });

    if (deps.config.executionMode === "inline") {
      await executor.executeRun(runId);
    }
    await audit(deps.db, auth, "run.submit", "run", runId, { conversationId: id });
    request.log.info({ runId, conversationId: id, agentId: conversation.active_agent_id }, "run.accepted");
    const run = await deps.db.one<RunRow>(`select * from runs where id = $1`, [runId]);
    return {
      runId,
      status: deps.config.executionMode === "inline" ? run?.status ?? "accepted" : "accepted",
      runStatus: run?.status ?? "accepted",
    };
  });

  app.get("/v1/conversations/:id", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const conversation = await deps.db.one(
      `select c.id, c.active_agent_id, c.parent_agent_id, c.deployment_id, c.created_at, c.updated_at,
         r.active_agent_id as route_active_agent_id
       from conversations c left join conversation_routes r on r.conversation_id = c.id
       where c.id = $1 and c.tenant_id = $2`,
      [id, auth.tenantId],
    );
    if (!conversation) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "conversation not found" } };
    }
    const query = request.query as { limit?: string; before?: string };
    const limit = Math.min(Math.max(Number(query.limit ?? 100), 1), 500);
    const messages = await deps.db.query(
      `select id, role, content, metadata, sequence, created_at from messages
       where conversation_id = $1 and ($2::bigint is null or sequence < $2)
       order by sequence desc limit $3`,
      [id, query.before ? Number(query.before) : null, limit],
    );
    return { conversation, messages: messages.reverse() };
  });

  app.get("/v1/conversations/:id/tree", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const conversation = await deps.db.one(`select id from conversations where id = $1 and tenant_id = $2`, [id, auth.tenantId]);
    if (!conversation) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "conversation not found" } };
    }
    const sessions = await deps.db.query<{ descriptor: Record<string, unknown> }>(
      `select descriptor from sessions where tenant_id = $1 and conversation_id = $2 order by updated_at asc`,
      [auth.tenantId, id],
    );
    return { sessions: sessions.map((row) => row.descriptor) };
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
      `select id, type, data, created_at from run_events where run_id = $1 order by id asc`,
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
        `update runs set status = 'cancelled', updated_at = now()
         where id = $1 and status not in ('completed', 'failed', 'cancelled', 'handoff')
         returning id`,
        [id],
      );
      if (updated.rows.length === 0) return false;
      await client.query(
        `update run_approvals set status = 'cancelled', updated_at = now()
         where run_id = $1 and status = 'pending'`,
        [id],
      );
      await client.query(
        `update outbox_jobs set status = 'done', lease_owner = null, lease_expires_at = null, updated_at = now()
         where run_id = $1 and status = 'pending'`,
        [id],
      );
      return true;
    });
    if (!cancelled) {
      reply.code(409);
      return { error: { code: "RUN_TERMINAL", message: "run finished before cancellation", status: run.status } };
    }
    await executor.cancelRun(id, reason);
    await cancelDescendantSessions(deps.db, run, reason);
    await audit(deps.db, auth, "run.cancel", "run", id, { reason });
    return { runId: id, status: "cancelled" };
  });

  app.post("/v1/runs/:id/approve", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const body = request.body as { approved?: boolean; reason?: string };
    if (typeof body?.approved !== "boolean") {
      reply.code(400);
      return { error: { code: "INVALID_DECISION", message: "approved must be boolean" } };
    }
    const run = await deps.db.one<RunRow>(`select * from runs where id = $1 and tenant_id = $2`, [id, auth.tenantId]);
    if (!run) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "run not found" } };
    }
    if (["completed", "failed", "cancelled", "handoff"].includes(run.status)) {
      reply.code(409);
      return { error: { code: "RUN_TERMINAL", message: `run is already ${run.status}`, status: run.status } };
    }
    const decision = { approved: body.approved, ...(body.reason ? { reason: body.reason } : {}) };
    const approval = await deps.db.tx(async (client) => {
      const updated = await client.query<{ id: string }>(
        `update run_approvals set status = $2, decision = $3::jsonb, updated_at = now()
         where run_id = $1 and status = 'pending'
         returning id`,
        [id, body.approved ? "approved" : "denied", JSON.stringify(decision)],
      );
      return updated.rows[0];
    });
    if (!approval) {
      reply.code(409);
      return { error: { code: "APPROVAL_NOT_PENDING", message: "run has no pending approval" } };
    }
    if (deps.config.executionMode === "engine") {
      const pending = run.pending_approval as { opId?: string } | null;
      if (!pending?.opId) {
        reply.code(409);
        return { error: { code: "NO_PENDING_APPROVAL", message: "run has no pending approval" } };
      }
      await resolveEngineApproval(deps.config, auth.tenantId, id, pending.opId, body.approved, body.reason);
      return { runId: id, status: "resuming" };
    }
    await executor.resumeRun(id, decision);
    await audit(deps.db, auth, "run.approve", "run", id, { approved: body.approved });
    const updated = await deps.db.one<RunRow>(`select * from runs where id = $1`, [id]);
    return { runId: id, status: updated?.status };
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
        `select id, type, data, created_at from run_events where run_id = $1 order by id asc`,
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

  app.get("/v1/conversations/:id/events/stream", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const conversation = await deps.db.one(`select id from conversations where id = $1 and tenant_id = $2`, [id, auth.tenantId]);
    if (!conversation) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "conversation not found" } };
    }
    return streamEvents(request, reply, deps.db, auth.tenantId, "conversation_id", id, metrics);
  });

  return app;
}

function streamEvents(
  request: FastifyRequest,
  reply: FastifyReply,
  db: Database,
  tenantId: string,
  column: "run_id" | "conversation_id",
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
