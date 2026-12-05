export class McpError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly statusCode = 400,
  ) {
    super(message);
    this.name = "McpError";
  }
}

export class McpAuthRequired extends McpError {
  constructor(
    message = "This MCP connection needs to be authorized again",
    readonly connectionId?: string,
  ) {
    super("MCP_AUTH_REQUIRED", message, 409);
    this.name = "McpAuthRequired";
  }
}

export class McpDiscoveryError extends McpError {
  constructor(message: string) {
    super("MCP_DISCOVERY_FAILED", message, 502);
    this.name = "McpDiscoveryError";
  }
}

export class McpConnectionDisabled extends McpError {
  constructor(message = "This MCP connection is disabled") {
    super("MCP_CONNECTION_DISABLED", message, 409);
    this.name = "McpConnectionDisabled";
  }
}

export class McpConnectionLimit extends McpError {
  constructor(limit: number) {
    super("MCP_CONNECTION_LIMIT", `This workspace has reached the limit of ${limit} MCP connections`, 409);
    this.name = "McpConnectionLimit";
  }
}

export class McpClientRegistrationRequired extends McpError {
  constructor(message: string, readonly discovered?: Record<string, unknown>) {
    super("MCP_CLIENT_REGISTRATION_REQUIRED", message, 409);
    this.name = "McpClientRegistrationRequired";
  }
}
