import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync } from "node:fs";
import { chromium } from "playwright";
import { createScriptedModelAdapter } from "@kasitek/agent-runtime";
import { buildApp } from "../apps/api/src/app.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import {
  createMcpConnectionService,
  decryptMcpCredentials,
  encryptMcpCredentials,
} from "../packages/core/src/mcp/index.js";
import { secretsKeyFor } from "../packages/core/src/providers.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for MCP OAuth tests");

let db: Database;
let server: ReturnType<typeof createServer>;
let baseUrl = "";
let mcpUrl = "";
let badIssuer = false;
let registrations = 0;

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-a",
  principalId: "principal-a",
  executionMode: "inline",
  model: { apiKey: "", model: "scripted" },
  workerId: "mcp-oauth-test",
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

function redirect(res: ServerResponse, location: string): void {
  res.writeHead(302, { location });
  res.end();
}

function mcpResult(id: unknown, result: unknown): Record<string, unknown> {
  return { jsonrpc: "2.0", id, result };
}

function handleMcp(request: IncomingMessage, response: ServerResponse, raw: string): void {
  const authorization = request.headers.authorization;
  if (authorization !== "Bearer access-1" && authorization !== "Bearer access-2") {
    response.writeHead(401, {
      "content-type": "application/json",
      "www-authenticate": `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource", scope="mcp"`,
    });
    response.end(JSON.stringify({ error: "unauthorized" }));
    return;
  }
  let message: { id?: unknown; method?: string; params?: { protocolVersion?: string; name?: string; arguments?: Record<string, unknown> } };
  try {
    message = JSON.parse(raw) as typeof message;
  } catch {
    json(response, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
    return;
  }
  if (message.method === "initialize") {
    response.setHeader("mcp-session-id", "oauth-session");
    json(
      response,
      mcpResult(message.id, {
        protocolVersion: message.params?.protocolVersion ?? "2026-07-28",
        capabilities: { tools: {} },
        serverInfo: { name: "oauth-mcp", version: "1.0.0" },
      }),
    );
    return;
  }
  if (message.method === "notifications/initialized") {
    response.writeHead(202);
    response.end();
    return;
  }
  if (message.method === "tools/list") {
    json(
      response,
      mcpResult(message.id, {
        tools: [
          {
            name: "whoami",
            description: "Return the authorized account",
            inputSchema: { type: "object", properties: {} },
          },
          {
            name: "needs_scope",
            description: "Requires an additional scope",
            inputSchema: { type: "object", properties: {} },
          },
        ],
      }),
    );
    return;
  }
  if (message.method === "tools/call") {
    if (message.params?.name === "needs_scope" && authorization === "Bearer access-1") {
      response.writeHead(403, {
        "content-type": "application/json",
        "www-authenticate": `Bearer error="insufficient_scope", scope="mcp:write", resource_metadata="${baseUrl}/.well-known/oauth-protected-resource"`,
      });
      response.end(JSON.stringify({ error: "insufficient_scope" }));
      return;
    }
    json(
      response,
      mcpResult(message.id, {
        content: [{ type: "text", text: `authorized:${authorization?.replace("Bearer ", "")}` }],
        isError: false,
      }),
    );
    return;
  }
  json(response, { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "method not found" } });
}

