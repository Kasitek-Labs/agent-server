import type { Database } from "../../../db/src/db.js";

/**
 * Lazily expire pending approvals whose deadline passed.
 *
 * Expiry is server-owned: a stale approval cannot be decided later even if a
 * client still holds the request id.
 */
export async function expirePendingApprovals(
  db: Database,
  tenantId: string,
  now: Date = new Date(),
): Promise<number> {
  const expired = await db.query<{
    id: string;
    run_id: string;
    request_id: string;
  }>(
    `update approval_requests
     set status = 'expired', updated_at = now()
     where tenant_id = $1
       and status = 'pending'
       and expires_at is not null
       and expires_at < $2
     returning id, run_id, request_id`,
    [tenantId, now],
  );
  for (const row of expired) {
    await db.query(
      `insert into run_events(tenant_id, run_id, conversation_id, type, data)
       select tenant_id, id, conversation_id, 'approval.expired',
              jsonb_build_object('requestId', $2::text, 'approvalId', $3::text)
       from runs where id = $1`,
      [row.run_id, row.request_id, row.id],
    );
    await db.query(
      `update runs
       set status = 'failed',
           error = jsonb_build_object(
             'code', 'APPROVAL_EXPIRED',
             'message', 'Approval request expired before a decision was made',
             'requestId', $2::text
           ),
           pending_approvals = '[]'::jsonb,
           updated_at = now()
       where id = $1 and status = 'waiting'`,
      [row.run_id, row.request_id],
    );
  }
  return expired.length;
}

/**
 * Escalate overdue pending approvals. The active approver set is widened by
 * the policy role; the request stays pending for a human decision.
 */
export async function escalatePendingApprovals(
  db: Database,
  tenantId: string,
  now: Date = new Date(),
): Promise<number> {
  const escalated = await db.query<{
    id: string;
    run_id: string;
    request_id: string;
    escalation_role: string | null;
  }>(
    `update approval_requests
     set escalated = true, escalated_at = now(), updated_at = now()
     where tenant_id = $1
       and status = 'pending'
       and escalated = false
       and escalation_after_seconds is not null
       and created_at + (escalation_after_seconds || ' seconds')::interval < $2
     returning id, run_id, request_id, escalation_role`,
    [tenantId, now],
  );
  for (const row of escalated) {
    await db.query(
      `insert into run_events(tenant_id, run_id, conversation_id, type, data)
       select tenant_id, id, conversation_id, 'approval.escalated',
              jsonb_build_object(
                'requestId', $2::text,
                'approvalId', $3::text,
                'role', $4::text
              )
       from runs where id = $1`,
      [row.run_id, row.request_id, row.id, row.escalation_role],
    );
  }
  return escalated.length;
}
