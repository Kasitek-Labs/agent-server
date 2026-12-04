import type { Database } from "../../db/src/db.js";
import type { RunRow } from "../../contracts/src/types.js";

/**
 * Cancel every active descendant session for a run's conversation.
 *
 * Session handles are runtime-owned, but their durable descriptors and
 * cancellation events are server-owned. Updating them here keeps the cascade
 * identical for inline, queue, and engine execution modes.
 */
export async function cancelDescendantSessions(
  db: Database,
  run: Pick<RunRow, "id" | "tenant_id" | "conversation_id">,
  reason: string,
): Promise<number> {
  const sessions = await db.query<{ session_id: string }>(
    `update sessions
     set descriptor = jsonb_set(descriptor, '{status}', '"cancelled"'), updated_at = now()
     where tenant_id = $1 and conversation_id = $2
       and descriptor->>'status' not in ('cancelled', 'closed', 'completed', 'failed')
     returning session_id`,
    [run.tenant_id, run.conversation_id],
  );
  for (const session of sessions) {
    await db.query(
      `insert into run_events(tenant_id, run_id, conversation_id, type, data)
       values ($1, $2, $3, 'session.cancelled', $4::jsonb)`,
      [
        run.tenant_id,
        run.id,
        run.conversation_id,
        JSON.stringify({ sessionId: session.session_id, reason, cascade: true }),
      ],
    );
  }
  return sessions.length;
}
