import {
  createAgentRuntime,
  createLocalExecutionAdapter,
  createMcpToolAdapter,
  toPublicRunEvent,
  type AgentDefinition,
  type AgentMessage,
  type ApprovalDecision,
  type ExecutionAdapter,
  type RunEvent,
  type RunInput,
  type RunOutcome,
  type RunSource,
  type RunState,
} from "kasitek-agent-runtime";
import type { Database } from "../../db/src/db.js";
import type { ServerConfig } from "./config.js";
import { PgAgentSessionStore, PgConversationStore } from "./session-store.js";
import {
  buildAgentDefinition,
  createSessionPort,
  type ModelFactory,
} from "./runtime.js";
import { createEngineClient } from "./engine-executor.js";
import { EngineSessionPort } from "./engine-session.js";
import type { AgentVersionConfig, RunRow, ToolConfig } from "../../contracts/src/types.js";
import { ConversationRouter } from "kasitek-agent-runtime";
import type { RunExecutor } from "./run-executor.js";
import type { ServerTracer } from "./telemetry.js";
import { redactSecrets } from "./security.js";
import { PgToolEffectStore } from "./tool-effects.js";

interface ExecutorOptions {
  db: Database;
  config: ServerConfig;
  modelFactory: ModelFactory;
  tracer?: ServerTracer;
  logger?: { info(obj: Record<string, unknown>, message?: string): void };
  runSource?: RunSource;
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

async function mcpTools(
  tool: ToolConfig,
  fallbackGrants?: readonly string[],
): Promise<ToolConfig[]> {
  if (tool.kind !== "mcp") return [tool];
  const mcp = tool.mcp as {
    serverUrl?: string;
    headers?: Record<string, string>;
    prefix?: string;
    includeTools?: string[];
    requiredGrants?: string[];
    requiresApproval?: boolean;
  } | undefined;
  if (!mcp?.serverUrl) return [];
  const adapter = createMcpToolAdapter({
    serverUrl: mcp.serverUrl,
    ...(mcp.headers ? { headers: mcp.headers } : {}),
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
            return (toolName: string, args: Record<string, unknown>, identity: import("kasitek-agent-runtime").RunIdentity) =>
              approval(args as never, identity);
          })(),
        }
      : {}),
  });
  const loaded = await adapter.loadTools();
  return loaded.map((definition) => ({
    name: definition.name,
    description: definition.description,
    inputSchema: definition.inputSchema,
    kind: "custom",
    mcp: { resolved: true },
    execute: definition.execute,
    ...(definition.requiredGrants ? { requiredGrants: definition.requiredGrants } : {}),
    ...(definition.requiresApproval !== undefined
      ? { requiresApproval: definition.requiresApproval }
      : {}),
  }));
}

async function resolveSecret(
  db: Database,
  tenantId: string,
  secretRef: string,
): Promise<string | undefined> {
  const ref = await db.one<{ provider: string; reference: string }>(
    `select provider, reference from secret_refs where id = $1 and tenant_id = $2`,
    [secretRef, tenantId],
  );
  if (!ref) throw new Error(`Unknown secret ref ${secretRef}`);
  if (ref.provider === "env") return process.env[ref.reference];
  throw new Error(`Unsupported secret provider ${ref.provider}`);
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
    mcp?: ToolConfig["mcp"];
  };
  const policy = (row.policy ?? {}) as { requiresApproval?: boolean; timeoutMs?: number };
  return {
    name: row.name,
    description: extra.description ?? row.name,
    inputSchema: row.schema,
    kind: row.kind,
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
    ...(row.kind === "mcp" ? { mcp: extra.mcp } : {}),
  };
}

async function loadTools(
  db: Database,
  tenantId: string,
  config: AgentVersionConfig,
  agentVersionId?: string,
): Promise<ToolConfig[]> {
  const inline: ToolConfig[] = [];
  for (const tool of config.tools ?? []) {
    inline.push(...(await mcpTools(tool)));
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
      inline.push(...(await mcpTools(tool)));
    }
    if (bound.length > 0) return inline;
  }
  if (!config.toolIds?.length) return inline;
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
    inline.push(...(await mcpTools(tool)));
  }
  return inline;
}

