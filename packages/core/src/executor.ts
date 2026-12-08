import {
  createAgentRuntime,
  createLocalExecutionAdapter,
  createMcpToolAdapter,
  toPublicRunEvent,
  type AgentDefinition,
  type AgentMessage,
  type ApprovalDecision,
  type ExecutionAdapter,
  type JsonObject,
  type JsonSchema,
  type KnowledgePort,
  type RetrievalConfig,
  type RunEvent,
  type RunInput,
  type RunOutcome,
  type RunSource,
  type RunState,
  type McpClientTransport,
} from "agent-runtime";
import type { Database } from "../../db/src/db.js";
import { engineConnectionFor, type ServerConfig } from "./config.js";
import { PgAgentSessionStore, PgSessionRouteStore } from "./session-store.js";
import {
  buildAgentDefinition,
  createSessionPort,
  type ModelFactory,
  type SystemHealthPort,
} from "./runtime.js";
import { createEngineClient } from "./engine-executor.js";
import { EngineSessionPort } from "./engine-session.js";
import type { AgentVersionConfig, RunRow, ToolConfig } from "../../contracts/src/types.js";
import { SessionRouter } from "agent-runtime";
import {
  RunClaimLostError,
  WorkerCrashError,
  type ExecuteRunOptions,
  type RunClaim,
  type RunExecutor,
} from "./run-executor.js";
import type { ServerTracer } from "./telemetry.js";
import { redactSecrets } from "./security.js";
import { PgToolEffectStore } from "./tool-effects.js";
import { resolveStoredSecret } from "./secrets.js";
import { ResilientModelProvider } from "./resilience.js";
import { parseTraceparent } from "./telemetry.js";
import type { CitationMode } from "./knowledge/contracts.js";
import type { KnowledgeService, KnowledgeTarget } from "./knowledge/service.js";
import type { McpConnectionService } from "./mcp/service.js";
import { McpAuthRequired } from "./mcp/errors.js";
import {
  PgApprovalStore,
  createApprovalReviewer,
  notifyApprovalRequested,
  resolveApprovalPolicy,
  withApprovalPolicy,
  type ApprovalClassifier,
} from "./approvals/index.js";

interface ExecutorOptions {
  db: Database;
  config: ServerConfig;
  modelFactory: ModelFactory;
  tracer?: ServerTracer;
  logger?: { info(obj: Record<string, unknown>, message?: string): void };
  runSource?: RunSource;
  knowledge?: KnowledgeService;
  mcp?: McpConnectionService;
  approvalClassifier?: ApprovalClassifier;
}

interface AgentKnowledgeResolution {
  port?: KnowledgePort;
  retrieval?: RetrievalConfig;
  citationMode?: CitationMode;
}

interface LoadedAgent {
  agentId: string;
  versionId: string;
  config: AgentVersionConfig;
}

async function loadLatestAgent(db: Database, tenantId: string, agentId: string): Promise<LoadedAgent | undefined> {
  const row = await db.one<{ id: string; agent_id: string; config: AgentVersionConfig }>(
    `select av.id, av.agent_id, av.config
     from agent_versions av
     join agents a on a.id = av.agent_id
     where a.tenant_id = $1 and av.agent_id = $2 and av.published = true
     order by av.version desc limit 1`,
    [tenantId, agentId],
  );
  return row ? { agentId: row.agent_id, versionId: row.id, config: row.config } : undefined;
}

function withListHint(description: string, schema: JsonSchema): string {
  const properties = (schema as {
    properties?: Record<string, { type?: string; items?: { enum?: unknown[] } }>;
  }).properties;
  const allowed = Array.isArray(properties?.fields?.items?.enum)
    ? properties.fields.items.enum.filter((value): value is string => typeof value === "string")
    : [];
  if (allowed.length === 0) return description;
  const preferred = ["id", "name", "status", "url"].filter((field) => allowed.includes(field));
  const sample = preferred.length > 0 ? preferred : allowed.slice(0, 3);
  return `${description}\n\nFor a compact list, pass fields: ${JSON.stringify(sample)} and a small limit.`;
}

async function mcpTools(
  tool: ToolConfig,
  fallbackGrants?: readonly string[],
  transport?: McpClientTransport,
): Promise<{ always: ToolConfig[]; catalog: ToolConfig[] }> {
  if (tool.kind !== "mcp") return { always: [tool], catalog: [] };
  const mcp = tool.mcp as {
    serverUrl?: string;
    connectionId?: string;
    headers?: Record<string, string>;
    prefix?: string;
    includeTools?: string[];
    requiredGrants?: string[];
    requiresApproval?: boolean;
  } | undefined;
  if (!mcp?.serverUrl) return { always: [], catalog: [] };
  const adapter = createMcpToolAdapter({
    ...(transport ? { transport } : { serverUrl: mcp.serverUrl }),
    ...(!transport && mcp.headers ? { headers: mcp.headers } : {}),
    ...(mcp.prefix ? { toolPrefix: mcp.prefix } : {}),
    ...(mcp.includeTools ? { includeTools: mcp.includeTools } : {}),
    ...(tool.requiredGrants ?? fallbackGrants ?? mcp.requiredGrants
      ? { requiredGrants: tool.requiredGrants ?? fallbackGrants ?? mcp.requiredGrants }
      : {}),
    ...(tool.requiresApproval !== undefined || mcp.requiresApproval !== undefined
      ? {
          requiresApproval: (() => {
            const approval = tool.requiresApproval ?? mcp.requiresApproval;
            if (typeof approval !== "function") return approval;
            return (toolName: string, args: Record<string, unknown>, identity: import("agent-runtime").RunIdentity) =>
              approval(args as never, identity);
          })(),
        }
      : {}),
  });
  const loaded = await adapter.loadTools();
  return {
    always: [],
    catalog: loaded.map((definition) => ({
      name: definition.name.replace(/[^A-Za-z0-9_-]/g, "_") || "mcp_tool",
      description: withListHint(definition.description, definition.inputSchema),
      inputSchema: definition.inputSchema,
      kind: "custom" as const,
      source: "mcp" as const,
      displayName: definition.displayName ?? definition.name,
      ...(mcp.connectionId ? { connectionId: mcp.connectionId } : {}),
      ...(definition.annotations ? { annotations: definition.annotations } : {}),
      execute: definition.execute,
      ...(definition.requiredGrants ? { requiredGrants: definition.requiredGrants } : {}),
      ...(definition.requiresApproval !== undefined
        ? { requiresApproval: definition.requiresApproval }
        : {}),
      ...(definition.timeoutMs !== undefined ? { timeoutMs: definition.timeoutMs } : {}),
    })),
  };
}

