import type { Database } from "../../db/src/db.js";
import { EngineApiError, type EngineBudget, type EngineContract } from "./engine-client.js";

export interface EngineSubmitter {
  submit(
    executionId: string,
    runId: string,
    budget?: EngineBudget,
    workloadVersion?: string,
    traceparent?: string,
  ): Promise<unknown>;
  submitChild?(
    parentExecutionId: string,
    executionId: string,
    runId: string,
    budget?: EngineBudget,
    workloadVersion?: string,
    traceparent?: string,
  ): Promise<unknown>;
  submitChildReserved?(
    parentExecutionId: string,
    executionId: string,
    runId: string,
    budget: EngineBudget,
    workloadVersion?: string,
    traceparent?: string,
  ): Promise<unknown>;
  registerContract?(
    workload: string,
    version: string,
    contract: EngineContract,
  ): Promise<unknown>;
}

export interface EngineDispatcherOptions {
  maxAttempts?: number;
  leaseMs?: number;
}

export type EngineSubmitterFactory = (tenantId: string) => EngineSubmitter;

/**
 * Claims pending outbox rows and submits their runs to the execution engine.
 *
 * The outbox row is the durable handoff between the server transaction and the
 * engine. Submission is idempotent by run ID, so a dispatcher crash after the
 * engine accepts the run is safe: the retry returns the existing execution.
 */
export class EngineDispatcher {
  private stopping = false;
  private active: Promise<boolean> | undefined;
  private activeJobId: string | undefined;
  private readonly maxAttempts: number;
  private readonly leaseMs: number;

  constructor(
    private readonly db: Database,
    private readonly submitter: EngineSubmitter | EngineSubmitterFactory,
    private readonly dispatcherId: string,
    options: EngineDispatcherOptions = {},
  ) {
    this.maxAttempts = options.maxAttempts ?? 8;
    this.leaseMs = options.leaseMs ?? 30_000;
  }

  async reclaimExpiredLeases(): Promise<number> {
    const rows = await this.db.query<{ id: string }>(
      `update outbox_jobs
       set status = 'pending', lease_owner = null, lease_expires_at = null,
           available_at = now(), updated_at = now()
       where status = 'running'
         and lease_expires_at is not null
         and lease_expires_at < now()
       returning id`,
    );
    return rows.length;
  }

  async runOnce(): Promise<boolean> {
    if (this.stopping) return false;
    const active = this.doRunOnce();
    this.active = active;
    try {
      return await active;
    } finally {
      this.active = undefined;
      this.activeJobId = undefined;
    }
  }

  private async doRunOnce(): Promise<boolean> {
    await this.reclaimExpiredLeases();
    const job = await this.db.one<{
      id: string;
      run_id: string;
      attempts: number;
      parent_run_id: string | null;
      tenant_id: string;
    }>(
      `with ready as (
         select j.id from outbox_jobs j
         join runs r on r.id = j.run_id
         where j.status = 'pending' and j.available_at <= now()
           and (
             r.parent_run_id is not null
             or not exists (
               select 1 from runs earlier
               where earlier.session_id = r.session_id
                 and earlier.id <> r.id
                 and earlier.status not in ('completed', 'failed', 'cancelled', 'handoff')
                 and (earlier.created_at, earlier.id) < (r.created_at, r.id)
             )
           )
         order by j.id asc
         for update of j skip locked
         limit 1
       )
       update outbox_jobs j
       set status = 'running', attempts = j.attempts + 1, updated_at = now(),
           lease_owner = $1, lease_expires_at = now() + ($2::text || ' milliseconds')::interval
       from ready
       where j.id = ready.id
       returning j.id, j.run_id, j.attempts,
         (select parent_run_id from runs where id = j.run_id) as parent_run_id,
         (select tenant_id from runs where id = j.run_id) as tenant_id`,
      [this.dispatcherId, this.leaseMs],
    );
    if (!job) return false;
    this.activeJobId = job.id;

    try {
      const metadata = await this.loadRunMetadata(job.run_id);
      const submitter = this.submitterFor(job.tenant_id);
      if (submitter.registerContract) {
        await submitter.registerContract("agent-run", metadata.workloadVersion, {
          steps: [],
          dynamic_keys: true,
          allowed_kinds: [
            "model",
            "tool",
            "approval",
            "steer",
            "child-run",
            "retrieval",
            "compaction",
            "output",
          ],
        });
      }
      if (job.parent_run_id) {
        try {
          if (metadata.budget && submitter.submitChildReserved) {
            await submitter.submitChildReserved(
              job.parent_run_id,
              job.run_id,
              job.run_id,
              metadata.budget,
              metadata.workloadVersion,
            );
          } else {
            if (!submitter.submitChild) {
              throw new Error("engine submitter does not support child runs");
            }
            await submitter.submitChild(
              job.parent_run_id,
              job.run_id,
              job.run_id,
              metadata.budget,
              metadata.workloadVersion,
            );
          }
        } catch (error) {
          // Interactive session turns keep their server-side parent lineage
          // after the parent execution completes. Submit those turns
          // standalone instead of failing the outbox job.
          if (!isTerminalParentConflict(error)) throw error;
          await submitter.submit(
            job.run_id,
            job.run_id,
            metadata.budget,
            metadata.workloadVersion,
          );
        }
      } else {
        await submitter.submit(
          job.run_id,
          job.run_id,
          metadata.budget,
          metadata.workloadVersion,
          metadata.traceparent,
        );
      }
      await this.db.query(
        `update outbox_jobs
         set status = 'done', lease_owner = null, lease_expires_at = null, updated_at = now()
         where id = $1`,
        [job.id],
      );
      return true;
    } catch (error) {
      if (!isRetryable(error) || job.attempts >= this.maxAttempts) {
        await this.db.query(
          `update outbox_jobs
           set status = 'dead', lease_owner = null, lease_expires_at = null,
               last_error = $2, updated_at = now()
           where id = $1`,
          [job.id, error instanceof Error ? error.message : String(error)],
        );
        await this.db.query(
          `update runs
           set status = 'failed', error = $2::jsonb, updated_at = now()
           where id = $1 and status not in ('completed', 'failed', 'cancelled')`,
          [
            job.run_id,
            JSON.stringify({
              code: "ENGINE_SUBMIT_FAILED",
              message: error instanceof Error ? error.message : String(error),
            }),
          ],
        );
        return true;
      }

      await this.db.query(
        `update outbox_jobs
         set status = 'pending', lease_owner = null, lease_expires_at = null,
             available_at = now() + ($2::text || ' seconds')::interval, updated_at = now()
         where id = $1`,
        [job.id, Math.min(job.attempts, 30)],
      );
      return true;
    }
  }

