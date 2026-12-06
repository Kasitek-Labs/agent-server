import { createHash, randomUUID } from "node:crypto";
import { auth as oauthAuth } from "@modelcontextprotocol/sdk/client/auth.js";
import type { JsonObject, JsonSchema } from "kasitek-agent-runtime";
import type { Database } from "../../../db/src/db.js";
import type { ToolConfig } from "../../../contracts/src/types.js";
import type { ServerConfig } from "../config.js";
import type { ServerTracer } from "../telemetry.js";
import { resolveMcpConfig } from "../config.js";
import { secretsKeyFor } from "../providers.js";
import { catalogueEntry, MCP_CATALOGUE } from "./catalogue.js";
import { decryptMcpCredentials, encryptMcpCredentials } from "./crypto.js";
import {
  McpAuthRequired,
  McpClientRegistrationRequired,
  McpConnectionDisabled,
  McpConnectionLimit,
  McpDiscoveryError,
  McpError,
} from "./errors.js";
import { McpOAuthProvider, mcpClientMetadataUrl, mcpOAuthCallbackUrl } from "./oauth-provider.js";
import { McpSdkTransport } from "./transport.js";
import type {
  McpAuthType,
  McpCatalogueEntry,
  McpConnectionInput,
  McpConnectionPatch,
  McpConnectionRow,
  McpConnectionStatus,
  McpConnectionToolRow,
  McpConnectionToolView,
  McpConnectionView,
  McpCredentials,
  McpOAuthCallbackResult,
  McpOAuthStartResult,
  McpToolDescriptor,
  McpTransportType,
} from "./types.js";
import { assertMcpUrlAllowed, createGuardedFetch } from "./url.js";

export interface McpConnectionServiceOptions {
  fetch?: typeof fetch;
  tracer?: ServerTracer;
}

interface McpCatalogueView extends McpCatalogueEntry {
  connection: McpConnectionView | null;
}

interface McpHealth {
  status: "ok" | "degraded";
  connections: Record<string, number>;
  failing: number;
}

const EMPTY_SCHEMA: JsonSchema = { type: "object", properties: {} };

function connectionSlug(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 32);
  return slug || "mcp";
}

function hashToolConfig(schema: JsonSchema, config: JsonObject): string {
  return createHash("sha256").update(JSON.stringify({ schema, config })).digest("hex");
}

function sanitizeHeaderValue(value: string): string {
  if (/[\r\n]/.test(value)) throw new McpError("MCP_INVALID_HEADER", "Header values may not contain newlines");
  return value;
}

function validateHeaders(headers: Record<string, string> | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(name)) {
      throw new McpError("MCP_INVALID_HEADER", `Invalid request header name: ${name}`);
    }
    result[name] = sanitizeHeaderValue(String(value));
  }
  return result;
}

function validateIcon(iconData: string | undefined | null): string | null {
  if (!iconData) return null;
  if (!/^data:image\/(png|jpeg|webp);base64,/.test(iconData)) {
    throw new McpError("MCP_INVALID_ICON", "Icons must be PNG, JPEG, or WebP data URLs");
  }
  if (iconData.length > 20_000) {
    throw new McpError("MCP_INVALID_ICON", "Icons must be 10 KB or smaller");
  }
  return iconData;
}

function asAuthConfig(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {};
}

function mapTool(row: McpConnectionToolRow): McpConnectionToolView {
  return {
    name: row.name,
    title: row.title,
    description: row.description,
    input_schema: row.input_schema,
    output_schema: row.output_schema,
    annotations: row.annotations,
    security_schemes: row.security_schemes,
  };
}

export class McpConnectionService {
  private readonly cfg;
  private readonly secret: string;
  private readonly fetchImpl: typeof fetch;
  private readonly tracer?: ServerTracer;
  private readonly refreshLocks = new Map<string, Promise<void>>();

