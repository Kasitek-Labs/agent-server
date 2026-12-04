import { randomUUID } from "node:crypto";
import type {
  AgentMessage,
  AgentSessionDescriptor,
  AgentSessionHandle,
  AgentSessionPort,
  AgentSessionStatus,
  HandoffRequest,
  HandoffResult,
  RunOutcome,
  SpawnRequest,
  WaitOptions,
} from "kasitek-agent-runtime";
import type { Database } from "../../db/src/db.js";
import type { EngineHttpClient } from "./engine-client.js";
import type { JsonValue } from "./engine-client.js";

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
  created_at: Date;
  updated_at: Date;
}

/**
 * Engine-backed task sessions.
 *
 * Task delegation creates a real child run row and an engine child execution.
 * The parent worker waits on the child run; the engine worker pool must have at
 * least two concurrent workers (or a separate child worker) so the child can
 * make progress while the parent waits.
 */
export class EngineTaskSessionPort implements AgentSessionPort {
  constructor(
    private readonly db: Database,
    private readonly client: EngineHttpClient,
  ) {}

  async spawn(request: SpawnRequest): Promise<AgentSessionHandle> {
    if (request.mode !== "task") {
      throw new Error("engine-backed sessions currently support task mode only");
    }
    const parentId = request.parentSessionId;
    if (!parentId) throw new Error("engine task session requires a parent run");
    const parent = await this.db.one<RunProjection>(
      `select * from runs where id = $1`,
      [parentId],
    );
    if (!parent) throw new Error(`Unknown parent run ${parentId}`);

    const childId = request.requestId ?? `run:${randomUUID()}`;
    const existing = await this.db.one<RunProjection>(`select * from runs where id = $1`, [childId]);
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
        await tx.query(
          `insert into outbox_jobs(tenant_id, run_id) values ($1, $2)`,
          [parent.tenant_id, childId],
        );
      });
    }

    return new EngineTaskSessionHandle(this.db, this.client, childId);
  }

  async attach(sessionId: string): Promise<AgentSessionHandle> {
    const run = await this.db.one<RunProjection>(`select * from runs where id = $1`, [sessionId]);
    if (!run) throw new Error(`Unknown engine task session ${sessionId}`);
    return new EngineTaskSessionHandle(this.db, this.client, sessionId);
  }

  async list(filter?: {
    rootSessionId?: string;
    parentSessionId?: string;
    status?: AgentSessionStatus;
  }): Promise<readonly AgentSessionDescriptor[]> {
    const rows = await this.db.query<RunProjection>(
      `select * from runs
       where ($1::text is null or parent_run_id = $1)
         and ($2::text is null or root_run_id = $2)
       order by created_at asc`,
      [filter?.parentSessionId ?? null, filter?.rootSessionId ?? null],
    );
    return rows
      .map((row) => descriptorFromRun(row))
      .filter((descriptor) => !filter?.status || descriptor.status === filter.status);
  }

  async handoff(_request: HandoffRequest): Promise<HandoffResult> {
    throw new Error("engine-backed session handoff is not implemented yet");
  }

  async close(_sessionId: string): Promise<void> {
    // Closing a task session does not change a terminal run.
  }
}

class EngineTaskSessionHandle implements AgentSessionHandle {
  constructor(
    private readonly db: Database,
    private readonly client: EngineHttpClient,
    readonly sessionId: string,
  ) {}

  get descriptor(): AgentSessionDescriptor {
    // The descriptor is hydrated on demand by attach/list; the synchronous
    // property is a snapshot compatible with the runtime contract.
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
      if (run.status === "failed") {
        return failedOutcome(run);
      }
      if (run.status === "cancelled") {
        return {
          status: "Cancelled",
          runId: run.id,
          reason: String(run.error?.message ?? "cancelled"),
          counters: ZERO_COUNTERS,
          state: (run.state ?? {}) as never,
        };
      }
      if (run.status === "waiting" && run.output) return run.output;
      if (deadline && Date.now() >= deadline) {
        throw new Error(`Timed out waiting for engine task ${this.sessionId}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  async poll(): Promise<readonly AgentMessage[]> {
    return [];
  }

  async resume(_decision?: { approved: boolean; reason?: string }): Promise<void> {
    const run = await this.db.one<RunProjection>(`select * from runs where id = $1`, [
      this.sessionId,
    ]);
    const pending = run?.output as { pendingApproval?: { opId?: string } } | null;
    const opId = pending?.pendingApproval?.opId;
    if (!opId) throw new Error(`Run ${this.sessionId} has no pending approval`);
    const execution = await this.client.get(this.sessionId);
    await this.client.resolveWait(this.sessionId, execution.wait?.id ?? opId, {
      resolution: "approved",
      data: { approved: true },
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

function descriptorFromRun(run: RunProjection): AgentSessionDescriptor {
  return {
    sessionId: run.id,
    rootSessionId: run.root_run_id ?? run.id,
    ...(run.parent_run_id ? { parentSessionId: run.parent_run_id } : {}),
    agentId: run.agent_id,
    mode: "task",
    status: statusFromRun(run.status),
    depth: run.depth,
    runId: run.id,
    createdAtMs: run.created_at.getTime(),
    updatedAtMs: run.updated_at.getTime(),
  };
}

function statusFromRun(status: string): AgentSessionStatus {
  switch (status) {
    case "queued":
      return "created";
    case "running":
    case "retrying":
      return "running";
    case "waiting":
      return "waiting";
    case "paused":
      return "paused";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled";
    default:
      return "idle";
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
