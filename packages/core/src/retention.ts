import type { Database } from "../../db/src/db.js";

/**
 * Delete terminal server-side run data for one tenant before a cutoff.
 * Engine journal retention is a separate, per-deployment operation.
 */
export async function retentionForTenant(
  db: Database,
  tenantId: string,
  before: Date,
): Promise<{ runs: number }> {
  return db.tx(async (tx) => {
    const rows = await tx.query<{ id: string }>(
      `select id from runs
       where tenant_id = $1
         and status in ('completed', 'failed', 'cancelled')
         and updated_at < $2`,
      [tenantId, before],
    );
    const ids = rows.rows.map((row) => row.id);
    if (ids.length === 0) return { runs: 0 };

    await tx.query(
      `delete from outbox_jobs where tenant_id = $1 and run_id = any($2::text[])`,
      [tenantId, ids],
    );
    await tx.query(
      `delete from run_approvals where tenant_id = $1 and run_id = any($2::text[])`,
      [tenantId, ids],
    );
    await tx.query(
      `delete from engine_run_events where tenant_id = $1 and run_id = any($2::text[])`,
      [tenantId, ids],
    );
    await tx.query(
      `delete from run_events where tenant_id = $1 and run_id = any($2::text[])`,
      [tenantId, ids],
    );
    await tx.query(
      `delete from runs where tenant_id = $1 and id = any($2::text[])`,
      [tenantId, ids],
    );
    return { runs: ids.length };
  });
}