  constructor(
    private readonly db: Database,
    private readonly config: ServerConfig,
    private readonly options: McpConnectionServiceOptions = {},
  ) {
    this.cfg = resolveMcpConfig(config);
    this.secret = secretsKeyFor(config);
    this.fetchImpl = options.fetch ?? fetch;
    this.tracer = options.tracer;
  }

  get enabled(): boolean {
    return this.cfg.enabled;
  }

  get catalogueEnabled(): boolean {
    return this.cfg.catalogueEnabled;
  }

  async catalogue(tenantId: string): Promise<McpCatalogueView[]> {
    if (!this.cfg.catalogueEnabled) return [];
    const connections = await this.list(tenantId);
    return MCP_CATALOGUE.map((entry) => ({
      ...entry,
      connection: connections.find((connection) => connection.catalogue_id === entry.id) ?? null,
    }));
  }

  async list(tenantId: string): Promise<McpConnectionView[]> {
    const rows = await this.db.query<McpConnectionRow & { tool_count: number }>(
      `select c.*,
         (select count(*)::int from mcp_connection_tools t where t.connection_id = c.id) as tool_count
       from mcp_connections c
       where c.tenant_id = $1
       order by c.name asc`,
      [tenantId],
    );
    return rows.map((row) => this.toView(row, row.tool_count));
  }

  async get(tenantId: string, id: string): Promise<McpConnectionView | undefined> {
    const row = await this.getRow(tenantId, id);
    if (!row) return undefined;
    const tools = await this.db.query<McpConnectionToolRow>(
      `select * from mcp_connection_tools where connection_id = $1 order by name asc`,
      [id],
    );
    return this.toView(row, tools.length, tools.map(mapTool));
  }

  async create(
    tenantId: string,
    principalId: string,
    input: McpConnectionInput,
  ): Promise<McpConnectionView> {
    if (!this.cfg.enabled) throw new McpError("MCP_DISABLED", "MCP connections are disabled on this server", 404);
    const count = await this.db.one<{ count: string }>(
      `select count(*)::text as count from mcp_connections where tenant_id = $1`,
      [tenantId],
    );
    if (Number(count?.count ?? 0) >= this.cfg.maxConnectionsPerTenant) {
      throw new McpConnectionLimit(this.cfg.maxConnectionsPerTenant);
    }
    const entry = input.catalogueId ? catalogueEntry(input.catalogueId) : undefined;
    if (input.catalogueId && !entry) throw new McpError("MCP_CATALOGUE_NOT_FOUND", "Catalogue entry not found", 404);
    const name = input.name?.trim();
    if (!name) throw new McpError("MCP_INVALID_CONNECTION", "Name is required");
    const serverUrl = (input.serverUrl || entry?.serverUrl || "").trim();
    if (!serverUrl) throw new McpError("MCP_INVALID_CONNECTION", "Server URL is required");
    await assertMcpUrlAllowed(serverUrl, { allowPrivateUrls: this.cfg.allowPrivateUrls });
    const existing = await this.db.one(
      `select 1 from mcp_connections where tenant_id = $1 and lower(name) = lower($2)`,
      [tenantId, name],
    );
    if (existing) throw new McpError("MCP_NAME_TAKEN", "A connection with that name already exists", 409);
    const authType: McpAuthType = input.authType ?? entry?.auth ?? "none";
    const headers = validateHeaders(input.headers);
    if (input.token) headers.Authorization = `Bearer ${input.token}`;
    if (authType === "oauth" && Object.keys(headers).some((key) => key.toLowerCase() === "authorization")) {
      throw new McpError("MCP_INVALID_HEADER", "OAuth connections manage the Authorization header automatically");
    }
    const transport: McpTransportType =
      input.transport ?? (serverUrl.toLowerCase().endsWith("/sse") ? "sse" : "streamable_http");
    const iconData = validateIcon(input.iconData);
    const scope = input.scope?.trim() || entry?.scopes?.join(" ") || undefined;
    const client = input.clientId
      ? {
          client_id: input.clientId.trim(),
          ...(input.clientSecret ? { client_secret: input.clientSecret } : {}),
        }
      : undefined;
    const credentials: McpCredentials = {
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      ...(client ? { client } : {}),
    };
    const authConfig: JsonObject = {
      ...(scope ? { scope } : {}),
      ...(input.clientId ? { clientId: input.clientId.trim() } : {}),
      ...(entry ? { registration: entry.registration } : {}),
      ...(input.requiresApproval ? { requiresApproval: true } : {}),
      ...(input.includeTools?.length ? { includeTools: input.includeTools } : {}),
      ...(input.risk ? { risk: input.risk } : {}),
      ...(Object.keys(headers).length > 0 ? { headerNames: Object.keys(headers) } : {}),
    };
    const id = randomUUID();
    await this.db.query(
      `insert into mcp_connections(
         id, tenant_id, catalogue_id, name, description, icon_data, server_url,
         transport, auth_type, auth_config, encrypted_credentials, status, created_by
       ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, 'pending', $12)`,
      [
        id,
        tenantId,
        input.catalogueId ?? null,
        name,
        input.description?.trim() || null,
        iconData,
        serverUrl,
        transport,
        authType,
        JSON.stringify(authConfig),
        Object.keys(credentials).length > 0 ? encryptMcpCredentials(this.secret, credentials) : null,
        principalId,
      ],
    );
    if (authType !== "oauth") {
      await this.discover(tenantId, id).catch(async (error) => {
        await this.setStatus(tenantId, id, "error", error instanceof Error ? error.message : String(error));
      });
    }
    return (await this.get(tenantId, id))!;
  }

