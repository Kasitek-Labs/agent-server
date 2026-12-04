import type { Database } from "../../db/src/db.js";

export type QuotaResource = "agents" | "conversations" | "runs" | "sessions" | "toolCalls";

const column: Record<QuotaResource, string> = {
  agents: "max_agents",
  conversations: "max_conversations",
  runs: "max_runs",
  sessions: "max_sessions",
  toolCalls: "max_tool_calls",
};

const resourceTable: Record<Exclude<QuotaResource, "toolCalls">, string> = {
  agents: "agents",
  conversations: "conversations",
  runs: "runs",
  sessions: "sessions",
};

export class QuotaExceededError extends Error {
  constructor(
    readonly resource: QuotaResource,
    readonly limit: number,
  ) {
    super(`tenant quota ${resource} exceeded (limit ${limit})`);
    this.name = "QuotaExceededError";
  }
}

export async function quotaLimit(
  db: Database,
  tenantId: string,
  resource: QuotaResource,
): Promise<number | undefined> {
  const row = await db.one<Record<string, number | null>>(
    `select ${column[resource]} as limit_value from tenant_quotas where tenant_id = $1`,
    [tenantId],
  );
  const value = row?.limit_value;
  return typeof value === "number" && value > 0 ? value : undefined;
}

export async function checkQuota(
  db: Database,
  tenantId: string,
  resource: QuotaResource,
): Promise<void> {
  const limit = await quotaLimit(db, tenantId, resource);
  if (limit === undefined) return;
  const table = resource === "toolCalls" ? "tool_effects" : resourceTable[resource];
  const row = await db.one<{ count: string }>(
    `select count(*)::text as count from ${table} where tenant_id = $1`,
    [tenantId],
  );
  const count = Number(row?.count ?? 0);
  if (count >= limit) throw new QuotaExceededError(resource, limit);
}
