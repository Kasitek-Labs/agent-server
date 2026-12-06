import { ApprovalSuspensionSignal, BudgetExceededError, type ApprovalDecision, type ApprovalRequest, type ExecutionAdapter, type ExecutionStepContext } from "kasitek-agent-runtime";
import { engineConnectionFor, type ServerConfig } from "./config.js";
import type { Database } from "../../db/src/db.js";
import type { LocalRunExecutor } from "./executor.js";
import type { RunExecutor } from "./run-executor.js";
import { EngineHttpClient, type JsonValue } from "./engine-client.js";
import { EngineRunSession } from "./engine-run-session.js";

export function createEngineClient(config: ServerConfig): EngineHttpClient {
  return createEngineClientForTenant(config, config.tenantId);
}

export function createEngineClientForTenant(
  config: ServerConfig,
  tenantId: string,
): EngineHttpClient {
  const engine = engineConnectionFor(config, tenantId);
  if (!engine) throw new Error("ENGINE_URL is required for engine execution mode");
  return new EngineHttpClient({
    baseUrl: engine.baseUrl,
    token: engine.token,
    tenantId: engine.tenantId ?? "default",
    ...(engine.workerSecret ? { workerSecret: engine.workerSecret } : {}),
  });
}

interface EngineRunExecutorClient {
  submit(executionId: string, runId: string): Promise<unknown>;
  get(id: string): Promise<{ wait?: { id: string } | null }>;
  cancel(id: string, reason: string): Promise<unknown>;
  resolveWait(id: string, waitId: string, resolution: JsonValue): Promise<unknown>;
}

interface ApprovalLookup {
  one<T extends object>(text: string, values?: unknown[]): Promise<T | undefined>;
}

export class EngineRunExecutor implements RunExecutor {
  constructor(
    private readonly client: EngineRunExecutorClient,
    private readonly db?: ApprovalLookup,
  ) {}

  async executeRun(runId: string): Promise<void> {
    await this.client.submit(runId, runId);
  }

  async resumeRun(
    runId: string,
    decisionOrDecisions: ApprovalDecision | readonly ApprovalDecision[],
  ): Promise<void> {
    if (!this.db) throw new Error("EngineRunExecutor resume requires a database");
    const decision = Array.isArray(decisionOrDecisions)
      ? decisionOrDecisions[0]
      : (decisionOrDecisions as ApprovalDecision);
    if (!decision) throw new Error(`Run ${runId} has no approval decision`);
    const run = await this.db.one<{ pending_approvals: Array<{ opId?: string }> }>(
      `select pending_approvals from runs where id = $1`,
      [runId],
    );
    const opId = run?.pending_approvals?.[0]?.opId;
    if (!opId) throw new Error(`Run ${runId} has no pending approval`);
    const execution = await this.client.get(runId);
    await this.client.resolveWait(
      runId,
      execution.wait?.id ?? opId,
      decision.approved
        ? { resolution: "approved", data: decision as unknown as JsonValue }
        : { resolution: "denied", reason: decision.reason ?? "Denied" },
    );
  }

  async cancelRun(runId: string, reason: string): Promise<void> {
    await this.client.cancel(runId, reason);
  }
}

export async function submitEngineRun(
  config: ServerConfig,
  runId: string,
  db?: Database,
): Promise<void> {
  await new EngineRunExecutor(createEngineClient(config), db).executeRun(runId);
}

export class EngineExecutionAdapter implements ExecutionAdapter {
  readonly id = "kasitek-engine";
  private committed = 0;
  constructor(
    private readonly session: EngineRunSession,
    private readonly options: { crashAfterSteps?: number; crashError?: () => Error } = {},
  ) {}

  async executeStep<T>(context: ExecutionStepContext, fn: () => Promise<T>): Promise<T> {
    const result = await this.session.step(
      context.opId,
      context.kind,
      { runId: context.runId, turn: context.turn },
      fn,
    );
    if (context.kind === "model") {
      const usage = extractUsage(result);
      if (usage) {
        const exceeded = await this.session.charge(usage.tokens, usage.costMicros);
        if (exceeded) {
          throw new BudgetExceededError("execution budget exceeded", {
            tokens: usage.tokens,
            costMicros: usage.costMicros,
          });
        }
      }
    }
    if (this.options.crashAfterSteps) {
      this.committed += 1;
      if (this.options.crashAfterSteps === this.committed) {
        throw this.options.crashError?.() ?? new Error("simulated worker crash");
      }
    }
    return result;
  }