  async update(tenantId: string, id: string, patch: McpConnectionPatch): Promise<McpConnectionView | undefined> {
    const row = await this.getRow(tenantId, id);
    if (!row) return undefined;
    const name = patch.name?.trim() || row.name;
    if (name !== row.name) {
      const existing = await this.db.one(
        `select 1 from mcp_connections where tenant_id = $1 and lower(name) = lower($2) and id <> $3`,
        [tenantId, name, id],
      );
      if (existing) throw new McpError("MCP_NAME_TAKEN", "A connection with that name already exists", 409);
    }
    const authConfig = asAuthConfig(row.auth_config);
    if (patch.requiresApproval !== undefined) {
      if (patch.requiresApproval) authConfig.requiresApproval = true;
      else delete authConfig.requiresApproval;
    }
    if (patch.includeTools !== undefined) {
      if (patch.includeTools.length > 0) authConfig.includeTools = patch.includeTools;
      else delete authConfig.includeTools;
    }
    if (patch.risk !== undefined) {
      if (patch.risk) authConfig.risk = patch.risk;
      else delete authConfig.risk;
    }
    await this.db.query(
      `update mcp_connections
       set name = $3, description = $4, icon_data = $5, auth_config = $6::jsonb, updated_at = now()
       where id = $1 and tenant_id = $2`,
      [
        id,
        tenantId,
        name,
        patch.description !== undefined ? patch.description.trim() || null : row.description,
        patch.iconData !== undefined ? validateIcon(patch.iconData) : row.icon_data,
        JSON.stringify(authConfig),
      ],
    );
    const updated = await this.getRow(tenantId, id);
    if (updated) await this.materializeTool(tenantId, updated);
    return this.get(tenantId, id);
  }