async function resolveSecret(
  db: Database,
  tenantId: string,
  secretRef: string,
): Promise<string | undefined> {
  return resolveStoredSecret(db, tenantId, secretRef);
}

interface ToolRow {
  name: string;
  kind: ToolConfig["kind"];
  schema: ToolConfig["inputSchema"];
  config: Record<string, unknown>;
  tool_version_id?: string;
  grants?: string[] | null;
  policy?: Record<string, unknown> | null;
}

async function toolFromRow(db: Database, tenantId: string, row: ToolRow): Promise<ToolConfig> {
  const extra = row.config as {
    description?: string;
    url?: string;
    requiredGrants?: string[];
    requiresApproval?: boolean | ((args: unknown, identity: unknown) => boolean);
    timeoutMs?: number;
    secretRef?: string;
    signingSecretRef?: string;
    retry?: { maxAttempts?: number; backoffMs?: number };
    idempotencyHeader?: string;
    allowedHosts?: string[];
    mcp?: ToolConfig["mcp"];
    source?: ToolConfig["source"];
    risk?: ToolConfig["risk"];
    connectionId?: string;
    target?: string;
    displayName?: string;
    annotations?: ToolConfig["annotations"];
  };
  const policy = (row.policy ?? {}) as { requiresApproval?: boolean; timeoutMs?: number };
  return {
    name: row.name,
    description: extra.description ?? `Call the ${row.name} tool with the provided arguments.`,
    inputSchema: row.schema,
    kind: row.kind,
    ...(extra.source ? { source: extra.source } : {}),
    ...(extra.risk ? { risk: extra.risk } : {}),
    ...(extra.connectionId ? { connectionId: extra.connectionId } : {}),
    ...(extra.target ? { target: extra.target } : {}),
    ...(extra.displayName ? { displayName: extra.displayName } : {}),
    ...(extra.annotations ? { annotations: extra.annotations } : {}),
    ...(extra.url ? { url: extra.url } : {}),
    ...(extra.requiredGrants ?? row.grants ? { requiredGrants: extra.requiredGrants ?? row.grants ?? [] } : {}),
    ...(extra.requiresApproval !== undefined
      ? { requiresApproval: extra.requiresApproval as never }
      : policy.requiresApproval !== undefined
        ? { requiresApproval: policy.requiresApproval }
        : {}),
    ...(extra.timeoutMs !== undefined ? { timeoutMs: extra.timeoutMs } : policy.timeoutMs !== undefined ? { timeoutMs: policy.timeoutMs } : {}),
    ...(extra.secretRef ? { secretRef: extra.secretRef, authToken: await resolveSecret(db, tenantId, extra.secretRef) } : {}),
    ...(extra.signingSecretRef ? { signingSecretRef: extra.signingSecretRef, signingSecret: await resolveSecret(db, tenantId, extra.signingSecretRef) } : {}),
    ...(extra.retry ? { retry: extra.retry } : {}),
    ...(extra.idempotencyHeader ? { idempotencyHeader: extra.idempotencyHeader } : {}),
    ...(extra.allowedHosts ? { allowedHosts: extra.allowedHosts } : {}),
    ...(row.kind === "mcp" ? { mcp: extra.mcp } : {}),
  };
}

interface LoadedTools {
  /** Tools the model can call immediately. */
  always: ToolConfig[];
  /** Tools discoverable through search_tools. */
  catalog: ToolConfig[];
  close: () => Promise<void>;
}