export class LocalRunExecutor implements RunExecutor {
  private readonly controllers = new Map<string, AbortController>();

  constructor(private readonly options: ExecutorOptions) {}

  async executeRun(runId: string, executionAdapter?: ExecutionAdapter): Promise<void> {
    const { db } = this.options;
    const run = await db.one<RunRow>(`select * from runs where id = $1`, [runId]);
    if (!run) throw new Error(`Unknown run ${runId}`);
    if (["completed", "failed", "cancelled", "handoff"].includes(run.status)) return;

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

    const principal = await db.one<{ grants: string[] }>(
      `select grants from principals where id = $1`,
      [run.principal_id],
    );
    const grants = principal?.grants ?? [];
    const span = this.options.tracer?.startSpan("agent.run", {
      runId: run.id,
      conversationId: run.conversation_id,
      agentId: run.agent_id,
      tenantId: run.tenant_id,
    });
    this.options.logger?.info(
      { runId: run.id, conversationId: run.conversation_id, agentId: run.agent_id },
      "run.started",
    );
    const controller = new AbortController();
    this.controllers.set(runId, controller);
    await this.setRunStatus(runId, run.tenant_id, "running");
    const pendingEvents: Promise<unknown>[] = [];

    try {
      const tools = await loadTools(db, run.tenant_id, version.config, run.agent_version_id);
      const effectStore = new PgToolEffectStore(db, run.tenant_id);
      const targetConfigs = new Map<string, LoadedAgent>();
      for (const delegate of version.config.delegates ?? []) {
        const target = await loadLatestAgent(db, run.tenant_id, delegate.agentId);
        if (target) targetConfigs.set(delegate.agentId, target);
      }

      const model = await this.options.modelFactory(version.config, run.tenant_id);
      const sessionStore = new PgAgentSessionStore(db, run.tenant_id, run.conversation_id);
      const targetDefinitions: Record<string, AgentDefinition> = {};
      for (const [agentId, target] of targetConfigs) {
        const targetTools = await loadTools(db, run.tenant_id, target.config, target.versionId);
        targetDefinitions[agentId] = buildAgentDefinition(
          agentId,
          target.config,
          targetTools,
          [],
          undefined,
          effectStore,
        );
      }

      const onEvent = (event: RunEvent) => {
        pendingEvents.push(this.projectRunStatus(runId, run.tenant_id, event));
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
        const publicEvent = toPublicRunEvent(event);
        if (publicEvent && publicEvent.type !== "text.delta") {
          pendingEvents.push(
            this.appendEvent(run, publicEvent.type, publicEvent as unknown as Record<string, unknown>),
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
            });

      const agent = buildAgentDefinition(
        run.agent_id,
        version.config,
        tools,
        version.config.delegates ?? [],
        sessionPort,
        effectStore,
      );
      // Attach concrete target definitions so delegated sessions can start.
      for (const tool of agent.tools ?? []) {
        void tool;
      }

      const runtime = createAgentRuntime({
        model,
        executionAdapter: executionAdapter ?? createLocalExecutionAdapter(),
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
        },
        {
          identity: { tenantId: run.tenant_id, principalId: run.principal_id, grants },
          signal: controller.signal,
          onEvent,
        },
      );
      span?.setAttribute("run.status", outcome.status);
      await this.commitOutcome(run, outcome);
      if (run.session_id) {
        await this.commitSessionTurn(run, sessionStore, outcome);
      }
      this.options.logger?.info({ runId: run.id, status: outcome.status }, "run.finished");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      span?.setAttribute("run.status", "failed");
      await db.query(
        `update runs set status = 'failed', error = $2::jsonb, updated_at = now() where id = $1`,
        [runId, JSON.stringify({ code: "EXECUTION_FAILED", message })],
      );
      await this.appendEvent(run, "run.failed", { message });
    } finally {
      await Promise.allSettled(pendingEvents);
      span?.end();
      this.controllers.delete(runId);
    }
  }

  async resumeRun(runId: string, decision: ApprovalDecision): Promise<void> {
    const { db } = this.options;
    const run = await db.one<RunRow>(`select * from runs where id = $1`, [runId]);
    if (!run?.state) throw new Error(`Run ${runId} has no resumable state`);
    const version = await db.one<{ config: AgentVersionConfig }>(
      `select config from agent_versions where id = $1`,
      [run.agent_version_id],
    );
    if (!version) throw new Error(`Unknown agent version ${run.agent_version_id}`);
    const tools = await loadTools(db, run.tenant_id, version.config, run.agent_version_id);
    const model = await this.options.modelFactory(version.config, run.tenant_id);
    const agent = buildAgentDefinition(
      run.agent_id,
      version.config,
      tools,
      [],
      undefined,
      new PgToolEffectStore(db, run.tenant_id),
    );
    const runtime = createAgentRuntime({
      model,
      executionAdapter: createLocalExecutionAdapter(),
      ...(this.options.runSource ? { source: this.options.runSource } : {}),
    });
    const outcome = await runtime.resume(agent, run.state as unknown as RunState, {
      identity: { tenantId: run.tenant_id, principalId: run.principal_id, grants: (await db.one<{ grants: string[] }>(`select grants from principals where id = $1`, [run.principal_id]))?.grants ?? [] },
      approvalDecision: decision,
      onEvent: (event) => {
        void this.appendEvent(run, event.type, event as unknown as Record<string, unknown>);
      },
    });
    await this.commitOutcome(run, outcome);
  }

  async cancelRun(runId: string, reason: string): Promise<void> {
    this.controllers.get(runId)?.abort(reason);
  }

  private async projectRunStatus(runId: string, tenantId: string, event: RunEvent): Promise<void> {
    const status =
      event.type === "run.started" ? "running" :
      event.type === "run.waiting" ? "waiting" :
      event.type === "run.paused" ? "paused" :
      event.type === "run.completed" ? "completed" :
      event.type === "run.failed" ? "failed" :
      event.type === "run.cancelled" ? "cancelled" :
      event.type === "run.handoff" ? "handoff" : undefined;
    if (status) await this.setRunStatus(runId, tenantId, status);
  }

  private async setRunStatus(runId: string, tenantId: string, status: string): Promise<void> {
    await this.options.db.query(
      `update runs set status = $3, updated_at = now()
       where id = $1 and tenant_id = $2
         and (status <> 'cancelled' or $3 = 'cancelled')`,
      [runId, tenantId, status],
    );
  }

  private async appendEvent(run: RunRow, type: string, data: Record<string, unknown>): Promise<void> {
    const safe = JSON.parse(redactSecrets(JSON.stringify(data))) as Record<string, unknown>;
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

  private async commitOutcome(run: RunRow, outcome: RunOutcome): Promise<void> {
    const { db } = this.options;
    const status = outcome.status.toLowerCase();
    const error = outcome.status === "Failed" ? outcome.error : null;
    const state = JSON.stringify(outcome.state);
    const pending = outcome.status === "Waiting" ? JSON.stringify(outcome.pendingApproval) : null;
    const committed = await db.tx(async (client) => {
      const updated = await client.query(
        `update runs set status = $2, output = $3::jsonb, error = $4::jsonb, state = $5::jsonb,
         pending_approval = $6::jsonb, updated_at = now()
         where id = $1 and status <> 'cancelled'
         returning id`,
        [
          run.id,
          status,
          JSON.stringify(outcome),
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
            JSON.stringify({ runId: run.id, counters: outcome.counters }),
          ],
        );
      } else if (outcome.status === "Waiting") {
        await client.query(
          `insert into run_approvals(id, tenant_id, run_id, status, request)
           values ($1, $2, $3, 'pending', $4::jsonb)
           on conflict (id) do nothing`,
          [
            `approval:${run.id}:${outcome.pendingApproval?.opId ?? "pending"}`,
            run.tenant_id,
            run.id,
            JSON.stringify(outcome.pendingApproval),
          ],
        );
      }
      return true;
    });
    if (committed && outcome.status === "Handoff") {
      const router = new ConversationRouter({
        store: new PgConversationStore(db, run.tenant_id, run.conversation_id),
      });
      await router.route(run.conversation_id, outcome);
    }
  }
}
