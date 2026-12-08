import type { Database } from "../../../packages/db/src/db.js";
import type { LocalRunExecutor } from "../../../packages/core/src/executor.js";
import {
  createTraceparent,
  parseTraceparent,
  type ServerTracer,
} from "../../../packages/core/src/telemetry.js";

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
        `insert into run_events(tenant_id, run_id, session_id, type, data)
         select tenant_id, id, session_id, 'run.retrying',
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
           lease_owner = $1, lease_expires_at = now() + interval '30 seconds'
       from ready
       where j.id = ready.id
       returning j.id, j.run_id, j.attempts`,
      [this.workerId],
    );
    if (!job) return false;
    this.activeJobId = job.id;
    const trace = await this.db.one<{ traceparent: string | null }>(
      `select input->>'traceparent' as traceparent from runs where id = $1`,
      [job.run_id],
    );
    const span = this.tracer?.startSpan(
      "worker.job",
      { workerId: this.workerId, runId: job.run_id, attempt: job.attempts },
      parseTraceparent(trace?.traceparent ?? undefined),
    );
    const controller = new AbortController();
    const claim = { jobId: job.id, workerId: this.workerId, attempt: job.attempts };
    const heartbeat = setInterval(() => {
      void this.db.query(
        `update outbox_jobs set lease_expires_at = now() + interval '30 seconds', updated_at = now()
         where id = $1 and status = 'running' and lease_owner = $2 and attempts = $3`,
        [job.id, this.workerId, job.attempts],
      ).catch(() => undefined);
    }, 10_000);
    (heartbeat as unknown as { unref?: () => void }).unref?.();
    const monitor = setInterval(() => {
      void this.db
        .one<{ status: string; lease_owner: string | null; attempts: number }>(
          `select status, lease_owner, attempts from outbox_jobs where id = $1`,
          [job.id],
        )
        .then((row) => {
          if (
            !row ||
            row.status !== "running" ||
            row.lease_owner !== this.workerId ||
            row.attempts !== job.attempts
          ) {
            controller.abort("run claim lost");
          }
        })
        .catch(() => undefined);
    }, 1_000);
    (monitor as unknown as { unref?: () => void }).unref?.();
    const ownsClaim = async (): Promise<boolean> => {
      const row = await this.db.one(
        `select 1 as ok from outbox_jobs
         where id = $1 and status = 'running' and lease_owner = $2 and attempts = $3`,
        [job.id, this.workerId, job.attempts],
      );
      return Boolean(row);
    };
    try {
      await this.executor.executeRun(job.run_id, undefined, {
        claim,
        signal: controller.signal,
        ...(span ? { traceparent: createTraceparent(span.traceId, span.spanId) } : {}),
      });
      if (!(await ownsClaim())) return true;
      const run = await this.db.one<{ status: string }>(`select status from runs where id = $1`, [job.run_id]);
      if (run?.status === "failed" && job.attempts < 3) {
        await this.db.query(
          `update runs set status = 'retrying', error = null, updated_at = now() where id = $1`,
          [job.run_id],
        );
        await this.db.query(
          `insert into run_events(tenant_id, run_id, session_id, type, data)
           select tenant_id, id, session_id, 'run.retrying',
                  jsonb_build_object('attempt', $2::int, 'reason', 'run_failed')
           from runs where id = $1`,
          [job.run_id, job.attempts],
        );
        await this.db.query(
          `update outbox_jobs
           set status = 'pending', lease_owner = null, lease_expires_at = null,
             available_at = now() + ($2 || ' seconds')::interval, updated_at = now()
           where id = $1 and lease_owner = $3 and attempts = $4`,
          [job.id, job.attempts, this.workerId, job.attempts],
        );
      } else if (run?.status === "failed") {
        await this.markDead(job.id, job.run_id, job.attempts, "retry_exhausted");
      } else {
        await this.db.query(
          `update outbox_jobs
           set status = 'done', lease_owner = null, lease_expires_at = null, updated_at = now()
           where id = $1 and lease_owner = $2 and attempts = $3 and status = 'running'`,
          [job.id, this.workerId, job.attempts],
        );
      }
    } catch (error) {
      if (await ownsClaim()) {
        const message = error instanceof Error ? error.message : String(error);
        if (job.attempts < 3) {
          await this.db.query(
            `update runs set status = 'retrying', error = $2::jsonb, updated_at = now()
             where id = $1 and status not in ('completed', 'failed', 'cancelled')`,
            [job.run_id, JSON.stringify({ code: "WORKER_ERROR", message })],
          );
          await this.db.query(
            `insert into run_events(tenant_id, run_id, session_id, type, data)
             select tenant_id, id, session_id, 'run.retrying',
                    jsonb_build_object('attempt', $2::int, 'reason', 'worker_error', 'message', $3::text)
             from runs where id = $1`,
            [job.run_id, job.attempts, message],
          );
          await this.db.query(
            `update outbox_jobs
             set status = 'pending', lease_owner = null, lease_expires_at = null,
                 available_at = now() + ($2 || ' seconds')::interval, updated_at = now()
             where id = $1 and lease_owner = $3 and attempts = $4 and status = 'running'`,
            [job.id, job.attempts, this.workerId, job.attempts],
          );
        } else {
          await this.markDead(job.id, job.run_id, job.attempts, message);
        }
      }
      return true;
    } finally {
      clearInterval(heartbeat);
      clearInterval(monitor);
      span?.end();
    }
    return true;
  }

  private async markDead(jobId: string, runId: string, attempt: number, message: string): Promise<void> {
    await this.db.query(
      `update outbox_jobs
       set status = 'dead', lease_owner = null, lease_expires_at = null,
           last_error = $4, updated_at = now()
       where id = $1 and lease_owner = $2 and attempts = $3 and status = 'running'`,
      [jobId, this.workerId, attempt, message],
    );
    await this.db.query(
      `update runs
       set status = 'failed', error = $2::jsonb, updated_at = now()
       where id = $1 and status not in ('completed', 'failed', 'cancelled')`,
      [runId, JSON.stringify({ code: "DEAD_LETTER", message })],
    );
    await this.db.query(
      `insert into run_events(tenant_id, run_id, session_id, type, data)
       select tenant_id, id, session_id, 'run.dead_letter',
              jsonb_build_object('attempt', $2::int, 'message', $3::text)
       from runs where id = $1`,
      [runId, attempt, message],
    );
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
