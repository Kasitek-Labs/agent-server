import { Kysely, PostgresDialect } from "kysely";
import type { Pool } from "pg";
import type { AgentRepository, VersionRepository } from "./repositories.js";
import type { AgentVersionConfig } from "../../contracts/src/types.js";

export interface AgentsTable {
  id: string;
  tenant_id: string;
  name: string;
  created_at: Date;
  updated_at: Date;
}

export interface AgentVersionsTable {
  id: string;
  agent_id: string;
  version: number;
  config: AgentVersionConfig;
  config_hash: string;
  published: boolean;
  created_at: Date;
}

export interface ServerDatabaseSchema {
  agents: AgentsTable;
  agent_versions: AgentVersionsTable;
}

export function createKysely(pool: Pool): Kysely<ServerDatabaseSchema> {
  return new Kysely<ServerDatabaseSchema>({
    dialect: new PostgresDialect({ pool }),
  });
}

/**
 * Typed query-builder repository.
 *
 * Kysely is the selected query builder for typed reads; raw `pg` remains in
 * place for migrations, advisory locks, and JSONB-heavy operational queries.
 */
export class KyselyAgentRepository implements AgentRepository, VersionRepository {
  constructor(
    private readonly db: Kysely<ServerDatabaseSchema>,
    private readonly tenantId: string,
  ) {}

  async createAgent(): Promise<{ id: string }> {
    throw new Error("Agent creation uses the transactional raw-pg path");
  }

  async getAgent(tenantId: string, id: string): Promise<unknown> {
    return this.db
      .selectFrom("agents")
      .selectAll()
      .where("tenant_id", "=", tenantId)
      .where("id", "=", id)
      .executeTakeFirst();
  }

  async listAgents(tenantId: string): Promise<unknown[]> {
    return this.db
      .selectFrom("agents")
      .selectAll()
      .where("tenant_id", "=", tenantId)
      .orderBy("created_at", "desc")
      .execute();
  }

  async createVersion(): Promise<{ id: string; version: number }> {
    throw new Error("Agent version creation uses the transactional raw-pg path");
  }

  async latestVersion(tenantId: string, agentId: string): Promise<unknown> {
    return this.db
      .selectFrom("agent_versions")
      .innerJoin("agents", "agents.id", "agent_versions.agent_id")
      .selectAll("agent_versions")
      .where("agents.tenant_id", "=", tenantId)
      .where("agent_versions.agent_id", "=", agentId)
      .where("agent_versions.published", "=", true)
      .orderBy("agent_versions.version", "desc")
      .limit(1)
      .executeTakeFirst();
  }
}
