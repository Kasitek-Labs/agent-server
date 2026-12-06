import { randomUUID } from "node:crypto";
import type {
  AgentMessage,
  AgentSessionDescriptor,
  AgentSessionHandle,
  AgentSessionPort,
  AgentSessionStatus,
  ApprovalDecision,
  HandoffRequest,
  HandoffResult,
  RunOutcome,
  SpawnRequest,
  WaitOptions,
} from "kasitek-agent-runtime";
import type { Database } from "../../db/src/db.js";
import type { EngineHttpClient } from "./engine-client.js";
import type { JsonValue } from "./engine-client.js";
import { PgAgentSessionStore } from "./session-store.js";

const ZERO_COUNTERS = {
  turns: 0,
  toolCalls: 0,
  inputTokens: 0,
  outputTokens: 0,
  totalTokens: 0,
  cachedInputTokens: 0,
  costUsd: 0,
};

interface RunProjection {
  id: string;
  tenant_id: string;
  conversation_id: string;
  principal_id: string;
  agent_id: string;
  status: string;
  output: RunOutcome | null;
  error: { code?: string; message?: string; retryable?: boolean } | null;
  state: Record<string, unknown> | null;
  parent_run_id: string | null;
  root_run_id: string | null;
  depth: number;
  session_id?: string | null;
  session_turn?: number | null;
  created_at: Date;
  updated_at: Date;
}

interface EngineSessionPortOptions {
  tenantId: string;
  conversationId?: string;
  principalId?: string;
}

const ACTIVE_RUN_STATUSES = new Set(["accepted", "queued", "running", "retrying", "waiting", "paused"]);

/**
 * Engine-backed agent sessions.
 *
 * Task delegation creates a linked engine child execution. Interactive
 * sessions stay durable in the server session store, and every turn is an
 * engine execution whose lifecycle the worker drives. The first session turn
 * is submitted as a linked child while its parent run is active; later turns
 * keep server-side lineage but submit standalone once the parent is terminal.
 */
export class EngineSessionPort implements AgentSessionPort {
  private readonly store: PgAgentSessionStore;

  constructor(
    private readonly db: Database,
    private readonly client: EngineHttpClient,
    private readonly options: EngineSessionPortOptions,
  ) {
    this.store = new PgAgentSessionStore(db, options.tenantId, options.conversationId);
  }

  async spawn(request: SpawnRequest): Promise<AgentSessionHandle> {
    if (request.mode === "task") {
      return this.spawnTask(request);
    }
    return this.spawnSession(request);
  }

  private async spawnTask(request: SpawnRequest): Promise<AgentSessionHandle> {
    const parentId = request.parentSessionId;
    if (!parentId) throw new Error("engine task session requires a parent run");
    const parent = await this.db.one<RunProjection>(`select * from runs where id = $1`, [
      parentId,
    ]);
    if (!parent) throw new Error(`Unknown parent run ${parentId}`);

    const childId = request.requestId ?? `run:${randomUUID()}`;
    const existing = await this.db.one<RunProjection>(`select * from runs where id = $1`, [
      childId,
    ]);
    if (!existing) {
      const agent = await this.db.one<{ version_id: string }>(
        `select av.id as version_id
         from agent_versions av
         join agents a on a.id = av.agent_id
         where a.tenant_id = $1 and a.id = $2 and av.published = true
         order by av.version desc
         limit 1`,
        [parent.tenant_id, request.agentId],
      );
      if (!agent) {
        throw new Error(`No published version for agent ${request.agentId}`);
      }
      const rootId = parent.root_run_id ?? parent.id;
      const depth = (parent.depth ?? 0) + 1;
      const input = {
        prompt: request.task.content,
        parentRunId: parent.id,
        ...(request.task.correlationId ? { correlationId: request.task.correlationId } : {}),
      };
      await this.db.tx(async (tx) => {
        await tx.query(
          `insert into runs(
             id, tenant_id, principal_id, conversation_id, agent_id, agent_version_id,
             status, input, parent_run_id, root_run_id, depth
           ) values ($1, $2, $3, $4, $5, $6, 'queued', $7::jsonb, $8, $9, $10)`,
          [
            childId,
            parent.tenant_id,
            parent.principal_id,
            parent.conversation_id,
            request.agentId,
            agent.version_id,
            JSON.stringify(input),
            parent.id,
            rootId,
            depth,
          ],
        );
        await tx.query(`insert into outbox_jobs(tenant_id, run_id) values ($1, $2)`, [
          parent.tenant_id,
          childId,
        ]);
      });
    }

    return new EngineTaskSessionHandle(this.db, this.client, childId);
  }

