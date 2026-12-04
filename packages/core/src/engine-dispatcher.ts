import type { Database } from "../../db/src/db.js";
import { EngineApiError } from "./engine-client.js";

export interface EngineSubmitter {
  submit(executionId: string, runId: string): Promise<unknown>;
}

export interface EngineDispatcherOptions {
  maxAttempts?: number;
  leaseMs?: number;
}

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
    private readonly submitter: EngineSubmitter,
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
    }>(
      `with ready as (
         select id from outbox_jobs
         where status = 'pending' and available_at <= now()
         order by id asc
         for update skip locked
         limit 1
       )
       update outbox_jobs j
       set status = 'running', attempts = j.attempts + 1, updated_at = now(),
           lease_owner = $1, lease_expires_at = now() + ($2::text || ' milliseconds')::interval
       from ready
       where j.id = ready.id
       returning j.id, j.run_id, j.attempts`,
      [this.dispatcherId, this.leaseMs],
    );
    if (!job) return false;
    this.activeJobId = job.id;

    try {
      await this.submitter.submit(job.run_id, job.run_id);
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
           set status = 'failed', lease_owner = null, lease_expires_at = null,
               updated_at = now()
           where id = $1`,
          [job.id],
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

function isRetryable(error: unknown): boolean {
  if (error instanceof EngineApiError) {
    return error.status === 429 || error.status >= 500;
  }
  return true;
}
