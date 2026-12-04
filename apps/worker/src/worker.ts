import type { Database } from "../../../packages/db/src/db.js";
import type { LocalRunExecutor } from "../../../packages/core/src/executor.js";
import type { ServerTracer } from "../../../packages/core/src/telemetry.js";

export class LocalWorker {
  private stopping = false;
  private active: Promise<boolean> | undefined;
  private activeJobId: string | undefined;

  constructor(
    private readonly db: Database,
    private readonly executor: LocalRunExecutor,
    private readonly workerId: string,
    private readonly tracer?: ServerTracer,
  ) {}

  /**
   * Reclaim jobs whose worker died without releasing its claim.
   *
   * A killed process cannot run its shutdown path, so the durable lease is the
   * only recovery signal. Expired `running` jobs go back to `pending`, and the
   * public run state moves to `retrying` so callers can observe the retry.
   */
  async reclaimExpiredLeases(): Promise<number> {
    const rows = await this.db.query<{ run_id: string; attempts: number }>(
      `update outbox_jobs
       set status = 'pending', lease_owner = null, lease_expires_at = null,
           available_at = now(), updated_at = now()
       where status = 'running'
         and lease_expires_at is not null
         and lease_expires_at < now()
       returning run_id, attempts`,
    );
    for (const row of rows) {
      await this.db.query(
        `update runs set status = 'retrying', updated_at = now()
         where id = $1 and status = 'running'`,
        [row.run_id],
      );
      await this.db.query(
        `insert into run_events(tenant_id, run_id, conversation_id, type, data)
         select tenant_id, id, conversation_id, 'run.retrying',
                jsonb_build_object('attempt', $2::int, 'reason', 'expired_worker_lease')
         from runs where id = $1`,
        [row.run_id, row.attempts],
      );
    }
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
    const job = await this.db.one<{ id: string; run_id: string; attempts: number }>(
      `with ready as (
         select id from outbox_jobs
         where status = 'pending' and available_at <= now()
         order by id asc
         for update skip locked
         limit 1
       )
       update outbox_jobs j
       set status = 'running', attempts = j.attempts + 1, updated_at = now(),
           lease_owner = $1, lease_expires_at = now() + interval '30 seconds'
       from ready
       where j.id = ready.id
       returning j.id, j.run_id, j.attempts`,
      [this.workerId],
    );
    if (!job) return false;
    this.activeJobId = job.id;
    const span = this.tracer?.startSpan("worker.job", {
      workerId: this.workerId,
      runId: job.run_id,
      attempt: job.attempts,
    });
    const heartbeat = setInterval(() => {
      void this.db.query(
        `update outbox_jobs set lease_expires_at = now() + interval '30 seconds', updated_at = now()
         where id = $1 and status = 'running' and lease_owner = $2`,
        [job.id, this.workerId],
      ).catch(() => undefined);
    }, 10_000);
    (heartbeat as unknown as { unref?: () => void }).unref?.();
    try {
      await this.executor.executeRun(job.run_id);
      const run = await this.db.one<{ status: string }>(`select status from runs where id = $1`, [job.run_id]);
      if (run?.status === "failed" && job.attempts < 3) {
        await this.db.query(
          `update runs set status = 'retrying', error = null, updated_at = now() where id = $1`,
          [job.run_id],
        );
        await this.db.query(
          `insert into run_events(tenant_id, run_id, conversation_id, type, data)
           select tenant_id, id, conversation_id, 'run.retrying',
                  jsonb_build_object('attempt', $2::int, 'reason', 'run_failed')
           from runs where id = $1`,
          [job.run_id, job.attempts],
        );
        await this.db.query(
          `update outbox_jobs
           set status = 'pending', lease_owner = null, lease_expires_at = null,
             available_at = now() + ($2 || ' seconds')::interval, updated_at = now()
           where id = $1`,
          [job.id, job.attempts],
        );
      } else {
        await this.db.query(
          `update outbox_jobs set status = 'done', lease_owner = null, lease_expires_at = null, updated_at = now() where id = $1`,
          [job.id],
        );
      }
    } catch (error) {
      await this.db.query(
        `update outbox_jobs set status = 'failed', lease_owner = null, lease_expires_at = null, updated_at = now() where id = $1`,
        [job.id],
      );
      throw error;
    } finally {
      clearInterval(heartbeat);
      span?.end();
    }
    return true;
  }

  /**
   * Stop claiming new jobs and wait for the active job to finish. If the
   * process cannot drain within the timeout, release the claim so another
   * worker can reclaim it immediately rather than waiting for lease expiry.
   */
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
        [this.activeJobId, this.workerId],
      );
    }
  }

  async start(signal: AbortSignal, intervalMs = 250): Promise<void> {
    while (!signal.aborted && !this.stopping) {
      const worked = await this.runOnce().catch(() => false);
      if (!worked) await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }
}
