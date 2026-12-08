import { Pool, type PoolClient } from "pg";
import { runMigrations } from "./migrations.js";

export interface Database {
  pool: Pool;
  query<T extends object = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<T[]>;
  one<T extends object = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<T | undefined>;
  tx<T>(fn: (client: PoolClient) => Promise<T>): Promise<T>;
}

export function createDatabase(connectionString: string, max = 10): Database {
  const pool = new Pool({ connectionString, max });
  pool.on("error", (error) => {
    // Idle-client failures (for example during a database restart) must not
    // take the API process down. Queries still fail and readiness reports 500.
    console.error(JSON.stringify({ level: "error", msg: "database_pool_error", error: error.message }));
  });
  return {
    pool,
    async query<T extends object>(text: string, values?: unknown[]) {
      const result = await pool.query(text, values);
      return result.rows as T[];
    },
    async one<T extends object>(text: string, values?: unknown[]) {
      const result = await pool.query(text, values);
      return result.rows[0] as T | undefined;
    },
    async tx<T>(fn: (client: PoolClient) => Promise<T>) {
      const client = await pool.connect();
      try {
        await client.query("begin");
        const result = await fn(client);
        await client.query("commit");
        return result;
      } catch (error) {
        await client.query("rollback");
        throw error;
      } finally {
        client.release();
      }
    },
  };
}

export async function migrate(db: Database): Promise<void> {
  await runMigrations(db);
}

export async function resetDatabase(db: Database): Promise<void> {
  await db.query(`
    truncate table
      knowledge_webhook_deliveries, knowledge_webhooks,
      mcp_oauth_states, mcp_connection_tools, mcp_connections,
      activity_events, knowledge_events, knowledge_embedding_cache,
      knowledge_feedback, knowledge_retrieval_logs, knowledge_evaluations, knowledge_jobs,
      knowledge_upload_parts, knowledge_upload_sessions, knowledge_chunks,
      knowledge_document_versions, knowledge_documents, agent_knowledge_bases, knowledge_bases,
      rate_limit_windows, tenant_quotas, ui_sessions, tool_effects, run_idempotency, outbox_jobs, session_state, session_messages, session_checkpoints, session_transcript, sessions,
      web_search_usage, web_fetch_cache, web_search_cache, web_search_credentials, web_search_settings,
      approval_dispatch, approval_decisions, approval_requests, approval_policies, engine_run_events, run_events, runs,
      agent_version_tools, tool_versions, tools, deployments,
      agent_versions, agents, api_keys, principals, tenants
    restart identity cascade
  `);
}