async function handleOAuth(request: IncomingMessage, response: ServerResponse, url: URL, raw: string): Promise<boolean> {
  if (url.pathname === "/.well-known/oauth-protected-resource" || url.pathname === "/.well-known/oauth-protected-resource/mcp") {
    json(response, {
      resource: mcpUrl,
      authorization_servers: [baseUrl],
      scopes_supported: ["mcp"],
    });
    return true;
  }
  if (url.pathname === "/.well-known/oauth-authorization-server") {
    json(response, {
      issuer: baseUrl,
      authorization_endpoint: `${baseUrl}/authorize`,
      token_endpoint: `${baseUrl}/token`,
      registration_endpoint: `${baseUrl}/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    });
    return true;
  }
  if (url.pathname === "/register" && request.method === "POST") {
    registrations += 1;
    const body = JSON.parse(raw) as { redirect_uris?: string[] };
    json(response, {
      client_id: "dcr-client",
      client_id_issued_at: Math.floor(Date.now() / 1000),
      redirect_uris: body.redirect_uris ?? [],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }, 201);
    return true;
  }
  if (url.pathname === "/authorize" && request.method === "GET") {
    const redirectUri = url.searchParams.get("redirect_uri");
    const state = url.searchParams.get("state");
    if (!redirectUri || !state) {
      response.writeHead(400);
      response.end("missing redirect_uri or state");
      return true;
    }
    const target = new URL(redirectUri);
    target.searchParams.set("code", "test-code");
    target.searchParams.set("state", state);
    target.searchParams.set("iss", badIssuer ? "https://evil.example" : baseUrl);
    redirect(response, target.toString());
    return true;
  }
  if (url.pathname === "/token" && request.method === "POST") {
    const params = new URLSearchParams(raw);
    if (params.get("grant_type") === "authorization_code") {
      if (params.get("code") !== "test-code" || !params.get("code_verifier")) {
        json(response, { error: "invalid_grant" }, 400);
        return true;
      }
      json(response, {
        access_token: "access-1",
        token_type: "Bearer",
        expires_in: 3600,
        refresh_token: "refresh-1",
        scope: "mcp",
      });
      return true;
    }
    if (params.get("grant_type") === "refresh_token") {
      if (params.get("refresh_token") !== "refresh-1") {
        json(response, { error: "invalid_grant" }, 400);
        return true;
      }
      json(response, {
        access_token: "access-2",
        token_type: "Bearer",
        expires_in: 3600,
        refresh_token: "refresh-2",
        scope: "mcp",
      });
      return true;
    }
    json(response, { error: "unsupported_grant_type" }, 400);
    return true;
  }
  return false;
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
  server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const raw = request.method === "POST" ? await readBody(request) : "";
    if (url.pathname === "/mcp" && request.method === "POST") {
      handleMcp(request, response, raw);
      return;
    }
    if (await handleOAuth(request, response, url, raw)) return;
    response.writeHead(404);
    response.end("not found");
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("server did not bind");
      baseUrl = `http://127.0.0.1:${address.port}`;
      mcpUrl = `${baseUrl}/mcp`;
      resolve();
    });
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.pool.end();
});

beforeEach(async () => {
  registrations = 0;
  await resetDatabase(db);
  await seedIdentity(db, {
    tenantId: "tenant-a",
    principalId: "principal-a",
    apiKey: "test-key",
    role: "admin",
  });
});

