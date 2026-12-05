import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import { buildApp } from "../apps/api/src/app.js";
import { createScriptedModelAdapter } from "kasitek-agent-runtime";
import type { ServerConfig } from "../packages/core/src/config.js";
import {
  MCP_CATALOGUE,
  McpSdkTransport,
  catalogueVerification,
  assertMcpUrlAllowed,
  backfillLegacyMcpTools,
  decryptMcpCredentials,
  rollbackMigratedMcpConnections,
  createMcpConnectionService,
  createGuardedFetch,
  isPrivateAddress,
  validateCatalogue,
  validateMcpUrlSyntax,
} from "../packages/core/src/mcp/index.js";
import { secretsKeyFor } from "../packages/core/src/providers.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for MCP tests");

let db: Database;
let appServer: ReturnType<typeof createServer>;
let serverUrl = "";

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-a",
  principalId: "principal-a",
  executionMode: "inline",
  model: { apiKey: "", model: "scripted" },
  workerId: "mcp-test-worker",
  registrationMode: "invite",
  publicBaseUrl: "http://localhost:3100",
  mcp: {
    enabled: true,
    catalogueEnabled: true,
    allowPrivateUrls: true,
    requestTimeoutMs: 5_000,
    maxConnectionsPerTenant: 10,
    discoveryCacheTtlMs: 60_000,
  },
};

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

