import type { Database } from "./db.js";
import type { LocalRunExecutor } from "./executor.js";

export class LocalWorker {
  constructor(
    private readonly db: Database,
    private readonly executor: LocalRunExecutor,
    private readonly workerId: string,
  ) {}

  async runOnce(): Promise<boolean> {
    const job = await this.db.one<{ id: string; run_id: string }>(
      `with ready as (
         select id from outbox_jobs
         where status = 'pending' and available_at <= now()
         order by id asc
         for update skip locked
         limit 1
       )
       update outbox_jobs j
       set status = 'running', attempts = j.attempts + 1, updated_at = now()
       from ready
       where j.id = ready.id
       returning j.id, j.run_id`,
    );
    if (!job) return false;
    try {
      await this.executor.executeRun(job.run_id);
      await this.db.query(
        `update outbox_jobs set status = 'done', updated_at = now() where id = $1`,
        [job.id],
      );
    } catch (error) {
      await this.db.query(
        `update outbox_jobs set status = 'failed', updated_at = now() where id = $1`,
        [job.id],
      );
      throw error;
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
