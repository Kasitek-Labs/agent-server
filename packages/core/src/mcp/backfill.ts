import { createHash, randomUUID } from "node:crypto";
import type { Database } from "../../../db/src/db.js";
import type { ServerConfig } from "../config.js";
import { secretsKeyFor } from "../providers.js";
import { decryptMcpCredentials, encryptMcpCredentials } from "./crypto.js";
import type { JsonObject } from "kasitek-agent-runtime";
import type { McpAuthType, McpTransportType } from "./types.js";

export interface LegacyMcpBackfillResult {
  migrated: number;
  skipped: number;
  connections: Array<{ toolId: string; connectionId: string; name: string }>;
}

interface LegacyToolRow {
  id: string;
  tenant_id: string;
  name: string;
  config: Record<string, unknown>;
}

function hashConfig(config: unknown): string {
  return createHash("sha256").update(JSON.stringify(config)).digest("hex");
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function migrateToolConfig(
  toolConfig: Record<string, unknown>,
  connectionId: string,
  mcp: Record<string, unknown>,
  displayName: string,
): Record<string, unknown> {
  const serverUrl = String(mcp.serverUrl ?? "");
  const transport: McpTransportType =
    mcp.transport === "sse" || serverUrl.toLowerCase().endsWith("/sse")
      ? "sse"
      : "streamable_http";
  const nextMcp: JsonObject = {
    connectionId,
    serverUrl,
    transport,
    ...(typeof mcp.prefix === "string" ? { prefix: mcp.prefix } : {}),
    ...(Array.isArray(mcp.includeTools) ? { includeTools: mcp.includeTools } : {}),
    ...(typeof mcp.requiresApproval === "boolean" ? { requiresApproval: mcp.requiresApproval } : {}),
  };
  return {
    ...toolConfig,
    ...(typeof toolConfig.displayName === "string" ? {} : { displayName }),
    mcp: nextMcp,
  };
}

export async function backfillLegacyMcpTools(
  db: Database,
  config: ServerConfig,
): Promise<LegacyMcpBackfillResult> {
  const secret = secretsKeyFor(config);
  const rows = await db.query<LegacyToolRow>(
    `select id, tenant_id, name, config
     from tools
     where kind = 'mcp' and connection_id is null
     order by created_at asc`,
  );
  const result: LegacyMcpBackfillResult = { migrated: 0, skipped: 0, connections: [] };
  for (const row of rows) {
    const toolConfig = asRecord(row.config);
    const mcp = asRecord(toolConfig.mcp);
    const serverUrl = typeof mcp.serverUrl === "string" ? mcp.serverUrl.trim() : "";
    if (!serverUrl) {
      result.skipped += 1;
      continue;
    }
    const headers = asRecord(mcp.headers);
    const headerEntries = Object.entries(headers).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    );
    const authorization = headerEntries.find(([key]) => key.toLowerCase() === "authorization");
    const authType: McpAuthType = authorization ? "bearer" : "none";
    const transport: McpTransportType =
      mcp.transport === "sse" || serverUrl.toLowerCase().endsWith("/sse")
        ? "sse"
        : "streamable_http";
    const connectionId = randomUUID();
    const connectionName = row.name;
    const credentials = headerEntries.length > 0 ? { headers: Object.fromEntries(headerEntries) } : {};
    const authConfig: JsonObject = {
      ...(typeof mcp.scope === "string" ? { scope: mcp.scope } : {}),
      ...(Array.isArray(mcp.includeTools) ? { includeTools: mcp.includeTools } : {}),
      ...(mcp.requiresApproval === true ? { requiresApproval: true } : {}),
      ...(headerEntries.length > 0 ? { headerNames: headerEntries.map(([key]) => key) } : {}),
      ...(typeof mcp.prefix === "string" ? { prefix: mcp.prefix } : {}),
    };
    await db.tx(async (client) => {
      const existing = await client.query<{ id: string }>(
        `select id from mcp_connections where tenant_id = $1 and name = $2`,
        [row.tenant_id, connectionName],
      );
      const id = existing.rows[0]?.id ?? connectionId;
      if (existing.rows.length === 0) {
        await client.query(
          `insert into mcp_connections(
             id, tenant_id, name, description, server_url, transport, auth_type,
             auth_config, encrypted_credentials, status, created_by
           ) values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, 'connected', 'migration')`,
          [
            id,
            row.tenant_id,
            connectionName,
            typeof toolConfig.description === "string" ? toolConfig.description : null,
            serverUrl,
            transport,
            authType,
            JSON.stringify(authConfig),
            Object.keys(credentials).length > 0 ? encryptMcpCredentials(secret, credentials) : null,
          ],
        );
      }
      const nextConfig = migrateToolConfig(toolConfig, id, mcp, row.name);
      await client.query(
        `update tools set connection_id = $3, config = $4::jsonb
         where id = $1 and tenant_id = $2`,
        [row.id, row.tenant_id, id, JSON.stringify(nextConfig)],
      );
      const versions = await client.query<{ id: string; version: number; config: Record<string, unknown> }>(
        `select id, version, config from tool_versions where tool_id = $1`,
        [row.id],
      );
      for (const version of versions.rows) {
        const versionConfig = migrateToolConfig(asRecord(version.config), id, mcp, row.name);
        await client.query(
          `update tool_versions set config = $2::jsonb, config_hash = $3 where id = $1`,
          [version.id, JSON.stringify(versionConfig), hashConfig(versionConfig)],
        );
      }
      result.migrated += 1;
      result.connections.push({ toolId: row.id, connectionId: id, name: connectionName });
    });
  }
  return result;
}

