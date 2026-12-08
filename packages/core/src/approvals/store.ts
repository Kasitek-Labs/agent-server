import { randomUUID } from "node:crypto";
import type {
  ApprovalScope,
  ApprovalStore,
  PendingApproval,
  ToolApprovalDecision,
  ToolApprovalRequest,
} from "@kasitek/agent-runtime";
import { approvalScopeKey } from "@kasitek/agent-runtime";
import type { Database } from "../../../db/src/db.js";

interface ApprovalDecisionRow {
  request_id: string;
  scope: string;
  approved: boolean;
  reason: string | null;
  edited_arguments: Record<string, unknown> | null;
  decided_by: string | null;
  auto_reviewed: boolean;
  policy_rule_id: string | null;
  fingerprint: string | null;
  decided_at: Date;
}

export function approvalRequestFromPending(
  pending: PendingApproval,
  runId: string,
): ToolApprovalRequest {
  return {
    id: pending.requestId ?? pending.opId,
    runId,
    ...(pending.sessionId ? { sessionId: pending.sessionId } : {}),
    callId: pending.callId,
    toolName: pending.toolName,
    ...(pending.displayName ? { displayName: pending.displayName } : {}),
    source: pending.source ?? "custom",
    ...(pending.connectionId ? { connectionId: pending.connectionId } : {}),
    ...(pending.target ? { target: pending.target } : {}),
    risk: pending.risk ?? "write",
    arguments: pending.arguments,
    fingerprint: pending.fingerprint ?? "",
    reason: pending.reason ?? "Tool requires approval.",
    ...(pending.matchedRuleId ? { matchedRuleId: pending.matchedRuleId } : {}),
    policyMode: pending.policyMode ?? "custom",
    scopes: pending.scopes ?? ["once"],
    turn: pending.turn,
    actionIndex: pending.actionIndex,
    createdAtMs: pending.createdAtMs ?? Date.now(),
    ...(pending.expiresAtMs ? { expiresAtMs: pending.expiresAtMs } : {}),
  };
}

export function approvalScopeKeyForPending(
  pending: PendingApproval,
  runId: string,
  scope: ApprovalScope,
): string {
  return approvalScopeKey(approvalRequestFromPending(pending, runId), scope);
}

export class PgApprovalStore implements ApprovalStore {
  constructor(
    private readonly db: Database,
    private readonly tenantId: string,
  ) {}

  async findStickyDecision(
    request: ToolApprovalRequest,
  ): Promise<ToolApprovalDecision | undefined> {
    const keys = request.scopes
      .filter((scope) => scope !== "once")
      .flatMap((scope) => {
        const key = approvalScopeKey(request, scope);
        // Reads decisions written before the runtime renamed the conversation
        // scope to session. New rows use the session key.
        return scope === "session" ? [key, key.replace(/^session:/, "conversation:")] : [key];
      });
    if (keys.length === 0) return undefined;
    const row = await this.db.one<ApprovalDecisionRow>(
      `select request_id, scope, approved, reason, edited_arguments, decided_by,
              auto_reviewed, policy_rule_id, fingerprint, decided_at
       from approval_decisions
       where tenant_id = $1
         and scope_key = any($2::text[])
         and (expires_at is null or expires_at > now())
       order by decided_at desc
       limit 1`,
      [this.tenantId, keys],
    );
    if (!row) return undefined;
    return {
      requestId: row.request_id,
      scope: (row.scope === "conversation" ? "session" : row.scope) as ToolApprovalDecision["scope"],
      approved: row.approved,
      decidedAtMs: row.decided_at.getTime(),
      ...(row.reason ? { reason: row.reason } : {}),
      ...(row.edited_arguments
        ? { editedArguments: row.edited_arguments as ToolApprovalRequest["arguments"] }
        : {}),
      ...(row.decided_by ? { decidedBy: row.decided_by } : {}),
      ...(row.auto_reviewed ? { autoReviewed: true } : {}),
      ...(row.policy_rule_id ? { matchedRuleId: row.policy_rule_id } : {}),
    };
  }

  async recordDecision(
    request: ToolApprovalRequest,
    decision: ToolApprovalDecision,
  ): Promise<void> {
    const scope = decision.scope ?? "once";
    const scopeKey = approvalScopeKey(request, scope);
    await this.db.query(
      `insert into approval_decisions(
         id, tenant_id, run_id, request_id, scope, scope_key, approved, reason,
         edited_arguments, decided_by, auto_reviewed, policy_rule_id, fingerprint,
         decided_at, expires_at
       ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, $13, $14, $15)
       on conflict (tenant_id, scope_key) do update set
         approved = excluded.approved,
         reason = excluded.reason,
         edited_arguments = excluded.edited_arguments,
         decided_by = excluded.decided_by,
         auto_reviewed = excluded.auto_reviewed,
         policy_rule_id = excluded.policy_rule_id,
         fingerprint = excluded.fingerprint,
         decided_at = excluded.decided_at,
         expires_at = excluded.expires_at`,
      [
        randomUUID(),
        this.tenantId,
        request.runId,
        request.id,
        scope,
        scopeKey,
        decision.approved,
        decision.reason ?? null,
        JSON.stringify(decision.editedArguments ?? null),
        decision.decidedBy ?? null,
        decision.autoReviewed ?? false,
        decision.matchedRuleId ?? request.matchedRuleId ?? null,
        request.fingerprint || null,
        new Date(decision.decidedAtMs ?? Date.now()),
        request.expiresAtMs ? new Date(request.expiresAtMs) : null,
      ],
    );
  }
}
