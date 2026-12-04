import { ApprovalSuspensionSignal, type ApprovalDecision, type ApprovalRequest, type ExecutionAdapter, type ExecutionStepContext } from "kasitek-agent-runtime";
import type { ServerConfig } from "./config.js";
import type { Database } from "../../db/src/db.js";
import type { LocalRunExecutor } from "./executor.js";
import type { RunExecutor } from "./run-executor.js";
import { EngineHttpClient, type EngineLease, type JsonValue } from "./engine-client.js";
import { EngineRunSession } from "./engine-run-session.js";

export function createEngineClient(config: ServerConfig): EngineHttpClient {
  if (!config.engine) throw new Error("ENGINE_URL is required for engine execution mode");
  return new EngineHttpClient({
    baseUrl: config.engine.baseUrl,
    token: config.engine.token,
    ...(config.engine.tenantId ? { tenantId: config.engine.tenantId } : {}),
    ...(config.engine.workerSecret ? { workerSecret: config.engine.workerSecret } : {}),
  });
}

export class EngineRunExecutor implements RunExecutor {
  constructor(private readonly client: EngineHttpClient) {}

  async executeRun(runId: string): Promise<void> {
    await this.client.submit(runId, runId);
  }

  async resumeRun(): Promise<void> {
    throw new Error("Engine approvals are resumed with resolveEngineApproval");
  }

  cancelRun(runId: string, reason: string): void {
    void this.client.cancel(runId, reason).catch(() => undefined);
  }
}

export async function submitEngineRun(config: ServerConfig, runId: string): Promise<void> {
  await new EngineRunExecutor(createEngineClient(config)).executeRun(runId);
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
    if (existing) return existing.output as unknown as ApprovalDecision;
    await this.session.suspend(context.opId, {
      kind: "approval",
      request: request as unknown as JsonValue,
    });
    throw new ApprovalSuspensionSignal(context.opId);
  }
}

export class EngineWorker {
  constructor(
    private readonly client: EngineHttpClient,
    private readonly db: Database,
    private readonly executor: LocalRunExecutor,
    private readonly workerId: string,
  ) {}

  async runOnce(): Promise<boolean> {
    const lease = await this.client.lease(this.workerId, 30_000);
    if (!lease) return false;
    const execution = await this.client.get(lease.execution_id);
    const input = execution.input as { runId?: string } | null;
    const runId = input?.runId ?? lease.execution_id;
    const session = new EngineRunSession(this.client, lease);
    const adapter = new EngineExecutionAdapter(session);
    session.startHeartbeat();
    try {
      await this.executor.executeRun(runId, adapter);
      const run = await this.db.one<{ status: string }>(`select status from runs where id = $1`, [runId]);
      if (run?.status === "waiting" || run?.status === "paused") return true;
      if (run?.status === "failed") {
        await session.fail({ code: "SERVER_RUN_FAILED", message: "Server run failed", retryable: false });
      } else {
        await session.complete({ status: run?.status ?? "completed" });
      }
      return true;
    } finally {
      session.stopHeartbeat();
    }
  }

  async start(signal: AbortSignal, intervalMs = 500): Promise<void> {
    while (!signal.aborted) {
      const worked = await this.runOnce().catch(() => false);
      if (!worked) await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }
}

export async function resolveEngineApproval(
  config: ServerConfig,
  runId: string,
  opId: string,
  approved: boolean,
  reason?: string,
): Promise<void> {
  await createEngineClient(config).resolveWait(
    runId,
    opId,
    approved
      ? { resolution: "approved", data: { approved: true, ...(reason ? { reason } : {}) } }
      : { resolution: "denied", reason: reason ?? "Denied" },
  );
}
