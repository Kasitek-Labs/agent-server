import { randomUUID } from "node:crypto";
import type { JsonValue } from "@kasitek/agent-runtime";
import type { Database } from "../../db/src/db.js";
import { checkQuota } from "./quotas.js";

export type ToolEffectClaim =
  | { state: "new" }
  | { state: "completed"; output: JsonValue }
  | { state: "retry" };

export interface ToolEffectStore {
  begin(scope: string, key: string, input: JsonValue): Promise<ToolEffectClaim>;
  renew(scope: string, key: string): Promise<void>;
  complete(scope: string, key: string, output: JsonValue): Promise<void>;
  fail(scope: string, key: string, message: string): Promise<void>;
}

export interface ToolEffectOptions {
  owner?: string;
  leaseMs?: number;
  maxWaitMs?: number;
}

export const toolEffectMetrics = {
  claims: 0,
  replays: 0,
  staleReclaims: 0,
  failures: 0,
  latencyMsTotal: 0,
  latencySamples: 0,
};

/**
 * Durable tool-effect ledger.
 *
 * A successful tool call owns a `(tenant, tool, idempotency key)` row. A
 * duplicate call with the same key returns the stored result instead of
 * invoking the external tool again. In-flight claims carry a lease; a worker
 * that dies is reclaimed after expiry instead of stranding the key forever.
 */
export class PgToolEffectStore implements ToolEffectStore {
  private readonly owner: string;
  private readonly leaseMs: number;
  private readonly maxWaitMs: number;
  private readonly startedAt = new Map<string, number>();

  constructor(
    private readonly db: Database,
    private readonly tenantId: string,
    options: ToolEffectOptions = {},
  ) {
    this.owner = options.owner ?? randomUUID();
    this.leaseMs = options.leaseMs ?? 120_000;
    this.maxWaitMs = options.maxWaitMs ?? 5_000;
  }

  private leaseSeconds(): string {
    return String(Math.max(1, Math.ceil(this.leaseMs / 1000)));
  }

  private effectKey(scope: string, key: string): string {
    return `${scope}\u0000${key}`;
  }

  private markStart(scope: string, key: string): void {
    this.startedAt.set(this.effectKey(scope, key), Date.now());
  }

  private recordLatency(scope: string, key: string): void {
    const started = this.startedAt.get(this.effectKey(scope, key));
    if (started === undefined) return;
    toolEffectMetrics.latencyMsTotal += Date.now() - started;
    toolEffectMetrics.latencySamples += 1;
    this.startedAt.delete(this.effectKey(scope, key));
  }

  async begin(scope: string, key: string, input: JsonValue): Promise<ToolEffectClaim> {
    const existing = await this.db.one(
      `select 1 as ok from tool_effects where tenant_id = $1 and scope = $2 and key = $3`,
      [this.tenantId, scope, key],
    );
    if (!existing) {
      await checkQuota(this.db, this.tenantId, "toolCalls");
    }
    const inserted = await this.db.one<{ status: string }>(
      `insert into tool_effects(
         tenant_id, scope, key, status, input, lease_owner, lease_expires_at, attempts
       ) values ($1, $2, $3, 'in_progress', $4::jsonb, $5, now() + ($6::text || ' seconds')::interval, 1)
       on conflict (tenant_id, scope, key) do nothing
       returning status`,
      [this.tenantId, scope, key, JSON.stringify(input), this.owner, this.leaseSeconds()],
    );
    if (inserted) {
      toolEffectMetrics.claims += 1;
      this.markStart(scope, key);
      return { state: "new" };
    }

    const deadline = Date.now() + this.maxWaitMs;
    while (Date.now() <= deadline) {
      const row = await this.db.one<{ status: string; output: JsonValue | null; lease_expires_at: Date | null }>(
        `select status, output, lease_expires_at from tool_effects
         where tenant_id = $1 and scope = $2 and key = $3`,
        [this.tenantId, scope, key],
      );
      if (row?.status === "completed") {
        toolEffectMetrics.replays += 1;
        return { state: "completed", output: row.output as JsonValue };
      }
      if (row?.status === "failed") {
        const claimed = await this.db.one<{ status: string }>(
          `update tool_effects
           set status = 'in_progress', error = null, lease_owner = $4,
               lease_expires_at = now() + ($5::text || ' seconds')::interval,
               attempts = attempts + 1, updated_at = now()
           where tenant_id = $1 and scope = $2 and key = $3 and status = 'failed'
           returning status`,
          [this.tenantId, scope, key, this.owner, this.leaseSeconds()],
        );
        if (claimed) {
          toolEffectMetrics.claims += 1;
          this.markStart(scope, key);
          return { state: "new" };
        }
      }
      if (
        row?.status === "in_progress" &&
        (!row.lease_expires_at || row.lease_expires_at.getTime() <= Date.now())
      ) {
        const claimed = await this.db.one<{ status: string }>(
          `update tool_effects
           set status = 'in_progress', error = null, lease_owner = $4,
               lease_expires_at = now() + ($5::text || ' seconds')::interval,
               attempts = attempts + 1, updated_at = now()
           where tenant_id = $1 and scope = $2 and key = $3
             and status = 'in_progress'
             and (lease_expires_at is null or lease_expires_at <= now())
           returning status`,
          [this.tenantId, scope, key, this.owner, this.leaseSeconds()],
        );
        if (claimed) {
          toolEffectMetrics.staleReclaims += 1;
          toolEffectMetrics.claims += 1;
          this.markStart(scope, key);
          return { state: "new" };
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`tool effect ${scope}/${key} is still in progress`);
  }

  async renew(scope: string, key: string): Promise<void> {
    await this.db.query(
      `update tool_effects
       set lease_expires_at = now() + ($4::text || ' seconds')::interval, updated_at = now()
       where tenant_id = $1 and scope = $2 and key = $3
         and status = 'in_progress' and lease_owner = $5`,
      [this.tenantId, scope, key, this.leaseSeconds(), this.owner],
    );
  }

  async complete(scope: string, key: string, output: JsonValue): Promise<void> {
    this.recordLatency(scope, key);
    await this.db.query(
      `update tool_effects
       set status = 'completed', output = $4::jsonb, error = null,
           lease_owner = null, lease_expires_at = null, updated_at = now()
       where tenant_id = $1 and scope = $2 and key = $3
         and status = 'in_progress' and lease_owner = $5`,
      [this.tenantId, scope, key, JSON.stringify(output), this.owner],
    );
  }

  async fail(scope: string, key: string, message: string): Promise<void> {
    toolEffectMetrics.failures += 1;
    this.recordLatency(scope, key);
    await this.db.query(
      `update tool_effects
       set status = 'failed', error = $4::jsonb,
           lease_owner = null, lease_expires_at = null, updated_at = now()
       where tenant_id = $1 and scope = $2 and key = $3
         and status = 'in_progress' and lease_owner = $5`,
      [this.tenantId, scope, key, JSON.stringify({ message }), this.owner],
    );
  }
}

export async function cleanupToolEffects(db: Database, olderThanDays: number): Promise<number> {
  const rows = await db.query<{ tenant_id: string; scope: string; key: string }>(
    `delete from tool_effects
     where status in ('completed', 'failed')
       and updated_at < now() - ($1::text || ' days')::interval
     returning tenant_id, scope, key`,
    [olderThanDays],
  );
  return rows.length;
}
