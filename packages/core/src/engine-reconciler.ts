import type { Database } from "../../db/src/db.js";
import { EngineApiError } from "./engine-client.js";

export interface EngineExecutionReader {
  get(id: string): Promise<{ status: string; error?: unknown }>;
}

export interface EngineReconcilerOptions {
  batchSize?: number;
}

export type EngineExecutionReaderFactory = (tenantId: string) => EngineExecutionReader;

/**
 * Repairs server run projections from durable engine status.
 *
 * The worker normally commits the server outcome before completing the engine
 * execution. This reconciler covers the cases where the worker dies or the
 * engine reaches a terminal state without the server projection following.
 */
export class EngineReconciler {
  private readonly batchSize: number;

  constructor(
    private readonly db: Database,
    private readonly client: EngineExecutionReader | EngineExecutionReaderFactory,
    options: EngineReconcilerOptions = {},
  ) {
    this.batchSize = options.batchSize ?? 50;
  }

  async runOnce(): Promise<number> {
    const rows = await this.db.query<{
      id: string;
      status: string;
      outbox_status: string | null;
      tenant_id: string;
    }>(
      `select r.id, r.status, r.tenant_id, o.status as outbox_status
       from runs r
       left join outbox_jobs o on o.run_id = r.id
       where r.status in ('queued', 'running', 'retrying')
       order by r.updated_at asc
       limit $1`,
      [this.batchSize],
    );

    let repaired = 0;
    for (const row of rows) {
      let execution: { status: string } | undefined;
      try {
        execution = await this.readerFor(row.tenant_id).get(row.id);
      } catch (error) {
        if (error instanceof EngineApiError && error.status === 404) {
          if (row.outbox_status === "done" || row.outbox_status === "failed") {
            await this.failRun(row.id, {
              code: "ENGINE_EXECUTION_MISSING",
              message: "Engine execution is missing for a dispatched run",
            });
            repaired += 1;
          }
          continue;
        }
        continue;
      }

      if (!execution) continue;
      if (execution.status === "failed") {
        await this.failRun(row.id, {
          code: "ENGINE_EXECUTION_FAILED",
          message: "Execution engine reported a terminal failure",
        });
        repaired += 1;
      } else if (execution.status === "cancelled") {
        await this.db.query(
          `update runs
           set status = 'cancelled', updated_at = now()
           where id = $1 and status not in ('completed', 'failed', 'cancelled')`,
          [row.id],
        );
        repaired += 1;
      }
    }
    return repaired;
  }

  private readerFor(tenantId: string): EngineExecutionReader {
    return typeof this.client === "function" ? this.client(tenantId) : this.client;
  }

  async start(signal: AbortSignal, intervalMs = 5_000): Promise<void> {
    while (!signal.aborted) {
      await this.runOnce().catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }

  private async failRun(id: string, error: { code: string; message: string }): Promise<void> {
    await this.db.query(
      `update runs
       set status = 'failed', error = $2::jsonb, updated_at = now()
       where id = $1 and status not in ('completed', 'failed', 'cancelled')`,
      [id, JSON.stringify(error)],
    );
  }
}
