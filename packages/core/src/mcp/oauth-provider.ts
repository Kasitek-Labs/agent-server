import { randomBytes } from "node:crypto";
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthDiscoveryState } from "@modelcontextprotocol/sdk/client/auth.js";
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import type { Database } from "../../../db/src/db.js";
import type { ServerConfig } from "../config.js";
import { secretsKeyFor } from "../providers.js";
import { decryptMcpCredentials, encryptMcpCredentials } from "./crypto.js";
import { McpAuthRequired } from "./errors.js";
import type { JsonObject } from "@kasitek/agent-runtime";
import type { McpConnectionRow, McpCredentials } from "./types.js";

export interface McpOAuthProviderOptions {
  mode: "interactive" | "run";
  principalId?: string;
  state?: string;
  codeVerifierOverride?: string;
}

function baseUrlFor(config: ServerConfig): string {
  return (config.publicBaseUrl ?? `http://localhost:${config.port}`).replace(/\/$/, "");
}

export function mcpOAuthCallbackUrl(config: ServerConfig): string {
  return `${baseUrlFor(config)}/v1/mcp/oauth/callback`;
}

export function mcpClientMetadataUrl(config: ServerConfig): string | undefined {
  const baseUrl = baseUrlFor(config);
  return baseUrl.startsWith("https://") ? `${baseUrl}/oauth/client-metadata.json` : undefined;
}

export class McpOAuthProvider implements OAuthClientProvider {
  private readonly secret: string;
  private credentials: McpCredentials;
  private authConfig: JsonObject;
  private lastDiscoveryState?: OAuthDiscoveryState;
  private pendingState?: string;
  authorizationUrl?: string;

  constructor(
    private readonly db: Database,
    private readonly config: ServerConfig,
    private connection: McpConnectionRow,
    private readonly options: McpOAuthProviderOptions,
  ) {
    this.secret = secretsKeyFor(config);
    this.credentials = decryptMcpCredentials(this.secret, connection.encrypted_credentials);
    this.authConfig = connection.auth_config ?? {};
    this.lastDiscoveryState = this.authConfig.discovery as OAuthDiscoveryState | undefined;
  }

  get redirectUrl(): string {
    return mcpOAuthCallbackUrl(this.config);
  }

  get clientMetadataUrl(): string | undefined {
    return mcpClientMetadataUrl(this.config);
  }

  get clientMetadata(): OAuthClientMetadata {
    const baseUrl = baseUrlFor(this.config);
    const scope = typeof this.authConfig.scope === "string" ? this.authConfig.scope : undefined;
    return {
      client_name: "KasiTek Agent Server",
      client_uri: baseUrl,
      redirect_uris: [this.redirectUrl],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      ...(scope ? { scope } : {}),
    };
  }

  async state(): Promise<string> {
    const state = randomBytes(24).toString("base64url");
    const expectedIssuer =
      this.lastDiscoveryState?.authorizationServerMetadata?.issuer ??
      this.lastDiscoveryState?.authorizationServerUrl;
    const scope = typeof this.authConfig.scope === "string" ? this.authConfig.scope : undefined;
    const resource = this.lastDiscoveryState?.resourceMetadata?.resource;
    const metadata = this.lastDiscoveryState?.authorizationServerMetadata as
      | Record<string, unknown>
      | undefined;
    const issuerRequired = metadata?.authorization_response_iss_parameter_supported === true;
    await this.db.query(
      `insert into mcp_oauth_states(
         state, tenant_id, connection_id, principal_id, code_verifier,
         redirect_uri, expected_issuer, issuer_required, scopes, resource, expires_at
       ) values ($1, $2, $3, $4, '', $5, $6, $7, $8, $9, now() + interval '10 minutes')`,
      [
        state,
        this.connection.tenant_id,
        this.connection.id,
        this.options.principalId ?? this.connection.created_by ?? "system",
        this.redirectUrl,
        expectedIssuer ?? null,
        issuerRequired,
        scope ?? null,
        resource ?? null,
      ],
    );
    this.pendingState = state;
    return state;
  }

  async saveCodeVerifier(codeVerifier: string): Promise<void> {
    const state = this.pendingState ?? this.options.state;
    if (!state) throw new Error("no pending OAuth state");
    await this.db.query(
      `update mcp_oauth_states set code_verifier = $2 where state = $1`,
      [state, codeVerifier],
    );
  }

