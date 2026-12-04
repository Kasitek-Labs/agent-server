import type { JsonValue } from "kasitek-agent-runtime";
import type { Database } from "../../db/src/db.js";

export type ToolEffectClaim =
  | { state: "new" }
  | { state: "completed"; output: JsonValue }
  | { state: "retry" };

export interface ToolEffectStore {
  begin(scope: string, key: string, input: JsonValue): Promise<ToolEffectClaim>;
  complete(scope: string, key: string, output: JsonValue): Promise<void>;
  fail(scope: string, key: string, message: string): Promise<void>;
}

/**
 * Durable tool-effect ledger.
 *
 * A successful tool call owns a `(tenant, tool, idempotency key)` row. A
 * duplicate call with the same key returns the stored result instead of
 * invoking the external tool again. Concurrent duplicates wait for the
 * in-flight call and then return its result; an abandoned/failed claim may be
 * taken over on retry.
 */
export class PgToolEffectStore implements ToolEffectStore {
  constructor(
    private readonly db: Database,
    private readonly tenantId: string,
  ) {}

  async begin(scope: string, key: string, input: JsonValue): Promise<ToolEffectClaim> {
    const inserted = await this.db.one<{ status: string }>(
      `insert into tool_effects(tenant_id, scope, key, status, input)
       values ($1, $2, $3, 'in_progress', $4::jsonb)
       on conflict (tenant_id, scope, key) do nothing
       returning status`,
      [this.tenantId, scope, key, JSON.stringify(input)],
    );
    if (inserted) return { state: "new" };

    for (let attempt = 0; attempt < 200; attempt += 1) {
      const row = await this.db.one<{ status: string; output: JsonValue | null }>(
        `select status, output from tool_effects
         where tenant_id = $1 and scope = $2 and key = $3`,
        [this.tenantId, scope, key],
      );
      if (row?.status === "completed") return { state: "completed", output: row.output as JsonValue };
      if (row?.status === "failed") {
        const claimed = await this.db.one<{ status: string }>(
          `update tool_effects
           set status = 'in_progress', error = null, updated_at = now()
           where tenant_id = $1 and scope = $2 and key = $3 and status = 'failed'
           returning status`,
          [this.tenantId, scope, key],
        );
        if (claimed) return { state: "new" };
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`tool effect ${scope}/${key} is still in progress`);
  }

  async complete(scope: string, key: string, output: JsonValue): Promise<void> {
    await this.db.query(
      `update tool_effects
       set status = 'completed', output = $4::jsonb, error = null, updated_at = now()
       where tenant_id = $1 and scope = $2 and key = $3`,
      [this.tenantId, scope, key, JSON.stringify(output)],
    );
  }

  async fail(scope: string, key: string, message: string): Promise<void> {
    await this.db.query(
      `update tool_effects
       set status = 'failed', error = $4::jsonb, updated_at = now()
       where tenant_id = $1 and scope = $2 and key = $3`,
      [this.tenantId, scope, key, JSON.stringify({ message })],
    );
  }
}
