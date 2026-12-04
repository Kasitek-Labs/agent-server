import type { Database } from "../../db/src/db.js";
import type { EngineEventRecord } from "./engine-client.js";

export interface EngineEventReader {
  eventsAfter(id: string, after?: number): Promise<EngineEventRecord[]>;
}

export interface EngineEventProjectorOptions {
  batchSize?: number;
}

export type EngineEventReaderFactory = (tenantId: string) => EngineEventReader;

/**
 * Copies the engine's append-only execution events into the server projection
 * table. The server remains the owner of the public event shape; these rows are
 * the durable engine audit trail and can survive worker loss.
 */
export class EngineEventProjector {
  private readonly batchSize: number;

  constructor(
    private readonly db: Database,
    private readonly client: EngineEventReader | EngineEventReaderFactory,
    options: EngineEventProjectorOptions = {},
  ) {
    this.batchSize = options.batchSize ?? 50;
  }

  async runOnce(): Promise<number> {
    const rows = await this.db.query<{ id: string; tenant_id: string }>(
      `select id, tenant_id
       from runs
       where status in ('queued', 'running', 'retrying', 'waiting')
       order by updated_at asc
       limit $1`,
      [this.batchSize],
    );

    let projected = 0;
    for (const row of rows) {
      const last = await this.db.one<{ sequence: string | number | null }>(
        `select max(sequence) as sequence from engine_run_events where run_id = $1`,
        [row.id],
      );
      const after = Number(last?.sequence ?? 0);
      const reader = typeof this.client === "function" ? this.client(row.tenant_id) : this.client;
      const events = await reader.eventsAfter(row.id, after).catch(() => []);
      for (const event of events) {
        const inserted = await this.db.query(
          `insert into engine_run_events(run_id, sequence, tenant_id, type, data)
           values ($1, $2, $3, $4, $5::jsonb)
           on conflict (run_id, sequence) do nothing
           returning run_id`,
          [row.id, event.sequence, row.tenant_id, event.type, JSON.stringify(event.data)],
        );
        projected += inserted.length;
      }
    }
    return projected;
  }

  async start(signal: AbortSignal, intervalMs = 1_000): Promise<void> {
    while (!signal.aborted) {
      await this.runOnce().catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }
}