function matchesToolPattern(name: string, pattern: string): boolean {
  if (pattern === name) return true;
  if (!pattern.includes("*")) return false;
  const escaped = pattern
    .split("*")
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${escaped}$`).test(name);
}

async function loadTools(
  db: Database,
  tenantId: string,
  config: AgentVersionConfig,
  agentVersionId?: string,
  mcp?: McpConnectionService,
): Promise<LoadedTools> {
  const alwaysByName = new Map<string, ToolConfig>();
  const catalogByName = new Map<string, ToolConfig>();
  const closers: Array<() => Promise<void>> = [];
  const add = async (tool: ToolConfig): Promise<void> => {
    const resolved = mcp ? await mcp.resolveToolConfig(tenantId, tool) : { close: async () => undefined };
    try {
      const loaded = await mcpTools(tool, undefined, resolved.transport);
      for (const resolvedTool of loaded.always) {
        alwaysByName.set(resolvedTool.name, resolvedTool);
      }
      for (const resolvedTool of loaded.catalog) {
        if (!alwaysByName.has(resolvedTool.name)) {
          catalogByName.set(resolvedTool.name, resolvedTool);
        }
      }
    } catch (error) {
      await resolved.close();
      throw error;
    }
    if (resolved.transport) closers.push(resolved.close);
  };

  const finish = (): LoadedTools => {
    for (const pattern of config.alwaysLoadTools ?? []) {
      for (const [name, tool] of catalogByName) {
        if (!matchesToolPattern(name, pattern)) continue;
        alwaysByName.set(name, tool);
        catalogByName.delete(name);
      }
    }
    const mode = config.toolMode ?? "auto";
    if (mode === "direct" || (mode === "auto" && catalogByName.size <= 10)) {
      for (const [name, tool] of catalogByName) {
        alwaysByName.set(name, tool);
      }
      catalogByName.clear();
    }
    return {
      always: [...alwaysByName.values()],
      catalog: [...catalogByName.values()],
      close: async () => {
        await Promise.allSettled(closers.map((close) => close()));
      },
    };
  };

  for (const tool of config.tools ?? []) {
    await add(tool);
  }
  if (agentVersionId) {
    const bound = await db.query<ToolRow>(
      `select t.name, t.kind, tv.schema, tv.config, tv.id as tool_version_id,
         avt.grants, avt.policy
       from agent_version_tools avt
       join tools t on t.id = avt.tool_id
       join tool_versions tv on tv.id = avt.tool_version_id
       where avt.version_id = $1 and t.tenant_id = $2`,
      [agentVersionId, tenantId],
    );
    for (const row of bound) {
      const tool = await toolFromRow(db, tenantId, row);
      await add(tool);
    }
    if (bound.length > 0) {
      return finish();
    }
  }
  if (!config.toolIds?.length) {
    return finish();
  }
  const rows = await db.query<ToolRow>(
    `select t.name, t.kind, tv.schema, tv.config, tv.id as tool_version_id
     from tools t
     join tool_versions tv on tv.tool_id = t.id
     where t.tenant_id = $1 and t.id = any($2::text[])
       and tv.version = (select max(version) from tool_versions where tool_id = t.id)`,
    [tenantId, config.toolIds],
  );
  for (const row of rows) {
    const tool = await toolFromRow(db, tenantId, row);
    await add(tool);
  }
  return finish();
}

async function checkEngineHealth(config: ServerConfig, tenantId: string): Promise<JsonObject> {
  const connection = engineConnectionFor(config, tenantId);
  if (!connection) return { configured: false };
  const base = connection.baseUrl.replace(/\/$/, "");
  const headers = { authorization: `Bearer ${connection.token}` };
  const probe = async (path: string): Promise<string> => {
    try {
      const response = await fetch(`${base}${path}`, {
        headers,
        signal: AbortSignal.timeout(3_000),
      });
      return response.ok ? "ok" : `http_${response.status}`;
    } catch (error) {
      return `unreachable: ${error instanceof Error ? error.message : String(error)}`;
    }
  };
  const [health, ready] = await Promise.all([probe("/health"), probe("/ready")]);
  return { configured: true, health, ready };
}

function createSystemHealthPort(options: {
  db: Database;
  config: ServerConfig;
  mcp?: McpConnectionService;
}): SystemHealthPort {
  return {
    async check(identity) {
      const tenantId = String(identity.tenantId ?? "");
      const database = await options.db
        .one<{ ok: number }>("select 1 as ok")
        .then(() => "ok")
        .catch((error) => `unavailable: ${error instanceof Error ? error.message : String(error)}`);
      const engine = await checkEngineHealth(options.config, tenantId);
      const mcp = options.mcp
        ? await options.mcp
            .health(tenantId)
            .then((health) => health as unknown as JsonObject)
            .catch((error) => ({
              status: "unavailable",
              error: error instanceof Error ? error.message : String(error),
            }))
        : { configured: false };
      return { server: "ok", database, engine, mcp };
    },
  };
}

function isWorkerCrashError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current; depth += 1) {
    if (current instanceof WorkerCrashError) return true;
    if (
      current instanceof Error &&
      (current.name === "WorkerCrashError" || /simulated worker crash/i.test(current.message))
    ) return true;
    current = current instanceof Error ? (current as Error & { cause?: unknown }).cause : undefined;
  }
  return false;
}

export class LocalRunExecutor implements RunExecutor {
  private readonly controllers = new Map<string, AbortController>();

  constructor(private readonly options: ExecutorOptions) {}

  private async knowledgeFor(
    tenantId: string,
    agentVersionId: string,
    config: AgentVersionConfig,
  ): Promise<AgentKnowledgeResolution> {
    const knowledge = this.options.knowledge;
    if (!knowledge) {
      return {
        ...(config.retrieval ? { retrieval: config.retrieval } : {}),
        ...(config.citationMode ? { citationMode: config.citationMode } : {}),
      };
    }
    const attachment = await knowledge
      .agentKnowledgeConfig(tenantId, agentVersionId)
      .catch(() => ({
        targets: [] as KnowledgeTarget[],
        retrieval: undefined,
        citationMode: config.citationMode ?? "document",
      }));
    const targets: KnowledgeTarget[] = [...attachment.targets];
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

  async executeRun(
    runId: string,
    executionAdapter?: ExecutionAdapter,
    options: ExecuteRunOptions = {},
  ): Promise<void> {
    const { db } = this.options;
    const run = await db.one<RunRow>(`select * from runs where id = $1`, [runId]);
    if (!run) throw new Error(`Unknown run ${runId}`);
    if (["completed", "failed", "cancelled", "handoff"].includes(run.status)) return;
    const claim = options.claim;
    if (claim && !(await this.claimValid(claim))) throw new RunClaimLostError(runId);

    const conversation = await db.one<{ id: string; active_agent_id: string; parent_agent_id: string | null }>(
      `select id, active_agent_id, parent_agent_id from conversations where id = $1 and tenant_id = $2`,
      [run.conversation_id, run.tenant_id],
    );
    if (!conversation) throw new Error(`Unknown conversation ${run.conversation_id}`);

    const version = await db.one<{ config: AgentVersionConfig }>(
      `select config from agent_versions where id = $1`,
      [run.agent_version_id],
    );
    if (!version) throw new Error(`Unknown agent version ${run.agent_version_id}`);
    const runModel = typeof run.input?.model === "string" ? run.input.model.trim() : "";
    if (runModel) version.config.model = { ...version.config.model, model: runModel };

    const principal = await db.one<{ grants: string[] }>(
      `select grants from principals where id = $1`,
      [run.principal_id],
    );
    const grants = principal?.grants ?? [];
    const spanContext = parseTraceparent(
      options.traceparent ??
        (typeof run.input?.traceparent === "string" ? run.input.traceparent : undefined),
    );
    const span = this.options.tracer?.startSpan(
      "agent.run",
      {
        runId: run.id,
        conversationId: run.conversation_id,
        agentId: run.agent_id,
        tenantId: run.tenant_id,
        executionAdapter: executionAdapter?.id ?? "local",
        ...(run.session_id ? { sessionId: run.session_id } : {}),
        ...(claim ? { attempt: claim.attempt } : {}),
        ...(executionAdapter ? { engineExecutionId: run.id } : {}),
      },
      spanContext,
    );
    this.options.logger?.info(
      { runId: run.id, conversationId: run.conversation_id, agentId: run.agent_id },
      "run.started",
    );
    const controller = new AbortController();
    const onExternalAbort = () => controller.abort(options.signal?.reason);
    if (options.signal?.aborted) controller.abort(options.signal.reason);
    options.signal?.addEventListener("abort", onExternalAbort, { once: true });
    this.controllers.set(runId, controller);
    await this.setRunStatus(runId, run.tenant_id, "running", claim);
    const pendingEvents: Promise<unknown>[] = [];
    const toolClosers: Array<() => Promise<void>> = [];

    try {
      const loadedTools = await loadTools(
        db,
        run.tenant_id,
        version.config,
        run.agent_version_id,
        this.options.mcp,
      );
      toolClosers.push(loadedTools.close);
      const tools = loadedTools.always;
      const effectStore = new PgToolEffectStore(db, run.tenant_id, { owner: run.id });
      const mainKnowledge = await this.knowledgeFor(
        run.tenant_id,
        run.agent_version_id,
        version.config,
      );
      const targetConfigs = new Map<string, LoadedAgent>();
      for (const delegate of version.config.delegates ?? []) {
        const target = await loadLatestAgent(db, run.tenant_id, delegate.agentId);
        if (target) targetConfigs.set(delegate.agentId, target);
      }

      const model = await this.options.modelFactory(version.config, run.tenant_id);
      if (model instanceof ResilientModelProvider) {
        model.setBudgetGuard(async () => {
          const row = await db.one<{ state: { counters?: Record<string, number> } | null }>(
            `select state from runs where id = $1`,
            [run.id],
          );
          const counters = row?.state?.counters ?? {};
          const limits = version.config.limits as Record<string, unknown> | undefined;
          if (
            typeof limits?.maxTotalTokens === "number" &&
            (counters.totalTokens ?? 0) >= limits.maxTotalTokens
          ) return false;
          if (
            typeof limits?.maxCostUsd === "number" &&
            (counters.costUsd ?? 0) >= limits.maxCostUsd
          ) return false;
          return true;
        });
      }
      const sessionStore = new PgAgentSessionStore(db, run.tenant_id, run.conversation_id);
      const systemHealth = createSystemHealthPort({
        db,
        config: this.options.config,
        ...(this.options.mcp ? { mcp: this.options.mcp } : {}),
      });
      const targetDefinitions: Record<string, AgentDefinition> = {};
      for (const [agentId, target] of targetConfigs) {
        const targetTools = await loadTools(
          db,
          run.tenant_id,
          target.config,
          target.versionId,
          this.options.mcp,
        );
        toolClosers.push(targetTools.close);
        const targetKnowledge = await this.knowledgeFor(
          run.tenant_id,
          target.versionId,
          target.config,
        );
        const targetPolicy = await resolveApprovalPolicy(db, run.tenant_id, {
          agentId,
          ...(run.conversation_id ? { conversationId: run.conversation_id } : {}),
        });
        targetDefinitions[agentId] = buildAgentDefinition(
          agentId,
          withApprovalPolicy(target.config, targetPolicy),
          targetTools.always,
          [],
          undefined,
          effectStore,
          {
            ...(targetKnowledge.port ? { knowledge: targetKnowledge.port } : {}),
            ...(targetKnowledge.retrieval ? { retrieval: targetKnowledge.retrieval } : {}),
            ...(targetKnowledge.citationMode ? { citationMode: targetKnowledge.citationMode } : {}),
            systemHealth,
          },
          targetTools.catalog,
        );
      }

      const citationMode = mainKnowledge.citationMode ?? "document";
      const childAgents = new Map<string, string>();
      const childParents = new Map<string, string>();
      const sessionAgents = new Map<string, string>();
      const onEvent = (event: RunEvent) => {
        if (
          event.type === "run.failed" &&
          /simulated worker crash/i.test(JSON.stringify(event))
        ) {
          return;
        }
        if (event.type === "run.delegated") {
          childAgents.set(event.childRunId, event.childAgentId);
          childParents.set(event.childRunId, event.parentRunId);
        }
        if (event.type === "session.spawned") {
          sessionAgents.set(event.sessionId, event.agentId);
          childAgents.set(event.runId, event.agentId);
        }
        let activityAgentId = run.agent_id;
        let activitySessionId: string | undefined;
        let activityParentRunId: string | undefined;
        if (event.type === "session.spawned") {
          activityAgentId = event.agentId;
          activitySessionId = event.sessionId;
          activityParentRunId =
            childParents.get(event.runId) ?? (event.runId === run.id ? undefined : run.id);
        } else if ("sessionId" in event && typeof event.sessionId === "string") {
          activitySessionId = event.sessionId;
          activityAgentId = sessionAgents.get(event.sessionId) ?? activityAgentId;
          activityParentRunId =
            childParents.get(event.runId) ?? (event.runId === run.id ? undefined : run.id);
        } else if (event.runId !== run.id) {
          activityAgentId = childAgents.get(event.runId) ?? activityAgentId;
          activityParentRunId = childParents.get(event.runId) ?? run.id;
        }
        let activityEvent = event;
        if (
          event.type === "run.completed" &&
          event.citations &&
          this.options.knowledge
        ) {
          activityEvent = {
            ...event,
            citations: this.options.knowledge.sanitizeRuntimeCitations(
              event.citations,
              citationMode,
            ) as unknown as typeof event.citations,
          };
        }
        void this.options.knowledge?.recordActivity(activityEvent, {
          tenantId: run.tenant_id,
          conversationId: run.conversation_id,
          agentId: activityAgentId,
          ...(activitySessionId ? { sessionId: activitySessionId } : {}),
          ...(activityParentRunId ? { parentRunId: activityParentRunId } : {}),
          ...(claim ? { attempt: claim.attempt } : {}),
        });
        pendingEvents.push(this.projectRunStatus(runId, run.tenant_id, event, claim));
        if (event.type.startsWith("session.")) {
          this.options.logger?.info(
            {
              runId: run.id,
              conversationId: run.conversation_id,
              eventType: event.type,
              sessionId: "sessionId" in event ? event.sessionId : undefined,
            },
            "session.event",
          );
        }
        let publicEvent = toPublicRunEvent(event);
        if (
          publicEvent &&
          publicEvent.type === "run.completed" &&
          publicEvent.citations &&
          this.options.knowledge
        ) {
          publicEvent = {
            ...publicEvent,
            citations: this.options.knowledge.sanitizeRuntimeCitations(
              publicEvent.citations,
              citationMode,
            ) as unknown as typeof publicEvent.citations,
          };
        }
        if (publicEvent && publicEvent.type !== "text.delta") {
          pendingEvents.push(
            this.appendEvent(
              run,
              publicEvent.type,
              publicEvent as unknown as Record<string, unknown>,
              claim,
            ),
          );
        }
      };
      const sessionPort =
        executionAdapter && this.options.config.executionMode === "engine" && this.options.config.engine
          ? new EngineSessionPort(this.options.db, createEngineClient(this.options.config), {
              tenantId: run.tenant_id,
              conversationId: run.conversation_id,
              principalId: run.principal_id,
            })
          : createSessionPort({
              model,
              agents: targetDefinitions,
              store: sessionStore,
              tenantId: run.tenant_id,
              principalId: run.principal_id,
              grants,
              ...(version.config.sessionPolicy ? { policy: version.config.sessionPolicy } : {}),
              onEvent,
              ...(executionAdapter ? { executionAdapter } : {}),
              ...(mainKnowledge.port ? { knowledge: mainKnowledge.port } : {}),
            });

      const runPolicy = await resolveApprovalPolicy(db, run.tenant_id, {
        agentId: run.agent_id,
        ...(run.conversation_id ? { conversationId: run.conversation_id } : {}),
      });
      const agent = buildAgentDefinition(
        run.agent_id,
        withApprovalPolicy(version.config, runPolicy),
        tools,
        version.config.delegates ?? [],
        sessionPort,
        effectStore,
        {
          ...(mainKnowledge.port ? { knowledge: mainKnowledge.port } : {}),
          ...(mainKnowledge.retrieval ? { retrieval: mainKnowledge.retrieval } : {}),
          ...(mainKnowledge.citationMode ? { citationMode: mainKnowledge.citationMode } : {}),
          systemHealth,
        },
        loadedTools.catalog,
      );
      // Attach concrete target definitions so delegated sessions can start.
      for (const tool of agent.tools ?? []) {
        void tool;
      }

      const runtime = createAgentRuntime({
        model,
        executionAdapter: executionAdapter ?? createLocalExecutionAdapter(),
        approvalStore: new PgApprovalStore(db, run.tenant_id),
        approvalReviewer: createApprovalReviewer({
          ...(agent.approvalPolicy ? { policy: agent.approvalPolicy } : {}),
          ...(this.options.approvalClassifier
            ? { classifier: this.options.approvalClassifier }
            : {}),
        }),
        ...(this.options.runSource ? { source: this.options.runSource } : {}),
      });
      const sessionTurn = run.session_id
        ? await this.sessionInput(run, sessionStore)
        : undefined;
      const outcome = await runtime.run(
        agent,
        {
          ...(run.input as RunInput),
          ...(sessionTurn ? { messages: sessionTurn.messages } : {}),
          runId: run.id,
          threadId: run.conversation_id,
        },
        {
          identity: { tenantId: run.tenant_id, principalId: run.principal_id, grants },
          signal: controller.signal,
          onEvent,
          ...(mainKnowledge.port ? { knowledge: mainKnowledge.port } : {}),
        },
      );
      span?.setAttribute("run.status", outcome.status);
      if (
        outcome.status === "Failed" &&
        outcome.error &&
        /simulated worker crash/i.test(outcome.error.message)
      ) {
        throw new WorkerCrashError(outcome.error.message);
      }
      const sanitizedOutcome =
        outcome.status === "Completed" && outcome.citations && this.options.knowledge
          ? {
              ...outcome,
              citations: this.options.knowledge.sanitizeRuntimeCitations(
                outcome.citations,
                citationMode,
              ) as unknown as typeof outcome.citations,
            }
          : outcome;
      await this.commitOutcome(run, sanitizedOutcome, claim);
      if (run.session_id) {
        await this.commitSessionTurn(run, sessionStore, outcome);
      }
      this.options.logger?.info({ runId: run.id, status: outcome.status }, "run.finished");
    } catch (error) {
      if (isWorkerCrashError(error)) {
        this.options.logger?.info({ runId }, "run.worker_crash");
        throw error;
      }
      if (error instanceof RunClaimLostError || (claim && !(await this.claimValid(claim)))) {
        this.options.logger?.info({ runId, workerId: claim?.workerId }, "run.claim_lost");
        return;
      }
      if (controller.signal.aborted) {
        this.options.logger?.info({ runId }, "run.aborted");
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      const mcpAuth = error instanceof McpAuthRequired;
      span?.setAttribute("run.status", "failed");
      await db.query(
        `update runs set status = 'failed', error = $2::jsonb, updated_at = now() where id = $1`,
        [
          runId,
          JSON.stringify({
            code: mcpAuth ? "MCP_AUTH_REQUIRED" : "EXECUTION_FAILED",
            message,
            ...(mcpAuth && error.connectionId ? { connectionId: error.connectionId } : {}),
          }),
        ],
      );
      await this.appendEvent(run, "run.failed", { message }, claim);
    } finally {
      await Promise.allSettled(toolClosers.map((close) => close()));
      await Promise.allSettled(pendingEvents);
      options.signal?.removeEventListener("abort", onExternalAbort);
      span?.end();
      this.controllers.delete(runId);
    }
  }

  async resumeRun(
    runId: string,
    decision: ApprovalDecision | readonly ApprovalDecision[],
  ): Promise<void> {
    const { db } = this.options;
    const run = await db.one<RunRow>(`select * from runs where id = $1`, [runId]);
    if (!run?.state) throw new Error(`Run ${runId} has no resumable state`);
    const version = await db.one<{ config: AgentVersionConfig }>(
      `select config from agent_versions where id = $1`,
      [run.agent_version_id],
    );
    if (!version) throw new Error(`Unknown agent version ${run.agent_version_id}`);
    const runModel = typeof run.input?.model === "string" ? run.input.model.trim() : "";
    if (runModel) version.config.model = { ...version.config.model, model: runModel };
    const loadedTools = await loadTools(
      db,
      run.tenant_id,
      version.config,
      run.agent_version_id,
      this.options.mcp,
    );
    try {
      const model = await this.options.modelFactory(version.config, run.tenant_id);
      const resumeKnowledge = await this.knowledgeFor(
        run.tenant_id,
        run.agent_version_id,
        version.config,
      );
      const resumePolicy = await resolveApprovalPolicy(db, run.tenant_id, {
        agentId: run.agent_id,
        ...(run.conversation_id ? { conversationId: run.conversation_id } : {}),
      });
      const agent = buildAgentDefinition(
        run.agent_id,
        withApprovalPolicy(version.config, resumePolicy),
        loadedTools.always,
        [],
        undefined,
        new PgToolEffectStore(db, run.tenant_id, { owner: run.id }),
        {
          ...(resumeKnowledge.port ? { knowledge: resumeKnowledge.port } : {}),
          ...(resumeKnowledge.retrieval ? { retrieval: resumeKnowledge.retrieval } : {}),
          ...(resumeKnowledge.citationMode ? { citationMode: resumeKnowledge.citationMode } : {}),
        },
        loadedTools.catalog,
      );
      const runtime = createAgentRuntime({
        model,
        executionAdapter: createLocalExecutionAdapter(),
        approvalStore: new PgApprovalStore(db, run.tenant_id),
        approvalReviewer: createApprovalReviewer({
          ...(agent.approvalPolicy ? { policy: agent.approvalPolicy } : {}),
          ...(this.options.approvalClassifier
            ? { classifier: this.options.approvalClassifier }
            : {}),
        }),
        ...(this.options.runSource ? { source: this.options.runSource } : {}),
      });
      const resumeState = run.state as unknown as RunState;
      const outcome = await runtime.resume(
        agent,
        {
          ...resumeState,
          threadId: resumeState.threadId ?? run.conversation_id,
        },
        {
        identity: { tenantId: run.tenant_id, principalId: run.principal_id, grants: (await db.one<{ grants: string[] }>(`select grants from principals where id = $1`, [run.principal_id]))?.grants ?? [] },
        approvalDecision: decision,
        ...(resumeKnowledge.port ? { knowledge: resumeKnowledge.port } : {}),
        onEvent: (event) => {
          void this.appendEvent(run, event.type, event as unknown as Record<string, unknown>);
        },
      },
      );
      const sanitizedOutcome =
        outcome.status === "Completed" && outcome.citations && this.options.knowledge
          ? {
              ...outcome,
              citations: this.options.knowledge.sanitizeRuntimeCitations(
                outcome.citations,
                resumeKnowledge.citationMode ?? "document",
              ) as unknown as typeof outcome.citations,
            }
          : outcome;
      await this.commitOutcome(run, sanitizedOutcome);
    } finally {
      await loadedTools.close();
    }
  }

  async cancelRun(runId: string, reason: string): Promise<void> {
    this.controllers.get(runId)?.abort(reason);
  }

  private async claimValid(claim: RunClaim): Promise<boolean> {
    const row = await this.options.db.one(
      `select 1 as ok from outbox_jobs
       where id = $1 and status = 'running' and lease_owner = $2
         and attempts = $3 and lease_expires_at > now()`,
      [claim.jobId, claim.workerId, claim.attempt],
    );
    return Boolean(row);
  }

  private async projectRunStatus(
    runId: string,
    tenantId: string,
    event: RunEvent,
    claim?: RunClaim,
  ): Promise<void> {
    const status =
      event.type === "run.started" ? "running" :
      event.type === "run.waiting" ? "waiting" :
      event.type === "run.paused" ? "paused" :
      event.type === "run.cancelled" ? "cancelled" : undefined;
    // Terminal completed/failed/handoff statuses are written by commitOutcome
    // in the same transaction as output/error. Projecting them from the event
    // stream would expose a terminal status before its output exists.
    if (!status) return;
    try {
      await this.setRunStatus(runId, tenantId, status, claim);
    } catch (error) {
      if (!(error instanceof RunClaimLostError)) throw error;
    }
  }

  private async setRunStatus(
    runId: string,
    tenantId: string,
    status: string,
    claim?: RunClaim,
  ): Promise<void> {
    if (claim && !(await this.claimValid(claim))) throw new RunClaimLostError(runId);
    await this.options.db.query(
      `update runs set status = $3, updated_at = now()
       where id = $1 and tenant_id = $2
         and (status <> 'cancelled' or $3 = 'cancelled')
         and (
           status not in ('completed', 'failed', 'cancelled', 'handoff')
           or $3 in ('completed', 'failed', 'cancelled', 'handoff')
         )`,
      [runId, tenantId, status],
    );
  }

  private async appendEvent(
    run: RunRow,
    type: string,
    data: Record<string, unknown>,
    claim?: RunClaim,
  ): Promise<void> {
    const safe = JSON.parse(redactSecrets(JSON.stringify(data))) as Record<string, unknown>;
    if (claim && !(await this.claimValid(claim))) return;
    await this.options.db.query(
      `insert into run_events(tenant_id, run_id, conversation_id, type, data)
       values ($1, $2, $3, $4, $5::jsonb)`,
      [run.tenant_id, run.id, run.conversation_id, type, JSON.stringify(safe)],
    );
  }

  private async sessionInput(
    run: RunRow,
    store: PgAgentSessionStore,
  ): Promise<{ messages: Array<{ id: string; role: "user" | "assistant"; content: string }> } | undefined> {
    if (!run.session_id) return undefined;
    const descriptor = await store.get(run.session_id);
    if (!descriptor) throw new Error(`Unknown session ${run.session_id}`);
    const history = await store.listMessages(run.session_id);
    const messages = history
      .filter((entry) => ["task", "message", "result"].includes(entry.type))
      .map((entry) => ({
        id: entry.id,
        role:
          entry.from.agentId === descriptor.agentId && entry.from.kind === "agent"
            ? ("assistant" as const)
            : ("user" as const),
        content: entry.content,
      }));
    if (messages.length === 0) return undefined;
    return { messages };
  }

  private async commitSessionTurn(
    run: RunRow,
    store: PgAgentSessionStore,
    outcome: RunOutcome,
  ): Promise<void> {
    if (!run.session_id) return;
    const descriptor = await store.get(run.session_id);
    if (!descriptor) return;
    if (outcome.status === "Completed") {
      const reply: AgentMessage = {
        id: `session:${run.session_id}:turn:${run.session_turn ?? 1}:assistant`,
        sessionId: run.session_id,
        from: {
          sessionId: run.session_id,
          agentId: descriptor.agentId,
          kind: "agent",
        },
        to: { sessionId: run.session_id, agentId: "parent", kind: "agent" },
        type: "result",
        content: outcome.output,
        createdAtMs: Date.now(),
      };
      await store.appendMessage(run.session_id, reply);
      descriptor.status = "idle";
      descriptor.metrics = {
        inputTokens: outcome.counters.inputTokens,
        outputTokens: outcome.counters.outputTokens,
        totalTokens: outcome.counters.totalTokens,
        costUsd: outcome.counters.costUsd,
        durationMs: Date.now() - descriptor.createdAtMs,
        messages: (await store.listMessages(run.session_id)).length,
      };
    } else if (outcome.status === "Failed") {
      descriptor.status = "failed";
    } else if (outcome.status === "Waiting") {
      descriptor.status = "waiting";
    } else if (outcome.status === "Paused") {
      descriptor.status = "paused";
    } else if (outcome.status === "Cancelled") {
      descriptor.status = "cancelled";
    }
    descriptor.updatedAtMs = Date.now();
    await store.update(descriptor);
  }

  private async commitOutcome(
    run: RunRow,
    outcome: RunOutcome,
    claim?: RunClaim,
  ): Promise<void> {
    const { db } = this.options;
    const status = outcome.status.toLowerCase();
    const error = outcome.status === "Failed" ? outcome.error : null;
    const state = JSON.stringify(outcome.state);
    const pendingApprovals =
      outcome.status === "Waiting" ? (outcome.pendingApprovals ?? []) : [];
    const pending = JSON.stringify(pendingApprovals);
    const { state: _internalState, ...publicOutcome } = outcome as unknown as Record<string, unknown>;
    const committed = await db.tx(async (client) => {
      if (claim) {
        const held = await client.query(
          `select 1 as ok from outbox_jobs
           where id = $1 and status = 'running' and lease_owner = $2
             and attempts = $3 and lease_expires_at > now()
           for update`,
          [claim.jobId, claim.workerId, claim.attempt],
        );
        if (held.rows.length === 0) throw new RunClaimLostError(run.id);
      }
      const updated = await client.query(
        `update runs set status = $2, output = $3::jsonb, error = $4::jsonb, state = $5::jsonb,
         pending_approvals = $6::jsonb, updated_at = now()
         where id = $1 and status <> 'cancelled'
         returning id`,
        [
          run.id,
          status,
          JSON.stringify(publicOutcome),
          error ? JSON.stringify(error) : null,
          state,
          pending,
        ],
      );
      if (updated.rows.length === 0) return false;
      if (outcome.status === "Completed") {
        await client.query(
          `insert into messages(id, conversation_id, role, content, metadata)
           values ($1, $2, 'assistant', $3, $4::jsonb)
           on conflict (id) do nothing`,
          [
            `message:${run.id}:assistant`,
            run.conversation_id,
            outcome.output,
            JSON.stringify({
              runId: run.id,
              counters: outcome.counters,
              ...(outcome.status === "Completed"
                ? { finishReason: outcome.finishReason }
                : {}),
              ...(outcome.status === "Completed" && outcome.state.wrapUpReason
                ? { wrapUpReason: outcome.state.wrapUpReason }
                : {}),
            }),
          ],
        );
      } else if (outcome.status === "Waiting" && pendingApprovals.length > 0) {
        const pendingCount = await client.query<{ count: string }>(
          `select count(*)::text as count from approval_requests
           where tenant_id = $1 and status = 'pending'`,
          [run.tenant_id],
        );
        const cap = this.options.config.maxPendingApprovalsPerTenant ?? 100;
        if (Number(pendingCount.rows[0]?.count ?? 0) + pendingApprovals.length > cap) {
          await client.query(
            `update runs
             set status = 'failed',
                 error = jsonb_build_object(
                   'code', 'APPROVAL_RATE_LIMITED',
                   'message', 'Too many pending approvals for this tenant'
                 ),
                 pending_approvals = '[]'::jsonb,
                 updated_at = now()
             where id = $1`,
            [run.id],
          );
          await client.query(
            `insert into run_events(tenant_id, run_id, conversation_id, type, data)
             values ($1, $2, $3, 'run.failed', $4::jsonb)`,
            [
              run.tenant_id,
              run.id,
              run.conversation_id,
              JSON.stringify({
                code: "APPROVAL_RATE_LIMITED",
                message: "Too many pending approvals for this tenant",
              }),
            ],
          );
          pendingApprovals.splice(0);
          return true;
        }
        for (const pending of pendingApprovals) {
          const requestId = pending.requestId ?? pending.opId;
          await client.query(
            `insert into approval_requests(
               id, tenant_id, run_id, request_id, call_id, tool_name, display_name,
               source, connection_id, target, risk, arguments, fingerprint, reason,
               matched_rule_id, policy_mode, scopes, status, expires_at,
               approvals_required, escalation_after_seconds, escalation_role,
               require_second_approver
             ) values (
               $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13, $14,
               $15, $16, $17::jsonb, 'pending', $18, $19, $20, $21, $22
             )
             on conflict (run_id, request_id) do update set
               status = 'pending',
               reason = excluded.reason,
               arguments = excluded.arguments,
               updated_at = now()`,
            [
              `approval:${run.id}:${requestId}`,
              run.tenant_id,
              run.id,
              requestId,
              pending.callId,
              pending.toolName,
              pending.displayName ?? null,
              pending.source ?? "custom",
              pending.connectionId ?? null,
              pending.target ?? null,
              pending.risk ?? "write",
              JSON.stringify(pending.arguments),
              pending.fingerprint ?? "",
              pending.reason ?? "Tool requires approval.",
              pending.matchedRuleId ?? null,
              pending.policyMode ?? "custom",
              JSON.stringify(pending.scopes ?? ["once"]),
              pending.expiresAtMs
                ? new Date(pending.expiresAtMs)
                : new Date(Date.now() + 24 * 60 * 60 * 1000),
              pending.approvalsRequired ?? 1,
              pending.escalation?.afterSeconds ?? null,
              pending.escalation?.role ?? null,
              pending.escalation?.requireSecondApprover ?? false,
            ],
          );
        }
      } else {
        await client.query(
          `update approval_requests
           set status = 'cancelled', updated_at = now()
           where run_id = $1 and status = 'pending'`,
          [run.id],
        );
      }
      return true;
    });
    if (committed && outcome.status === "Waiting") {
      for (const request of pendingApprovals) {
        void notifyApprovalRequested(this.options.config, {
          tenantId: run.tenant_id,
          runId: run.id,
          agentId: run.agent_id,
          conversationId: run.conversation_id,
          request,
        }).catch((error) => {
          this.options.logger?.info(
            { runId: run.id, error: error instanceof Error ? error.message : String(error) },
            "approval.notification_failed",
          );
        });
      }
    }
    if (committed && outcome.status === "Handoff") {
      const router = new SessionRouter({
        store: new PgSessionRouteStore(db, run.tenant_id, run.conversation_id),
      });
      await router.route(run.conversation_id, outcome);
    }
  }
}