  private async spawnSession(request: SpawnRequest): Promise<AgentSessionHandle> {
    const parentRun = request.parentSessionId
      ? await this.db.one<RunProjection>(`select * from runs where id = $1`, [
          request.parentSessionId,
        ])
      : undefined;
    const agent = parentRun
      ? await this.db.one<{ version_id: string; version: number }>(
          `select av.id as version_id, av.version
           from agent_versions av
           join agents a on a.id = av.agent_id
           where a.tenant_id = $1 and a.id = $2 and av.published = true
           order by av.version desc
           limit 1`,
          [parentRun.tenant_id, request.agentId],
        )
      : await this.db.one<{ version_id: string; version: number }>(
          `select av.id as version_id, av.version
           from agent_versions av
           join agents a on a.id = av.agent_id
           where a.tenant_id = $1 and a.id = $2 and av.published = true
           order by av.version desc
           limit 1`,
          [this.options.tenantId, request.agentId],
        );
    if (!agent) throw new Error(`No published version for agent ${request.agentId}`);

    const sessionId = request.requestId ?? randomUUID();
    const existing = await this.store.get(sessionId);
    if (existing) {
      return new EngineSessionHandle(
        this.db,
        this.client,
        sessionId,
        this.store,
        this.options,
      );
    }

    const parentRunId = parentRun?.id ?? request.parentSessionId;
    const rootSessionId =
      request.rootSessionId ??
      parentRun?.root_run_id ??
      parentRun?.id ??
      sessionId;
    const depth = request.depth ?? (parentRun ? (parentRun.depth ?? 0) + 1 : 0);
    const now = Date.now();
    const descriptor: AgentSessionDescriptor = {
      sessionId,
      rootSessionId,
      ...(request.parentSessionId !== undefined
        ? { parentSessionId: request.parentSessionId }
        : {}),
      agentId: request.agentId,
      agentVersion: String(agent.version),
      mode: "session",
      status: "created",
      depth,
      spawnOpId: `session:${sessionId}:spawn`,
      closeOpId: `session:${sessionId}:close`,
      createdAtMs: now,
      updatedAtMs: now,
      ...(parentRunId || request.metadata
        ? {
            labels: {
              ...(request.metadata ?? {}),
              ...(parentRunId ? { parentRunId } : {}),
            },
          }
        : {}),
    };
    await this.store.create(descriptor);
    const initial: AgentMessage = {
      ...request.task,
      sessionId,
      sequence: request.task.sequence ?? 1,
    };
    await this.store.appendMessage(sessionId, initial);
    return new EngineSessionHandle(
      this.db,
      this.client,
      sessionId,
      this.store,
      this.options,
    );
  }

  async attach(sessionId: string): Promise<AgentSessionHandle> {
    const descriptor = await this.store.get(sessionId);
    if (descriptor) {
      return new EngineSessionHandle(
        this.db,
        this.client,
        sessionId,
        this.store,
        this.options,
      );
    }
    const run = await this.db.one<RunProjection>(`select * from runs where id = $1`, [sessionId]);
    if (!run) throw new Error(`Unknown engine session ${sessionId}`);
    return new EngineTaskSessionHandle(this.db, this.client, sessionId);
  }

  async list(filter?: {
    rootSessionId?: string;
    parentSessionId?: string;
    status?: AgentSessionStatus;
  }): Promise<readonly AgentSessionDescriptor[]> {
    const sessions = await this.store.list({
      ...(filter?.rootSessionId ? { rootSessionId: filter.rootSessionId } : {}),
      ...(filter?.parentSessionId ? { parentSessionId: filter.parentSessionId } : {}),
    });
    return sessions.filter((descriptor) => !filter?.status || descriptor.status === filter.status);
  }

  async handoff(request: HandoffRequest): Promise<HandoffResult> {
    const from = await this.store.get(request.fromSessionId);
    if (!from) throw new Error(`Unknown session "${request.fromSessionId}"`);
    return {
      handoffId: randomUUID(),
      from: { sessionId: from.sessionId, agentId: from.agentId, kind: "agent" },
      to: { sessionId: request.fromSessionId, agentId: request.toAgentId, kind: "agent" },
      context: request.context,
    };
  }

  async close(sessionId: string): Promise<void> {
    const descriptor = await this.store.get(sessionId);
    if (!descriptor) return;
    descriptor.status = "closed";
    descriptor.updatedAtMs = Date.now();
    await this.store.update(descriptor);
  }
}

