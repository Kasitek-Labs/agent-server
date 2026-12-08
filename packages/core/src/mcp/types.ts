import type { JsonObject, JsonSchema, ToolRisk } from "@kasitek/agent-runtime";

export type McpAuthType = "none" | "bearer" | "oauth";
export type McpConnectionStatus = "pending" | "connected" | "needs_auth" | "error" | "disabled";
export type McpTransportType = "streamable_http" | "sse";

export interface McpConnectionRow {
  id: string;
  tenant_id: string;
  catalogue_id: string | null;
  name: string;
  description: string | null;
  icon_data: string | null;
  server_url: string;
  transport: McpTransportType;
  auth_type: McpAuthType;
  auth_config: JsonObject;
  encrypted_credentials: string | null;
  status: McpConnectionStatus;
  last_error: string | null;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface McpConnectionToolRow {
  connection_id: string;
  name: string;
  title: string | null;
  description: string | null;
  input_schema: JsonSchema;
  output_schema: JsonSchema | null;
  annotations: JsonObject;
  security_schemes: JsonObject[];
  discovered_at: Date;
}

export interface McpConnectionView {
  id: string;
  catalogue_id: string | null;
  name: string;
  description: string | null;
  icon_data: string | null;
  server_url: string;
  transport: McpTransportType;
  auth_type: McpAuthType;
  auth_config: JsonObject;
  status: McpConnectionStatus;
  last_error: string | null;
  /** Exact redirect URI to register with an OAuth provider. */
  oauth_callback_url?: string;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
  tool_count: number;
  tools?: McpConnectionToolView[];
}

export interface McpConnectionToolView {
  name: string;
  title: string | null;
  description: string | null;
  input_schema: JsonSchema;
  output_schema: JsonSchema | null;
  annotations: JsonObject;
  security_schemes: JsonObject[];
}

export interface McpCatalogueIcon {
  text: string;
  color: string;
}

export interface McpCatalogueEntry {
  id: string;
  name: string;
  description: string;
  category: string;
  serverUrl: string;
  auth: "oauth" | "none";
  registration: "auto" | "pre_registered";
  scopes?: string[];
  docsUrl?: string;
  risk: "low" | "medium" | "high";
  requiresSetup: boolean;
  setupNote?: string;
  icon: McpCatalogueIcon;
}

export interface McpConnectionInput {
  name: string;
  description?: string;
  iconData?: string;
  serverUrl: string;
  transport?: McpTransportType;
  authType: McpAuthType;
  catalogueId?: string;
  scope?: string;
  headers?: Record<string, string>;
  token?: string;
  clientId?: string;
  clientSecret?: string;
  includeTools?: string[];
  /** Default risk class for every discovered tool on this connection. */
  risk?: ToolRisk;
}

export interface McpConnectionPatch {
  name?: string;
  description?: string;
  iconData?: string | null;
  includeTools?: string[];
  /** Default risk class for every discovered tool on this connection. */
  risk?: ToolRisk;
}

export interface McpOAuthStartResult {
  connection: McpConnectionView;
  authorizationUrl?: string;
  status: "connected" | "authorization_required";
}

export interface McpOAuthCallbackResult {
  tenantId: string;
  connectionId: string;
  connectionName: string;
}

export interface McpCredentials {
  tokens?: {
    access_token: string;
    token_type?: string;
    expires_in?: number;
    expires_at?: number;
    refresh_token?: string;
    scope?: string;
    issuer?: string;
  };
  client?: {
    client_id: string;
    client_secret?: string;
    issuer?: string;
    [key: string]: unknown;
  };
  headers?: Record<string, string>;
}

export interface McpToolDescriptor {
  name: string;
  title?: string;
  description?: string;
  inputSchema: JsonSchema;
  outputSchema?: JsonSchema;
  annotations?: JsonObject;
  securitySchemes?: JsonObject[];
}
