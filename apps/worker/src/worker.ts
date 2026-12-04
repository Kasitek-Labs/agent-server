import type { Database } from "../../../packages/db/src/db.js";
import type { LocalRunExecutor } from "../../../packages/core/src/executor.js";

export class LocalWorker {
  constructor(
    private readonly db: Database,
    private readonly executor: LocalRunExecutor,
    private readonly workerId: string,
  ) {}

  async runOnce(): Promise<boolean> {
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
          `update runs set status = 'accepted', error = null, updated_at = now() where id = $1`,
          [job.run_id],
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
    }
    return true;
  }

  async start(signal: AbortSignal, intervalMs = 250): Promise<void> {
    while (!signal.aborted) {
      const worked = await this.runOnce().catch(() => false);
      if (!worked) await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }
}