class EngineSessionHandle implements AgentSessionHandle {
  private descriptorValue?: AgentSessionDescriptor;
  private pollIndex = 0;

  constructor(
    private readonly db: Database,
    private readonly client: EngineHttpClient,
    readonly sessionId: string,
    private readonly store: PgAgentSessionStore,
    private readonly options: EngineSessionPortOptions,
  ) {}

  get descriptor(): AgentSessionDescriptor {
    return (
      this.descriptorValue ?? {
        sessionId: this.sessionId,
        rootSessionId: this.sessionId,
        agentId: "",
        mode: "session",
        status: "created",
        depth: 0,
        createdAtMs: Date.now(),
        updatedAtMs: Date.now(),
      }
    );
  }

  private async load(): Promise<AgentSessionDescriptor> {
    const descriptor = await this.store.get(this.sessionId);
    if (!descriptor) throw new Error(`Unknown session ${this.sessionId}`);
    this.descriptorValue = descriptor;
    return descriptor;
  }

  private async update(descriptor: AgentSessionDescriptor): Promise<void> {
    this.descriptorValue = descriptor;
    await this.store.update(descriptor);
  }

  private async currentRun(): Promise<RunProjection | undefined> {
    const descriptor = await this.load();
    if (!descriptor.runId) return undefined;
    return this.db.one<RunProjection>(`select * from runs where id = $1`, [descriptor.runId]);
  }

  async send(message: AgentMessage): Promise<void> {
    const descriptor = await this.load();
    if (descriptor.status === "closed") {
      throw new Error(`Session "${this.sessionId}" is closed`);
    }
    const existing = await this.store.listMessages(this.sessionId);
    const opId = message.opId ?? `session:${this.sessionId}:send:${existing.length + 1}`;
    if (existing.some((stored) => stored.opId === opId)) return;
    const entry: AgentMessage = {
      ...message,
      sessionId: this.sessionId,
      opId,
      sequence:
        message.sequence ??
        existing.reduce((max, item) => Math.max(max, item.sequence ?? 0), 0) + 1,
    };
    await this.store.appendMessage(this.sessionId, entry);
    const active = descriptor.runId
      ? await this.db.one<RunProjection>(`select * from runs where id = $1`, [descriptor.runId])
      : undefined;
    if (active && ACTIVE_RUN_STATUSES.has(active.status)) {
      // The message is durable; the current turn finishes before the next one
      // consumes it. Steering a running engine execution is not supported yet.
      return;
    }
    await this.startTurn(descriptor);
  }

  private async startTurn(descriptor: AgentSessionDescriptor): Promise<string> {
    const row = await this.db.one<{ turn: number | null }>(
      `select max(session_turn) as turn from runs where session_id = $1`,
      [this.sessionId],
    );
    const turn = (row?.turn ?? 0) + 1;
    const runId = `session:${this.sessionId}:turn:${turn}`;
    const parentRunId = descriptor.labels?.parentRunId;
    const parent =
      typeof parentRunId === "string"
        ? await this.db.one<RunProjection>(`select * from runs where id = $1`, [parentRunId])
        : undefined;
    const linkParent = parent && !["completed", "failed", "cancelled"].includes(parent.status);
    const parentAgent = await this.db.one<{ version_id: string }>(
      `select av.id as version_id from agent_versions av
       join agents a on a.id = av.agent_id
       where a.tenant_id = $1 and a.id = $2 and av.published = true
       order by av.version desc limit 1`,
      [this.options.tenantId, descriptor.agentId],
    );
    if (!parentAgent) throw new Error(`No published version for agent ${descriptor.agentId}`);
    const principalId = parent?.principal_id ?? this.options.principalId ?? "";
    const conversationId = parent?.conversation_id ?? this.options.conversationId ?? "";
    const input = {
      sessionId: this.sessionId,
      sessionTurn: turn,
      ...(linkParent ? { parentRunId: parent!.id } : {}),
    };
    await this.db.tx(async (tx) => {
      await tx.query(
        `insert into runs(
           id, tenant_id, principal_id, conversation_id, agent_id, agent_version_id,
           status, input, parent_run_id, root_run_id, depth, session_id, session_turn
         ) values ($1, $2, $3, $4, $5, $6, 'queued', $7::jsonb, $8, $9, $10, $11, $12)
         on conflict (id) do nothing`,
        [
          runId,
          this.options.tenantId,
          principalId,
          conversationId,
          descriptor.agentId,
          parentAgent.version_id,
          JSON.stringify(input),
          linkParent ? parent!.id : null,
          linkParent ? (parent!.root_run_id ?? parent!.id) : runId,
          linkParent ? (parent!.depth ?? 0) + 1 : descriptor.depth,
          this.sessionId,
          turn,
        ],
      );
      await tx.query(
        `insert into outbox_jobs(tenant_id, run_id)
         select $1, $2 where not exists (
           select 1 from outbox_jobs where run_id = $2
         )`,
        [this.options.tenantId, runId],
      );
    });
    descriptor.status = "running";
    descriptor.runId = runId;
    descriptor.updatedAtMs = Date.now();
    await this.update(descriptor);
    return runId;
  }

