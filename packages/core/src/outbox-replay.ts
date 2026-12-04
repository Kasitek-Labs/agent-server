import type { Database } from "../../db/src/db.js";

/**
 * Requeue a failed outbox job for operator recovery.
 *
 * The engine submission is idempotent by run ID, so replaying a job whose run
 * was already accepted is safe.
 */
export async function replayOutboxJob(
  db: Database,
  jobId: string,
): Promise<{ runId: string }> {
  const job = await db.one<{ run_id: string; status: string }>(
    `select run_id, status from outbox_jobs where id = $1`,
    [jobId],
  );
  if (!job) throw new Error(`Unknown outbox job ${jobId}`);
  await db.tx(async (tx) => {
    await tx.query(
      `update outbox_jobs
       set status = 'pending', attempts = 0, lease_owner = null,
           lease_expires_at = null, available_at = now(), updated_at = now()
       where id = $1`,
      [jobId],
    );
    await tx.query(
      `update runs
       set status = 'queued', error = null, updated_at = now()
       where id = $1 and status = 'failed'`,
      [job.run_id],
    );
  });
  return { runId: job.run_id };
}