  async delete(tenantId: string, id: string): Promise<{ deleted: boolean; disabled: boolean; references: number }> {
    const row = await this.getRow(tenantId, id);
    if (!row) throw new McpError("MCP_NOT_FOUND", "MCP connection not found", 404);
    const refs = await this.db.one<{ count: string }>(
      `select count(*)::text as count
       from agent_version_tools avt
       join tools t on t.id = avt.tool_id
       where t.connection_id = $1 and t.tenant_id = $2`,
      [id, tenantId],
    );
    const references = Number(refs?.count ?? 0);
    if (references > 0) {
      await this.setStatus(tenantId, id, "disabled", "Connection disabled while it is still attached to an agent");
      return { deleted: false, disabled: true, references };
    }
    await this.db.query(`delete from mcp_connections where id = $1 and tenant_id = $2`, [id, tenantId]);
    return { deleted: true, disabled: false, references: 0 };
  }

  async discover(tenantId: string, id: string): Promise<McpConnectionView> {
    const row = await this.getRow(tenantId, id);
    if (!row) throw new McpError("MCP_NOT_FOUND", "MCP connection not found", 404);
    if (row.status === "disabled") throw new McpConnectionDisabled();
    const transport = await this.transportFor(row);
    try {
      const tools = await transport.listTools();
      await this.replaceTools(row, tools);
      await this.materializeTool(tenantId, row);
      await this.setStatus(tenantId, id, "connected", null);
      return (await this.get(tenantId, id))!;
    } catch (error) {
      const auth = error instanceof McpAuthRequired;
      await this.setStatus(
        tenantId,
        id,
        auth ? "needs_auth" : "error",
        error instanceof Error ? error.message : String(error),
      );
      if (auth) throw error;
      throw error instanceof McpDiscoveryError
        ? error
        : new McpDiscoveryError(error instanceof Error ? error.message : String(error));
    } finally {
      await transport.close();
    }
  }

  async startOAuth(
    tenantId: string,
    principalId: string,
    id: string,
  ): Promise<McpOAuthStartResult> {
    const row = await this.getRow(tenantId, id);
    if (!row) throw new McpError("MCP_NOT_FOUND", "MCP connection not found", 404);
    if (row.auth_type !== "oauth") throw new McpError("MCP_NOT_OAUTH", "This connection does not use OAuth");
    if (row.status === "disabled") throw new McpConnectionDisabled();
    const provider = new McpOAuthProvider(this.db, this.config, row, {
      mode: "interactive",
      principalId,
    });
    const guardedFetch = createGuardedFetch(
      { allowPrivateUrls: this.cfg.allowPrivateUrls },
      this.fetchImpl,
    );
    try {
      const result = await oauthAuth(provider, {
        serverUrl: row.server_url,
        fetchFn: guardedFetch,
      });
      if (result === "AUTHORIZED") {
        const connection = await this.discover(tenantId, id);
        return { connection, status: "connected" };
      }
      if (!provider.authorizationUrl) {
        throw new McpError("MCP_OAUTH_REDIRECT_FAILED", "The MCP server did not return an authorization URL", 502);
      }
      return {
        connection: (await this.get(tenantId, id))!,
        authorizationUrl: provider.authorizationUrl,
        status: "authorization_required",
      };
    } catch (error) {
      if (error instanceof McpAuthRequired) throw error;
      const message = error instanceof Error ? error.message : String(error);
      await this.setStatus(tenantId, id, "error", message);
      if (/registration|client information|invalid_client|client_id/i.test(message) && !row.auth_config.clientId) {
        throw new McpClientRegistrationRequired(
          "This MCP server requires an OAuth client ID and secret. Add them under advanced OAuth settings.",
          { serverUrl: row.server_url, callbackUrl: mcpOAuthCallbackUrl(this.config) },
        );
      }
      throw new McpError("MCP_OAUTH_START_FAILED", message, 502);
    }
  }

