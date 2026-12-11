import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { chromium } from "playwright";
import { createScriptedModelAdapter } from "@kasitek/runtime";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for MCP UI tests");

let db: Database;
let mcpServer: ReturnType<typeof createServer>;
let mcpUrl = "";

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-a",
  principalId: "principal-a",
  executionMode: "inline",
  model: { apiKey: "", model: "scripted" },
  workerId: "mcp-ui-test",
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

function json(response: ServerResponse, body: unknown): void {
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
  mcpServer = createServer(async (request, response) => {
    if (request.method === "GET") {
      response.writeHead(405);
      response.end();
      return;
    }
    if (request.method !== "POST") {
      response.writeHead(405);
      response.end();
      return;
    }
    const message = JSON.parse(await readBody(request)) as {
      id?: unknown;
      method?: string;
      params?: { protocolVersion?: string };
    };
    if (message.method === "initialize") {
      response.setHeader("mcp-session-id", "ui-session");
      json(response, {
        jsonrpc: "2.0",
        id: message.id,
        result: {
          protocolVersion: message.params?.protocolVersion ?? "2026-07-28",
          capabilities: { tools: {} },
          serverInfo: { name: "ui-mcp", version: "1.0.0" },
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
              description: "Echo a value",
              inputSchema: {
                type: "object",
                properties: { value: { type: "string" } },
                required: ["value"],
              },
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
        result: { content: [{ type: "text", text: "ok" }], isError: false },
      });
      return;
    }
    json(response, { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "not found" } });
  });
  await new Promise<void>((resolve) => {
    mcpServer.listen(0, "127.0.0.1", () => {
      const address = mcpServer.address();
      if (!address || typeof address === "string") throw new Error("mock server did not bind");
      mcpUrl = `http://127.0.0.1:${address.port}/mcp`;
      resolve();
    });
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => mcpServer.close(() => resolve()));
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

describe("MCP tools UI", () => {
  it("adds a custom MCP server and attaches it to an agent", async () => {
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
    const browser = await chromium.launch({ headless: true, executablePath });
    try {
      const page = await browser.newPage();
      // Diagnostics for the intermittent toolIds-missing failure: capture
      // what the UI actually submitted and any page errors.
      const consoleErrors: string[] = [];
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });
      page.on("pageerror", (err) => consoleErrors.push(`pageerror: ${err.message}`));
      const submittedAgentBodies: string[] = [];
      page.on("request", (req) => {
        if (req.method() === "POST" && req.url().includes("/v1/agents")) {
          submittedAgentBodies.push(req.postData() ?? "<no body>");
        }
      });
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
      if (await page.isVisible("#agentDialog[open]")) {
        await page.click("#agentDialogCancel");
      }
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
      await page.fill("#mcpSearch", "admin@kasitek.local");
      await page.waitForFunction(
        () => document.querySelector("#mcpCatalogueView")?.textContent?.includes("No tools match"),
        null,
        { timeout: 15_000 },
      );
      await page.click(".mcp-empty button");
      await page.waitForFunction(
        () => document.querySelector("#mcpCatalogueView")?.textContent?.includes("Linear"),
        null,
        { timeout: 15_000 },
      );
      expect(await page.inputValue("#mcpSearch")).toBe("");
      await page.click("#addCustomMcpButton");
      await page.fill("#mcpName", "UI MCP");
      await page.fill("#mcpDescription", "A local mock server");
      await page.fill("#mcpServerUrl", mcpUrl);
      await page.selectOption("#mcpAuthType", "none");
      await page.check("#mcpRisk");
      await page.click("#mcpConnectionSubmit");
      await page.waitForFunction(
        () => document.querySelector("#mcpToolsStatus")?.textContent?.includes("Connected UI MCP"),
        null,
        { timeout: 15_000 },
      );
      expect(await page.textContent("#mcpConnectedCount")).toBe("1");
      await page.click("#mcpTabConnected");
      await page.waitForFunction(
        () => document.querySelector("#mcpConnectedView")?.textContent?.includes("UI MCP"),
        null,
        { timeout: 15_000 },
      );
      expect(await page.textContent("#mcpConnectedView")).toContain("1 tool");
      await page.click("#systemClose");

      await page.click("#newAgent");
      await page.fill("#agentName", "ui-mcp-agent");
      await page.fill("#instructions", "You are an MCP test assistant. Use the MCP tool.");
      await page.fill("#model", "scripted");
      await page.click('[data-agent-tab="tools"]');
      await page.waitForFunction(
        () => document.querySelector("#agentToolsList")?.textContent?.includes("UI MCP"),
        null,
        { timeout: 15_000 },
      );
      await page.check("#agentToolsList .agent-mcp-card input[type=checkbox]");
      // Guard against a re-render landing between check and create (the UI
      // now preserves DOM selections across re-renders, but assert the
      // checked state actually stuck before submitting).
      for (let attempt = 0; attempt < 20; attempt += 1) {
        const checked = await page.evaluate(() =>
          document.querySelector("#agentToolsList .agent-mcp-card input[type=checkbox]")?.hasAttribute("checked") ||
          (document.querySelector("#agentToolsList .agent-mcp-card input[type=checkbox]") as HTMLInputElement | null)?.checked,
        );
        if (checked) break;
        await page.check("#agentToolsList .agent-mcp-card input[type=checkbox]").catch(() => undefined);
        await page.waitForTimeout(100);
      }
      const summary = await page.textContent("#toolsSummary");
      expect(summary).toContain("1 selected");
      await page.click("#createAgent");
      await page.waitForFunction(
        () => !document.querySelector("#agentDialog")?.hasAttribute("open"),
        null,
        { timeout: 15_000 },
      );
      await page.waitForFunction(
        () => document.querySelector("#status")?.textContent?.includes("deployed"),
        null,
        { timeout: 15_000 },
      );

      // Regression: reopening the create dialog must not inherit the
      // previous dialog's tool checkboxes (renderToolChoices preserves the
      // checked DOM state across re-renders, so the open path clears it).
      await page.click("#newAgent");
      await page.waitForFunction(
        () =>
          document.querySelector("#agentDialog")?.hasAttribute("open") &&
          document.querySelector("#agentToolsList")?.textContent?.includes("UI MCP"),
        null,
        { timeout: 15_000 },
      );
      expect(
        await page.evaluate(
          () => document.querySelectorAll("#agentToolsList input:checked").length,
        ),
      ).toBe(0);
      expect(await page.textContent("#toolsSummary")).toBe("None");
      await page.click("#agentDialogCancel");
      await page.waitForFunction(
        () => !document.querySelector("#agentDialog")?.hasAttribute("open"),
        null,
        { timeout: 15_000 },
      );

      const connection = await db.one<{ id: string }>(
        `select id from mcp_connections where tenant_id = $1 and name = 'UI MCP'`,
        ["tenant-a"],
      );
      expect(connection).toBeTruthy();
      const tool = await db.one<{ id: string }>(
        `select id from tools where connection_id = $1 and tenant_id = $2`,
        [connection!.id, "tenant-a"],
      );
      expect(tool).toBeTruthy();
      let agent: { config: { toolIds?: string[] } } | undefined;
      for (let attempt = 0; attempt < 200; attempt += 1) {
        agent = await db.one<{ config: { toolIds?: string[] } }>(
          `select av.config from agent_versions av
           join agents a on a.id = av.agent_id
           where a.tenant_id = $1 and a.name = 'ui-mcp-agent'
           order by av.version desc limit 1`,
          ["tenant-a"],
        );
        if (agent?.config.toolIds?.length) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      if (!agent?.config.toolIds?.length) {
        const domState = await page
          .evaluate(() => ({
            checkedValues: [...document.querySelectorAll("#agentToolsList input:checked")].map(
              (el) => (el as HTMLInputElement).value,
            ),
            allValues: [...document.querySelectorAll("#agentToolsList input")].map(
              (el) => (el as HTMLInputElement).value,
            ),
            summary: document.querySelector("#toolsSummary")?.textContent ?? null,
            dialogOpen: document.querySelector("#agentDialog")?.hasAttribute("open") ?? null,
            status: document.querySelector("#status")?.textContent ?? null,
          }))
          .catch((err) => ({ evaluateError: String(err) }));
        const allVersions = await db
          .query<{ version: number; config: unknown }>(
            `select av.version, av.config from agent_versions av
             join agents a on a.id = av.agent_id
             where a.tenant_id = $1 and a.name = 'ui-mcp-agent' order by av.version`,
            ["tenant-a"],
          )
          .catch(() => []);
        throw new Error(
          [
            "agent config missing toolIds after poll",
            `expected tool id: ${tool!.id}`,
            `submitted POST /v1/agents bodies: ${JSON.stringify(submittedAgentBodies)}`,
            `db versions: ${JSON.stringify(allVersions)}`,
            `dom state at failure: ${JSON.stringify(domState)}`,
            `console errors: ${JSON.stringify(consoleErrors)}`,
          ].join("\n"),
        );
      }
      expect(agent?.config.toolIds).toEqual([tool!.id]);

      const blocked = await app.inject({
        method: "DELETE",
        url: `/v1/mcp/connections/${connection!.id}`,
        headers: { authorization: "Bearer test-key" },
      });
      expect(blocked.statusCode).toBe(200);
      expect(blocked.json().disabled).toBe(true);
      expect(blocked.json().references).toBe(1);
      const disabled = await app.inject({
        method: "GET",
        url: `/v1/mcp/connections/${connection!.id}`,
        headers: { authorization: "Bearer test-key" },
      });
      expect(disabled.json().connection.status).toBe("disabled");
    } finally {
      await browser.close();
      await app.close();
    }
  }, 120_000);
});