  async awaitApproval(context: ExecutionStepContext, request: ApprovalRequest): Promise<ApprovalDecision> {
    const existing = await this.session.client.getStep(this.session.executionId, context.opId);
    if (existing) return toApprovalDecision(existing.output);
    await this.session.suspend(context.opId, {
      kind: "approval",
      request: request as unknown as JsonValue,
    });
    throw new ApprovalSuspensionSignal(context.opId);
  }
}

function extractUsage(value: unknown): { tokens: number; costMicros: number } | undefined {
  if (!value || typeof value !== "object" || !("usage" in value)) return undefined;
  const usage = (value as { usage?: unknown }).usage;
  if (!usage || typeof usage !== "object") return undefined;
  const record = usage as {
    totalTokens?: unknown;
    inputTokens?: unknown;
    outputTokens?: unknown;
    costUsd?: unknown;
  };
  const total =
    typeof record.totalTokens === "number"
      ? record.totalTokens
      : (typeof record.inputTokens === "number" ? record.inputTokens : 0) +
        (typeof record.outputTokens === "number" ? record.outputTokens : 0);
  const costUsd = typeof record.costUsd === "number" ? record.costUsd : 0;
  return {
    tokens: Math.max(0, Math.round(total)),
    costMicros: Math.max(0, Math.round(costUsd * 1_000_000)),
  };
}

function toApprovalDecision(output: unknown): ApprovalDecision {
  const value = output as { decision?: string; approved?: boolean; reason?: string };
  if (value.decision === "approved") return { approved: true, ...(value.reason ? { reason: value.reason } : {}) };
  if (value.decision === "denied") return { approved: false, ...(value.reason ? { reason: value.reason } : {}) };
  if (typeof value.approved === "boolean") return { approved: value.approved, ...(value.reason ? { reason: value.reason } : {}) };
  return { approved: false, reason: "unknown approval response" };
}

export class EngineWorker {
  constructor(
    private readonly client: EngineHttpClient,
    private readonly db: Database,
    private readonly executor: LocalRunExecutor,
    private readonly workerId: string,
    private readonly leaseWaitMs = 25_000,
    private readonly adapterOptions: { crashAfterSteps?: number; crashError?: () => Error } = {},
  ) {}

  async runOnce(): Promise<boolean> {
    const lease = await this.client.runSessionLease(this.workerId, 30_000, this.leaseWaitMs);
    if (!lease) return false;
    const execution = await this.client.get(lease.execution_id);
    const input = execution.input as { runId?: string } | null;
    const runId = input?.runId ?? lease.execution_id;
    const session = new EngineRunSession(this.client, lease);
    const adapter = new EngineExecutionAdapter(session, this.adapterOptions);
    session.startHeartbeat();
    try {
      await this.executor.executeRun(runId, adapter);
      const run = await this.db.one<{ status: string; output: unknown }>(
        `select status, output from runs where id = $1`,
        [runId],
      );
      if (run?.status === "waiting" || run?.status === "paused") return true;
      if (run?.status === "failed") {
        await session.fail({ code: "SERVER_RUN_FAILED", message: "Server run failed", retryable: false });
      } else {
        await session.complete((run?.output ?? { status: run?.status ?? "completed" }) as JsonValue);
      }
      return true;
    } catch (error) {
      if (this.adapterOptions.crashAfterSteps) {
        await session.fail({
          code: "WORKER_CRASH",
          message: error instanceof Error ? error.message : String(error),
          retryable: true,
        });
        return true;
      }
      throw error;
    } finally {
      session.stopHeartbeat();
    }
  }

  async start(signal: AbortSignal, intervalMs = 500): Promise<void> {
    await this.client.register(this.workerId).catch(() => undefined);
    while (!signal.aborted) {
      const worked = await this.runOnce().catch(() => false);
      if (!worked) await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }
}

export async function resolveEngineApproval(
  config: ServerConfig,
  tenantId: string,
  runId: string,
  opId: string,
  approved: boolean,
  reason?: string,
): Promise<void> {
  const client = createEngineClientForTenant(config, tenantId);
  const execution = await client.get(runId);
  await client.resolveWait(
    runId,
    execution.wait?.id ?? opId,
    approved
      ? { resolution: "approved", data: { approved: true, ...(reason ? { reason } : {}) } }
      : { resolution: "denied", reason: reason ?? "Denied" },
  );
}
