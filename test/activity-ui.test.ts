import { existsSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { chromium } from "playwright";
import { createScriptedModelAdapter } from "kasitek-agent-runtime";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import type { AgentVersionConfig } from "../packages/contracts/src/types.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for activity UI tests");

let db: Database;

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-a",
  principalId: "principal-a",
  executionMode: "inline",
  model: { apiKey: "", model: "scripted" },
  workerId: "activity-ui-test",
  registrationMode: "invite",
};

const echoTool = {
  name: "echo",
  description: "Echo arguments",
  kind: "echo" as const,
  inputSchema: { type: "object", properties: { value: { type: "string" } } },
};

const approvalTool = {
  name: "approval_tool",
  description: "Needs approval",
  kind: "echo" as const,
  inputSchema: { type: "object", properties: {} },
  requiresApproval: true,
};

async function startApp(turns: Parameters<typeof createScriptedModelAdapter>[0]) {
  await resetDatabase(db);
  await seedIdentity(db, {
    tenantId: "tenant-a",
    principalId: "principal-a",
    apiKey: "test-key",
    role: "admin",
  });
  const app = buildApp({
    db,
    config,
    modelFactory: () => createScriptedModelAdapter(turns),
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address() as { port: number };
  return { app, port: address.port };
}

async function request(
  app: Awaited<ReturnType<typeof startApp>>["app"],
  method: string,
  url: string,
  payload?: unknown,
) {
  const response = await app.inject({
    method: method as never,
    url,
    ...(payload !== undefined ? { payload } : {}),
    headers: { authorization: "Bearer test-key" },
  });
  return { status: response.statusCode, body: response.json() as Record<string, any> };
}

async function createAgent(
  app: Awaited<ReturnType<typeof startApp>>["app"],
  name: string,
  agentConfig: AgentVersionConfig,
) {
  const created = await request(app, "POST", "/v1/agents", { name, config: agentConfig });
  expect(created.status).toBe(200);
  const deployed = await request(app, "POST", `/v1/agents/${created.body.id}/deploy`, {});
  expect(deployed.status).toBe(200);
  return { agentId: created.body.id as string, deploymentId: deployed.body.id as string };
}

async function createConversation(
  app: Awaited<ReturnType<typeof startApp>>["app"],
  deploymentId: string,
) {
  const created = await request(app, "POST", "/v1/conversations", { deploymentId });
  expect(created.status).toBe(200);
  return created.body.id as string;
}

async function signIn(page: import("playwright").Page) {
  await page.click("#useApiKey");
  await page.fill("#apiKey", "test-key");
  await page.click("#saveKey");
  await page.waitForFunction(
    () => document.querySelector("#status")?.textContent?.includes("signed in"),
    null,
    { timeout: 15_000 },
  );
  await page.waitForFunction(
    () => document.body.dataset.workspaceReady === "true",
    null,
    { timeout: 15_000 },
  );
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
});

afterAll(async () => {
  await db.pool.end();
});

beforeEach(async () => {
  await resetDatabase(db);
});

describe("live activity UI", () => {
  it("shows activity, collapses after completion, and expands on demand", async () => {
    const executablePath =
      process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ?? chromium.executablePath();
    if (!existsSync(executablePath)) return;
    const { app, port } = await startApp([
      { toolCalls: [{ callId: "a1", name: "echo", arguments: { value: "hello" } }] },
      { content: "activity done" },
    ]);
    const agent = await createAgent(app, "activity-agent", {
      instructions: "Use the echo tool.",
      model: { model: "scripted" },
      tools: [echoTool],
    });
    const conversationId = await createConversation(app, agent.deploymentId);
    const browser = await chromium.launch({ headless: true, executablePath });
    try {
      const page = await browser.newPage();
      await page.goto(`http://127.0.0.1:${port}/ui?conversation=${conversationId}`);
      await signIn(page);
      await page.fill("#message", "run the tool");
      await page.click("#send");
      await page.waitForFunction(
        () => !document.querySelector("#liveActivity")?.hasAttribute("hidden"),
        null,
        { timeout: 15_000 },
      );
      await page.waitForFunction(
        () => document.querySelector("#liveActivityToggle")?.textContent?.includes("Show steps"),
        null,
        { timeout: 15_000 },
      );
      expect(await page.textContent("#liveActivityTitle")).toMatch(/Worked for|Completed/);
      expect(await page.isVisible("#liveActivityToggle")).toBe(true);
      expect(await page.getAttribute("#liveActivityToggle", "aria-expanded")).toBe("false");
      expect(await page.getAttribute("#send", "class")).not.toContain("is-stop");
      await page.click("#liveActivityToggle");
      await page.waitForFunction(
        () => document.querySelector("#liveActivityLanes")?.textContent?.includes("echo"),
        null,
        { timeout: 15_000 },
      );
      expect(await page.getAttribute("#liveActivityToggle", "aria-expanded")).toBe("true");
    } finally {
      await browser.close();
      await app.close();
    }
  }, 40_000);

  it("turns the send button into a stop button while a run waits for approval", async () => {
    const executablePath =
      process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ?? chromium.executablePath();
    if (!existsSync(executablePath)) return;
    const { app, port } = await startApp([
      { toolCalls: [{ callId: "a1", name: "approval_tool", arguments: {} }] },
      { content: "should not run" },
    ]);
    const agent = await createAgent(app, "approval-agent", {
      instructions: "Use the approval tool.",
      model: { model: "scripted" },
      tools: [approvalTool],
    });
    const conversationId = await createConversation(app, agent.deploymentId);
    const browser = await chromium.launch({ headless: true, executablePath });
    try {
      const page = await browser.newPage();
      await page.goto(`http://127.0.0.1:${port}/ui?conversation=${conversationId}`);
      await signIn(page);
      await page.fill("#message", "run the approval tool");
      await page.click("#send");
      await page.waitForFunction(
        () => !document.querySelector("#approval")?.hasAttribute("hidden"),
        null,
        { timeout: 15_000 },
      );
      expect(await page.getAttribute("#send", "class")).toContain("is-stop");
      expect(await page.getAttribute("#send", "aria-label")).toBe("Cancel run");
      await page.click("#send");
      await page.waitForFunction(
        () => document.querySelector("#status")?.textContent?.includes("cancelled"),
        null,
        { timeout: 15_000 },
      );
      expect(await page.getAttribute("#send", "class")).not.toContain("is-stop");
    } finally {
      await browser.close();
      await app.close();
    }
  }, 40_000);

  it("shows delegated subagent activity as a child lane", async () => {
    const executablePath =
      process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ?? chromium.executablePath();
    if (!existsSync(executablePath)) return;
    const { app, port } = await startApp([
      { toolCalls: [{ callId: "d1", name: "delegate_worker", arguments: { message: "do work" } }] },
      { content: "child result" },
      { content: "parent result" },
    ]);
    const worker = await createAgent(app, "worker", {
      instructions: "Do work.",
      model: { model: "scripted" },
    });
    const parent = await createAgent(app, "parent", {
      instructions: "Delegate.",
      model: { model: "scripted" },
      delegates: [{ agentId: worker.agentId, name: "delegate_worker" }],
    });
    const conversationId = await createConversation(app, parent.deploymentId);
    const browser = await chromium.launch({ headless: true, executablePath });
    try {
      const page = await browser.newPage();
      await page.goto(`http://127.0.0.1:${port}/ui?conversation=${conversationId}`);
      await signIn(page);
      await page.fill("#message", "delegate");
      await page.click("#send");
      await page.waitForFunction(
        () => !document.querySelector("#liveActivity")?.hasAttribute("hidden"),
        null,
        { timeout: 45_000 },
      );
      await page.waitForFunction(
        () => {
          const toggle = document.querySelector("#liveActivityToggle");
          return toggle && !toggle.hidden && toggle.textContent?.includes("Show steps");
        },
        null,
        { timeout: 45_000 },
      );
      expect(await page.textContent("#liveActivityMeta")).toContain("subagent");
      await page.click("#liveActivityToggle");
      await page.waitForFunction(
        () => document.querySelector("#liveActivityLanes")?.textContent?.includes("worker"),
        null,
        { timeout: 45_000 },
      );
      await page.waitForFunction(
        () => document.querySelectorAll("#liveActivityLanes .activity-lane-header").length > 0,
        null,
        { timeout: 45_000 },
      );
      await page.click("#liveActivityLanes .activity-lane-header");
      await page.waitForFunction(
        () => document.querySelector("#liveActivityLanes")?.textContent?.includes("Completed"),
        null,
        { timeout: 45_000 },
      );
    } finally {
      await browser.close();
      await app.close();
    }
  }, 120_000);
});