function json(res: ServerResponse, body: unknown, status = 200): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function startMockMcp(): Promise<void> {
  appServer = createServer(async (request, response) => {
    if (request.method === "GET") {
      response.writeHead(405);
      response.end();
      return;
    }
    if (request.method === "DELETE") {
      response.writeHead(200);
      response.end();
      return;
    }
    if (request.method !== "POST") {
      response.writeHead(405);
      response.end();
      return;
    }
    const requestUrl = new URL(request.url ?? "/", "http://127.0.0.1");
    if (requestUrl.searchParams.get("auth") === "bearer" && request.headers.authorization !== "Bearer secret") {
      response.writeHead(401, {
        "content-type": "application/json",
        "www-authenticate": "Bearer",
      });
      response.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    const raw = await readBody(request);
    let message: {
      id?: string | number;
      method?: string;
      params?: { protocolVersion?: string; name?: string; arguments?: Record<string, unknown> };
    };
    try {
      message = JSON.parse(raw) as typeof message;
    } catch {
      json(response, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
      return;
    }
    if (message.method === "initialize") {
      response.setHeader("mcp-session-id", "test-session");
      json(response, {
        jsonrpc: "2.0",
        id: message.id,
        result: {
          protocolVersion: message.params?.protocolVersion ?? "2026-07-28",
          capabilities: { tools: {} },
          serverInfo: { name: "mock-mcp", version: "1.0.0" },
        },
      });
      return;
    }
    if (message.method === "notifications/initialized") {
      response.writeHead(202);
      response.end();
      return;
    }
    if (message.method === "tools/list") {
      json(response, {
        jsonrpc: "2.0",
        id: message.id,
        result: {
          tools: [
            {
              name: "echo",
              title: "Echo",
              description: "Echo a value",
              inputSchema: {
                type: "object",
                properties: { value: { type: "string" } },
                required: ["value"],
              },
              annotations: { readOnlyHint: true },
              _meta: { securitySchemes: [{ type: "noauth" }] },
            },
          ],
        },
      });
      return;
    }
    if (message.method === "tools/call") {
      json(response, {
        jsonrpc: "2.0",
        id: message.id,
        result: {
          content: [{ type: "text", text: `echo:${String(message.params?.arguments?.value ?? "")}` }],
          isError: false,
        },
      });
      return;
    }
    if (message.method === "ping") {
      json(response, { jsonrpc: "2.0", id: message.id, result: {} });
      return;
    }
    json(response, {
      jsonrpc: "2.0",
      id: message.id,
      error: { code: -32601, message: `method not found: ${message.method}` },
    });
  });
  return new Promise((resolve) => {
    appServer.listen(0, "127.0.0.1", () => {
      const address = appServer.address();
      if (!address || typeof address === "string") throw new Error("mock server did not bind");
      serverUrl = `http://127.0.0.1:${address.port}/mcp`;
      resolve();
    });
  });
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
  await startMockMcp();
});

afterAll(async () => {
  await new Promise<void>((resolve) => appServer.close(() => resolve()));
  await db.pool.end();
});

beforeEach(async () => {
  await resetDatabase(db);
  await seedIdentity(db, {
    tenantId: "tenant-a",
    principalId: "principal-a",
    apiKey: "test-key",
    role: "admin",
  });
});

describe("MCP catalogue", () => {
  it("has valid entries and the first-wave connectors", () => {
    expect(validateCatalogue()).toEqual([]);
    const ids = MCP_CATALOGUE.map((entry) => entry.id);
    expect(ids).toEqual(expect.arrayContaining(["linear", "notion", "sentry", "atlassian", "stripe"]));
    expect(MCP_CATALOGUE.find((entry) => entry.id === "slack")?.requiresSetup).toBe(true);
    for (const entry of MCP_CATALOGUE) {
      expect(catalogueVerification(entry).length).toBeGreaterThan(0);
    }
  });
});

describe("MCP URL policy", () => {
  it("blocks private and non-HTTPS URLs unless explicitly allowed", async () => {
    expect(isPrivateAddress("10.1.2.3")).toBe(true);
    expect(isPrivateAddress("127.0.0.1")).toBe(true);
    expect(isPrivateAddress("169.254.169.254")).toBe(true);
    expect(isPrivateAddress("8.8.8.8")).toBe(false);
    expect(() => validateMcpUrlSyntax("http://example.com/mcp", { allowPrivateUrls: false })).toThrow();
    await expect(assertMcpUrlAllowed(serverUrl, { allowPrivateUrls: false })).rejects.toThrow();
    await expect(assertMcpUrlAllowed(serverUrl, { allowPrivateUrls: true })).resolves.toBeInstanceOf(URL);
  });
});

describe("MCP SDK transport", () => {
  it("initializes, discovers tools, and calls a tool", async () => {
    const transport = new McpSdkTransport({
      serverUrl,
      fetch: createGuardedFetch({ allowPrivateUrls: true }),
      timeoutMs: 5_000,
    });
    try {
      const tools = await transport.listTools();
      expect(tools.map((tool) => tool.name)).toEqual(["echo"]);
      expect(tools[0]?.annotations?.readOnlyHint).toBe(true);
      const result = await transport.callTool("echo", { value: "hello" });
      expect(result.content).toEqual([{ type: "text", text: "echo:hello" }]);
      expect(result.isError).toBe(false);
    } finally {
      await transport.close();
    }
  });
});

describe("MCP connection service", () => {
  it("creates a no-auth connection, discovers tools, and materializes a runtime tool", async () => {
    const service = createMcpConnectionService(db, config);
    const connection = await service.create("tenant-a", "principal-a", {
      name: "Mock MCP",
      description: "Local mock",
      serverUrl,
      authType: "none",
    });
    expect(connection.status).toBe("connected");
    expect(connection.tool_count).toBe(1);
    expect(connection.tools?.[0]?.name).toBe("echo");

    const tool = await db.one<{ id: string; kind: string; config: Record<string, unknown>; connection_id: string }>(
      `select id, kind, config, connection_id from tools where connection_id = $1`,
      [connection.id],
    );
    expect(tool?.kind).toBe("mcp");
    expect(tool?.connection_id).toBe(connection.id);
    expect((tool?.config.mcp as Record<string, unknown>).connectionId).toBe(connection.id);
    expect((tool?.config.displayName as string)).toBe("Mock MCP");

    const resolved = await service.resolveToolTransport("tenant-a", connection.id);
    try {
      const result = await resolved.transport.callTool("echo", { value: "runtime" });
      expect(result.content).toEqual([{ type: "text", text: "echo:runtime" }]);
    } finally {
      await resolved.close();
    }

    const deleted = await service.delete("tenant-a", connection.id);
    expect(deleted.deleted).toBe(true);
    expect(await service.get("tenant-a", connection.id)).toBeUndefined();
  });

  it("lets an agent call a materialized MCP connection tool", async () => {
    const service = createMcpConnectionService(db, config);
    const connection = await service.create("tenant-a", "principal-a", {
      name: "Runtime Mock",
      serverUrl,
      authType: "none",
    });
    const tool = await db.one<{ id: string; config: Record<string, unknown> }>(
      `select id, config from tools where connection_id = $1`,
      [connection.id],
    );
    expect(tool).toBeTruthy();
    const prefix = (tool!.config.mcp as Record<string, unknown>).prefix as string;
    const model = createScriptedModelAdapter([
      { toolCalls: [{ callId: "mcp-call", name: `${prefix}echo`, arguments: { value: "runtime" } }] },
      { content: "mcp runtime finished" },
    ]);
    const app = buildApp({
      db,
      config,
      modelFactory: () => model,
      mcp: service,
    });
    await app.ready();
    try {
      const auth = { authorization: "Bearer test-key" };
      const created = await app.inject({
        method: "POST",
        url: "/v1/agents",
        headers: auth,
        payload: {
          name: "mcp-runtime-agent",
          config: {
            instructions: "Use the connected MCP tool.",
            model: { model: "scripted" },
            toolIds: [tool!.id],
          },
        },
      });
      expect(created.statusCode).toBe(200);
      const agentId = created.json().id;
      const deployed = await app.inject({
        method: "POST",
        url: `/v1/agents/${agentId}/deploy`,
        headers: auth,
        payload: {},
      });
      expect(deployed.statusCode).toBe(200);
      const conversation = await app.inject({
        method: "POST",
        url: "/v1/conversations",
        headers: auth,
        payload: { deploymentId: deployed.json().id },
      });
      expect(conversation.statusCode).toBe(200);
      const message = await app.inject({
        method: "POST",
        url: `/v1/conversations/${conversation.json().id}/messages`,
        headers: auth,
        payload: { content: "run the tool" },
      });
      expect(message.statusCode).toBe(200);
      expect(message.json().status).toBe("completed");
      const transcript = await app.inject({
        method: "GET",
        url: `/v1/conversations/${conversation.json().id}`,
        headers: auth,
      });
      expect(transcript.json().messages.at(-1).content).toBe("mcp runtime finished");
    } finally {
      await app.close();
    }
  });

  it("serves MCP connection APIs and CIMD metadata", async () => {
    const app = buildApp({
      db,
      config: { ...config, publicBaseUrl: "https://mcp.example.com" },
      modelFactory: () => createScriptedModelAdapter([]),
    });
    await app.ready();
    try {
      const create = await app.inject({
        method: "POST",
        url: "/v1/mcp/connections",
        headers: { authorization: "Bearer test-key" },
        payload: {
          name: "API Mock",
          serverUrl,
          authType: "none",
        },
      });
      expect(create.statusCode).toBe(201);
      const connection = create.json().connection;
      expect(connection.status).toBe("connected");
      expect(connection.tool_count).toBe(1);

      const list = await app.inject({
        method: "GET",
        url: "/v1/mcp/connections",
        headers: { authorization: "Bearer test-key" },
      });
      expect(list.statusCode).toBe(200);
      expect(list.json().connections).toHaveLength(1);

      const catalogue = await app.inject({
        method: "GET",
        url: "/v1/mcp/catalogue",
        headers: { authorization: "Bearer test-key" },
      });
      expect(catalogue.statusCode).toBe(200);
      expect(catalogue.json().entries.length).toBeGreaterThanOrEqual(5);
      const bearer = await app.inject({
        method: "POST",
        url: "/v1/mcp/connections",
        headers: { authorization: "Bearer test-key" },
        payload: {
          name: "API Bearer",
          serverUrl: `${serverUrl}?auth=bearer`,
          authType: "bearer",
          token: "secret",
        },
      });
      expect(bearer.statusCode).toBe(201);
      expect(JSON.stringify(bearer.json())).not.toContain("secret");

      const cimd = await app.inject({ method: "GET", url: "/oauth/client-metadata.json" });
      expect(cimd.statusCode).toBe(200);
      expect(cimd.json().client_id).toBe("https://mcp.example.com/oauth/client-metadata.json");
      expect(cimd.json().redirect_uris).toEqual(["https://mcp.example.com/v1/mcp/oauth/callback"]);

      const callback = await app.inject({ method: "GET", url: "/v1/mcp/oauth/callback" });
      expect(callback.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });

  it("requires an admin for MCP mutations", async () => {
    await seedIdentity(db, {
      tenantId: "tenant-a",
      principalId: "principal-user",
      apiKey: "user-key",
      role: "user",
    });
    const app = buildApp({
      db,
      config,
      modelFactory: () => createScriptedModelAdapter([]),
    });
    await app.ready();
    try {
      const response = await app.inject({
        method: "POST",
        url: "/v1/mcp/connections",
        headers: { authorization: "Bearer user-key" },
        payload: { name: "Nope", serverUrl, authType: "none" },
      });
      expect(response.statusCode).toBe(403);
    } finally {
      await app.close();
    }
  });

  it("backfills legacy MCP tools into encrypted connections", async () => {
    const toolId = randomUUID();
    const versionId = randomUUID();
    const legacyConfig = {
      description: "Legacy MCP",
      mcp: {
        serverUrl,
        prefix: "legacy_",
        headers: { Authorization: "Bearer legacy-secret" },
      },
    };
    await db.query(
      `insert into tools(id, tenant_id, name, kind, schema, config)
       values ($1, $2, $3, 'mcp', $4::jsonb, $5::jsonb)`,
      [toolId, "tenant-a", "legacy-mcp", JSON.stringify({ type: "object" }), JSON.stringify(legacyConfig)],
    );
    await db.query(
      `insert into tool_versions(id, tool_id, version, schema, config, config_hash)
       values ($1, $2, 1, $3::jsonb, $4::jsonb, $5)`,
      [
        versionId,
        toolId,
        JSON.stringify({ type: "object" }),
        JSON.stringify(legacyConfig),
        "legacy-hash",
      ],
    );
    const result = await backfillLegacyMcpTools(db, config);
    expect(result.migrated).toBe(1);
    const connection = await db.one<{ id: string; auth_type: string; encrypted_credentials: string }>(
      `select id, auth_type, encrypted_credentials from mcp_connections where tenant_id = $1 and name = 'legacy-mcp'`,
      ["tenant-a"],
    );
    expect(connection?.auth_type).toBe("bearer");
    const credentials = decryptMcpCredentials(secretsKeyFor(config), connection?.encrypted_credentials);
    expect(credentials.headers?.Authorization).toBe("Bearer legacy-secret");

    const tool = await db.one<{ connection_id: string; config: Record<string, unknown> }>(
      `select connection_id, config from tools where id = $1`,
      [toolId],
    );
    expect(tool?.connection_id).toBe(connection?.id);
    expect((tool?.config.mcp as Record<string, unknown>).connectionId).toBe(connection?.id);
    expect((tool?.config.mcp as Record<string, unknown>).headers).toBeUndefined();
    const version = await db.one<{ config: Record<string, unknown> }>(
      `select config from tool_versions where id = $1`,
      [versionId],
    );
    expect((version?.config.mcp as Record<string, unknown>).connectionId).toBe(connection?.id);
    expect((version?.config.mcp as Record<string, unknown>).headers).toBeUndefined();

    const rollback = await rollbackMigratedMcpConnections(db, config);
    expect(rollback.rolledBack).toBe(1);
    const restored = await db.one<{ connection_id: string | null; config: Record<string, unknown> }>(
      `select connection_id, config from tools where id = $1`,
      [toolId],
    );
    expect(restored?.connection_id).toBeNull();
    expect((restored?.config.mcp as Record<string, unknown>).headers).toEqual({
      Authorization: "Bearer legacy-secret",
    });
    expect(await db.one(`select 1 from mcp_connections where id = $1`, [connection?.id])).toBeUndefined();
  });

  it("sends encrypted bearer credentials and never returns them", async () => {
    const service = createMcpConnectionService(db, config);
    const connection = await service.create("tenant-a", "principal-a", {
      name: "Bearer Mock",
      serverUrl: `${serverUrl}?auth=bearer`,
      authType: "bearer",
      token: "secret",
    });
    expect(connection.status).toBe("connected");
    expect(connection.tool_count).toBe(1);
    const row = await db.one<{ encrypted_credentials: string }>(
      `select encrypted_credentials from mcp_connections where id = $1`,
      [connection.id],
    );
    expect(row?.encrypted_credentials).toBeTruthy();
    expect(row?.encrypted_credentials).not.toContain("secret");
    const credentials = decryptMcpCredentials(secretsKeyFor(config), row?.encrypted_credentials);
    expect(credentials.headers?.Authorization).toBe("Bearer secret");
    const resolved = await service.resolveToolTransport("tenant-a", connection.id);
    try {
      const result = await resolved.transport.callTool("echo", { value: "bearer" });
      expect(result.content).toEqual([{ type: "text", text: "echo:bearer" }]);
    } finally {
      await resolved.close();
    }
  });

  it("handles many connections and concurrent tool calls", async () => {
    const loadConfig: ServerConfig = {
      ...config,
      mcp: { ...config.mcp!, maxConnectionsPerTenant: 50 },
    };
    const service = createMcpConnectionService(db, loadConfig);
    const connections = [];
    for (let index = 0; index < 20; index += 1) {
      connections.push(
        await service.create("tenant-a", "principal-a", {
          name: `Load Mock ${index}`,
          serverUrl,
          authType: "none",
        }),
      );
    }
    expect(connections.every((connection) => connection.status === "connected")).toBe(true);
    expect(await service.list("tenant-a")).toHaveLength(20);
    const resolved = await service.resolveToolTransport("tenant-a", connections[0]!.id);
    try {
      const results = await Promise.all(
        Array.from({ length: 20 }, (_, index) =>
          resolved.transport.callTool("echo", { value: String(index) }),
        ),
      );
      expect(results).toHaveLength(20);
      expect(results[0]?.content).toEqual([{ type: "text", text: "echo:0" }]);
    } finally {
      await resolved.close();
    }
  });

  it("reports catalogue entries and connection state", async () => {
    const service = createMcpConnectionService(db, config);
    const entries = await service.catalogue("tenant-a");
    expect(entries.length).toBeGreaterThanOrEqual(5);
    expect(entries.find((entry) => entry.id === "linear")?.connection).toBeNull();
    expect(entries.find((entry) => entry.id === "linear")?.requiresSetup).toBe(false);
    expect(entries.find((entry) => entry.id === "slack")?.requiresSetup).toBe(true);
  });
});