  async finishOAuth(state: string, code: string, iss?: string): Promise<McpOAuthCallbackResult> {
    const row = await this.db.one<{
      tenant_id: string;
      connection_id: string;
      code_verifier: string;
      expires_at: Date;
      expected_issuer: string | null;
      issuer_required: boolean;
    }>(
      `select tenant_id, connection_id, code_verifier, expires_at,
              expected_issuer, issuer_required
       from mcp_oauth_states where state = $1`,
      [state],
    );
    if (!row) throw new McpError("MCP_OAUTH_STATE_NOT_FOUND", "OAuth state was not found or was already used", 400);
    if (row.expires_at.getTime() <= Date.now()) {
      await this.db.query(`delete from mcp_oauth_states where state = $1`, [state]);
      throw new McpError("MCP_OAUTH_STATE_EXPIRED", "OAuth state has expired; start the connection again", 400);
    }
    if (row.issuer_required && !iss) {
      throw new McpError("MCP_OAUTH_ISSUER_REQUIRED", "The authorization response is missing the issuer", 400);
    }
    if (iss && row.expected_issuer && iss !== row.expected_issuer) {
      throw new McpError("MCP_OAUTH_ISSUER_MISMATCH", "The authorization response issuer does not match", 400);
    }
    await this.db.query(`delete from mcp_oauth_states where state = $1`, [state]);
    const connection = await this.getRow(row.tenant_id, row.connection_id);
    if (!connection) throw new McpError("MCP_NOT_FOUND", "MCP connection not found", 404);
    const provider = new McpOAuthProvider(this.db, this.config, connection, {
      mode: "interactive",
      state,
      codeVerifierOverride: row.code_verifier,
    });
    const guardedFetch = createGuardedFetch(
      { allowPrivateUrls: this.cfg.allowPrivateUrls },
      this.fetchImpl,
    );
    try {
      await oauthAuth(provider, {
        serverUrl: connection.server_url,
        authorizationCode: code,
        fetchFn: guardedFetch,
      });
      await this.discover(row.tenant_id, row.connection_id);
      return {
        tenantId: row.tenant_id,
        connectionId: row.connection_id,
        connectionName: connection.name,
      };
    } catch (error) {
      await this.setStatus(
        row.tenant_id,
        row.connection_id,
        "needs_auth",
        error instanceof Error ? error.message : String(error),
      );
      throw error instanceof McpError
        ? error
        : new McpError("MCP_OAUTH_CALLBACK_FAILED", error instanceof Error ? error.message : String(error), 502);
    }
  }

  async updateOAuthClient(
    tenantId: string,
    id: string,
    input: { clientId?: string; clientSecret?: string; scope?: string },
  ): Promise<McpConnectionView | undefined> {
    const row = await this.getRow(tenantId, id);
    if (!row) return undefined;
    if (row.auth_type !== "oauth") throw new McpError("MCP_NOT_OAUTH", "This connection does not use OAuth");
    const credentials = decryptMcpCredentials(this.secret, row.encrypted_credentials);
    const authConfig = asAuthConfig(row.auth_config);
    if (input.clientId?.trim()) {
      const existingSecret = credentials.client?.client_secret;
      credentials.client = {
        client_id: input.clientId.trim(),
        ...(input.clientSecret ? { client_secret: input.clientSecret } : existingSecret ? { client_secret: existingSecret } : {}),
      };
      authConfig.clientId = input.clientId.trim();
    } else if (input.clientSecret) {
      if (!credentials.client?.client_id) {
        throw new McpError("MCP_CLIENT_ID_REQUIRED", "Enter a client ID with the client secret");
      }
      credentials.client = { ...credentials.client, client_secret: input.clientSecret };
    }
    if (input.scope !== undefined) {
      if (input.scope.trim()) authConfig.scope = input.scope.trim();
      else delete authConfig.scope;
    }
    delete authConfig.discovery;
    await this.db.query(
      `update mcp_connections
       set encrypted_credentials = $3, auth_config = $4::jsonb, status = 'pending',
           last_error = null, updated_at = now()
       where id = $1 and tenant_id = $2`,
      [id, tenantId, encryptMcpCredentials(this.secret, credentials), JSON.stringify(authConfig)],
    );
    return this.get(tenantId, id);
  }

