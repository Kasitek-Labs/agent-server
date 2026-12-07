import type { Database } from "../../db/src/db.js";
import type { EngineExecution } from "./engine-client.js";
import type { JsonValue } from "./engine-client.js";

export interface ApprovalEngineClient {
  get(id: string): Promise<EngineExecution>;
  resolveWait(id: string, waitId: string, resolution: JsonValue): Promise<unknown>;
}

export type ApprovalClientFactory = (tenantId: string) => ApprovalEngineClient;

/**
 * Durable dispatcher for approval decisions.
 *
 * The API transaction writes the decision and an outbox row together. This
 * dispatcher resolves the engine wait with retries, so an engine outage cannot
 * leave an approval marked decided while the run remains suspended forever.
 */
export class ApprovalDispatcher {
  private stopping = false;
  private readonly maxAttempts: number;

  constructor(
    private readonly db: Database,
    private readonly clientForTenant: ApprovalClientFactory,
    private readonly dispatcherId: string,
    options: { maxAttempts?: number } = {},
  ) {
    this.maxAttempts = options.maxAttempts ?? 8;
  }

  async reclaimStale(): Promise<number> {
    const rows = await this.db.query<{ id: string }>(
      `update approval_dispatch
       set status = 'pending', updated_at = now(), available_at = now()
       where status = 'dispatching' and updated_at < now() - interval '5 minutes'
       returning id`,
    );
    return rows.length;
  }

  async runOnce(): Promise<boolean> {
    if (this.stopping) return false;
    await this.reclaimStale();
    const row = await this.db.one<{
      id: string;
      tenant_id: string;
      run_id: string;
      request_id: string;
      decision: { approved?: boolean; reason?: string };
      attempts: number;
    }>(
      `with ready as (
         select id from approval_dispatch
         where status = 'pending' and available_at <= now()
         order by id asc
         for update skip locked
         limit 1
       )
       update approval_dispatch a
       set status = 'dispatching', attempts = a.attempts + 1, updated_at = now()
       from ready
       where a.id = ready.id
       returning a.id, a.tenant_id, a.run_id, a.request_id, a.decision, a.attempts`,
    );
    if (!row) return false;

    try {
      const client = this.clientForTenant(row.tenant_id);
      const execution = await client.get(row.run_id);
      const waitId = execution.wait?.id;
      if (!waitId) {
        if (["completed", "failed", "cancelled"].includes(execution.status)) {
          await this.markDone(row.id, "execution already terminal");
          return true;
        }
        throw new Error(`engine execution ${row.run_id} has no active wait`);
      }
      const resolution = row.decision.approved
        ? {
            resolution: "approved",
            data: {
              approved: true,
              ...(row.decision.reason ? { reason: row.decision.reason } : {}),
            },
          }
        : { resolution: "denied", reason: row.decision.reason ?? "Denied" };
      await client.resolveWait(row.run_id, waitId, resolution as unknown as JsonValue);
      await this.markDone(row.id);
      await this.db.query(
        `insert into run_events(tenant_id, run_id, conversation_id, type, data)
         select tenant_id, id, conversation_id, 'run.approval_resolved',
                jsonb_build_object('opId', $2::text, 'approved', $3::boolean)
         from runs where id = $1`,
        [row.run_id, row.request_id, Boolean(row.decision.approved)],
      );
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (row.attempts >= this.maxAttempts) {
        await this.db.query(
          `update approval_dispatch
           set status = 'failed', last_error = $2, updated_at = now()
           where id = $1 and status = 'dispatching'`,
          [row.id, message],
        );
        await this.db.query(
          `update runs
           set status = 'failed', error = $2::jsonb, updated_at = now()
           where id = $1 and status not in ('completed', 'failed', 'cancelled')`,
          [
            row.run_id,
            JSON.stringify({ code: "APPROVAL_RESOLUTION_FAILED", message }),
          ],
        );
      } else {
        await this.db.query(
          `update approval_dispatch
           set status = 'pending', last_error = $2,
               available_at = now() + ($3::text || ' seconds')::interval,
               updated_at = now()
           where id = $1 and status = 'dispatching'`,
          [row.id, message, Math.min(row.attempts, 30)],
        );
      }
      return true;
    }
  }

  private async markDone(id: string, note?: string): Promise<void> {
    await this.db.query(
      `update approval_dispatch
       set status = 'delivered', last_error = $2, updated_at = now()
       where id = $1`,
      [id, note ?? null],
    );
  }

  async start(signal: AbortSignal, intervalMs = 500): Promise<void> {
    while (!signal.aborted && !this.stopping) {
      const worked = await this.runOnce().catch(() => false);
      if (!worked) await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }

  stop(): void {
    this.stopping = true;
  }
}