  async codeVerifier(): Promise<string> {
    if (this.options.codeVerifierOverride !== undefined) return this.options.codeVerifierOverride;
    if (!this.options.state) throw new Error("no OAuth state");
    const row = await this.db.one<{ code_verifier: string; expires_at: Date }>(
      `select code_verifier, expires_at from mcp_oauth_states
       where state = $1 and tenant_id = $2 and connection_id = $3`,
      [this.options.state, this.connection.tenant_id, this.connection.id],
    );
    if (!row) throw new Error("OAuth state was not found");
    if (row.expires_at.getTime() <= Date.now()) throw new Error("OAuth state has expired");
    return row.code_verifier;
  }

  clientInformation(): OAuthClientInformationMixed | undefined {
    return this.credentials.client as OAuthClientInformationMixed | undefined;
  }

  async saveClientInformation(clientInformation: OAuthClientInformationMixed): Promise<void> {
    this.credentials = {
      ...this.credentials,
      client: clientInformation as McpCredentials["client"],
    };
    if (typeof clientInformation.client_id === "string") {
      this.authConfig = { ...this.authConfig, clientId: clientInformation.client_id };
    }
    await this.persist();
  }

  tokens(): OAuthTokens | undefined {
    const tokens = this.credentials.tokens;
    if (!tokens?.access_token) return undefined;
    return {
      access_token: tokens.access_token,
      token_type: tokens.token_type ?? "Bearer",
      ...(tokens.expires_at
        ? { expires_in: Math.max(0, Math.floor((tokens.expires_at - Date.now()) / 1000)) }
        : {}),
      ...(tokens.refresh_token ? { refresh_token: tokens.refresh_token } : {}),
      ...(tokens.scope ? { scope: tokens.scope } : {}),
      ...(tokens.issuer ? { issuer: tokens.issuer } : {}),
    };
  }

  async saveTokens(tokens: OAuthTokens): Promise<void> {
    const expiresAt = tokens.expires_in ? Date.now() + tokens.expires_in * 1000 : undefined;
    this.credentials = {
      ...this.credentials,
      tokens: {
        access_token: tokens.access_token,
        ...(tokens.token_type ? { token_type: tokens.token_type } : {}),
        ...(tokens.expires_in ? { expires_in: tokens.expires_in } : {}),
        ...(expiresAt ? { expires_at: expiresAt } : {}),
        ...(tokens.refresh_token ? { refresh_token: tokens.refresh_token } : {}),
        ...(tokens.scope ? { scope: tokens.scope } : {}),
        ...(tokens.issuer ? { issuer: tokens.issuer } : {}),
      },
    };
    await this.persist();
  }

  async saveDiscoveryState(state: OAuthDiscoveryState): Promise<void> {
    this.lastDiscoveryState = state;
    this.authConfig = { ...this.authConfig, discovery: state as unknown as JsonObject };
    await this.persist();
  }

  discoveryState(): OAuthDiscoveryState | undefined {
    return this.lastDiscoveryState;
  }

  async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
    if (this.options.mode === "run") {
      throw new McpAuthRequired(
        "This MCP connection needs to be authorized before it can be used",
        this.connection.id,
      );
    }
    this.authorizationUrl = authorizationUrl.toString();
  }

  async invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): Promise<void> {
    if (scope === "all" || scope === "tokens") {
      this.credentials = { ...this.credentials, tokens: undefined };
    }
    if (scope === "all" || scope === "client") {
      this.credentials = { ...this.credentials, client: undefined };
    }
    if (scope === "all" || scope === "discovery") {
      const { discovery: _discovery, ...rest } = this.authConfig;
      this.authConfig = rest;
      this.lastDiscoveryState = undefined;
    }
    if (scope === "verifier") {
      if (this.options.state) {
        await this.db.query(`delete from mcp_oauth_states where state = $1`, [this.options.state]);
      }
    }
    await this.persist();
  }

  private async persist(): Promise<void> {
    const encrypted = encryptMcpCredentials(this.secret, this.credentials);
    await this.db.query(
      `update mcp_connections
       set encrypted_credentials = $3, auth_config = $4::jsonb, updated_at = now()
       where id = $1 and tenant_id = $2`,
      [this.connection.id, this.connection.tenant_id, encrypted, JSON.stringify(this.authConfig)],
    );
    this.connection = {
      ...this.connection,
      encrypted_credentials: encrypted,
      auth_config: this.authConfig,
    };
  }
}
