import type { Database } from "../../db/src/db.js";
import type { RunRow } from "../../contracts/src/types.js";

/**
 * Cancel every active descendant session for a run's session tree.
 *
 * Session handles are runtime-owned, but their durable descriptors and
 * cancellation events are server-owned. Updating them here keeps the cascade
 * identical for inline, queue, and engine execution modes.
 */
export async function cancelDescendantSessions(
  db: Database,
  run: Pick<RunRow, "id" | "tenant_id" | "session_id">,
  reason: string,
): Promise<number> {
  const sessions = await db.query<{ session_id: string }>(
    `update sessions s
     set descriptor = jsonb_set(s.descriptor, '{status}', '"cancelled"'), updated_at = now()
     where s.tenant_id = $1
       and s.session_id <> $2
       and s.root_session_id = (
         select root_session_id from sessions where session_id = $2 and tenant_id = $1
       )
       and s.descriptor->>'status' not in ('cancelled', 'closed', 'completed', 'failed')
     returning s.session_id`,
    [run.tenant_id, run.session_id],
  );
  if (sessions.length > 0) {
    const ids = sessions.map((session) => session.session_id);
    await db.query(
      `update runs set status = 'cancelled', error = $3::jsonb, updated_at = now()
       where tenant_id = $1 and session_id = any($2::text[])
         and status not in ('completed', 'failed', 'cancelled')`,
      [
        run.tenant_id,
        ids,
        JSON.stringify({ code: "SESSION_CANCELLED", message: reason }),
      ],
    );
    await db.query(
      `update outbox_jobs set status = 'done', updated_at = now()
       where tenant_id = $1
         and run_id in (select id from runs where session_id = any($2::text[]))
         and status in ('pending', 'running')`,
      [run.tenant_id, ids],
    );
  }
  for (const session of sessions) {
    await db.query(
      `insert into run_events(tenant_id, run_id, session_id, type, data)
       values ($1, $2, $3, 'session.cancelled', $4::jsonb)`,
      [
        run.tenant_id,
        run.id,
        run.session_id,
        JSON.stringify({ sessionId: session.session_id, reason, cascade: true }),
      ],
    );
  }
  return sessions.length;
}