  async steer(message: string): Promise<void> {
    await this.send({
      id: randomUUID(),
      sessionId: this.sessionId,
      from: { sessionId: this.sessionId, agentId: "parent", kind: "agent" },
      to: { sessionId: this.sessionId, agentId: this.descriptor.agentId, kind: "agent" },
      type: "message",
      content: message,
      createdAtMs: Date.now(),
    });
  }

  async ask(question: string, timeoutMs = 30_000): Promise<AgentMessage> {
    const baseline = (await this.store.listMessages(this.sessionId)).length;
    await this.steer(question);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const messages = await this.store.listMessages(this.sessionId);
      const reply = [...messages.slice(baseline)]
        .reverse()
        .find((entry) => entry.type === "message" || entry.type === "result");
      if (reply) return reply;
      if (Date.now() >= deadline) throw new Error("Session ask timed out");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  async answer(_questionId: string, _answer: string): Promise<void> {
    throw new Error("engine sessions do not expose pending questions");
  }

  async wait(options: WaitOptions = {}): Promise<AgentMessage | RunOutcome> {
    const timeoutMs = options.timeoutMs ?? 30_000;
    const deadline = Date.now() + timeoutMs;
    const baseline = (await this.store.listMessages(this.sessionId)).length;
    for (;;) {
      const run = await this.currentRun();
      if (!run) throw new Error(`Session ${this.sessionId} has no run`);
      if (run.status === "completed" && run.output) return run.output;
      if (run.status === "failed") return failedOutcome(run);
      if (run.status === "cancelled") {
        return {
          status: "Cancelled",
          runId: run.id,
          reason: String(run.error?.message ?? "cancelled"),
          counters: ZERO_COUNTERS,
          state: (run.state ?? {}) as never,
        };
      }
      if (options.for === "message") {
        const messages = await this.store.listMessages(this.sessionId);
        const reply = [...messages.slice(baseline)]
          .reverse()
          .find((entry) => entry.type === "message" || entry.type === "result");
        if (reply) return reply;
      }
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for session ${this.sessionId}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  async poll(): Promise<readonly AgentMessage[]> {
    const messages = await this.store.listMessages(this.sessionId);
    const next = messages.slice(this.pollIndex);
    this.pollIndex = messages.length;
    return next;
  }

  async resume(decision?: ApprovalDecision): Promise<void> {
    const run = await this.currentRun();
    if (!run) throw new Error(`Session ${this.sessionId} has no run`);
    const pending = run.output as { pendingApprovals?: Array<{ opId?: string }> } | null;
    const opId = pending?.pendingApprovals?.[0]?.opId;
    if (!opId) throw new Error(`Run ${run.id} has no pending approval`);
    const execution = await this.client.get(run.id);
    await this.client.resolveWait(run.id, execution.wait?.id ?? opId, {
      resolution: decision?.approved === false ? "rejected" : "approved",
      data: {
        approved: decision?.approved !== false,
        ...(decision?.reason ? { reason: decision.reason } : {}),
      },
    } as unknown as JsonValue);
  }

  async restart(): Promise<void> {
    throw new Error("engine sessions continue from durable state; restart is not supported");
  }

  async cancel(reason = "Session cancelled"): Promise<void> {
    const descriptor = await this.load();
    if (descriptor.runId) {
      await this.db.tx(async (tx) => {
        await tx.query(
          `update runs set status = 'cancelled', error = $2::jsonb, updated_at = now()
           where id = $1 and status not in ('completed', 'failed', 'cancelled')`,
          [descriptor.runId, JSON.stringify({ code: "SESSION_CANCELLED", message: reason })],
        );
        await tx.query(
          `update outbox_jobs set status = 'done', updated_at = now()
           where run_id = $1 and status in ('pending', 'running')`,
          [descriptor.runId],
        );
      });
      await this.client.cancel(descriptor.runId, reason).catch(() => undefined);
    }
    descriptor.status = "cancelled";
    descriptor.updatedAtMs = Date.now();
    await this.update(descriptor);
  }

  async close(): Promise<void> {
    const descriptor = await this.load();
    descriptor.status = "closed";
    descriptor.updatedAtMs = Date.now();
    await this.update(descriptor);
  }

  async handoff(request: HandoffRequest): Promise<HandoffResult> {
    const descriptor = await this.load();
    return {
      handoffId: randomUUID(),
      from: { sessionId: descriptor.sessionId, agentId: descriptor.agentId, kind: "agent" },
      to: { sessionId: request.fromSessionId, agentId: request.toAgentId, kind: "agent" },
      context: request.context,
    };
  }
}

/**
 * Task-mode handle over a linked run row. Kept for task delegation, which has
 * one engine execution and no further turns.
 */
class EngineTaskSessionHandle implements AgentSessionHandle {
  constructor(
    private readonly db: Database,
    private readonly client: EngineHttpClient,
    readonly sessionId: string,
  ) {}

  get descriptor(): AgentSessionDescriptor {
    return {
      sessionId: this.sessionId,
      rootSessionId: this.sessionId,
      agentId: "",
      mode: "task",
      status: "running",
      depth: 0,
      runId: this.sessionId,
      createdAtMs: Date.now(),
      updatedAtMs: Date.now(),
    };
  }

  async send(_message: AgentMessage): Promise<void> {
    throw new Error("engine task sessions do not accept additional messages");
  }

  async steer(_message: string): Promise<void> {
    throw new Error("engine task sessions do not support steering");
  }

  async ask(_question: string, _timeoutMs?: number): Promise<AgentMessage> {
    throw new Error("engine task sessions do not support ask");
  }

  async answer(_questionId: string, _answer: string): Promise<void> {
    throw new Error("engine task sessions do not support answer");
  }

  async wait(options: WaitOptions = {}): Promise<AgentMessage | RunOutcome> {
    const deadline = options.timeoutMs ? Date.now() + options.timeoutMs : undefined;
    for (;;) {
      const run = await this.db.one<RunProjection>(`select * from runs where id = $1`, [
        this.sessionId,
      ]);
      if (!run) throw new Error(`Unknown engine task session ${this.sessionId}`);
      if (run.status === "completed" && run.output) return run.output;
      if (run.status === "failed") return failedOutcome(run);
      if (run.status === "cancelled") {
        return {
          status: "Cancelled",
          runId: run.id,
          reason: String(run.error?.message ?? "cancelled"),
          counters: ZERO_COUNTERS,
          state: (run.state ?? {}) as never,
        };
      }
      if (deadline && Date.now() >= deadline) {
        throw new Error(`Timed out waiting for engine task ${this.sessionId}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  async poll(): Promise<readonly AgentMessage[]> {
    return [];
  }

  async resume(decision?: ApprovalDecision): Promise<void> {
    const run = await this.db.one<RunProjection>(`select * from runs where id = $1`, [
      this.sessionId,
    ]);
    const pending = run?.output as { pendingApprovals?: Array<{ opId?: string }> } | null;
    const opId = pending?.pendingApprovals?.[0]?.opId;
    if (!opId) throw new Error(`Run ${this.sessionId} has no pending approval`);
    const execution = await this.client.get(this.sessionId);
    await this.client.resolveWait(this.sessionId, execution.wait?.id ?? opId, {
      resolution: decision?.approved === false ? "rejected" : "approved",
      data: {
        approved: decision?.approved !== false,
        ...(decision?.reason ? { reason: decision.reason } : {}),
      },
    } as unknown as JsonValue);
  }

  async restart(): Promise<void> {
    throw new Error("engine task sessions are restarted by the engine");
  }

  async cancel(reason = "Session cancelled"): Promise<void> {
    await this.client.cancel(this.sessionId, reason);
  }

  async close(): Promise<void> {
    // No-op for terminal task runs.
  }

  async handoff(_request: HandoffRequest): Promise<HandoffResult> {
    throw new Error("engine task sessions do not support handoff");
  }
}

function failedOutcome(run: RunProjection): RunOutcome {
  return {
    status: "Failed",
    runId: run.id,
    error: {
      code: run.error?.code ?? "ENGINE_CHILD_FAILED",
      message: run.error?.message ?? "Child run failed",
      retryable: run.error?.retryable ?? false,
    },
    counters: ZERO_COUNTERS,
    state: (run.state ?? {}) as never,
  };
}