  async disconnect(tenantId: string, id: string): Promise<McpConnectionView | undefined> {
    const row = await this.getRow(tenantId, id);
    if (!row) return undefined;
    const credentials = decryptMcpCredentials(this.secret, row.encrypted_credentials);
    const authConfig = asAuthConfig(row.auth_config);
    if (row.auth_type === "oauth") {
      delete credentials.tokens;
      delete credentials.client;
      delete authConfig.discovery;
    } else if (row.auth_type === "bearer") {
      delete credentials.headers;
    }
    const encrypted =
      Object.keys(credentials).length > 0 ? encryptMcpCredentials(this.secret, credentials) : null;
    await this.db.query(
      `update mcp_connections
       set encrypted_credentials = $3, auth_config = $4::jsonb, status = 'needs_auth',
           last_error = null, updated_at = now()
       where id = $1 and tenant_id = $2`,
      [id, tenantId, encrypted, JSON.stringify(authConfig)],
    );
    await this.db.query(`delete from mcp_oauth_states where connection_id = $1 and tenant_id = $2`, [id, tenantId]);
    return this.get(tenantId, id);
  }

  async health(tenantId: string): Promise<McpHealth> {
    const rows = await this.db.query<{ status: string; count: string }>(
      `select status, count(*)::text as count from mcp_connections where tenant_id = $1 group by status`,
      [tenantId],
    );
    const connections: Record<string, number> = {};
    for (const row of rows) connections[row.status] = Number(row.count);
    const failing = (connections.error ?? 0) + (connections.needs_auth ?? 0);
    return { status: failing > 0 ? "degraded" : "ok", connections, failing };
  }

  async resolveToolTransport(
    tenantId: string,
    connectionId: string,
  ): Promise<{ transport: McpSdkTransport; close: () => Promise<void> }> {
    const row = await this.getRow(tenantId, connectionId);
    if (!row) throw new McpError("MCP_NOT_FOUND", "MCP connection not found", 404);
    if (row.status === "disabled") throw new McpConnectionDisabled();
    const transport = await this.transportFor(row, { mode: "run" });
    return { transport, close: () => transport.close() };
  }