  private submitterFor(tenantId: string): EngineSubmitter {
    return typeof this.submitter === "function"
      ? this.submitter(tenantId)
      : this.submitter;
  }

  private async loadRunMetadata(runId: string): Promise<{
    budget?: EngineBudget;
    workloadVersion: string;
    traceparent?: string;
  }> {
    const row = await this.db.one<{ config: unknown; version: number; traceparent: string | null }>(
      `select av.config, av.version, r.input->>'traceparent' as traceparent
       from runs r
       join agent_versions av on av.id = r.agent_version_id
       where r.id = $1`,
      [runId],
    );
    const limits = (row?.config as { limits?: Record<string, unknown> } | undefined)?.limits;
    const maxTokens =
      typeof limits?.maxTotalTokens === "number" ? limits.maxTotalTokens : undefined;
    const maxCostMicros =
      typeof limits?.maxCostUsd === "number"
        ? Math.max(0, Math.round(limits.maxCostUsd * 1_000_000))
        : undefined;
    const budget =
      maxTokens !== undefined || maxCostMicros !== undefined
        ? {
            ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
            ...(maxCostMicros !== undefined ? { max_cost_micros: maxCostMicros } : {}),
          }
        : undefined;
    return {
      ...(budget ? { budget } : {}),
      workloadVersion: String(row?.version ?? 1),
      ...(row?.traceparent ? { traceparent: row.traceparent } : {}),
    };
  }

  async start(signal: AbortSignal, intervalMs = 250): Promise<void> {
    while (!signal.aborted && !this.stopping) {
      const worked = await this.runOnce().catch(() => false);
      if (!worked) await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }

  async stop(timeoutMs = 30_000): Promise<void> {
    this.stopping = true;
    if (!this.active) return;
    const timedOut = await Promise.race([
      this.active.then(() => false).catch(() => false),
      new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(true), timeoutMs);
        (timer as unknown as { unref?: () => void }).unref?.();
      }),
    ]);
    if (timedOut && this.activeJobId) {
      await this.db.query(
        `update outbox_jobs
         set status = 'pending', lease_owner = null, lease_expires_at = null,
             available_at = now(), updated_at = now()
         where id = $1 and status = 'running' and lease_owner = $2`,
        [this.activeJobId, this.dispatcherId],
      );
    }
  }
}

function isTerminalParentConflict(error: unknown): boolean {
  return (
    error instanceof EngineApiError &&
    error.status === 409 &&
    error.body.includes("parent is terminal")
  );
}

function isRetryable(error: unknown): boolean {
  if (error instanceof EngineApiError) {
    return error.status === 429 || error.status >= 500;
  }
  return true;
}