export interface LegacyMcpRollbackResult {
  rolledBack: number;
  tools: number;
}

function restoreLegacyToolConfig(
  toolConfig: Record<string, unknown>,
  headers: Record<string, string>,
): Record<string, unknown> {
  const mcp = asRecord(toolConfig.mcp);
  const restoredMcp: JsonObject = {
    ...mcp,
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
  };
  delete (restoredMcp as Record<string, unknown>).connectionId;
  return { ...toolConfig, mcp: restoredMcp };
}

export async function rollbackMigratedMcpConnections(
  db: Database,
  config: ServerConfig,
): Promise<LegacyMcpRollbackResult> {
  const secret = secretsKeyFor(config);
  const connections = await db.query<{
    id: string;
    tenant_id: string;
    encrypted_credentials: string | null;
  }>(
    `select id, tenant_id, encrypted_credentials
     from mcp_connections
     where created_by = 'migration'`,
  );
  const result: LegacyMcpRollbackResult = { rolledBack: 0, tools: 0 };
  for (const connection of connections) {
    const credentials = decryptMcpCredentials(secret, connection.encrypted_credentials);
    const headers = credentials.headers ?? {};
    const tools = await db.query<{ id: string; config: Record<string, unknown> }>(
      `select id, config from tools where connection_id = $1 and tenant_id = $2`,
      [connection.id, connection.tenant_id],
    );
    await db.tx(async (client) => {
      for (const tool of tools) {
        const toolConfig = restoreLegacyToolConfig(asRecord(tool.config), headers);
        await client.query(
          `update tools set connection_id = null, config = $2::jsonb where id = $1`,
          [tool.id, JSON.stringify(toolConfig)],
        );
        const versions = await client.query<{ id: string; config: Record<string, unknown> }>(
          `select id, config from tool_versions where tool_id = $1`,
          [tool.id],
        );
        for (const version of versions.rows) {
          const versionConfig = restoreLegacyToolConfig(asRecord(version.config), headers);
          await client.query(
            `update tool_versions set config = $2::jsonb, config_hash = $3 where id = $1`,
            [version.id, JSON.stringify(versionConfig), hashConfig(versionConfig)],
          );
        }
        result.tools += 1;
      }
      await client.query(
        `delete from mcp_connections where id = $1 and tenant_id = $2`,
        [connection.id, connection.tenant_id],
      );
    });
    result.rolledBack += 1;
  }
  return result;
}
