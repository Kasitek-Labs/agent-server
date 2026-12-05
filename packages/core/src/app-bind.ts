import { createHash, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { AgentVersionConfig } from "../../contracts/src/types.js";

function hashConfig(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export async function bindToolsWithClient(
  client: PoolClient,
  tenantId: string,
  agentVersionId: string,
  config: AgentVersionConfig,
): Promise<void> {
  for (const toolId of config.toolIds ?? []) {
    const tool = await client.query<{ id: string }>(`select id from tools where id = $1 and tenant_id = $2`, [toolId, tenantId]);
    if (tool.rows.length === 0) throw new Error(`Unknown tool ${toolId}`);
    const version = await client.query<{ id: string }>(
      `select tv.id from tool_versions tv join tools t on t.id = tv.tool_id
       where tv.tool_id = $1 and t.tenant_id = $2 and tv.published = true
       order by tv.version desc limit 1`,
      [toolId, tenantId],
    );
    if (version.rows.length === 0) throw new Error(`No published version for tool ${toolId}`);
    await client.query(
      `insert into agent_version_tools(version_id, tool_id, tool_version_id)
       values ($1, $2, $3)
       on conflict (version_id, tool_id) do update set tool_version_id = excluded.tool_version_id`,
      [agentVersionId, toolId, version.rows[0]!.id],
    );
  }
}

/**
 * Persist inline tools into the registry and bind them like any other tool.
 *
 * Inline tools are a legacy convenience. This keeps them versioned, visible to
 * the registry, and subject to the same grants/policy path as toolIds.
 */
export async function bindInlineToolsWithClient(
  client: PoolClient,
  tenantId: string,
  agentVersionId: string,
  config: AgentVersionConfig,
): Promise<void> {
  for (const tool of config.tools ?? []) {
    const existing = await client.query<{ id: string }>(
      `select id from tools where tenant_id = $1 and name = $2`,
      [tenantId, tool.name],
    );
    let toolId = existing.rows[0]?.id;
    if (!toolId) {
      toolId = randomUUID();
      await client.query(
        `insert into tools(id, tenant_id, name, kind, schema, config)
         values ($1, $2, $3, $4, $5::jsonb, $6::jsonb)`,
        [toolId, tenantId, tool.name, tool.kind, JSON.stringify(tool.inputSchema), JSON.stringify(tool)],
      );
    }
    const latest = await client.query<{ id: string }>(
      `select id from tool_versions where tool_id = $1 order by version desc limit 1`,
      [toolId],
    );
    let toolVersionId = latest.rows[0]?.id;
    if (!toolVersionId) {
      toolVersionId = randomUUID();
      await client.query(
        `insert into tool_versions(id, tool_id, version, schema, config, config_hash)
         values ($1, $2, 1, $3::jsonb, $4::jsonb, $5)`,
        [
          toolVersionId,
          toolId,
          JSON.stringify(tool.inputSchema),
          JSON.stringify(tool),
          hashConfig({ schema: tool.inputSchema, config: tool }),
        ],
      );
    }
    await client.query(
      `insert into agent_version_tools(version_id, tool_id, tool_version_id)
       values ($1, $2, $3)
       on conflict (version_id, tool_id) do update set tool_version_id = excluded.tool_version_id`,
      [agentVersionId, toolId, toolVersionId],
    );
  }
}
