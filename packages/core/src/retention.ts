import type { Database } from "../../db/src/db.js";

export interface RetentionCounts {
  messages: number;
  runEvents: number;
  approvals: number;
  outboxJobs: number;
  toolEffects: number;
  sessions: number;
  auditLog: number;
  rateLimits: number;
}

/**
 * Tenant-scoped retention. Tenants with legal_hold are skipped for all
 * application-data deletions. Run/outbox deletion only targets terminal rows.
 */
export async function runRetention(db: Database, days = 30): Promise<RetentionCounts> {
  const interval = `${days} days`;
  const notHeld = `not exists (select 1 from tenants t where t.id = x.tenant_id and t.legal_hold)`;

  const messages = await db.query<{ id: string }>(
    `delete from messages x
     where created_at < now() - $1::interval
       and not exists (
         select 1 from conversations c
         join tenants t on t.id = c.tenant_id
         where c.id = x.conversation_id and t.legal_hold
       )
     returning id`,
    [interval],
  );
  const runEvents = await db.query<{ id: string }>(
    `delete from run_events x
     where created_at < now() - $1::interval and ${notHeld}
     returning id`,
    [interval],
  );
  const approvals = await db.query<{ id: string }>(
    `delete from run_approvals x
     where created_at < now() - $1::interval
       and status in ('approved', 'denied', 'cancelled')
       and ${notHeld}
     returning id`,
    [interval],
  );
  const outboxJobs = await db.query<{ id: string }>(
    `delete from outbox_jobs x
     where updated_at < now() - $1::interval
       and status in ('done', 'dead', 'failed', 'cancelled')
       and ${notHeld}
     returning id`,
    [interval],
  );
  const toolEffects = await db.query<{ tenant_id: string }>(
    `delete from tool_effects x
     where updated_at < now() - $1::interval
       and status in ('completed', 'failed')
       and ${notHeld}
     returning tenant_id`,
    [interval],
  );
  const sessions = await db.query<{ session_id: string }>(
    `delete from sessions x
     where updated_at < now() - $1::interval
       and descriptor->>'status' in ('closed', 'completed', 'failed', 'cancelled')
       and ${notHeld}
     returning session_id`,
    [interval],
  );
  const auditLog = await db.query<{ id: string }>(
    `delete from audit_log x
     where created_at < now() - $1::interval and ${notHeld}
     returning id`,
    [interval],
  );
  const rateLimits = await db.query<{ key: string }>(
    `delete from rate_limit_windows where window_start < now() - interval '1 hour' returning key`,
  );
  return {
    messages: messages.length,
    runEvents: runEvents.length,
    approvals: approvals.length,
    outboxJobs: outboxJobs.length,
    toolEffects: toolEffects.length,
    sessions: sessions.length,
    auditLog: auditLog.length,
    rateLimits: rateLimits.length,
  };
}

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
