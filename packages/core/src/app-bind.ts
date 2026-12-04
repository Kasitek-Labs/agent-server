import type { PoolClient } from "pg";
import type { AgentVersionConfig } from "../../contracts/src/types.js";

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
