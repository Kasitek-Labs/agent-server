import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { UnauthorizedError, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { ServerTracer } from "../telemetry.js";
import type {
  JsonObject,
  JsonSchema,
  JsonValue,
  McpCallToolResult,
  McpClientTransport,
} from "kasitek-agent-runtime";
import { McpAuthRequired } from "./errors.js";
import type { McpToolDescriptor, McpTransportType } from "./types.js";

export interface McpSdkTransportOptions {
  connectionId?: string;
  serverUrl: string;
  transport?: McpTransportType;
  headers?: Record<string, string>;
  authProvider?: OAuthClientProvider;
  fetch?: typeof fetch;
  timeoutMs?: number;
  cacheTtlMs?: number;
  tracer?: ServerTracer;
}

export const mcpToolMetrics = {
  calls: 0,
  failures: 0,
  latencyMs: 0,
  samples: 0,
};

function asJsonSchema(value: unknown): JsonSchema {
  return (value ?? { type: "object", properties: {} }) as JsonSchema;
}

function asJsonObject(value: unknown): JsonObject {
  return (value && typeof value === "object" ? value : {}) as JsonObject;
}

export class McpSdkTransport implements McpClientTransport {
  private client?: Client;
  private closed = false;
  private toolsCache?: { tools: readonly McpToolDescriptor[]; expiresAt: number };

  constructor(private readonly options: McpSdkTransportOptions) {}

  async listTools(signal?: AbortSignal): Promise<readonly McpToolDescriptor[]> {
    if (this.toolsCache && this.toolsCache.expiresAt > Date.now()) {
      return this.toolsCache.tools;
    }
    const client = await this.connect(signal);
    try {
      const result = await client.listTools(undefined, {
        ...(signal ? { signal } : {}),
        ...(this.options.timeoutMs ? { timeout: this.options.timeoutMs } : {}),
      });
      const tools = result.tools.map((tool) => ({
        name: tool.name,
        ...(tool.title ? { title: tool.title } : {}),
        ...(tool.description ? { description: tool.description } : {}),
        inputSchema: asJsonSchema(tool.inputSchema),
        ...(tool.outputSchema ? { outputSchema: asJsonSchema(tool.outputSchema) } : {}),
        ...(tool.annotations ? { annotations: asJsonObject(tool.annotations) } : {}),
        securitySchemes: Array.isArray(tool._meta?.securitySchemes)
          ? (tool._meta.securitySchemes as JsonObject[])
          : [],
      }));
      const ttl = this.options.cacheTtlMs ?? 0;
      if (ttl > 0) this.toolsCache = { tools, expiresAt: Date.now() + ttl };
      return tools;
    } catch (error) {
      throw this.mapError(error);
    }
  }

  async callTool(
    name: string,
    args: JsonObject,
    signal?: AbortSignal,
    meta?: JsonObject,
  ): Promise<McpCallToolResult> {
    const client = await this.connect(signal);
    const started = Date.now();
    const span = this.options.tracer?.startSpan("mcp.tool.call", {
      ...(this.options.connectionId ? { connectionId: this.options.connectionId } : {}),
      toolName: name,
    });
    try {
      const result = await client.callTool(
        { name, arguments: args, ...(meta ? { _meta: meta } : {}) },
        undefined,
        {
          ...(signal ? { signal } : {}),
          ...(this.options.timeoutMs ? { timeout: this.options.timeoutMs } : {}),
        },
      );
      mcpToolMetrics.calls += 1;
      span?.setAttribute("outcome", result.isError ? "tool_error" : "ok");
      return {
        content: result.content as JsonValue,
        ...(result.isError !== undefined && result.isError !== null
          ? { isError: Boolean(result.isError) }
          : {}),
      };
    } catch (error) {
      mcpToolMetrics.failures += 1;
      span?.setAttribute("outcome", "error");
      span?.setAttribute("error", error instanceof Error ? error.message : String(error));
      throw this.mapError(error);
    } finally {
      mcpToolMetrics.latencyMs += Date.now() - started;
      mcpToolMetrics.samples += 1;
      span?.setAttribute("durationMs", Date.now() - started);
      span?.end();
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    const client = this.client;
    this.client = undefined;
    if (client) await client.close().catch(() => undefined);
  }

  private async connect(signal?: AbortSignal): Promise<Client> {
    if (this.closed) throw new Error("MCP transport is closed");
    if (this.client) return this.client;
    const client = new Client(
      { name: "kasitek-agent-server", version: "0.1.0" },
      { capabilities: {} },
    );
    const url = new URL(this.options.serverUrl);
    const common = {
      ...(this.options.authProvider ? { authProvider: this.options.authProvider } : {}),
      ...(this.options.fetch ? { fetch: this.options.fetch } : {}),
      ...(this.options.headers ? { requestInit: { headers: this.options.headers } } : {}),
      redirectPolicy: "same-origin" as const,
    };
    const transport =
      this.options.transport === "sse"
        ? new SSEClientTransport(url, common)
        : new StreamableHTTPClientTransport(url, common);
    try {
      await client.connect(transport, {
        ...(signal ? { signal } : {}),
        ...(this.options.timeoutMs ? { timeout: this.options.timeoutMs } : {}),
      });
    } catch (error) {
      await client.close().catch(() => undefined);
      throw this.mapError(error);
    }
    this.client = client;
    return client;
  }

  private mapError(error: unknown): Error {
    if (error instanceof UnauthorizedError) {
      return new McpAuthRequired(
        "This MCP connection needs to be authorized before it can be used",
        this.options.connectionId,
      );
    }
    if (error instanceof Error) return error;
    return new Error(String(error));
  }
}