describe("MCP OAuth", () => {
  it("completes the OAuth flow through the UI and shows the connected state", async () => {
    const executablePath =
      process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ?? chromium.executablePath();
    if (!existsSync(executablePath)) return;
    const app = buildApp({
      db,
      config,
      modelFactory: () => createScriptedModelAdapter([]),
    });
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address() as { port: number };
    config.publicBaseUrl = `http://127.0.0.1:${address.port}`;
    const browser = await chromium.launch({ headless: true, executablePath });
    try {
      const page = await browser.newPage();
      await page.goto(`http://127.0.0.1:${address.port}/ui`);
      await page.click("#useApiKey");
      await page.fill("#apiKey", "test-key");
      await page.click("#saveKey");
      await page.waitForFunction(
        () => document.querySelector("#status")?.textContent?.includes("signed in"),
        null,
        { timeout: 15_000 },
      );
      await page
        .waitForFunction(() => document.querySelector("#agentDialog")?.hasAttribute("open"), null, {
          timeout: 15_000,
        })
        .catch(() => undefined);
      if (await page.isVisible("#agentDialog[open]")) await page.click("#agentDialogCancel");
      await page.waitForFunction(
        () => !document.querySelector("#agentDialog")?.hasAttribute("open"),
        null,
        { timeout: 15_000 },
      );
      await page.click("#openSystem");
      await page.click("#tabTools");
      await page.waitForFunction(
        () => document.querySelector("#mcpCatalogueView")?.textContent?.includes("Linear"),
        null,
        { timeout: 15_000 },
      );
      await page.click("#addCustomMcpButton");
      await page.fill("#mcpName", "UI OAuth MCP");
      await page.fill("#mcpServerUrl", mcpUrl);
      await page.selectOption("#mcpAuthType", "oauth");
      await page.check("#mcpRisk");
      await page.click("#mcpConnectionSubmit");
      await page.waitForFunction(
        () => document.querySelector("#toast")?.textContent?.includes("Connected UI OAuth MCP"),
        null,
        { timeout: 20_000 },
      );
      await page
        .waitForFunction(() => document.querySelector("#agentDialog")?.hasAttribute("open"), null, {
          timeout: 15_000,
        })
        .catch(() => undefined);
      if (await page.isVisible("#agentDialog[open]")) await page.click("#agentDialogCancel");
      await page.waitForFunction(
        () => !document.querySelector("#agentDialog")?.hasAttribute("open"),
        null,
        { timeout: 15_000 },
      );
      await page.click("#openSystem");
      await page.click("#tabTools");
      await page.click("#mcpTabConnected");
      await page.waitForFunction(
        () => document.querySelector("#mcpConnectedView")?.textContent?.includes("UI OAuth MCP"),
        null,
        { timeout: 15_000 },
      );
      expect(await page.textContent("#mcpConnectedView")).toContain("connected");
      await page.click("#mcpConnectedView button:has-text('Details')");
      await page.waitForFunction(
        () =>
          document.querySelector("#mcpDetailCallback")?.textContent?.includes("/v1/mcp/oauth/callback"),
        null,
        { timeout: 15_000 },
      );
      expect(await page.isVisible("#mcpDetailConfigure")).toBe(true);
      await page.click("#mcpDetailConfigure");
      await page.waitForFunction(
        () => document.querySelector("#mcpConnectionDialog")?.hasAttribute("open"),
        null,
        { timeout: 15_000 },
      );
      expect(await page.textContent("#mcpOAuthCallback")).toContain("/v1/mcp/oauth/callback");
      await page.click("#mcpConnectionCancel");
      const connection = await db.one<{ id: string; status: string }>(
        `select id, status from mcp_connections where tenant_id = $1 and name = 'UI OAuth MCP'`,
        ["tenant-a"],
      );
      expect(connection?.status).toBe("connected");

      await db.query(
        `update mcp_connections set status = 'needs_auth', encrypted_credentials = null
         where id = $1 and tenant_id = $2`,
        [connection!.id, "tenant-a"],
      );
      await page.evaluate(() => {
        const toast = document.querySelector("#toast");
        if (toast) toast.textContent = "";
      });
      await page.reload();
      await page.waitForFunction(
        () => document.querySelector("#status")?.textContent?.includes("signed in"),
        null,
        { timeout: 15_000 },
      );
      await page
        .waitForFunction(() => document.querySelector("#agentDialog")?.hasAttribute("open"), null, {
          timeout: 15_000,
        })
        .catch(() => undefined);
      if (await page.isVisible("#agentDialog[open]")) await page.click("#agentDialogCancel");
      await page.waitForFunction(
        () => !document.querySelector("#agentDialog")?.hasAttribute("open"),
        null,
        { timeout: 15_000 },
      );
      await page.click("#openSystem");
      await page.click("#tabTools");
      await page.click("#mcpTabConnected");
      await page.waitForFunction(
        () => document.querySelector("#mcpConnectedView")?.textContent?.includes("Reconnect"),
        null,
        { timeout: 15_000 },
      );
      await page.click("#mcpConnectedView button:has-text('Reconnect')");
      await page.waitForFunction(
        () => document.querySelector("#toast")?.textContent?.includes("Connected UI OAuth MCP"),
        null,
        { timeout: 20_000 },
      );
      const reconnected = await db.one<{ status: string }>(
        `select status from mcp_connections where id = $1 and tenant_id = $2`,
        [connection!.id, "tenant-a"],
      );
      expect(reconnected?.status).toBe("connected");
    } finally {
      await browser.close();
      await app.close();
    }
  }, 40_000);

  it("surfaces an insufficient-scope challenge as a reconnect requirement", async () => {
    const service = createMcpConnectionService(db, config);
    const connection = await service.create("tenant-a", "principal-a", {
      name: "Scope Mock",
      serverUrl: mcpUrl,
      authType: "oauth",
    });
    const started = await service.startOAuth("tenant-a", "principal-a", connection.id);
    const authorization = await fetch(started.authorizationUrl!, { redirect: "manual" });
    const callback = new URL(authorization.headers.get("location")!);
    await service.finishOAuth(
      callback.searchParams.get("state")!,
      callback.searchParams.get("code")!,
      callback.searchParams.get("iss") ?? undefined,
    );
    const row = await db.one<{ encrypted_credentials: string }>(
      `select encrypted_credentials from mcp_connections where id = $1 and tenant_id = $2`,
      [connection.id, "tenant-a"],
    );
    const credentials = decryptMcpCredentials(secretsKeyFor(config), row?.encrypted_credentials);
    if (credentials.tokens) delete credentials.tokens.refresh_token;
    await db.query(
      `update mcp_connections set encrypted_credentials = $3 where id = $1 and tenant_id = $2`,
      [connection.id, "tenant-a", encryptMcpCredentials(secretsKeyFor(config), credentials)],
    );
    const resolved = await service.resolveToolTransport("tenant-a", connection.id);
    try {
      await expect(resolved.transport.callTool("needs_scope", {})).rejects.toMatchObject({
        code: "MCP_AUTH_REQUIRED",
      });
    } finally {
      await resolved.close();
    }
  });

  it("uses CIMD instead of dynamic registration when the public URL is HTTPS", async () => {
    const cimdConfig: ServerConfig = { ...config, publicBaseUrl: "https://mcp.example.com" };
    const service = createMcpConnectionService(db, cimdConfig);
    const connection = await service.create("tenant-a", "principal-a", {
      name: "CIMD Mock",
      serverUrl: mcpUrl,
      authType: "oauth",
    });
    const started = await service.startOAuth("tenant-a", "principal-a", connection.id);
    expect(started.authorizationUrl).toContain(
      "client_id=https%3A%2F%2Fmcp.example.com%2Foauth%2Fclient-metadata.json",
    );
    expect(registrations).toBe(0);
    const authorization = await fetch(started.authorizationUrl!, { redirect: "manual" });
    const callback = new URL(authorization.headers.get("location")!);
    const finished = await service.finishOAuth(
      callback.searchParams.get("state")!,
      callback.searchParams.get("code")!,
      callback.searchParams.get("iss") ?? undefined,
    );
    expect(finished.connectionId).toBe(connection.id);
    expect((await service.get("tenant-a", connection.id))?.status).toBe("connected");
  });

  it("rejects a mismatched authorization server issuer", async () => {
    const service = createMcpConnectionService(db, config);
    const connection = await service.create("tenant-a", "principal-a", {
      name: "Issuer Mock",
      serverUrl: mcpUrl,
      authType: "oauth",
    });
    const started = await service.startOAuth("tenant-a", "principal-a", connection.id);
    badIssuer = true;
    try {
      const authorization = await fetch(started.authorizationUrl!, { redirect: "manual" });
      const callback = new URL(authorization.headers.get("location")!);
      await expect(
        service.finishOAuth(
          callback.searchParams.get("state")!,
          callback.searchParams.get("code")!,
          callback.searchParams.get("iss") ?? undefined,
        ),
      ).rejects.toThrow();
    } finally {
      badIssuer = false;
    }
  });

  it("discovers, registers, authorizes, discovers tools, and refreshes tokens", async () => {
    const service = createMcpConnectionService(db, config);
    const connection = await service.create("tenant-a", "principal-a", {
      name: "OAuth Mock",
      serverUrl: mcpUrl,
      authType: "oauth",
    });
    expect(connection.status).toBe("pending");

    const started = await service.startOAuth("tenant-a", "principal-a", connection.id);
    expect(started.status).toBe("authorization_required");
    expect(started.authorizationUrl).toBeTruthy();

    const authorization = await fetch(started.authorizationUrl!, { redirect: "manual" });
    expect(authorization.status).toBe(302);
    const location = authorization.headers.get("location");
    expect(location).toBeTruthy();
    const callback = new URL(location!);
    expect(callback.searchParams.get("iss")).toBe(baseUrl);
    const state = callback.searchParams.get("state")!;
    const code = callback.searchParams.get("code")!;

    const finished = await service.finishOAuth(state, code, callback.searchParams.get("iss") ?? undefined);
    expect(finished.connectionId).toBe(connection.id);
    await expect(
      service.finishOAuth(state, code, callback.searchParams.get("iss") ?? undefined),
    ).rejects.toMatchObject({
      code: "MCP_OAUTH_STATE_NOT_FOUND",
    });
    const connected = await service.get("tenant-a", connection.id);
    expect(connected?.status).toBe("connected");
    expect(connected?.tool_count).toBe(2);

    const resolved = await service.resolveToolTransport("tenant-a", connection.id);
    try {
      const result = await resolved.transport.callTool("whoami", {});
      expect(result.content).toEqual([{ type: "text", text: "authorized:access-1" }]);
    } finally {
      await resolved.close();
    }

    const row = await db.one<{ encrypted_credentials: string }>(
      `select encrypted_credentials from mcp_connections where id = $1 and tenant_id = $2`,
      [connection.id, "tenant-a"],
    );
    const credentials = decryptMcpCredentials(secretsKeyFor(config), row?.encrypted_credentials);
    credentials.tokens = {
      access_token: "expired",
      token_type: "Bearer",
      expires_at: Date.now() - 1000,
      refresh_token: "refresh-1",
      scope: "mcp",
    };
    await db.query(
      `update mcp_connections set encrypted_credentials = $3 where id = $1 and tenant_id = $2`,
      [connection.id, "tenant-a", encryptMcpCredentials(secretsKeyFor(config), credentials)],
    );

    const refreshed = await service.resolveToolTransport("tenant-a", connection.id);
    try {
      const result = await refreshed.transport.callTool("whoami", {});
      expect(result.content).toEqual([{ type: "text", text: "authorized:access-2" }]);
    } finally {
      await refreshed.close();
    }
  });
});