  clientMetadataDocument(): JsonObject | undefined {
    const clientId = mcpClientMetadataUrl(this.config);
    if (!clientId) return undefined;
    const baseUrl = (this.config.publicBaseUrl ?? "").replace(/\/$/, "");
    return {
      client_id: clientId,
      client_name: "KasiTek Agent Server",
      client_uri: baseUrl,
      redirect_uris: [mcpOAuthCallbackUrl(this.config)],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
  }

  async resolveToolConfig(
    tenantId: string,
    tool: ToolConfig,
  ): Promise<{ transport?: McpSdkTransport; close: () => Promise<void> }> {
    if (tool.kind !== "mcp") return { close: async () => undefined };
    const mcp = tool.mcp as { connectionId?: string } | undefined;
    if (!mcp?.connectionId) return { close: async () => undefined };
    const resolved = await this.resolveToolTransport(tenantId, mcp.connectionId);
    return { transport: resolved.transport, close: resolved.close };
  }

  private async getRow(tenantId: string, id: string): Promise<McpConnectionRow | undefined> {
    return this.db.one<McpConnectionRow>(
      `select * from mcp_connections where id = $1 and tenant_id = $2`,
      [id, tenantId],
    );
  }

  private toView(row: McpConnectionRow, toolCount: number, tools?: McpConnectionToolView[]): McpConnectionView {
    return {
      id: row.id,
      catalogue_id: row.catalogue_id,
      name: row.name,
      description: row.description,
      icon_data: row.icon_data,
      server_url: row.server_url,
      transport: row.transport,
      auth_type: row.auth_type,
      auth_config: asAuthConfig(row.auth_config),
      status: row.status,
      last_error: row.last_error,
      created_by: row.created_by,
      created_at: row.created_at,
      updated_at: row.updated_at,
      tool_count: toolCount,
      ...(tools ? { tools } : {}),
    };
  }

  private async transportFor(
    row: McpConnectionRow,
    options: { mode?: "interactive" | "run"; state?: string; principalId?: string } = {},
  ): Promise<McpSdkTransport> {
    const current = await this.refreshIfNeeded(row);
    const credentials = decryptMcpCredentials(this.secret, current.encrypted_credentials);
    const headers = credentials.headers ?? {};
    const authProvider =
      current.auth_type === "oauth"
        ? new McpOAuthProvider(this.db, this.config, current, {
            mode: options.mode ?? "run",
            ...(options.state ? { state: options.state } : {}),
            ...(options.principalId ? { principalId: options.principalId } : {}),
          })
        : undefined;
    return new McpSdkTransport({
      connectionId: current.id,
      serverUrl: current.server_url,
      transport: current.transport,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      ...(authProvider ? { authProvider } : {}),
      fetch: createGuardedFetch({ allowPrivateUrls: this.cfg.allowPrivateUrls }, this.fetchImpl),
      timeoutMs: this.cfg.requestTimeoutMs,
      cacheTtlMs: this.cfg.discoveryCacheTtlMs,
      ...(this.tracer ? { tracer: this.tracer } : {}),
    });
  }

  private async refreshIfNeeded(row: McpConnectionRow): Promise<McpConnectionRow> {
    if (row.auth_type !== "oauth") return row;
    const credentials = decryptMcpCredentials(this.secret, row.encrypted_credentials);
    const tokens = credentials.tokens;
    if (
      !tokens?.expires_at ||
      !tokens.refresh_token ||
      tokens.expires_at > Date.now() + 5 * 60 * 1000
    ) {
      return row;
    }
    const key = `${row.tenant_id}:${row.id}`;
    let lock = this.refreshLocks.get(key);
    if (!lock) {
      lock = (async () => {
        const provider = new McpOAuthProvider(this.db, this.config, row, { mode: "run" });
        const guardedFetch = createGuardedFetch(
          { allowPrivateUrls: this.cfg.allowPrivateUrls },
          this.fetchImpl,
        );
        await oauthAuth(provider, { serverUrl: row.server_url, fetchFn: guardedFetch });
      })().finally(() => this.refreshLocks.delete(key));
      this.refreshLocks.set(key, lock);
    }
    try {
      await lock;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.setStatus(row.tenant_id, row.id, "needs_auth", message);
      throw error instanceof McpAuthRequired
        ? error
        : new McpAuthRequired(`MCP authorization expired: ${message}`, row.id);
    }
    return (await this.getRow(row.tenant_id, row.id)) ?? row;
  }

  private async replaceTools(row: McpConnectionRow, tools: readonly McpToolDescriptor[]): Promise<void> {
    const byName = new Map<string, McpToolDescriptor>();
    for (const tool of tools) byName.set(tool.name, tool);
    await this.db.tx(async (client) => {
      await client.query(`delete from mcp_connection_tools where connection_id = $1`, [row.id]);
      for (const tool of byName.values()) {
        await client.query(
          `insert into mcp_connection_tools(
             connection_id, name, title, description, input_schema, output_schema,
             annotations, security_schemes
           ) values ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb, $8::jsonb)`,
          [
            row.id,
            tool.name,
            tool.title ?? null,
            tool.description ?? null,
            JSON.stringify(tool.inputSchema ?? EMPTY_SCHEMA),
            tool.outputSchema ? JSON.stringify(tool.outputSchema) : null,
            JSON.stringify(tool.annotations ?? {}),
            JSON.stringify(tool.securitySchemes ?? []),
          ],
        );
      }
    });
  }

  private async uniqueToolName(tenantId: string, base: string, connectionId: string): Promise<string> {
    let candidate = base;
    let suffix = 2;
    for (;;) {
      const existing = await this.db.one<{ id: string }>(
        `select id from tools where tenant_id = $1 and name = $2 and connection_id <> $3`,
        [tenantId, candidate, connectionId],
      );
      if (!existing) return candidate;
      candidate = `${base}_${suffix}`;
      suffix += 1;
    }
  }

  private async materializeTool(tenantId: string, connection: McpConnectionRow): Promise<string> {
    const authConfig = asAuthConfig(connection.auth_config);
    const includeTools = Array.isArray(authConfig.includeTools)
      ? authConfig.includeTools.filter((item): item is string => typeof item === "string")
      : undefined;
    const requiresApproval = authConfig.requiresApproval === true;
    const risk = typeof authConfig.risk === "string" ? authConfig.risk : undefined;
    const slug = connectionSlug(connection.name);
    const toolName = await this.uniqueToolName(tenantId, `mcp_${slug}`, connection.id);
    const prefix = `${toolName}__`;
    const toolConfig: JsonObject = {
      description: connection.description ?? connection.name,
      displayName: connection.name,
      ...(risk ? { risk } : {}),
      mcp: {
        connectionId: connection.id,
        serverUrl: connection.server_url,
        transport: connection.transport,
        prefix,
        ...(includeTools?.length ? { includeTools } : {}),
        ...(requiresApproval ? { requiresApproval: true } : {}),
      },
    };
    const configHash = hashToolConfig(EMPTY_SCHEMA, toolConfig);
    const existing = await this.db.one<{ id: string }>(
      `select id from tools where connection_id = $1 and tenant_id = $2`,
      [connection.id, tenantId],
    );
    if (!existing) {
      const toolId = randomUUID();
      const versionId = randomUUID();
      await this.db.tx(async (client) => {
        await client.query(
          `insert into tools(id, tenant_id, name, kind, schema, config, connection_id)
           values ($1, $2, $3, 'mcp', $4::jsonb, $5::jsonb, $6)`,
          [toolId, tenantId, toolName, JSON.stringify(EMPTY_SCHEMA), JSON.stringify(toolConfig), connection.id],
        );
        await client.query(
          `insert into tool_versions(id, tool_id, version, schema, config, config_hash)
           values ($1, $2, 1, $3::jsonb, $4::jsonb, $5)`,
          [versionId, toolId, JSON.stringify(EMPTY_SCHEMA), JSON.stringify(toolConfig), configHash],
        );
      });
      return toolId;
    }
    await this.db.query(
      `update tools set name = $2, config = $3::jsonb where id = $1`,
      [existing.id, toolName, JSON.stringify(toolConfig)],
    );
    const latest = await this.db.one<{ version: number; config_hash: string }>(
      `select version, config_hash from tool_versions where tool_id = $1 order by version desc limit 1`,
      [existing.id],
    );
    if (!latest || latest.config_hash !== configHash) {
      await this.db.query(
        `insert into tool_versions(id, tool_id, version, schema, config, config_hash)
         values ($1, $2, $3, $4::jsonb, $5::jsonb, $6)`,
        [randomUUID(), existing.id, (latest?.version ?? 0) + 1, JSON.stringify(EMPTY_SCHEMA), JSON.stringify(toolConfig), configHash],
      );
    }
    return existing.id;
  }

  private async setStatus(
    tenantId: string,
    id: string,
    status: McpConnectionStatus,
    lastError: string | null,
  ): Promise<void> {
    await this.db.query(
      `update mcp_connections set status = $3, last_error = $4, updated_at = now()
       where id = $1 and tenant_id = $2`,
      [id, tenantId, status, lastError],
    );
  }
}

export function createMcpConnectionService(
  db: Database,
  config: ServerConfig,
  options: McpConnectionServiceOptions = {},
): McpConnectionService {
  return new McpConnectionService(db, config, options);
}
