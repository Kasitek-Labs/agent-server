import { createServer } from "node:http";
import { createConnection } from "node:net";
import { existsSync } from "node:fs";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import {
  createScriptedModelAdapter,
  type ModelProviderPort,
} from "@kasitek/agent-runtime";
import { buildApp, type AppDependencies } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { hashApiKey, seedIdentity } from "../packages/core/src/auth.js";
import { LocalWorker } from "../apps/worker/src/worker.js";
import { LocalRunExecutor } from "../packages/core/src/executor.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import type { AgentVersionConfig, ToolConfig } from "../packages/contracts/src/types.js";
import type { ServerTracer } from "../packages/core/src/telemetry.js";
import { WebSearchService } from "../packages/core/src/web-search/service.js";
import { AgentServerClient } from "../sdk/typescript/src/index.js";
import { chromium } from "playwright";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for server tests");

let db: Database;
let sharedDb: Database | undefined;
let app: FastifyInstance;

const config = (overrides: Partial<ServerConfig> = {}): ServerConfig => ({
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-a",
  principalId: "principal-a",
  executionMode: "inline",
  model: { apiKey: "", model: "scripted" },
  workerId: "test-worker",
  registrationMode: "invite",
  ...overrides,
});

function modelFactory(model: ModelProviderPort) {
  return () => model;
}

async function start(
  turns: Parameters<typeof createScriptedModelAdapter>[0],
  overrides: Partial<ServerConfig> = {},
  tracer?: ServerTracer,
  extraDeps: Partial<Pick<AppDependencies, "approvalClassifier" | "generateSessionTitles">> = {},
  webSearchFactory?: (database: Database) => WebSearchService,
) {
  if (!sharedDb) {
    sharedDb = createDatabase(databaseUrl);
    await migrate(sharedDb);
  }
  db = sharedDb;
  await resetDatabase(db);
  await seedIdentity(db, { tenantId: "tenant-a", principalId: "principal-a", apiKey: "test-key", grants: ["tools:echo"], role: "admin" });
  await seedIdentity(db, { tenantId: "tenant-a", principalId: "principal-no-grant", apiKey: "no-grant-key" });
  await seedIdentity(db, { tenantId: "tenant-a", principalId: "principal-member", apiKey: "member-key", grants: ["tools:echo"], role: "member" });
  await seedIdentity(db, { tenantId: "tenant-a", principalId: "principal-second", apiKey: "second-key", grants: ["tools:echo"], role: "admin" });
  await seedIdentity(db, { tenantId: "tenant-b", principalId: "principal-b", apiKey: "test-key-b", role: "admin" });
  const model = createScriptedModelAdapter(turns);
  app = buildApp({
    db,
    config: config(overrides),
    modelFactory: modelFactory(model),
    ...(tracer ? { tracer } : {}),
    ...(webSearchFactory ? { webSearch: webSearchFactory(db) } : {}),
    ...extraDeps,
  });
  await app.ready();
  return { model };
}

async function request(
  method: string,
  url: string,
  payload?: unknown,
  key = "test-key",
) {
  const response = await app.inject({
    method: method as never,
    url,
    ...(payload !== undefined ? { payload } : {}),
    headers: { authorization: `Bearer ${key}` },
  });
  return { status: response.statusCode, body: response.json() as Record<string, any> };
}

async function pollUntil(check: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("condition was not met");
}

async function createAgent(
  name: string,
  agentConfig: AgentVersionConfig,
  key = "test-key",
) {
  const created = await request("POST", "/v1/agents", { name, config: agentConfig }, key);
  expect(created.status).toBe(200);
  const deployed = await request("POST", `/v1/agents/${created.body.id}/deploy`, {}, key);
  expect(deployed.status).toBe(200);
  return { agentId: created.body.id as string, deploymentId: deployed.body.id as string };
}

async function createConversation(deploymentId: string, key = "test-key") {
  const created = await request("POST", "/v1/sessions", { deploymentId }, key);
  expect(created.status).toBe(200);
  return created.body.id as string;
}

async function signIn(page: import("playwright").Page): Promise<void> {
  await page.click("#useApiKey");
  await page.fill("#apiKey", "test-key");
  await page.click("#saveKey");
  await page.waitForFunction(
    () => document.querySelector("#status")?.textContent?.includes("signed in"),
    null,
    { timeout: 15000 },
  );
}

const echoTool: ToolConfig = {
  name: "echo",
  description: "Echo arguments",
  kind: "echo",
  inputSchema: { type: "object", properties: { value: { type: "string" } } },
};

afterEach(async () => {
  if (app) {
    await app.close();
    app = undefined as never;
  }
  await new Promise((resolve) => setTimeout(resolve, 100));
});

afterAll(async () => {
  if (sharedDb) await sharedDb.pool.end();
});

describe("agent server", () => {
  it("creates an agent, deploys it, and completes a conversation run", async () => {
    await start([{ content: "hello from the agent" }]);
    const { deploymentId } = await createAgent("assistant", {
      instructions: "Help.",
      model: { model: "scripted" },
    });
    const conversationId = await createConversation(deploymentId);

    const response = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "hi",
    });
    expect(response.status).toBe(200);
    expect(response.body.status).toBe("completed");

    const conversation = await request("GET", `/v1/sessions/${conversationId}`);
    expect(conversation.body.messages).toHaveLength(2);
    expect(conversation.body.messages[0].content).toBe("hi");
    expect(conversation.body.messages[1].content).toBe("hello from the agent");

    const run = await request("GET", `/v1/runs/${response.body.runId}`);
    expect(run.body.run.status).toBe("completed");
    expect(run.body.events.length).toBeGreaterThan(0);
  });

  it("carries tool results and assistant replies across turns", async () => {
    const { model } = await start([
      { toolCalls: [{ callId: "c1", name: "stash_create", arguments: { projectId: "proj_99" } }] },
      { content: "Created the project." },
      { content: "The project ID is proj_99." },
    ]);
    const tool: ToolConfig = {
      name: "stash_create",
      description: "Create a project",
      kind: "echo",
      inputSchema: { type: "object", properties: { projectId: { type: "string" } } },
    };
    const { deploymentId } = await createAgent("memory-agent", {
      instructions: "Use tools and remember results.",
      model: { model: "scripted" },
      tools: [tool],
    });
    const conversationId = await createConversation(deploymentId);
    const first = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "create the project",
    });
    expect(first.body.status).toBe("completed");
    const second = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "what was the project id?",
    });
    expect(second.body.status).toBe("completed");

    const secondTurn = model.calls[2];
    expect(secondTurn).toBeTruthy();
    const serialized = JSON.stringify(secondTurn.messages);
    expect(serialized).toContain("proj_99");
    expect(serialized).toContain("Created the project.");
    expect(serialized).toContain("create the project");
  });

  it("serves the session API aliases and canonical transcript", async () => {
    await start([{ content: "session api result" }]);
    const { deploymentId } = await createAgent("session-api-agent", {
      instructions: "Help.",
      model: { model: "scripted" },
    });
    const created = await request("POST", "/v1/sessions", { deploymentId });
    expect(created.status).toBe(200);
    const sessionId = created.body.id as string;

    const listed = await request("GET", "/v1/sessions");
    expect(listed.body.sessions.some((item: { id: string }) => item.id === sessionId)).toBe(true);

    const message = await request("POST", `/v1/sessions/${sessionId}/messages`, {
      content: "hello session",
    });
    expect(message.body.status).toBe("completed");

    const transcript = await request("GET", `/v1/sessions/${sessionId}/transcript`);
    expect(transcript.status).toBe(200);
    const roles = transcript.body.messages.map((item: { role: string }) => item.role);
    expect(roles).toContain("user");
    expect(roles).toContain("assistant");

    const detail = await request("GET", `/v1/sessions/${sessionId}`);
    expect(detail.body.messages.at(-1).content).toBe("session api result");

    const childId = crypto.randomUUID();
    await db.query(
      `insert into sessions(
         session_id, tenant_id, kind, visibility, parent_session_id, root_session_id, descriptor
       ) values ($1, 'tenant-a', 'child', 'internal', $2, $2, $3::jsonb)`,
      [childId, sessionId, JSON.stringify({ sessionId: childId, agentId: "child-agent", status: "idle", createdAtMs: 0, updatedAtMs: 0 })],
    );
    const listedAgain = await request("GET", "/v1/sessions");
    expect(listedAgain.body.sessions.some((item: { id: string }) => item.id === childId)).toBe(false);
  });

  it("runs web search through the agent and stores cited sources", async () => {
    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/search")) {
        return new Response(
          JSON.stringify({
            request_id: "req-web-1",
            results: [
              {
                title: "Kasitek",
                url: "https://example.com/kasitek",
                content: "Kasitek builds agent infrastructure.",
                published_date: "2026-12-01",
                score: 0.94,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    };
    await start(
      [
        { toolCalls: [{ callId: "ws1", name: "web_search", arguments: { query: "Kasitek" } }] },
        { content: "Here is the answer." },
      ],
      {},
      undefined,
      {},
      (database) => new WebSearchService(database, "test-secret", { fetchImpl: fakeFetch }),
    );
    const settings = await request("PUT", "/v1/web-search", {
      provider: "tavily",
      apiKey: "tvly-test",
      enabled: true,
    });
    expect(settings.status).toBe(200);
    const { deploymentId } = await createAgent("web-search-agent", {
      instructions: "Use web search.",
      model: { model: "scripted" },
      builtinTools: ["web_search", "web_fetch"],
    });
    const sessionId = await createConversation(deploymentId);
    const response = await request("POST", `/v1/sessions/${sessionId}/messages`, {
      content: "what is Kasitek?",
    });
    expect(response.body.status).toBe("completed");
    const detail = await request("GET", `/v1/sessions/${sessionId}`);
    const assistant = detail.body.messages.filter((message: { role: string }) => message.role === "assistant").at(-1);
    expect(assistant?.content).toBe("Here is the answer.");
    expect(assistant?.metadata?.sources).toEqual([
      { title: "Kasitek", url: "https://example.com/kasitek" },
    ]);
  });

  it("manages web search settings and per-provider credentials", async () => {
    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/res/v1/web/search")) {
        return new Response(
          JSON.stringify({
            web: { results: [{ title: "Kasitek", url: "https://example.com", description: "ok" }] },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    };
    await start(
      [],
      {},
      undefined,
      {},
      (database) => new WebSearchService(database, "test-secret", { fetchImpl: fakeFetch }),
    );
    const denied = await request("GET", "/v1/web-search", undefined, "member-key");
    expect(denied.status).toBe(403);

    const initial = await request("GET", "/v1/web-search");
    expect(initial.status).toBe(200);
    expect(initial.body.provider).toBe("tavily");
    expect(initial.body.providers).toHaveLength(3);
    expect(initial.body.providers.every((provider: { hasApiKey: boolean }) => !provider.hasApiKey)).toBe(true);

    const saved = await request("PUT", "/v1/web-search", {
      provider: "tavily",
      apiKey: "tvly-test",
      enabled: true,
      defaultLimit: 3,
      maxLimit: 5,
      allowedDomains: ["example.com"],
    });
    expect(saved.status).toBe(200);
    expect(saved.body.providers.find((provider: { id: string }) => provider.id === "tavily").hasApiKey).toBe(true);

    const switched = await request("PUT", "/v1/web-search", {
      provider: "brave",
      apiKey: "brave-test",
    });
    expect(switched.status).toBe(200);
    expect(switched.body.provider).toBe("brave");
    expect(switched.body.providers.find((provider: { id: string }) => provider.id === "brave").hasApiKey).toBe(true);
    expect(switched.body.providers.find((provider: { id: string }) => provider.id === "tavily").hasApiKey).toBe(true);

    const tested = await request("POST", "/v1/web-search/test", { provider: "brave" });
    expect(tested.status).toBe(200);
    expect(tested.body).toMatchObject({ ok: true, provider: "brave", resultCount: 1 });

    const usage = await request("GET", "/v1/web-search/usage");
    expect(usage.status).toBe(200);
    expect(usage.body.usage.searches).toBe(0);

    const deleted = await request("DELETE", "/v1/web-search/credentials/tavily");
    expect(deleted.status).toBe(200);
    expect(deleted.body.providers.find((provider: { id: string }) => provider.id === "tavily").hasApiKey).toBe(false);
  });

  it("creates an agent-scoped chat without an explicit deployment", async () => {
    await start([{ content: "agent scoped result" }]);
    const created = await request("POST", "/v1/agents", {
      name: "agent-scoped-chat",
      config: { instructions: "Help.", model: { model: "scripted" } },
    });
    expect(created.status).toBe(200);
    const session = await request("POST", "/v1/sessions", { agentId: created.body.id });
    expect(session.status).toBe(200);
    expect(session.body.activeAgentId).toBe(created.body.id);
    expect(session.body.deploymentId).toBeTruthy();

    const listed = await request("GET", `/v1/sessions?agentId=${created.body.id}`);
    expect(listed.body.sessions).toHaveLength(1);
    expect(listed.body.sessions[0].id).toBe(session.body.id);
    expect(listed.body.sessions[0].active_agent_id).toBe(created.body.id);

    const other = await request("POST", "/v1/agents", {
      name: "other-agent-chat",
      config: { instructions: "Help.", model: { model: "scripted" } },
    });
    const otherSession = await request("POST", "/v1/sessions", { agentId: other.body.id });
    const filtered = await request("GET", `/v1/sessions?agentId=${created.body.id}`);
    expect(filtered.body.sessions.some((item: { id: string }) => item.id === otherSession.body.id)).toBe(false);
  });

  it("names a new chat from the first exchange", async () => {
    const { model } = await start(
      [{ content: "Done." }, { content: "Stash Test Cleanup" }],
      {},
      undefined,
      { generateSessionTitles: true },
    );
    const { deploymentId } = await createAgent("title-agent", {
      instructions: "Help.",
      model: { model: "scripted" },
    });
    const sessionId = await createConversation(deploymentId);
    const response = await request("POST", `/v1/sessions/${sessionId}/messages`, {
      content: "delete the test item",
    });
    expect(response.body.status).toBe("completed");
    const row = await db.one<{ title: string | null }>(
      `select title from sessions where session_id = $1`,
      [sessionId],
    );
    expect(row?.title).toBe("Stash Test Cleanup");
    expect(model.calls).toHaveLength(2);
  });

  it("falls back to the first prompt when title generation fails", async () => {
    await start(
      [{ content: "Done." }, { error: new Error("title provider failed") }],
      {},
      undefined,
      { generateSessionTitles: true },
    );
    const { deploymentId } = await createAgent("title-fallback-agent", {
      instructions: "Help.",
      model: { model: "scripted" },
    });
    const sessionId = await createConversation(deploymentId);
    const response = await request("POST", `/v1/sessions/${sessionId}/messages`, {
      content: "delete the test item",
    });
    expect(response.body.status).toBe("completed");
    const row = await db.one<{ title: string | null }>(
      `select title from sessions where session_id = $1`,
      [sessionId],
    );
    expect(row?.title).toBe("delete the test item");
  });

  it("forks a session at a transcript boundary", async () => {
    await start([{ content: "fork source reply" }, { content: "fork branch reply" }]);
    const { deploymentId } = await createAgent("fork-agent", {
      instructions: "Help.",
      model: { model: "scripted" },
    });
    const created = await request("POST", "/v1/sessions", { deploymentId });
    const sessionId = created.body.id as string;
    const turn = await request("POST", `/v1/sessions/${sessionId}/messages`, {
      content: "fork source prompt",
    });
    expect(turn.body.status).toBe("completed");

    const fork = await request("POST", `/v1/sessions/${sessionId}/fork`, {
      atSequence: 1,
      title: "Forked chat",
    });
    expect(fork.status).toBe(200);
    expect(fork.body.atSequence).toBe(1);
    const forkId = fork.body.sessionId as string;
    expect(forkId).not.toBe(sessionId);

    const forked = await request("GET", `/v1/sessions/${forkId}`);
    expect(forked.status).toBe(200);
    expect(forked.body.session.kind).toBe("fork");
    expect(forked.body.session.title).toBe("Forked chat");
    expect(forked.body.messages).toHaveLength(1);
    expect(forked.body.messages[0].content).toBe("fork source prompt");

    const continued = await request("POST", `/v1/sessions/${forkId}/messages`, {
      content: "continue on the fork",
    });
    expect(continued.body.status).toBe("completed");
    const after = await request("GET", `/v1/sessions/${forkId}`);
    expect(after.body.messages.at(-1).content).toBe("fork branch reply");

    const listed = await request("GET", "/v1/sessions");
    expect(listed.body.sessions.some((item: { id: string }) => item.id === forkId)).toBe(true);
  });

  it("caps oversized tool output in the canonical transcript", async () => {
    const big = "x".repeat(100_000);
    await start([
      { toolCalls: [{ callId: "big-1", name: "echo", arguments: { value: big } }] },
      { content: "big tool done" },
    ]);
    const { deploymentId } = await createAgent("big-output-agent", {
      instructions: "Echo a large value.",
      model: { model: "scripted" },
      tools: [echoTool],
    });
    const conversationId = await createConversation(deploymentId);
    const response = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "echo the big value",
    });
    expect(response.body.status).toBe("completed");
    const toolRow = await db.one<{ payload: { content: { truncated?: boolean; sha256?: string } } }>(
      `select payload from session_transcript
       where session_id = $1 and role = 'tool' order by sequence desc limit 1`,
      [conversationId],
    );
    expect(toolRow?.payload.content.truncated).toBe(true);
    expect(toolRow?.payload.content.sha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it("keeps an approved turn in the transcript across the next message", async () => {
    const { model } = await start([
      { toolCalls: [{ callId: "ar1", name: "write_thing", arguments: { value: "approved" } }] },
      { content: "the approved write finished" },
      { content: "I remember the approved write" },
    ]);
    const { deploymentId } = await createAgent("approval-memory-agent", {
      instructions: "Use the tool.",
      model: { model: "scripted" },
      approvalPolicy: { mode: "ask" },
      tools: [
        {
          name: "write_thing",
          description: "Write something",
          kind: "echo",
          risk: "write",
          inputSchema: { type: "object", properties: { value: { type: "string" } } },
        },
      ],
    });
    const conversationId = await createConversation(deploymentId);
    const first = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "write once",
    });
    expect(first.body.status).toBe("waiting");
    const inbox = await request("GET", "/v1/approvals?status=pending");
    await request("POST", `/v1/approvals/${inbox.body.approvals[0].id}/decision`, {
      approved: true,
      scope: "once",
    });
    await pollUntil(async () => {
      const run = await request("GET", `/v1/runs/${first.body.runId}`);
      return run.body.run.status === "completed";
    });

    const second = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "what happened?",
    });
    expect(second.body.status).toBe("completed");
    const thirdTurn = model.calls[2];
    const serialized = JSON.stringify(thirdTurn.messages);
    expect(serialized).toContain("the approved write finished");
    expect(serialized).toContain('"value":"approved"');
  });

  it("keeps a failed prompt visible but out of the next model context", async () => {
    const { model } = await start([
      { error: new Error("model boom") },
      { content: "recovered answer" },
    ]);
    const { deploymentId } = await createAgent("failed-turn-agent", {
      instructions: "Handle failures.",
      model: { model: "scripted" },
    });
    const conversationId = await createConversation(deploymentId);
    const failed = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "this turn should fail",
    });
    expect(failed.body.status).toBe("failed");
    const visible = await request("GET", `/v1/sessions/${conversationId}`);
    expect(visible.body.messages.some((message: { content: string }) =>
      message.content.includes("this turn should fail"),
    )).toBe(true);

    const second = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "recover now",
    });
    expect(second.body.status).toBe("completed");
    const nextContext = JSON.stringify(model.calls[1].messages);
    expect(nextContext).not.toContain("this turn should fail");
    expect(nextContext).toContain("recover now");
  });

  it("keeps the normalized transcript across a model override", async () => {
    const { model } = await start([
      { toolCalls: [{ callId: "ms1", name: "echo", arguments: { value: "remembered" } }] },
      { content: "first model done" },
      { content: "second model done" },
    ]);
    const { deploymentId } = await createAgent("model-switch-agent", {
      instructions: "Remember.",
      model: { model: "scripted" },
      tools: [echoTool],
    });
    const conversationId = await createConversation(deploymentId);
    await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "remember this",
    });
    const switched = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "now with another model",
      model: "another-model",
    });
    expect(switched.body.status).toBe("completed");
    const serialized = JSON.stringify(model.calls[2].messages);
    expect(serialized).toContain("remembered");
    expect(serialized).toContain("first model done");
    expect(serialized).toContain("now with another model");
  });

  it("lists conversations with agent and latest run metadata", async () => {
    await start([{ content: "conversation list result" }]);
    const { agentId, deploymentId } = await createAgent("list-agent", {
      instructions: "List.",
      model: { model: "scripted" },
    });
    const conversationId = await createConversation(deploymentId);
    const run = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "list this conversation",
    });
    const listed = await request("GET", `/v1/sessions?agentId=${agentId}`);
    expect(listed.status).toBe(200);
    expect(listed.body.sessions[0]).toMatchObject({
      id: conversationId,
      active_agent_id: agentId,
      agent_name: "list-agent",
      first_message: "list this conversation",
      latest_run_status: "completed",
    });
    expect(listed.body.sessions[0].message_count).toBeGreaterThanOrEqual(2);
    const detail = await request("GET", `/v1/sessions/${conversationId}`);
    expect(detail.body.latestRun.id).toBe(run.body.runId);
  });

  it("stores a per-chat model override and applies it to the run", async () => {
    await start([{ content: "model override complete" }]);
    const { deploymentId } = await createAgent("model-agent", {
      instructions: "Model.",
      model: { model: "scripted" },
    });
    const created = await request("POST", "/v1/sessions", {
      deploymentId,
      model: "chat-model-a",
    });
    expect(created.status).toBe(200);
    expect(created.body.model).toBe("chat-model-a");
    const conversationId = created.body.id as string;

    const detail = await request("GET", `/v1/sessions/${conversationId}`);
    expect(detail.body.session.model).toBe("chat-model-a");

    const response = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "hi",
      model: "chat-model-b",
    });
    expect(response.status).toBe(200);
    expect(response.body.model).toBe("chat-model-b");
    const updated = await request("GET", `/v1/sessions/${conversationId}`);
    expect(updated.body.session.model).toBe("chat-model-b");
    const run = await request("GET", `/v1/runs/${response.body.runId}`);
    expect(run.body.run.input.model).toBe("chat-model-b");

    const patched = await request("PATCH", `/v1/sessions/${conversationId}`, {
      model: "chat-model-c",
    });
    expect(patched.status).toBe(200);
    expect(patched.body.session.model).toBe("chat-model-c");

    const invalid = await request("PATCH", `/v1/sessions/${conversationId}`, {
      model: " ",
    });
    expect(invalid.status).toBe(400);

    const missing = await request("PATCH", `/v1/sessions/${conversationId}`, {});
    expect(missing.status).toBe(400);
  });

  it("executes a registered tool through the runtime", async () => {
    await start([
      { toolCalls: [{ callId: "c1", name: "echo", arguments: { value: "ok" } }] },
      { content: "tool finished" },
    ]);
    const { deploymentId } = await createAgent("tool-agent", {
      instructions: "Use tools.",
      model: { model: "scripted" },
      tools: [echoTool],
    });
    const conversationId = await createConversation(deploymentId);
    const response = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "run the tool",
    });
    expect(response.body.status).toBe("completed");
    const run = await request("GET", `/v1/runs/${response.body.runId}`);
    expect(run.body.events.some((event: { type: string }) => event.type === "tool.completed")).toBe(true);
    const conversation = await request("GET", `/v1/sessions/${conversationId}`);
    expect(conversation.body.messages.at(-1).content).toBe("tool finished");
  });

  it("routes the next turn to the handoff target", async () => {
    const { model } = await start([]);
    const billing = await createAgent("billing", {
      instructions: "Handle billing.",
      model: { model: "scripted" },
    });
    const triage = await createAgent("triage", {
      instructions: "Route billing.",
      model: { model: "scripted" },
      handoffs: [
        {
          agentId: billing.agentId,
          description: "Handles invoices and refunds.",
          context: { mode: "all" },
        },
      ],
    });
    const toolName = `transfer_to_${billing.agentId.replace(/[^a-zA-Z0-9_]/g, "_").slice(0, 48)}`;
    model.pushTurn({ toolCalls: [{ callId: "h1", name: toolName, arguments: {} }] });
    model.pushTurn({ content: "billing handled it" });

    const conversationId = await createConversation(triage.deploymentId);
    const first = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "I need a refund",
    });
    expect(first.body.status).toBe("handoff");
    const conversation = await request("GET", `/v1/sessions/${conversationId}`);
    expect(conversation.body.session.active_agent_id).toBe(billing.agentId);

    const second = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "continue",
    });
    expect(second.body.status).toBe("completed");
    const transcript = await request("GET", `/v1/sessions/${conversationId}`);
    expect(transcript.body.messages.at(-1).content).toBe("billing handled it");
  });


  it("resolves registered tools by toolIds", async () => {
    const { model } = await start([
      { toolCalls: [{ callId: "c1", name: "registered_echo", arguments: { value: "ok" } }] },
      { content: "registered tool finished" },
    ]);
    const tool = await request("POST", "/v1/tools", {
      name: "registered_echo",
      kind: "echo",
      inputSchema: { type: "object", properties: { value: { type: "string" } } },
      config: { description: "Registered echo" },
    });
    expect(tool.status).toBe(200);
    const { deploymentId } = await createAgent("registered-tool-agent", {
      instructions: "Use the registered tool.",
      model: { model: "scripted" },
      toolIds: [tool.body.id],
    });
    const conversationId = await createConversation(deploymentId);
    const response = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "run registered tool",
    });
    expect(response.body.status).toBe("completed");
    const conversation = await request("GET", `/v1/sessions/${conversationId}`);
    expect(conversation.body.messages.at(-1).content).toBe("registered tool finished");
    expect(model.calls.length).toBe(2);
  });

  it("is idempotent for repeated message keys", async () => {
    await start([{ content: "only once" }]);
    const { deploymentId } = await createAgent("idempotent-agent", {
      instructions: "Answer once.",
      model: { model: "scripted" },
    });
    const conversationId = await createConversation(deploymentId);
    const first = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "same request",
      idempotencyKey: "same-key",
    });
    const second = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "same request",
      idempotencyKey: "same-key",
    });
    expect(second.body.idempotent).toBe(true);
    expect(second.body.runId).toBe(first.body.runId);
    const conversation = await request("GET", `/v1/sessions/${conversationId}`);
    expect(conversation.body.messages).toHaveLength(2);
  });

  it("streams persisted run events over SSE", async () => {
    await start([{ content: "streamed" }]);
    const { deploymentId } = await createAgent("sse-agent", {
      instructions: "Stream.",
      model: { model: "scripted" },
    });
    const conversationId = await createConversation(deploymentId);
    const response = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "stream this",
    });
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address() as { port: number };
    const persisted = await request("GET", `/v1/runs/${response.body.runId}/events`);
    const firstId = persisted.body.events[0].id as string;
    const controller = new AbortController();
    const stream = await fetch(
      `http://127.0.0.1:${address.port}/v1/runs/${response.body.runId}/events/stream`,
      { headers: { authorization: "Bearer test-key", "last-event-id": firstId }, signal: controller.signal },
    );
    expect(stream.status).toBe(200);
    const reader = stream.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    while (!text.includes("event: run.completed")) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += decoder.decode(chunk.value);
    }
    controller.abort();
    expect(text).not.toContain(`id: ${firstId}\n`);
    expect(text).toContain("event: run.completed");
  });

  it("restores conversations after an app restart", async () => {
    await start([{ content: "persisted" }]);
    const { deploymentId } = await createAgent("restart-agent", {
      instructions: "Persist.",
      model: { model: "scripted" },
    });
    const conversationId = await createConversation(deploymentId);
    await request("POST", `/v1/sessions/${conversationId}/messages`, { content: "persist me" });
    await app.close();
    app = buildApp({
      db,
      config: config(),
      modelFactory: modelFactory(createScriptedModelAdapter([])),
    });
    await app.ready();
    const restored = await request("GET", `/v1/sessions/${conversationId}`);
    expect(restored.body.messages).toHaveLength(2);
    expect(restored.body.messages.at(-1).content).toBe("persisted");
  });

  it("restores the session tree after an app restart", async () => {
    await start([{ content: "tree persists" }]);
    const host = await createAgent("restart-tree-host", {
      instructions: "Host.",
      model: { model: "scripted" },
    });
    const specialist = await createAgent("restart-tree-specialist", {
      instructions: "Specialize.",
      model: { model: "scripted" },
    });
    const conversationId = await createConversation(host.deploymentId);
    const session = await request("POST", `/v1/sessions/${conversationId}/sessions`, {
      agentId: specialist.agentId,
      message: "persist this session",
    });
    expect(session.status).toBe(200);
    await app.close();
    app = buildApp({
      db,
      config: config(),
      modelFactory: modelFactory(createScriptedModelAdapter([])),
    });
    await app.ready();
    const tree = await request("GET", `/v1/sessions/${conversationId}/tree`);
    expect(tree.body.sessions.some((entry: { sessionId: string }) => entry.sessionId === session.body.sessionId)).toBe(true);
  });

  it("discovers and invokes MCP tools", async () => {
    const mcp = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        const rpc = JSON.parse(body) as { id: number; method: string; params?: { name?: string; arguments?: unknown } };
        res.setHeader("content-type", "application/json");
        if (rpc.method === "tools/list") {
          res.end(JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              tools: [{
                name: "echo",
                description: "MCP echo",
                inputSchema: { type: "object", properties: { value: { type: "string" } } },
              }],
            },
          }));
          return;
        }
        if (rpc.method === "tools/call") {
          res.end(JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: { content: { echoed: rpc.params?.arguments } },
          }));
          return;
        }
        res.statusCode = 404;
        res.end("{}");
      });
    });
    await new Promise<void>((resolve) => mcp.listen(0, "127.0.0.1", resolve));
    const address = mcp.address() as { port: number };
    try {
      await start([
        {
          toolCalls: [
            {
              callId: "m1",
              name: "mcp_echo",
              arguments: { value: "hello" },
            },
          ],
        },
        { content: "mcp finished" },
      ]);
      const { deploymentId } = await createAgent("mcp-agent", {
        instructions: "Use MCP.",
        model: { model: "scripted" },
        tools: [{
          name: "mcp-placeholder",
          description: "MCP server",
          kind: "mcp",
          inputSchema: { type: "object" },
          mcp: { serverUrl: `http://127.0.0.1:${address.port}`, prefix: "mcp_" },
        }],
      });
      const conversationId = await createConversation(deploymentId);
      const response = await request("POST", `/v1/sessions/${conversationId}/messages`, {
        content: "use mcp",
      });
      expect(response.body.status).toBe("completed");
      const conversation = await request("GET", `/v1/sessions/${conversationId}`);
      expect(conversation.body.messages.at(-1).content).toBe("mcp finished");
    } finally {
      await new Promise<void>((resolve) => mcp.close(() => resolve()));
    }
  });

  it("requires approval for an MCP delete tool and resumes it", async () => {
    const calls: Array<{ name: string; arguments: unknown }> = [];
    const mcp = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        const rpc = JSON.parse(body) as {
          id: number;
          method: string;
          params?: { name?: string; arguments?: unknown };
        };
        res.setHeader("content-type", "application/json");
        if (rpc.method === "tools/list") {
          res.end(JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              tools: [{
                name: "delete_record",
                description: "Delete a record",
                inputSchema: { type: "object", properties: { id: { type: "string" } } },
                annotations: { destructiveHint: true },
              }],
            },
          }));
          return;
        }
        if (rpc.method === "tools/call") {
          calls.push({ name: rpc.params?.name ?? "", arguments: rpc.params?.arguments });
          res.end(JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: { content: { deleted: true } },
          }));
          return;
        }
        res.statusCode = 404;
        res.end("{}");
      });
    });
    await new Promise<void>((resolve) => mcp.listen(0, "127.0.0.1", resolve));
    const address = mcp.address() as { port: number };
    try {
      await start([
        {
          toolCalls: [
            { callId: "mcp-del", name: "mcp_delete_record", arguments: { id: "rec-1" } },
          ],
        },
        { content: "mcp approval done" },
      ]);
      const { deploymentId } = await createAgent("mcp-approval-agent", {
        instructions: "Use MCP.",
        model: { model: "scripted" },
        approvalPolicy: { mode: "ask" },
        tools: [{
          name: "mcp-placeholder",
          description: "MCP server",
          kind: "mcp",
          inputSchema: { type: "object" },
          mcp: { serverUrl: `http://127.0.0.1:${address.port}`, prefix: "mcp_" },
        }],
      });
      const conversationId = await createConversation(deploymentId);
      const waiting = await request("POST", `/v1/sessions/${conversationId}/messages`, {
        content: "delete it",
      });
      expect(waiting.body.status).toBe("waiting");
      const approval = await db.one<{
        tool_name: string;
        source: string;
        risk: string;
        status: string;
      }>(
        `select tool_name, source, risk, status from approval_requests where run_id = $1`,
        [waiting.body.runId],
      );
      expect(approval).toMatchObject({
        tool_name: "mcp_delete_record",
        source: "mcp",
        risk: "destructive",
        status: "pending",
      });
      expect(calls).toHaveLength(0);
      const decided = await request("POST", `/v1/runs/${waiting.body.runId}/approve`, {
        approved: true,
        scope: "once",
      });
      expect(decided.status).toBe(200);
      const conversation = await request("GET", `/v1/sessions/${conversationId}`);
      expect(conversation.body.messages.at(-1).content).toBe("mcp approval done");
      expect(calls).toEqual([{ name: "delete_record", arguments: { id: "rec-1" } }]);
    } finally {
      await new Promise<void>((resolve) => mcp.close(() => resolve()));
    }
  });

  it("returns MCP validation errors to the model", async () => {
    const mcp = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        const rpc = JSON.parse(body) as { id: number; method: string };
        res.setHeader("content-type", "application/json");
        if (rpc.method === "tools/list") {
          res.end(JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              tools: [{
                name: "echo",
                description: "MCP echo",
                inputSchema: { type: "object", properties: { limit: { type: "number" } } },
              }],
            },
          }));
          return;
        }
        if (rpc.method === "tools/call") {
          res.end(JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              content: [{ type: "text", text: "limit must be <= 50" }],
              isError: true,
            },
          }));
          return;
        }
        res.statusCode = 404;
        res.end("{}");
      });
    });
    await new Promise<void>((resolve) => mcp.listen(0, "127.0.0.1", resolve));
    const address = mcp.address() as { port: number };
    try {
      const { model } = await start([
        {
          toolCalls: [
            {
              callId: "m1",
              name: "mcp_echo",
              arguments: { limit: 100 },
            },
          ],
        },
        { content: "recovered" },
      ]);
      const { deploymentId } = await createAgent("mcp-error-agent", {
        instructions: "Use MCP.",
        model: { model: "scripted" },
        tools: [{
          name: "mcp-placeholder",
          description: "MCP server",
          kind: "mcp",
          inputSchema: { type: "object" },
          mcp: { serverUrl: `http://127.0.0.1:${address.port}`, prefix: "mcp_" },
        }],
      });
      const conversationId = await createConversation(deploymentId);
      const response = await request("POST", `/v1/sessions/${conversationId}/messages`, {
        content: "use a bad limit",
      });
      expect(response.body.status).toBe("completed");
      const toolMessage = model.calls[1]?.messages.find((message) => message.role === "tool");
      expect(JSON.stringify(toolMessage?.content)).toContain("limit must be <= 50");
      const conversation = await request("GET", `/v1/sessions/${conversationId}`);
      expect(conversation.body.messages.at(-1).content).toBe("recovered");
    } finally {
      await new Promise<void>((resolve) => mcp.close(() => resolve()));
    }
  });

  it("loads large MCP catalogs through search_tools", async () => {
    const mcp = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        const rpc = JSON.parse(body) as { id: number; method: string; params?: { name?: string; arguments?: unknown } };
        res.setHeader("content-type", "application/json");
        if (rpc.method === "tools/list") {
          res.end(JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              tools: Array.from({ length: 12 }, (_, index) => ({
                name: `echo_${index}`,
                description: `MCP echo ${index}`,
                inputSchema: { type: "object", properties: { value: { type: "string" } } },
              })),
            },
          }));
          return;
        }
        if (rpc.method === "tools/call") {
          res.end(JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: { content: { tool: rpc.params?.name, echoed: rpc.params?.arguments } },
          }));
          return;
        }
        res.statusCode = 404;
        res.end("{}");
      });
    });
    await new Promise<void>((resolve) => mcp.listen(0, "127.0.0.1", resolve));
    const address = mcp.address() as { port: number };
    try {
      const { model } = await start([
        {
          toolCalls: [
            {
              callId: "s1",
              name: "search_tools",
              arguments: { query: "mcp_echo_5" },
            },
          ],
        },
        {
          toolCalls: [
            {
              callId: "m1",
              name: "mcp_echo_5",
              arguments: { value: "hello" },
            },
          ],
        },
        { content: "catalog finished" },
      ]);
      const { deploymentId } = await createAgent("mcp-catalog-agent", {
        instructions: "Use MCP.",
        model: { model: "scripted" },
        tools: [{
          name: "mcp-placeholder",
          description: "MCP server",
          kind: "mcp",
          inputSchema: { type: "object" },
          mcp: { serverUrl: `http://127.0.0.1:${address.port}`, prefix: "mcp_" },
        }],
      });
      const conversationId = await createConversation(deploymentId);
      const response = await request("POST", `/v1/sessions/${conversationId}/messages`, {
        content: "use the fifth echo",
      });
      expect(response.body.status).toBe("completed");
      const firstTools = model.calls[0]?.tools.map((tool) => tool.name) ?? [];
      const secondTools = model.calls[1]?.tools.map((tool) => tool.name) ?? [];
      expect(firstTools).toContain("search_tools");
      expect(firstTools).not.toContain("mcp_echo_5");
      expect(secondTools).toContain("mcp_echo_5");
      const conversation = await request("GET", `/v1/sessions/${conversationId}`);
      expect(conversation.body.messages.at(-1).content).toBe("catalog finished");
    } finally {
      await new Promise<void>((resolve) => mcp.close(() => resolve()));
    }
  });

  it("suspends and resumes approval for a catalog-loaded MCP tool", async () => {
    let calls = 0;
    const mcp = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        const rpc = JSON.parse(body) as { id: number; method: string; params?: { name?: string; arguments?: unknown } };
        res.setHeader("content-type", "application/json");
        if (rpc.method === "tools/list") {
          res.end(JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              tools: Array.from({ length: 12 }, (_, index) => ({
                name: `echo_${index}`,
                description: `MCP echo ${index}`,
                inputSchema: { type: "object", properties: { value: { type: "string" } } },
              })),
            },
          }));
          return;
        }
        if (rpc.method === "tools/call") {
          calls += 1;
          res.end(JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: { content: { tool: rpc.params?.name, echoed: rpc.params?.arguments } },
          }));
          return;
        }
        res.statusCode = 404;
        res.end("{}");
      });
    });
    await new Promise<void>((resolve) => mcp.listen(0, "127.0.0.1", resolve));
    const address = mcp.address() as { port: number };
    try {
      await start([
        {
          toolCalls: [
            {
              callId: "s1",
              name: "search_tools",
              arguments: { query: "mcp_echo_5" },
            },
          ],
        },
        {
          toolCalls: [
            {
              callId: "m1",
              name: "mcp_echo_5",
              arguments: { value: "approved" },
            },
          ],
        },
        { content: "catalog approval finished" },
      ]);
      const { deploymentId } = await createAgent("mcp-approval-agent", {
        instructions: "Use MCP.",
        model: { model: "scripted" },
        tools: [{
          name: "mcp-placeholder",
          description: "MCP server",
          kind: "mcp",
          inputSchema: { type: "object" },
          requiresApproval: true,
          mcp: { serverUrl: `http://127.0.0.1:${address.port}`, prefix: "mcp_" },
        }],
      });
      const conversationId = await createConversation(deploymentId);
      const waiting = await request("POST", `/v1/sessions/${conversationId}/messages`, {
        content: "use the fifth echo",
      });
      expect(waiting.body.status).toBe("waiting");
      expect(calls).toBe(0);
      const approved = await request("POST", `/v1/runs/${waiting.body.runId}/approve`, {
        approved: true,
      });
      expect(approved.body.status).toBe("completed");
      expect(calls).toBe(1);
      const conversation = await request("GET", `/v1/sessions/${conversationId}`);
      expect(conversation.body.messages.at(-1).content).toBe("catalog approval finished");
    } finally {
      await new Promise<void>((resolve) => mcp.close(() => resolve()));
    }
  });

  it("suspends for approval and resumes with a decision", async () => {
    await start([
      { toolCalls: [{ callId: "d1", name: "danger", arguments: {} }] },
      { content: "approved and done" },
    ]);
    const danger: ToolConfig = {
      name: "danger",
      description: "Dangerous action",
      kind: "echo",
      inputSchema: { type: "object", properties: {} },
      requiresApproval: true,
    };
    const { deploymentId } = await createAgent("approval-agent", {
      instructions: "Use the dangerous tool.",
      model: { model: "scripted" },
      tools: [danger],
    });
    const conversationId = await createConversation(deploymentId);
    const waiting = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "do the dangerous thing",
    });
    expect(waiting.body.status).toBe("waiting");
    const approved = await request("POST", `/v1/runs/${waiting.body.runId}/approve`, {
      approved: true,
    });
    expect(approved.body.status).toBe("completed");
    const conversation = await request("GET", `/v1/sessions/${conversationId}`);
    expect(conversation.body.messages.at(-1).content).toBe("approved and done");
  });

  it("runs through the Postgres outbox worker", async () => {
    const { model } = await start([{ content: "queued result" }], { executionMode: "queue" });
    const { deploymentId } = await createAgent("worker-agent", {
      instructions: "Work.",
      model: { model: "scripted" },
    });
    const conversationId = await createConversation(deploymentId);
    const accepted = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "queue this",
    });
    expect(accepted.body.status).toBe("accepted");
    const executor = new LocalRunExecutor({ db, config: config({ executionMode: "queue" }), modelFactory: modelFactory(model) });
    const worker = new LocalWorker(db, executor, "test-worker");
    expect(await worker.runOnce()).toBe(true);
    const run = await request("GET", `/v1/runs/${accepted.body.runId}`);
    expect(run.body.run.status).toBe("completed");
  });

  it("exposes run metrics for the tenant", async () => {
    await start([{ content: "metric run" }]);
    const { deploymentId } = await createAgent("metrics-agent", {
      instructions: "Metrics.",
      model: { model: "scripted" },
    });
    const conversationId = await createConversation(deploymentId);
    await request("POST", `/v1/sessions/${conversationId}/messages`, { content: "count me" });
    const response = await app.inject({
      method: "GET",
      url: "/metrics",
      headers: { authorization: "Bearer test-key" },
    });
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain("kasitek_runs_total{status=\"completed\"} 1");
    expect(response.body).toContain("kasitek_root_sessions 1");
    expect(response.body).toContain("kasitek_queue_oldest_pending_seconds");
    expect(response.body).toContain("kasitek_pending_approvals 0");

  });

  it("creates, uses, and revokes API keys", async () => {
    await start([{ content: "key auth" }]);
    const created = await request("POST", "/v1/api-keys", { label: "test-key-2" });
    expect(created.status).toBe(200);
    const key = created.body.key as string;
    const hash = created.body.hash as string;
    const agents = await request("GET", "/v1/agents", undefined, key);
    expect(agents.status).toBe(200);
    const revoked = await request("DELETE", `/v1/api-keys/${hash}`);
    expect(revoked.status).toBe(200);
    const denied = await request("GET", "/v1/agents", undefined, key);
    expect(denied.status).toBe(401);
  });

  it("rejects invalid agent configs", async () => {
    await start([]);
    const response = await request("POST", "/v1/agents", {
      name: "invalid",
      config: { instructions: "", model: {} },
    });
    expect(response.status).toBe(200);
    expect(response.body.error.code).toBe("INVALID_AGENT");
  });

  it("stores full instructions and injects tuning", async () => {
    const { model } = await start([{ content: "hello" }]);
    const agent = await createAgent("role-agent", {
      instructions:
        "You are a support specialist for Acme. Your job is to help customers with orders and returns. You help with: Order status, Returns.",
      tuning: "Keep answers short.",
      model: { model: "scripted" },
    });

    const detail = await request("GET", `/v1/agents/${agent.agentId}`);
    const config = detail.body.versions?.[0]?.config;
    expect(config.instructions).toContain("You are a support specialist for Acme.");
    expect(config.instructions).toContain("Your job is to help customers with orders and returns.");
    expect(config.tuning).toBe("Keep answers short.");

    const conversationId = await createConversation(agent.deploymentId);
    await request("POST", `/v1/sessions/${conversationId}/messages`, { content: "hi" });
    expect(model.calls[0]?.messages[0]?.content).toContain(
      "User preferences (lower authority than the agent role):",
    );
    expect(model.calls[0]?.messages[0]?.content).toContain("Keep answers short.");
  });

  it("adds the built-in health tool when enabled", async () => {
    const { model } = await start([
      { toolCalls: [{ callId: "h1", name: "kasitek_service_health", arguments: {} }] },
      { content: "health checked" },
    ]);
    const agent = await createAgent("health-agent", {
      instructions: "Check health.",
      model: { model: "scripted" },
      builtinTools: ["system_health"],
    });
    const conversationId = await createConversation(agent.deploymentId);
    const response = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "is it healthy?",
    });
    expect(response.body.status).toBe("completed");
    const toolMessage = model.calls[1]?.messages.find(
      (message: { role?: string }) => message.role === "tool",
    );
    expect(toolMessage).toBeTruthy();
    const content =
      typeof toolMessage?.content === "string"
        ? toolMessage.content
        : JSON.stringify(toolMessage?.content);
    expect(content).toContain('"server":"ok"');
    expect(content).toContain('"database":"ok"');
  });

  it("cancels an accepted queued run", async () => {
    await start([{ content: "should not run" }], { executionMode: "queue" });
    const { deploymentId } = await createAgent("cancel-agent", {
      instructions: "Cancel.",
      model: { model: "scripted" },
    });
    const conversationId = await createConversation(deploymentId);
    const accepted = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "cancel this",
    });
    const cancelled = await request("POST", `/v1/runs/${accepted.body.runId}/cancel`, {
      reason: "test cancel",
    });
    expect(cancelled.body.status).toBe("cancelled");
    const run = await request("GET", `/v1/runs/${accepted.body.runId}`);
    expect(run.body.run.status).toBe("cancelled");
  });

  it("clears pending approval when a waiting run is cancelled", async () => {
    await start([{ toolCalls: [{ callId: "cancel-approval", name: "slow_approval", arguments: {} }] }]);
    const tool: ToolConfig = {
      name: "slow_approval",
      description: "Needs approval",
      kind: "echo",
      inputSchema: { type: "object", properties: {} },
      requiresApproval: true,
    };
    const { deploymentId } = await createAgent("cancel-approval-agent", {
      instructions: "Wait for approval.",
      model: { model: "scripted" },
      tools: [tool],
    });
    const conversationId = await createConversation(deploymentId);
    const waiting = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "request approval",
    });
    expect(waiting.body.status).toBe("waiting");
    const before = await request("GET", `/v1/runs/${waiting.body.runId}`);
    expect(before.body.run.pending_approvals).toHaveLength(1);
    const cancelled = await request("POST", `/v1/runs/${waiting.body.runId}/cancel`, {
      reason: "cancel waiting run",
    });
    expect(cancelled.body.status).toBe("cancelled");
    const after = await request("GET", `/v1/runs/${waiting.body.runId}`);
    expect(after.body.run.status).toBe("cancelled");
    expect(after.body.run.pending_approvals).toEqual([]);
  });

  it("controls a persistent specialist session", async () => {
    await start([
      { content: "first specialist reply" },
      { content: "second specialist reply" },
    ]);
    const host = await createAgent("session-host", {
      instructions: "Host.",
      model: { model: "scripted" },
    });
    const specialist = await createAgent("specialist", {
      instructions: "Specialize.",
      model: { model: "scripted" },
    });
    const conversationId = await createConversation(host.deploymentId);
    const created = await request("POST", `/v1/sessions/${conversationId}/sessions`, {
      agentId: specialist.agentId,
      message: "first task",
    });
    expect(created.status).toBe(200);
    const sessionId = created.body.sessionId as string;

    const waitFor = async (needle: string) => {
      for (let attempt = 0; attempt < 80; attempt += 1) {
        const current = await request("GET", `/v1/sessions/${sessionId}`);
        if (current.body.messages.some((message: { content: string }) => message.content === needle)) {
          return current.body;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error(`timed out waiting for ${needle}`);
    };

    const first = await waitFor("first specialist reply");
    expect(first.session.status).toBe("completed");
    const follow = await request("POST", `/v1/sessions/${sessionId}/messages`, {
      content: "second task",
    });
    expect(follow.status).toBe(200);
    const second = await waitFor("second specialist reply");
    expect(second.messages.some((message: { content: string }) => message.content === "second specialist reply")).toBe(true);
    const closed = await request("POST", `/v1/sessions/${sessionId}/close`);
    expect(closed.body.status).toBe("closed");
    const afterClose = await request("GET", `/v1/sessions/${sessionId}`);
    expect(afterClose.body.session.status).toBe("closed");
  });

  it("cancels a running specialist session", async () => {
    await start([{ content: "slow", delayMs: 500 }]);
    const host = await createAgent("cancel-host", {
      instructions: "Host.",
      model: { model: "scripted" },
    });
    const specialist = await createAgent("cancel-specialist", {
      instructions: "Slow.",
      model: { model: "scripted" },
    });
    const conversationId = await createConversation(host.deploymentId);
    const created = await request("POST", `/v1/sessions/${conversationId}/sessions`, {
      agentId: specialist.agentId,
      message: "slow task",
    });
    const sessionId = created.body.sessionId as string;
    const cancelled = await request("POST", `/v1/sessions/${sessionId}/cancel`, {
      reason: "test cancel",
    });
    expect(cancelled.body.status).toBe("cancelled");
    const current = await request("GET", `/v1/sessions/${sessionId}`);
    expect(current.body.session.status).toBe("cancelled");
  });

  it("serves the minimal UI", async () => {
    await start([]);
    const response = await app.inject({ method: "GET", url: "/ui" });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("text/html");
    expect(response.body).toContain("KasiTek Agent Server");
    expect(response.body).toContain("New chat");
    expect(response.body).not.toContain("localStorage");
    expect(response.headers["content-security-policy"]).toContain("default-src 'self'");
    const script = await app.inject({ method: "GET", url: "/ui/app.js" });
    expect(script.statusCode).toBe(200);
    expect(script.headers["content-type"]).toContain("javascript");
    const css = await app.inject({ method: "GET", url: "/ui/styles.css" });
    expect(css.statusCode).toBe(200);
    expect(css.headers["content-type"]).toContain("text/css");
    for (const file of ["marked.umd.js", "purify.min.js"]) {
      const vendor = await app.inject({ method: "GET", url: `/ui/vendor/${file}` });
      expect(vendor.statusCode).toBe(200);
      expect(vendor.headers["content-type"]).toContain("javascript");
    }
    const missingVendor = await app.inject({ method: "GET", url: "/ui/vendor/other.js" });
    expect(missingVendor.statusCode).toBe(404);
  });

  it("uses an HttpOnly UI session with CSRF-protected proxying", async () => {
    await start([]);
    const login = await app.inject({
      method: "POST",
      url: "/ui/session",
      payload: { apiKey: "test-key" },
    });
    expect(login.statusCode).toBe(200);
    const setCookie = Array.isArray(login.headers["set-cookie"])
      ? login.headers["set-cookie"][0]!
      : login.headers["set-cookie"]!;
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Strict");
    expect(login.body).not.toContain("test-key");
    const cookie = setCookie.split(";")[0]!;
    const csrfToken = login.json().csrfToken as string;
    expect(csrfToken).toBeTruthy();

    const denied = await app.inject({
      method: "GET",
      url: "/ui/api/v1/agents",
    });
    expect(denied.statusCode).toBe(401);

    const noCsrf = await app.inject({
      method: "POST",
      url: "/ui/api/v1/agents",
      headers: { cookie },
      payload: { name: "blocked", config: { instructions: "No.", model: { model: "scripted" } } },
    });
    expect(noCsrf.statusCode).toBe(403);
    expect(noCsrf.json().error.code).toBe("CSRF_FAILED");

    const created = await app.inject({
      method: "POST",
      url: "/ui/api/v1/agents",
      headers: { cookie, "x-csrf-token": csrfToken },
      payload: { name: "via-bff", config: { instructions: "BFF.", model: { model: "scripted" } } },
    });
    expect(created.statusCode).toBe(200);
    const listed = await app.inject({
      method: "GET",
      url: "/ui/api/v1/agents",
      headers: { cookie },
    });
    expect(listed.statusCode).toBe(200);
    expect(listed.json().agents).toHaveLength(1);

    const logout = await app.inject({
      method: "DELETE",
      url: "/ui/session",
      headers: { cookie, "x-csrf-token": csrfToken },
    });
    expect(logout.statusCode).toBe(204);
    const after = await app.inject({
      method: "GET",
      url: "/ui/api/v1/agents",
      headers: { cookie },
    });
    expect(after.statusCode).toBe(401);
  });

  it("rejects expired API keys and records last use", async () => {
    await start([]);
    const expiredKey = "sk_expired";
    await db.query(
      `insert into api_keys(key_hash, tenant_id, principal_id, label, expires_at)
       values ($1, 'tenant-a', 'principal-a', 'expired', now() - interval '1 minute')`,
      [hashApiKey(expiredKey)],
    );
    const expired = await request("GET", "/v1/agents", undefined, expiredKey);
    expect(expired.status).toBe(401);

    const created = await request("POST", "/v1/api-keys", {
      label: "temporary",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    expect(created.status).toBe(200);
    const used = await request("GET", "/v1/agents", undefined, created.body.key);
    expect(used.status).toBe(200);
    const keys = await request("GET", "/v1/api-keys");
    const row = keys.body.keys.find((key: { key_hash: string }) => key.key_hash === created.body.hash);
    expect(row.expires_at).toBeTruthy();
    expect(row.last_used_at).toBeTruthy();
  });

  it("approves and cancels runs through the UI", async () => {
    await start([
      { toolCalls: [{ callId: "u1", name: "ui_danger", arguments: {} }] },
      { toolCalls: [{ callId: "u2", name: "ui_danger", arguments: {} }] },
      { content: "approved in ui" },
    ]);
    const tool: ToolConfig = {
      name: "ui_danger",
      description: "Needs approval",
      kind: "echo",
      inputSchema: { type: "object", properties: {} },
      requiresApproval: true,
    };
    const { deploymentId } = await createAgent("ui-approval-agent", {
      instructions: "Ask before acting.",
      model: { model: "scripted" },
      tools: [tool],
    });
    const conversationId = await createConversation(deploymentId);
    const first = await request("POST", `/v1/sessions/${conversationId}/messages`, { content: "first" });
    const second = await request("POST", `/v1/sessions/${conversationId}/messages`, { content: "second" });
    expect(first.body.status).toBe("waiting");
    expect(second.body.status).toBe("waiting");
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address() as { port: number };
    const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ?? chromium.executablePath();
    if (!existsSync(executablePath)) return;
    const browser = await chromium.launch({ headless: true, executablePath });
    try {
      const page = await browser.newPage();
      await page.goto(`http://127.0.0.1:${address.port}/ui`);
      await signIn(page);
      await page.click("#openSystem");
      await page.click("#tabAdvanced");
      await page.click("#openIdButton");
      await page.fill("#conversationIdInput", conversationId);
      await page.fill("#runIdInput", first.body.runId);
      await page.click("#loadIds");
      await page.waitForFunction(() => document.querySelector("#status")?.textContent?.includes("waiting"), null, { timeout: 15000 });
      await page.waitForSelector(".approval-card", { timeout: 15000 });
      await page.click('[data-action="allow-once"]');
      await page.waitForFunction(
        () => document.querySelector("#transcript")?.textContent?.includes("approved in ui"),
        null,
        { timeout: 15000 },
      );
      const transcript = await page.textContent("#transcript");
      expect(transcript).toContain("approved in ui");

      await page.click("#openSystem");
      await page.click("#tabAdvanced");
      await page.click("#openIdButton");
      await page.fill("#runIdInput", second.body.runId);
      await page.click("#loadIds");
      await page.waitForFunction(() => document.querySelector("#status")?.textContent?.includes("waiting"), null, { timeout: 15000 });
      expect(await page.getAttribute("#send", "class")).toContain("is-stop");
      await page.click("#send");
      await page.waitForFunction(() => document.querySelector("#status")?.textContent?.includes("cancelled"), null, { timeout: 15000 });
    } finally {
      await browser.close();
    }
  }, 60_000);

  it("renders a specialist session tree in the UI", async () => {
    await start([{ content: "tree child result" }]);
    const host = await createAgent("tree-host", {
      instructions: "Host.",
      model: { model: "scripted" },
    });
    const specialist = await createAgent("tree-specialist", {
      instructions: "Specialize.",
      model: { model: "scripted" },
    });
    const conversationId = await createConversation(host.deploymentId);
    const session = await request("POST", `/v1/sessions/${conversationId}/sessions`, {
      agentId: specialist.agentId,
      message: "tree task",
    });
    expect(session.status).toBe(200);
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address() as { port: number };
    const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ?? chromium.executablePath();
    if (!existsSync(executablePath)) return;
    const browser = await chromium.launch({ headless: true, executablePath });
    try {
      const page = await browser.newPage();
      await page.goto(`http://127.0.0.1:${address.port}/ui`);
      await signIn(page);
      await page.click("#openSystem");
      await page.click("#tabAdvanced");
      await page.click("#openIdButton");
      await page.fill("#conversationIdInput", conversationId);
      await page.click("#loadIds");
      await page.waitForFunction(
        (sessionId) => document.querySelector("#tree")?.textContent?.includes(sessionId),
        session.body.sessionId,
        { timeout: 15000 },
      );
      const tree = await page.textContent("#tree");
      expect(tree).toContain(specialist.agentId);
    } finally {
      await browser.close();
    }
  }, 20_000);

  it("rate limits per principal", async () => {
    await start([], { rateLimitPerMinute: 1 });
    const first = await request("GET", "/v1/agents");
    expect(first.status).toBe(200);
    const header = await app.inject({
      method: "GET",
      url: "/v1/agents",
      headers: { authorization: "Bearer test-key" },
    });
    expect(header.headers["x-ratelimit-remaining"]).toBe("0");
    const second = await request("GET", "/v1/agents");
    expect(second.status).toBe(429);
    expect(second.body.error.code).toBe("RATE_LIMITED");
  });

  it("writes tenant-scoped audit records", async () => {
    await start([{ content: "ok" }]);
    await createAgent("audited-agent", { instructions: "Audit.", model: { model: "scripted" } });
    const entries = await request("GET", "/v1/audit");
    expect(entries.status).toBe(200);
    expect(entries.body.entries.some((entry: { action: string }) => entry.action === "agent.create")).toBe(true);
  });

  it("emits an OpenTelemetry-compatible run span", async () => {
    const spans: Array<{ name: string; attributes: Record<string, string | number | boolean> }> = [];
    const tracer: ServerTracer = {
      startSpan(name, attributes = {}) {
        const span = { name, attributes };
        spans.push(span);
        return { setAttribute(key, value) { span.attributes[key] = value; }, end() {} };
      },
    };
    await start([{ content: "traced" }], {}, tracer);
    const { deploymentId } = await createAgent("traced-agent", {
      instructions: "Trace.",
      model: { model: "scripted" },
    });
    const conversationId = await createConversation(deploymentId);
    await request("POST", `/v1/sessions/${conversationId}/messages`, { content: "trace me" });
    const runSpan = spans.find((span) => span.name === "agent.run");
    expect(runSpan).toBeDefined();
    expect(runSpan?.attributes.runId).toBeTruthy();
    expect(runSpan?.attributes["run.status"]).toBe("Completed");
    expect(spans.some((span) => span.name === "http.request" && span.attributes["http.status_code"] === 200)).toBe(true);
  });

  it("pins tool versions and applies auth, retry, and idempotency", async () => {
    const seen: Array<{ auth?: string; idem?: string; signature?: string; url: string }> = [];
    let firstCalls = 0;
    const first = createServer((req, res) => {
      firstCalls += 1;
      seen.push({ auth: req.headers.authorization, idem: req.headers["x-idem"] as string, signature: req.headers["x-signature"] as string, url: "v1" });
      if (firstCalls === 1) {
        res.statusCode = 500;
        res.end("retry");
        return;
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ version: 1 }));
    });
    const second = createServer((req, res) => {
      seen.push({ auth: req.headers.authorization, idem: req.headers["x-idem"] as string, signature: req.headers["x-signature"] as string, url: "v2" });
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ version: 2 }));
    });
    await new Promise<void>((resolve) => first.listen(0, "127.0.0.1", resolve));
    await new Promise<void>((resolve) => second.listen(0, "127.0.0.1", resolve));
    const firstAddress = first.address() as { port: number };
    const secondAddress = second.address() as { port: number };
    process.env.TOOL_TEST_TOKEN = "tool-secret";
    try {
      await start([
        { toolCalls: [{ callId: "v1c", name: "versioned_echo", arguments: { value: 1 } }] },
        { content: "v1 done" },
        { toolCalls: [{ callId: "v2c", name: "versioned_echo", arguments: { value: 2 } }] },
        { content: "v2 done" },
      ]);
      const secret = await request("POST", "/v1/secret-refs", {
        name: "tool-token",
        provider: "env",
        reference: "TOOL_TEST_TOKEN",
      });
      const tool = await request("POST", "/v1/tools", {
        name: "versioned_echo",
        kind: "http",
        inputSchema: { type: "object", properties: { value: { type: "number" } } },
        config: {
          description: "Versioned HTTP tool",
          url: `http://127.0.0.1:${firstAddress.port}/tool`,
          allowedHosts: ["127.0.0.1"],
          secretRef: secret.body.id,
          signingSecretRef: secret.body.id,
          retry: { maxAttempts: 2, backoffMs: 5 },
          timeoutMs: 1000,
          idempotencyHeader: "x-idem",
        },
      });
      expect(tool.status).toBe(200);
      const agent = await createAgent("versioned-tool-agent", {
        instructions: "Use the tool.",
        model: { model: "scripted" },
        toolIds: [tool.body.id],
      });
      const conversation1 = await createConversation(agent.deploymentId);
      const run1 = await request("POST", `/v1/sessions/${conversation1}/messages`, { content: "v1" });
      expect(run1.body.status).toBe("completed");
      process.env.TOOL_TEST_TOKEN = "tool-secret-rotated";

      const v2 = await request("POST", `/v1/tools/${tool.body.id}/versions`, {
        schema: { type: "object", properties: { value: { type: "number" } } },
        config: {
          description: "Versioned HTTP tool",
          url: `http://127.0.0.1:${secondAddress.port}/tool`,
          allowedHosts: ["127.0.0.1"],
          secretRef: secret.body.id,
          signingSecretRef: secret.body.id,
          idempotencyHeader: "x-idem",
        },
      });
      expect(v2.status).toBe(200);
      const version2 = await request("POST", `/v1/agents/${agent.agentId}/versions`, {
        config: {
          instructions: "Use the tool.",
          model: { model: "scripted" },
          toolIds: [tool.body.id],
        },
      });
      const deploy2 = await request("POST", `/v1/agents/${agent.agentId}/deploy`, {
        versionId: version2.body.id,
      });
      const conversation2 = await createConversation(deploy2.body.id);
      const run2 = await request("POST", `/v1/sessions/${conversation2}/messages`, { content: "v2" });
      expect(run2.body.status).toBe("completed");

      const details = await request("GET", `/v1/tools/${tool.body.id}`);
      expect(details.body.versions).toHaveLength(2);
      expect(seen.filter((entry) => entry.url === "v1")).toHaveLength(2);
      expect(seen.filter((entry) => entry.url === "v2")).toHaveLength(1);
      expect(seen.filter((entry) => entry.url === "v1").every((entry) => entry.auth === "Bearer tool-secret")).toBe(true);
      expect(seen.filter((entry) => entry.url === "v2").every((entry) => entry.auth === "Bearer tool-secret-rotated")).toBe(true);
      const v1Signature = seen.find((entry) => entry.url === "v1")?.signature;
      const v2Signature = seen.find((entry) => entry.url === "v2")?.signature;
      expect(v1Signature).not.toBe(v2Signature);
      expect(seen.every((entry) => Boolean(entry.idem))).toBe(true);
      expect(seen.every((entry) => Boolean(entry.signature))).toBe(true);
    } finally {
      delete process.env.TOOL_TEST_TOKEN;
      await new Promise<void>((resolve) => first.close(() => resolve()));
      await new Promise<void>((resolve) => second.close(() => resolve()));
    }
  }, 30_000);

  it("migrates an existing schema idempotently", async () => {
    await start([]);
    await migrate(db);
    await migrate(db);
    const ready = await request("GET", "/ready");
    expect(ready.status).toBe(200);
  });

  it("denies an approval and fails the run", async () => {
    await start([
      { toolCalls: [{ callId: "d1", name: "danger", arguments: {} }] },
      { content: "should not run" },
    ]);
    const danger: ToolConfig = {
      name: "danger",
      description: "Dangerous action",
      kind: "echo",
      inputSchema: { type: "object", properties: {} },
      requiresApproval: true,
    };
    const { deploymentId } = await createAgent("deny-agent", {
      instructions: "Use danger.",
      model: { model: "scripted" },
      tools: [danger],
    });
    const conversationId = await createConversation(deploymentId);
    const waiting = await request("POST", `/v1/sessions/${conversationId}/messages`, { content: "do it" });
    const denied = await request("POST", `/v1/runs/${waiting.body.runId}/approve`, {
      approved: false,
      reason: "no",
    });
    expect(denied.body.status).toBe("completed");
    const conversation = await request("GET", `/v1/sessions/${conversationId}`);
    expect(conversation.body.messages.at(-1).content).toBe("should not run");
  });

  it("resumes a queued run after an API restart", async () => {
    const { model } = await start([{ content: "after restart" }], { executionMode: "queue" });
    const { deploymentId } = await createAgent("restart-queue-agent", {
      instructions: "Work.",
      model: { model: "scripted" },
    });
    const conversationId = await createConversation(deploymentId);
    const accepted = await request("POST", `/v1/sessions/${conversationId}/messages`, { content: "queue" });
    expect(accepted.body.status).toBe("accepted");
    await app.close();
    app = buildApp({ db, config: config({ executionMode: "queue" }), modelFactory: modelFactory(model) });
    await app.ready();
    const executor = new LocalRunExecutor({ db, config: config({ executionMode: "queue" }), modelFactory: modelFactory(model) });
    const worker = new LocalWorker(db, executor, "restart-worker");
    expect(await worker.runOnce()).toBe(true);
    const run = await request("GET", `/v1/runs/${accepted.body.runId}`);
    expect(run.body.run.status).toBe("completed");
  });

  it("enforces tool grants", async () => {
    await start([
      { toolCalls: [{ callId: "g1", name: "needs_grant", arguments: {} }] },
      { content: "granted result" },
    ]);
    const tool: ToolConfig = {
      name: "needs_grant",
      description: "Needs grant",
      kind: "echo",
      inputSchema: { type: "object", properties: {} },
      requiredGrants: ["tools:echo"],
    };
    const agent = await createAgent("grant-agent", {
      instructions: "Use tool.",
      model: { model: "scripted" },
      tools: [tool],
    });
    const conversationId = await createConversation(agent.deploymentId);
    const allowed = await request("POST", `/v1/sessions/${conversationId}/messages`, { content: "allowed" });
    expect(allowed.body.status).toBe("completed");
  });

  it("satisfies the TypeScript client SDK contract", async () => {
    await start([{ content: "sdk result" }]);
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address() as { port: number };
    const client = new AgentServerClient({
      baseUrl: `http://127.0.0.1:${address.port}`,
      apiKey: "test-key",
    });
    const created = await client.createAgent("sdk-agent", {
      instructions: "SDK.",
      model: { model: "scripted" },
    });
    const deployed = await client.deploy(created.id as string, {});
    const session = await client.createSession(deployed.id as string);
    const run = await client.sendSessionMessage(session.id as string, "sdk hello");
    expect(run.runStatus).toBe("completed");
    const sessionResult = await client.getSession(session.id as string);
    expect((sessionResult as { messages: Array<{ content: string }> }).messages.at(-1)?.content).toBe("sdk result");
  });

  it("separates admin-only routes from normal callers", async () => {
    await start([]);
    const denied = await request("GET", "/v1/api-keys", undefined, "no-grant-key");
    expect(denied.status).toBe(403);
    const allowed = await request("GET", "/v1/api-keys");
    expect(allowed.status).toBe(200);
  });

  it("rejects cancellation of a terminal run", async () => {
    await start([{ content: "terminal" }]);
    const { deploymentId } = await createAgent("terminal-agent", {
      instructions: "Finish.",
      model: { model: "scripted" },
    });
    const conversationId = await createConversation(deploymentId);
    const run = await request("POST", `/v1/sessions/${conversationId}/messages`, { content: "finish" });
    const cancelled = await request("POST", `/v1/runs/${run.body.runId}/cancel`, {});
    expect(cancelled.status).toBe(409);
    expect(cancelled.body.error.code).toBe("RUN_TERMINAL");
  });

  it("rejects cross-tenant agent-version tool attachment", async () => {
    await start([{ content: "safe" }]);
    const tool = await request("POST", "/v1/tools", {
      name: "tenant-a-tool",
      kind: "echo",
      inputSchema: { type: "object" },
      config: { description: "A tool" },
    });
    const agent = await request("POST", "/v1/agents", {
      name: "tenant-b-agent",
      config: { instructions: "No.", model: { model: "scripted" }, toolIds: [tool.body.id] },
    }, "test-key-b");
    expect(agent.status).toBe(200);
    expect(agent.body.error.code).toBe("INVALID_TOOL_REFERENCE");
    const tenantB = await request("GET", "/v1/agents", undefined, "test-key-b");
    expect(tenantB.body.agents).toHaveLength(0);
  });

  it("rejects concurrent version publishes with optimistic concurrency", async () => {
    await start([]);
    const created = await request("POST", "/v1/agents", {
      name: "concurrent-agent",
      config: { instructions: "One.", model: { model: "scripted" } },
    });
    const config = { instructions: "Two.", model: { model: "scripted" } };
    const [first, second] = await Promise.all([
      request("POST", `/v1/agents/${created.body.id}/versions`, { config, expectedVersion: 1 }),
      request("POST", `/v1/agents/${created.body.id}/versions`, { config, expectedVersion: 1 }),
    ]);
    expect([first.status, second.status].sort()).toEqual([200, 409]);
  });

  it("tracks live SSE connections in metrics", async () => {
    await start([{ content: "sse metric" }]);
    const { deploymentId } = await createAgent("sse-metric-agent", {
      instructions: "Stream.",
      model: { model: "scripted" },
    });
    const conversationId = await createConversation(deploymentId);
    const run = await request("POST", `/v1/sessions/${conversationId}/messages`, { content: "stream" });
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address() as { port: number };
    const controller = new AbortController();
    const stream = await fetch(`http://127.0.0.1:${address.port}/v1/runs/${run.body.runId}/events/stream`, {
      headers: { authorization: "Bearer test-key" },
      signal: controller.signal,
    });
    expect(stream.status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const first = await app.inject({
      method: "GET",
      url: "/metrics",
      headers: { authorization: "Bearer test-key" },
    });
    expect(first.body).toContain("kasitek_sse_connections 1");
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 100));
    const second = await app.inject({
      method: "GET",
      url: "/metrics",
      headers: { authorization: "Bearer test-key" },
    });
    expect(second.body).toContain("kasitek_sse_connections 0");
  });

  it("runs the UI flow in a real browser", async () => {
    await start([{ content: "**ui result**\n\n| A | B |\n| --- | --- |\n| 1 | 2 |" }]);
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address() as { port: number };
    const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ?? chromium.executablePath();
    if (!existsSync(executablePath)) return;
    const browser = await chromium.launch({ headless: true, executablePath });
    try {
      const page = await browser.newPage();
      await page.goto(`http://127.0.0.1:${address.port}/ui`);
      const markdown = await page.evaluate(() => {
        const body = document.createElement("div");
        renderMarkdownBody(
          body,
          "**Bold** and `code`\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n- one\n- two\n\n[link](https://example.com)\n\n<script>window.__markdownXss = true</script>",
        );
        return body.innerHTML;
      });
      expect(markdown).toContain("<strong>Bold</strong>");
      expect(markdown).toContain("<code>code</code>");
      expect(markdown).toContain("<table>");
      expect(markdown).toContain("<li>one</li>");
      expect(markdown).toContain('target="_blank"');
      expect(markdown).not.toContain("<script");
      const sanitizedMarkdown = await page.evaluate(() => {
        const body = document.createElement("div");
        renderMarkdownBody(
          body,
          '<img src="x" onerror="window.__markdownXss = true"> [bad](javascript:alert(1))',
        );
        return body.innerHTML;
      });
      expect(sanitizedMarkdown).not.toContain("onerror");
      expect(sanitizedMarkdown).not.toContain("javascript:");
      await signIn(page);
      const uiEvidence = await page.evaluate(() => {
        const previousActivity = state.activity;
        const previousMessages = state.messages;
        resetActivity();
        state.activity = emptyActivityState();
        state.activity.rootRunId = "run-ui-test";
        state.activity.runIds.add("run-ui-test");
        const now = new Date().toISOString();
        applyActivityEvent({
          id: "1",
          runId: "run-ui-test",
          type: "tool.search",
          data: { query: "list linear projects", matches: ["mcp_linear__list_projects"] },
          createdAt: now,
        });
        applyActivityEvent({
          id: "2",
          runId: "run-ui-test",
          type: "tool.loaded",
          data: { tools: ["mcp_linear__list_projects"] },
          createdAt: now,
        });
        applyActivityEvent({
          id: "3",
          runId: "run-ui-test",
          type: "tool.completed",
          data: {
            callId: "c1",
            toolName: "mcp_linear__list_projects",
            isError: true,
            result: {
              error: "Invalid tool arguments",
              issues: [{ message: "value must be <= 50" }],
            },
          },
          createdAt: now,
        });
        renderActivity();
        const activity = document.querySelector("#liveActivity")?.textContent || "";
        state.messages = [{
          id: "ui-note",
          role: "assistant",
          content: "done",
          metadata: { wrapUpReason: "tool_calls", finishReason: "budget" },
        }];
        renderMessages();
        const note = document.querySelector(".message-note")?.textContent || "";
        state.activity = previousActivity;
        state.messages = previousMessages;
        renderActivity();
        renderMessages();
        return { activity, note };
      });
      expect(uiEvidence.activity).toContain("Searching tools");
      expect(uiEvidence.activity).toContain("Loaded 1 tool");
      expect(uiEvidence.activity).toContain("value must be <= 50");
      expect(uiEvidence.note).toContain("tool-call limit");
      expect(await page.evaluate(() => localStorage.getItem("kasitek.apiKey"))).toBeNull();
      const cookies = await page.context().cookies();
      const sessionCookie = cookies.find((cookie) => cookie.name === "kasitek_ui_session");
      expect(sessionCookie?.httpOnly).toBe(true);
      expect(sessionCookie?.sameSite).toBe("Strict");
      await page.fill("#agentName", "ui-agent");
      await page.fill("#instructions", "You are a UI test assistant. Help with UI tests.");
      await page.fill("#model", "scripted");
      expect(await page.isVisible("#agentKnowledgeTab")).toBe(false);
      await page.click("#createAgent");
      await page.waitForFunction(() => document.querySelector("#status")?.textContent?.includes("deployed"), null, { timeout: 30000 });
      await page.waitForFunction(
        () => document.querySelector("#chatModelLabel")?.textContent === "scripted",
        null,
        { timeout: 15000 },
      );
      await page.click("#chatModelButton");
      expect(await page.isVisible("#chatModelMenu")).toBe(true);
      expect(await page.textContent("#chatModelOptions")).toContain("Custom model");
      await page.keyboard.press("Escape");
      expect(await page.isVisible("#chatModelMenu")).toBe(false);
      await page.click("#configureAgent");
      expect(await page.isVisible("#agentKnowledgeTab")).toBe(true);
      await page.click("#agentKnowledgeTab");
      expect(await page.isVisible("#agentKnowledgeDetails")).toBe(true);
      await page.click("#openAttachKnowledge");
      await page.waitForFunction(
        () => document.querySelector("#attachKnowledgeEmpty")?.textContent?.includes("No collections available"),
        null,
        { timeout: 15000 },
      );
      await page.click("#attachKnowledgeUpload");
      await page.waitForFunction(
        () => document.querySelector("#uploadKnowledgeDialog")?.hasAttribute("open"),
        null,
        { timeout: 15000 },
      );
      await page.waitForFunction(
        () => document.querySelector("#uploadKnowledgeDestinationName")?.textContent?.includes("General"),
        null,
        { timeout: 15000 },
      );
      await page.setInputFiles("#uploadKnowledgeFile", {
        name: "ui-policy.md",
        mimeType: "text/markdown",
        buffer: Buffer.from("# UI policy\n\nRefunds are available within 30 days."),
      });
      await page.click("#uploadKnowledgeSubmit");
      await page.waitForFunction(
        () => document.querySelector("#uploadKnowledgeStatus")?.textContent?.includes("Uploading"),
        null,
        { timeout: 15000 },
      );
      let knowledgeJob: { id: string } | undefined;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        knowledgeJob = await db.one<{ id: string }>(
          `select id from knowledge_jobs order by created_at desc limit 1`,
        );
        if (knowledgeJob) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(knowledgeJob).toBeTruthy();
      await (app as unknown as { knowledge: { processJob(id: string): Promise<boolean> } }).knowledge.processJob(
        knowledgeJob!.id,
      );
      await page.waitForFunction(
        () => !document.querySelector("#uploadKnowledgeDialog")?.hasAttribute("open"),
        null,
        { timeout: 15000 },
      );
      await page.click("#openUploadKnowledge");
      await page.waitForFunction(
        () => document.querySelector("#uploadKnowledgeDialog")?.hasAttribute("open"),
        null,
        { timeout: 15000 },
      );
      await page.click("#uploadSourceTextTab");
      expect(await page.isVisible("#uploadSourceTextPanel")).toBe(true);
      await page.fill("#uploadKnowledgeTextTitle", "Pasted policy");
      await page.fill(
        "#uploadKnowledgeText",
        "Pasted policy: refunds are reviewed within 14 days.",
      );
      await page.click("#uploadKnowledgeSubmit");
      await page.waitForFunction(
        () => document.querySelector("#uploadKnowledgeStatus")?.textContent?.includes("Uploading"),
        null,
        { timeout: 15000 },
      );
      let pastedJob: { id: string } | undefined;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        pastedJob = await db.one<{ id: string }>(
          `select j.id from knowledge_jobs j
           join knowledge_documents d on d.id = j.document_id
           where d.filename = 'Pasted policy.txt'
           order by j.created_at desc limit 1`,
        );
        if (pastedJob) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(pastedJob).toBeTruthy();
      await (app as unknown as { knowledge: { processJob(id: string): Promise<boolean> } }).knowledge.processJob(
        pastedJob!.id,
      );
      await page.waitForFunction(
        () => !document.querySelector("#uploadKnowledgeDialog")?.hasAttribute("open"),
        null,
        { timeout: 15000 },
      );
      await page.click("#openAttachKnowledge");
      await page.waitForSelector("#attachKnowledgeTable tr");
      await page.fill("#attachKnowledgeSearch", "General");
      await page.waitForFunction(
        () => document.querySelector("#attachKnowledgeTable")?.textContent?.includes("General"),
        null,
        { timeout: 15000 },
      );
      await page.click("#attachKnowledgeTable button");
      await page.waitForFunction(
        () => document.querySelector("#knowledgePreviewDialog")?.hasAttribute("open"),
        null,
        { timeout: 15000 },
      );
      await page.click("#knowledgePreviewCloseButton");
      await page.click("#attachKnowledgeCancel");
      await page.click("#createAgent");
      await page.waitForFunction(
        () => document.querySelector("#status")?.textContent?.includes("configuration saved"),
        null,
        { timeout: 15000 },
      );
      let uiAgent: { id: string } | undefined;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const agents = await request("GET", "/v1/agents");
        uiAgent = agents.body.agents.find((agent: { name: string }) => agent.name === "ui-agent");
        if (uiAgent) break;
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
      expect(uiAgent).toBeTruthy();
      const agentDetail = await request("GET", `/v1/agents/${uiAgent!.id}`);
      expect(agentDetail.body.versions[0].config.knowledgeBaseIds).toHaveLength(1);
      const documents = await request("GET", `/v1/knowledge-bases/${agentDetail.body.versions[0].config.knowledgeBaseIds[0]}/documents`);
      expect(documents.body.documents[0].status).toBe("ready");
      expect(
        documents.body.documents.some((doc: { filename: string }) => doc.filename === "Pasted policy.txt"),
      ).toBe(true);
      await page.click("#newConversation");
      await page.waitForFunction(() => document.querySelector("#status")?.textContent?.includes("chat"), null, { timeout: 15000 });
      await page.fill("#message", "hello ui");
      await page.click("#send");
      await page.waitForFunction(() => document.querySelector("#transcript")?.textContent?.includes("ui result"), null, { timeout: 15000 });
      const transcript = await page.textContent("#transcript");
      expect(transcript).toContain("ui result");
      const transcriptHtml = await page.innerHTML("#transcript");
      expect(transcriptHtml).toContain("<strong>ui result</strong>");
      expect(transcriptHtml).toContain("<table>");
      await page.click("#runChip");
      await page.click("#refresh");
      await page.waitForFunction(
        () => document.querySelector("#runEvents")?.textContent?.includes("run.completed"),
        null,
        { timeout: 15000 },
      );
      await page.click("#openSystem");
      await page.click("#tabAdvanced");
      await page.click("#deadJobsButton");
      await page.click("#listDead");
      await page.waitForFunction(
        () => document.querySelector("#adminStatus")?.textContent?.includes("No dead jobs"),
        null,
        { timeout: 15000 },
      );
    } finally {
      await browser.close();
    }
  }, 45_000);

  it("drives approval modes, inline cards, the inbox, and history in the UI", async () => {
    await start([
      { toolCalls: [{ callId: "u1", name: "write_thing", arguments: { value: "one" } }] },
      { content: "approval ui done" },
      { toolCalls: [{ callId: "u2", name: "write_thing", arguments: { value: "two" } }] },
      { content: "inbox done" },
      { toolCalls: [{ callId: "u3", name: "write_thing", arguments: { value: "three" } }] },
      { content: "full access done" },
      { toolCalls: [{ callId: "u4", name: "write_thing", arguments: { value: "four" } }] },
      { content: "denied ui done" },
      { toolCalls: [{ callId: "u5", name: "write_thing", arguments: { value: "five" } }] },
      { toolCalls: [{ callId: "u6", name: "write_thing", arguments: { value: "six" } }] },
      { content: "scope ui done" },
    ]);
    const { deploymentId } = await createAgent("approval-ui-agent", {
      instructions: "Use the tool.",
      model: { model: "scripted" },
      approvalPolicy: { mode: "ask" },
      tools: [
        {
          name: "write_thing",
          description: "Write something",
          kind: "echo",
          risk: "write",
          inputSchema: { type: "object", properties: { value: { type: "string" } } },
        },
      ],
    });
    await createConversation(deploymentId);
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address() as { port: number };
    const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ?? chromium.executablePath();
    if (!existsSync(executablePath)) return;
    const browser = await chromium.launch({ headless: true, executablePath });
    try {
      const page = await browser.newPage();
      const waitForIdle = () =>
        page.waitForFunction(
          () => !document.querySelector("#send")?.classList.contains("is-stop"),
          null,
          { timeout: 20000 },
        );
      await page.goto(`http://127.0.0.1:${address.port}/ui`);
      await signIn(page);
      await page.waitForSelector(".agent-item", { timeout: 15000 });
      await page.click(".agent-item");
      await page.waitForSelector(".agent-chat-row", { timeout: 15000 });
      await page.click(".agent-chat-row");
      await page.waitForSelector("#message", { state: "visible", timeout: 15000 });
      await page.waitForFunction(
        () => document.querySelector("#approvalModeLabel")?.textContent?.includes("Ask for approval"),
        null,
        { timeout: 15000 },
      );

      await page.click("#approvalModeButton");
      await page.click('[data-approval-mode="full"]');
      await page.waitForFunction(
        () => document.querySelector("#approvalModeLabel")?.textContent?.includes("Full access"),
        null,
        { timeout: 15000 },
      );
      const policies = await request("GET", "/v1/approval-policies?scopeType=session");
      expect(policies.body.policies[0]?.mode).toBe("full");

      await page.click("#approvalModeButton");
      await page.click('[data-approval-mode="ask"]');
      await page.waitForFunction(
        () => document.querySelector("#approvalModeLabel")?.textContent?.includes("Ask for approval"),
        null,
        { timeout: 15000 },
      );

      await page.fill("#message", "write it");
      await page.click("#send");
      await page.waitForSelector(".approval-card", { timeout: 20000 });
      expect(await page.textContent(".approval-card .risk-write")).toContain("write");
      expect(await page.textContent(".approval-card .approval-pill.source")).toContain("Custom");
      await page.click('[data-action="allow-once"]');
      await page.waitForFunction(
        () => document.querySelector("#transcript")?.textContent?.includes("approval ui done"),
        null,
        { timeout: 20000 },
      );
      await waitForIdle();

      await page.fill("#message", "write again");
      await page.click("#send");
      await page.waitForSelector(".approval-card", { timeout: 20000 });
      await page.click("#openApprovals");
      await page.waitForSelector("#approvalsList .approval-row", { timeout: 15000 });
      await page.check("#approvalsSelectAll");
      await page.click("#approvalsApproveSelected");
      await page.waitForFunction(
        () => document.querySelector("#transcript")?.textContent?.includes("inbox done"),
        null,
        { timeout: 20000 },
      );
      await waitForIdle();
      await page.click("#approvalsTabHistory");
      await page.waitForSelector("#approvalsList .approval-status-pill.approved", {
        timeout: 15000,
      });
      await page.click("#approvalsDone");

      await page.click("#approvalModeButton");
      await page.click('[data-approval-mode="full"]');
      await page.fill("#message", "write without asking");
      await page.click("#send");
      await page.waitForFunction(
        () => document.querySelector("#transcript")?.textContent?.includes("full access done"),
        null,
        { timeout: 20000 },
      );
      await waitForIdle();

      await page.click("#approvalModeButton");
      await page.click('[data-approval-mode="ask"]');
      await page.fill("#message", "deny it");
      await page.click("#send");
      await page.waitForSelector(".approval-card", { timeout: 20000 });
      await page.click('[data-action="deny"]');
      await page.waitForFunction(
        () => document.querySelector("#transcript")?.textContent?.includes("denied ui done"),
        null,
        { timeout: 20000 },
      );
      await waitForIdle();

      await page.setViewportSize({ width: 390, height: 800 });
      await page.fill("#message", "scope it");
      await page.click("#send");
      await page.waitForSelector(".approval-card", { timeout: 20000 });
      expect(await page.isVisible(".approval-card")).toBe(true);
      await page.selectOption(".approval-scope", "session");
      await page.click('[data-action="allow-scope"]');
      await page.waitForFunction(
        () => document.querySelector("#transcript")?.textContent?.includes("scope ui done"),
        null,
        { timeout: 20000 },
      );
    } finally {
      await browser.close();
    }
  }, 90_000);

  it("shows per-agent chats and auto-names a new chat", async () => {
    await start(
      [{ content: "Hello from the agent" }, { content: "Friendly Greeting" }],
      {},
      undefined,
      { generateSessionTitles: true },
    );
    const { agentId } = await createAgent("layout-agent", {
      instructions: "Help.",
      model: { model: "scripted" },
    });
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address() as { port: number };
    const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ?? chromium.executablePath();
    if (!existsSync(executablePath)) return;
    const browser = await chromium.launch({ headless: true, executablePath });
    try {
      const page = await browser.newPage();
      await page.goto(`http://127.0.0.1:${address.port}/ui`);
      await signIn(page);
      await page.waitForSelector(".agent-item", { timeout: 15000 });
      await page.click(".agent-item");
      await page.waitForSelector("#agentHome:not([hidden])", { timeout: 15000 });
      expect(await page.isVisible("#agentHomeNewChat")).toBe(true);
      expect(await page.textContent("#agentHomeList")).toContain("No chats with layout-agent yet");

      await page.click("#newConversation");
      await page.waitForSelector("#message", { state: "visible", timeout: 15000 });
      await page.fill("#message", "hi");
      await page.click("#send");
      await page.waitForFunction(
        () => document.querySelector("#transcript")?.textContent?.includes("Hello from the agent"),
        null,
        { timeout: 20000 },
      );

      await page.click("#backToChats");
      await page.waitForSelector(".agent-chat-row", { timeout: 15000 });
      await page.waitForFunction(
        () => document.querySelector("#agentHomeList")?.textContent?.includes("Friendly Greeting"),
        null,
        { timeout: 15000 },
      );
      const url = new URL(page.url());
      expect(url.searchParams.get("agent")).toBe(agentId);
      expect(url.searchParams.get("session")).toBeNull();
    } finally {
      await browser.close();
    }
  }, 45_000);

  it("configures web search in settings and renders cited sources", async () => {
    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/res/v1/llm/context")) {
        return new Response(
          JSON.stringify({
            grounding: {
              generic: [
                {
                  title: "Brave result",
                  url: "https://example.com/brave",
                  snippets: ["Brave search result."],
                },
              ],
            },
            sources: {},
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/res/v1/web/search")) {
        return new Response(
          JSON.stringify({
            web: { results: [{ title: "Brave test", url: "https://example.com/brave", description: "ok" }] },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/search")) {
        return new Response(
          JSON.stringify({
            results: [
              {
                title: "Kasitek docs",
                url: "https://example.com/kasitek-docs",
                content: "Kasitek builds agent infrastructure.",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    };
    await start(
      [
        { toolCalls: [{ callId: "ws-ui", name: "web_search", arguments: { query: "Kasitek" } }] },
        { content: "Here is the answer." },
      ],
      {},
      undefined,
      {},
      (database) => new WebSearchService(database, "test-secret", { fetchImpl: fakeFetch }),
    );
    const { deploymentId } = await createAgent("web-ui-agent", {
      instructions: "Use web search.",
      model: { model: "scripted" },
      builtinTools: ["web_search", "web_fetch"],
    });
    await createConversation(deploymentId);
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address() as { port: number };
    const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ?? chromium.executablePath();
    if (!existsSync(executablePath)) return;
    const browser = await chromium.launch({ headless: true, executablePath });
    try {
      const page = await browser.newPage();
      await page.goto(`http://127.0.0.1:${address.port}/ui`);
      await signIn(page);
      await page.click("#openSystem");
      await page.click("#tabTools");
      await page.waitForSelector('#webSearchProviderCards [data-provider="tavily"]', {
        timeout: 15000,
      });
      await page.click('[data-provider="tavily"] button');
      await page.waitForSelector("#webSearchConnectDialog[open]", { timeout: 15000 });
      await page.fill("#webSearchConnectKey", "tvly-test");
      await page.click("#webSearchConnectSubmit");
      await page.waitForFunction(
        () => document.querySelector("#webSearchToolsStatus")?.textContent?.includes("Connected to Tavily"),
        null,
        { timeout: 15000 },
      );
      await page.click("#systemClose");
      await page.waitForSelector(".agent-item", { timeout: 15000 });
      await page.click(".agent-item");
      await page.waitForSelector("#configureAgent:not([disabled])", { timeout: 15000 });
      await page.click("#configureAgent");
      await page.click('[data-agent-tab="tools"]');
      await page.waitForSelector('#agentWebSearchCards [data-provider="brave"]', {
        timeout: 15000,
      });
      await page.click('#agentWebSearchCards [data-provider="brave"] button:has-text("Connect")');
      await page.waitForSelector("#webSearchConnectDialog[open]", { timeout: 15000 });
      await page.fill("#webSearchConnectKey", "brave-test");
      await page.click("#webSearchConnectSubmit");
      await page.waitForFunction(
        () => document.querySelector("#agentWebSearchStatus")?.textContent?.includes("connected and selected"),
        null,
        { timeout: 15000 },
      );
      await page.click("#createAgent");
      await page.waitForFunction(
        () => document.querySelector("#status")?.textContent?.includes("configuration saved"),
        null,
        { timeout: 20000 },
      );
      await page.waitForSelector(".agent-chat-row", { timeout: 15000 });
      await page.click(".agent-chat-row");
      await page.waitForSelector("#message", { state: "visible", timeout: 15000 });
      await page.fill("#message", "what is Kasitek?");
      await page.click("#send");
      await page.waitForFunction(
        () => document.querySelector("#transcript")?.textContent?.includes("Here is the answer."),
        null,
        { timeout: 20000 },
      );
      await page.waitForSelector(".message-sources", { timeout: 15000 });
      expect(await page.textContent(".message-sources")).toContain("Brave result");
      await page.click("#configureAgent");
      await page.click('[data-agent-tab="tools"]');
      expect(await page.isChecked("#agentWebAccess")).toBe(true);
      await page.waitForSelector('#agentWebSearchCards [data-provider="brave"].active', {
        timeout: 15000,
      });
    } finally {
      await browser.close();
    }
  }, 45_000);

  it("registers and signs in a user through the workspace UI", async () => {
    await start([], { registrationMode: "open" });
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address() as { port: number };
    const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ?? chromium.executablePath();
    if (!existsSync(executablePath)) return;
    const browser = await chromium.launch({ headless: true, executablePath });
    try {
      const page = await browser.newPage();
      await page.goto(`http://127.0.0.1:${address.port}/ui`);
      await page.waitForSelector("#showRegister:not([hidden])", { timeout: 10000 });
      await page.click("#showRegister");
      await page.fill("#registerName", "Workspace Owner");
      await page.fill("#registerEmail", "owner@example.com");
      await page.fill("#registerPassword", "correct-horse-battery");
      await page.click("#registerButton");
      await page.waitForSelector("#app:not([hidden])", { timeout: 30000 });
      await page.waitForFunction(
        () => document.querySelector("#status")?.textContent?.includes("signed in as owner@example.com"),
        null,
        { timeout: 30000 },
      );
      expect(await page.textContent("#sessionInfo")).toContain("owner@example.com");
      expect(await page.evaluate(() => localStorage.getItem("kasitek.apiKey"))).toBeNull();
    } finally {
      await browser.close();
    }
  }, 45_000);

  it("uses optimistic concurrency for agent edits", async () => {
    await start([]);
    const created = await request("POST", "/v1/agents", {
      name: "edit-agent",
      config: { instructions: "One.", model: { model: "scripted" } },
    });
    const current = await request("GET", `/v1/agents/${created.body.id}`);
    const expectedUpdatedAt = current.body.agent.updated_at;
    const [first, second] = await Promise.all([
      request("PATCH", `/v1/agents/${created.body.id}`, { name: "first", expectedUpdatedAt }),
      request("PATCH", `/v1/agents/${created.body.id}`, { name: "second", expectedUpdatedAt }),
    ]);
    expect([first.status, second.status].sort()).toEqual([200, 409]);
  });

  it("rejects late approval events after a run is terminal", async () => {
    await start([{ content: "done" }]);
    const { deploymentId } = await createAgent("late-event-agent", {
      instructions: "Done.",
      model: { model: "scripted" },
    });
    const conversationId = await createConversation(deploymentId);
    const run = await request("POST", `/v1/sessions/${conversationId}/messages`, { content: "finish" });
    const late = await request("POST", `/v1/runs/${run.body.runId}/approve`, { approved: true });
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe("RUN_TERMINAL");
  });

  it("approves a waiting run exactly once", async () => {
    await start([
      { toolCalls: [{ callId: "once", name: "danger_once", arguments: {} }] },
      { content: "approved once" },
    ]);
    const tool: ToolConfig = {
      name: "danger_once",
      description: "Requires approval",
      kind: "echo",
      inputSchema: { type: "object", properties: {} },
      requiresApproval: true,
    };
    const { deploymentId } = await createAgent("exactly-once-agent", {
      instructions: "Act once.",
      model: { model: "scripted" },
      tools: [tool],
    });
    const conversationId = await createConversation(deploymentId);
    const waiting = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "do it",
    });
    expect(waiting.body.status).toBe("waiting");
    const [first, second] = await Promise.all([
      request("POST", `/v1/runs/${waiting.body.runId}/approve`, { approved: true }),
      request("POST", `/v1/runs/${waiting.body.runId}/approve`, { approved: true }),
    ]);
    expect([first.status, second.status].sort()).toEqual([200, 409]);
    const after = await request("GET", `/v1/runs/${waiting.body.runId}`);
    expect(after.body.run.status).toBe("completed");
    const approvals = await db.query<{ status: string }>(
      `select status from approval_requests where run_id = $1`,
      [waiting.body.runId],
    );
    expect(approvals).toHaveLength(1);
    expect(approvals[0]?.status).toBe("approved");
    const transcript = await request("GET", `/v1/sessions/${conversationId}`);
    expect(transcript.body.messages.at(-1).content).toBe("approved once");
  });

  it("applies approval policy modes to any tool", async () => {
    await start([
      { toolCalls: [{ callId: "p1", name: "write_thing", arguments: { value: "x" } }] },
      { content: "policy approved" },
    ]);
    const writeTool: ToolConfig = {
      name: "write_thing",
      description: "Write something",
      kind: "echo",
      risk: "write",
      inputSchema: { type: "object", properties: { value: { type: "string" } } },
    };
    const { deploymentId } = await createAgent("policy-ask-agent", {
      instructions: "Use the tool.",
      model: { model: "scripted" },
      approvalPolicy: { mode: "ask" },
      tools: [writeTool],
    });
    const conversationId = await createConversation(deploymentId);
    const waiting = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "write it",
    });
    expect(waiting.body.status).toBe("waiting");
    const pending = await db.one<{ risk: string; source: string; status: string }>(
      `select risk, source, status from approval_requests where run_id = $1`,
      [waiting.body.runId],
    );
    expect(pending).toMatchObject({ risk: "write", source: "custom", status: "pending" });
    const approved = await request("POST", `/v1/runs/${waiting.body.runId}/approve`, {
      approved: true,
      scope: "once",
    });
    expect(approved.body.status).toBe("completed");
    const conversation = await request("GET", `/v1/sessions/${conversationId}`);
    expect(conversation.body.messages.at(-1).content).toBe("policy approved");
  });

  it("validates and resolves approval policies with explicit precedence", async () => {
    await start([{ content: "unused" }]);
    const writeTool: ToolConfig = {
      name: "write_thing",
      description: "Write something",
      kind: "echo",
      risk: "write",
      inputSchema: { type: "object", properties: {} },
    };
    const { agentId } = await createAgent("policy-preview-agent", {
      instructions: "Preview policy.",
      model: { model: "scripted" },
      approvalPolicy: { mode: "full" },
      tools: [writeTool],
    });

    const invalidMode = await request("PUT", "/v1/approval-policies", {
      scopeType: "org",
      scopeId: "tenant-a",
      mode: "nonsense",
    });
    expect(invalidMode.status).toBe(400);
    expect(invalidMode.body.error.code).toBe("INVALID_POLICY");

    const invalidRule = await request("PUT", "/v1/approval-policies", {
      scopeType: "org",
      scopeId: "tenant-a",
      mode: "ask",
      rules: [{ id: "bad", match: {}, action: "maybe" }],
    });
    expect(invalidRule.status).toBe(400);

    const org = await request("PUT", "/v1/approval-policies", {
      scopeType: "org",
      scopeId: "tenant-a",
      mode: "ask",
      rules: [{ id: "org-deny-destructive", match: { risk: "destructive" }, action: "deny" }],
    });
    expect(org.status).toBe(200);
    expect(org.body.policy.mode).toBe("ask");

    const orgPreview = await request("POST", "/v1/approvals/preview", {
      agentId,
      toolName: "write_thing",
      arguments: {},
    });
    expect(orgPreview.status).toBe(200);
    expect(orgPreview.body).toMatchObject({
      source: "database",
      policyMode: "ask",
      evaluation: { action: "ask", risk: "write" },
    });

    const conversation = await request("PUT", "/v1/approval-policies", {
      scopeType: "session",
      scopeId: "conv-preview",
      mode: "full",
    });
    expect(conversation.status).toBe(200);

    const narrow = await request("POST", "/v1/approvals/preview", {
      agentId,
      sessionId: "conv-preview",
      toolName: "write_thing",
      arguments: {},
    });
    expect(narrow.body.policyMode).toBe("full");
    expect(narrow.body.evaluation.action).toBe("allow");

    const inline = await request("POST", "/v1/approvals/preview", {
      toolName: "write_thing",
      arguments: {},
      policy: { mode: "ask", rules: [] },
    });
    expect(inline.body.source).toBe("inline");
    expect(inline.body.evaluation.action).toBe("ask");

    const hardDeny = await request("POST", "/v1/approvals/preview", {
      toolName: "read_secret_value",
      arguments: {},
      policy: { mode: "full", rules: [] },
    });
    expect(hardDeny.body.evaluation).toMatchObject({
      action: "deny",
      hardDenied: true,
    });

    const agentFallback = await request("GET", "/v1/approval-policies");
    expect(agentFallback.body.policies.length).toBe(2);
  });

  it("uses agent config policy when no database policy exists", async () => {
    await start([{ content: "unused" }]);
    const { agentId } = await createAgent("policy-config-only-agent", {
      instructions: "Preview policy.",
      model: { model: "scripted" },
      approvalPolicy: { mode: "full" },
      tools: [
        {
          name: "write_thing",
          description: "Write something",
          kind: "echo",
          risk: "write",
          inputSchema: { type: "object", properties: {} },
        },
      ],
    });
    const preview = await request("POST", "/v1/approvals/preview", {
      agentId,
      toolName: "write_thing",
      arguments: {},
    });
    expect(preview.body.source).toBe("database");
    expect(preview.body.evaluation.action).toBe("allow");
  });

  it("auto-review allows low-risk writes and records an audit decision", async () => {
    await start([
      { toolCalls: [{ callId: "a1", name: "write_thing", arguments: { value: "z" } }] },
      { content: "auto review done" },
    ]);
    const { deploymentId } = await createAgent("policy-auto-agent", {
      instructions: "Use the tool.",
      model: { model: "scripted" },
      approvalPolicy: { mode: "auto" },
      tools: [
        {
          name: "write_thing",
          description: "Write something",
          kind: "echo",
          risk: "write",
          inputSchema: { type: "object", properties: { value: { type: "string" } } },
        },
      ],
    });
    const conversationId = await createConversation(deploymentId);
    const response = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "write it",
    });
    expect(response.body.status).toBe("completed");
    const decisions = await db.query<{
      scope: string;
      approved: boolean;
      auto_reviewed: boolean;
      reason: string | null;
    }>(
      `select scope, approved, auto_reviewed, reason from approval_decisions where run_id = $1`,
      [response.body.runId],
    );
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({
      scope: "once",
      approved: true,
      auto_reviewed: true,
    });
    expect(decisions[0]?.reason).toContain("auto-approved");
  });

  it("auto-review asks for risky writes and falls back on classifier failure", async () => {
    await start(
      [
        { toolCalls: [{ callId: "r1", name: "delete_record", arguments: {} }] },
        { content: "risky handled" },
      ],
      {},
      undefined,
      {
        approvalClassifier: {
          async classify() {
            throw new Error("classifier down");
          },
        },
      },
    );
    const { deploymentId } = await createAgent("policy-auto-risky-agent", {
      instructions: "Use the tool.",
      model: { model: "scripted" },
      approvalPolicy: {
        mode: "auto",
        autoReview: { enabled: true, reviewer: "classifier" },
      },
      tools: [
        {
          name: "delete_record",
          description: "Delete a record",
          kind: "echo",
          risk: "destructive",
          inputSchema: { type: "object", properties: {} },
        },
      ],
    });
    const conversationId = await createConversation(deploymentId);
    const waiting = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "delete it",
    });
    expect(waiting.body.status).toBe("waiting");
    const pending = await db.one<{ risk: string }>(
      `select risk from approval_requests where run_id = $1 and status = 'pending'`,
      [waiting.body.runId],
    );
    expect(pending?.risk).toBe("destructive");
    const denied = await request("POST", `/v1/runs/${waiting.body.runId}/approve`, {
      approved: false,
      reason: "not allowed",
    });
    expect(denied.body.status).toBe("completed");
    const conversation = await request("GET", `/v1/sessions/${conversationId}`);
    expect(conversation.body.messages.at(-1).content).toBe("risky handled");
  });

  it("locks managed org policy against narrower overrides", async () => {
    await start([{ content: "unused" }]);
    const locked = await request("PUT", "/v1/approval-policies", {
      scopeType: "org",
      scopeId: "tenant-a",
      mode: "ask",
      locked: true,
      rules: [],
    });
    expect(locked.status).toBe(200);
    expect(locked.body.policy.locked).toBe(true);
    const override = await request("PUT", "/v1/approval-policies", {
      scopeType: "session",
      scopeId: "conv-locked",
      mode: "full",
    });
    expect(override.status).toBe(403);
    expect(override.body.error.code).toBe("POLICY_LOCKED");
    const preview = await request("POST", "/v1/approvals/preview", {
      sessionId: "conv-locked",
      toolName: "write_thing",
      arguments: {},
    });
    expect(preview.body.policyMode).toBe("ask");
  });

  it("notifies a webhook when an approval is requested", async () => {
    const received: Array<Record<string, unknown>> = [];
    const webhook = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        received.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
      });
    });
    await new Promise<void>((resolve) => webhook.listen(0, "127.0.0.1", resolve));
    const webhookPort = (webhook.address() as { port: number }).port;
    try {
      await start(
        [{ toolCalls: [{ callId: "n1", name: "write_thing", arguments: {} }] }, { content: "ok" }],
        { approvalWebhookUrl: `http://127.0.0.1:${webhookPort}/hook` },
      );
      const { deploymentId } = await createAgent("policy-webhook-agent", {
        instructions: "Use the tool.",
        model: { model: "scripted" },
        approvalPolicy: { mode: "ask" },
        tools: [
          {
            name: "write_thing",
            description: "Write something",
            kind: "echo",
            risk: "write",
            inputSchema: { type: "object", properties: {} },
          },
        ],
      });
      const conversationId = await createConversation(deploymentId);
      const waiting = await request("POST", `/v1/sessions/${conversationId}/messages`, {
        content: "write it",
      });
      expect(waiting.body.status).toBe("waiting");
      for (let attempt = 0; attempt < 50 && received.length === 0; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(received).toHaveLength(1);
      expect(received[0]).toMatchObject({
        event: "approval.requested",
        runId: waiting.body.runId,
        request: { toolName: "write_thing", risk: "write" },
      });
    } finally {
      await new Promise<void>((resolve) => webhook.close(() => resolve()));
    }
  });

  it("escalates overdue approvals and requires a second approver", async () => {
    await start([
      { toolCalls: [{ callId: "s1", name: "write_thing", arguments: {} }] },
      { content: "second approver done" },
    ]);
    const policy = await request("PUT", "/v1/approval-policies", {
      scopeType: "org",
      scopeId: "tenant-a",
      mode: "ask",
      rules: [],
      escalation: { afterSeconds: 1, role: "admin", requireSecondApprover: true },
    });
    expect(policy.status).toBe(200);
    const { deploymentId } = await createAgent(
      "policy-second-approver-agent",
      {
        instructions: "Use the tool.",
        model: { model: "scripted" },
        tools: [
          {
            name: "write_thing",
            description: "Write something",
            kind: "echo",
            risk: "write",
            inputSchema: { type: "object", properties: {} },
          },
        ],
      },
      "member-key",
    );
    const conversationId = await createConversation(deploymentId, "member-key");
    const waiting = await request(
      "POST",
      `/v1/sessions/${conversationId}/messages`,
      { content: "write it" },
      "member-key",
    );
    expect(waiting.body.status).toBe("waiting");
    const inbox = await request("GET", "/v1/approvals?status=pending");
    const approval = inbox.body.approvals[0];
    expect(approval.approvals_required).toBe(2);
    await db.query(
      `update approval_requests set created_at = now() - interval '3 seconds' where id = $1`,
      [approval.id],
    );
    const escalated = await request("GET", "/v1/approvals?status=pending");
    expect(escalated.body.approvals[0].escalated).toBe(true);

    const ownerAttempt = await request(
      "POST",
      `/v1/approvals/${approval.id}/decision`,
      { approved: true },
      "member-key",
    );
    expect(ownerAttempt.status).toBe(403);
    expect(ownerAttempt.body.error.code).toBe("ESCALATION_ROLE_REQUIRED");

    const first = await request("POST", `/v1/approvals/${approval.id}/decision`, {
      approved: true,
      reason: "first signoff",
    });
    expect(first.status).toBe(200);
    expect(first.body.status).toContain("awaiting_second_approver");

    const duplicate = await request("POST", `/v1/approvals/${approval.id}/decision`, {
      approved: true,
    });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error.code).toBe("ALREADY_SIGNED_OFF");

    const second = await request(
      "POST",
      `/v1/approvals/${approval.id}/decision`,
      { approved: true, reason: "second signoff" },
      "second-key",
    );
    expect(second.status).toBe(200);
    expect(second.body.status).toBe("approved");
    const conversation = await request("GET", `/v1/sessions/${conversationId}`);
    expect(conversation.body.messages.at(-1).content).toBe("second approver done");
    const signoffs = await db.query(`select 1 from approval_signoffs where request_id = $1`, [
      approval.request_id,
    ]);
    expect(signoffs).toHaveLength(2);
  });

  it("rate-limits decisions and caps pending approvals per tenant", async () => {
    await start(
      [
        { toolCalls: [{ callId: "r1", name: "write_thing", arguments: {} }] },
        { toolCalls: [{ callId: "r2", name: "write_thing", arguments: {} }] },
        { content: "first done" },
        { content: "second done" },
      ],
      { approvalDecisionsPerMinute: 1, maxPendingApprovalsPerTenant: 1 },
    );
    const { deploymentId } = await createAgent("policy-rate-agent", {
      instructions: "Use the tool.",
      model: { model: "scripted" },
      approvalPolicy: { mode: "ask" },
      tools: [
        {
          name: "write_thing",
          description: "Write something",
          kind: "echo",
          risk: "write",
          inputSchema: { type: "object", properties: {} },
        },
      ],
    });
    const conversationId = await createConversation(deploymentId);
    const waiting = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "write it",
    });
    expect(waiting.body.status).toBe("waiting");
    const secondConversation = await createConversation(deploymentId);
    const capped = await request(
      "POST",
      `/v1/sessions/${secondConversation}/messages`,
      { content: "write again" },
    );
    expect(capped.body.status).toBe("failed");
    const cappedRun = await request("GET", `/v1/runs/${capped.body.runId}`);
    expect(cappedRun.body.run.error.code).toBe("APPROVAL_RATE_LIMITED");
    const inbox = await request("GET", "/v1/approvals?status=pending");
    const approval = inbox.body.approvals[0];
    const first = await request("POST", `/v1/approvals/${approval.id}/decision`, {
      approved: true,
    });
    expect(first.status).toBe(200);
    const second = await request("POST", `/v1/approvals/${approval.id}/decision`, {
      approved: true,
    });
    expect(second.status).toBe(429);
    expect(second.body.error.code).toBe("RATE_LIMITED");
  });

  it("revokes all pending approvals and exports the audit CSV", async () => {
    await start([
      { toolCalls: [{ callId: "v1", name: "write_thing", arguments: {} }] },
      { content: "unused" },
    ]);
    const { deploymentId } = await createAgent("policy-revoke-agent", {
      instructions: "Use the tool.",
      model: { model: "scripted" },
      approvalPolicy: { mode: "ask" },
      tools: [
        {
          name: "write_thing",
          description: "Write something",
          kind: "echo",
          risk: "write",
          inputSchema: { type: "object", properties: {} },
        },
      ],
    });
    const conversationId = await createConversation(deploymentId);
    const waiting = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "write it",
    });
    expect(waiting.body.status).toBe("waiting");
    const revoked = await request("POST", "/v1/approvals/revoke-all", {});
    expect(revoked.status).toBe(200);
    expect(revoked.body.revoked).toBe(1);
    const run = await request("GET", `/v1/runs/${waiting.body.runId}`);
    expect(run.body.run.status).toBe("failed");
    expect(run.body.run.error.code).toBe("APPROVAL_REVOKED");

    const csv = await app.inject({
      method: "GET",
      url: "/v1/approvals/audit?format=csv",
      headers: { authorization: "Bearer test-key" },
    });
    expect(csv.statusCode).toBe(200);
    expect(csv.headers["content-type"]).toContain("text/csv");
    expect(csv.body).toContain("request_id");
  });

  it("decides a single approval by row id and rejects replay or foreign reviewers", async () => {
    await start([
      { toolCalls: [{ callId: "s1", name: "write_thing", arguments: { value: "y" } }] },
      { content: "single decision done" },
    ]);
    const writeTool: ToolConfig = {
      name: "write_thing",
      description: "Write something",
      kind: "echo",
      risk: "write",
      inputSchema: { type: "object", properties: { value: { type: "string" } } },
    };
    const { deploymentId } = await createAgent("policy-single-agent", {
      instructions: "Use the tool.",
      model: { model: "scripted" },
      approvalPolicy: { mode: "ask" },
      tools: [writeTool],
    });
    const conversationId = await createConversation(deploymentId);
    const waiting = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "write it",
    });
    expect(waiting.body.status).toBe("waiting");

    const inbox = await request("GET", "/v1/approvals?status=pending");
    expect(inbox.body.approvals).toHaveLength(1);
    const approval = inbox.body.approvals[0];
    expect(approval).toMatchObject({
      run_id: waiting.body.runId,
      tool_name: "write_thing",
      risk: "write",
      status: "pending",
    });

    const byRisk = await request("GET", "/v1/approvals?risk=destructive");
    expect(byRisk.body.approvals).toHaveLength(0);
    const bySource = await request("GET", "/v1/approvals?source=custom");
    expect(bySource.body.approvals).toHaveLength(1);
    const byRequester = await request("GET", "/v1/approvals?requester=principal-a");
    expect(byRequester.body.approvals).toHaveLength(1);
    const runRow = await db.one<{ agent_id: string }>(
      `select agent_id from runs where id = $1`,
      [waiting.body.runId],
    );
    const byAgent = await request("GET", `/v1/approvals?agentId=${runRow!.agent_id}`);
    expect(byAgent.body.approvals).toHaveLength(1);

    const foreign = await request("POST", `/v1/approvals/${approval.id}/decision`, {
      approved: true,
    }, "no-grant-key");
    expect(foreign.status).toBe(403);

    const crossTenant = await request("GET", `/v1/approvals/${approval.id}`, undefined, "test-key-b");
    expect(crossTenant.status).toBe(404);

    const decided = await request("POST", `/v1/approvals/${approval.id}/decision`, {
      approved: true,
      scope: "once",
    });
    expect(decided.status).toBe(200);
    expect(decided.body.status).toBe("approved");

    const replay = await request("POST", `/v1/approvals/${approval.id}/decision`, {
      approved: true,
      scope: "once",
    });
    expect(replay.status).toBe(409);
    expect(replay.body.error.code).toBe("APPROVAL_NOT_PENDING");

    const conversation = await request("GET", `/v1/sessions/${conversationId}`);
    expect(conversation.body.messages.at(-1).content).toBe("single decision done");
  });

  it("re-applies a conversation-scoped approval without asking again", async () => {
    await start([
      { toolCalls: [{ callId: "c1", name: "write_thing", arguments: { value: "one" } }] },
      { toolCalls: [{ callId: "c2", name: "write_thing", arguments: { value: "two" } }] },
      { content: "conversation scope done" },
    ]);
    const { deploymentId } = await createAgent("policy-conversation-agent", {
      instructions: "Use the tool.",
      model: { model: "scripted" },
      approvalPolicy: { mode: "ask" },
      tools: [
        {
          name: "write_thing",
          description: "Write something",
          kind: "echo",
          risk: "write",
          inputSchema: { type: "object", properties: { value: { type: "string" } } },
        },
      ],
    });
    const conversationId = await createConversation(deploymentId);
    const waiting = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "write twice",
    });
    expect(waiting.body.status).toBe("waiting");
    const inbox = await request("GET", "/v1/approvals?status=pending");
    const approval = inbox.body.approvals[0];
    const decided = await request("POST", `/v1/approvals/${approval.id}/decision`, {
      approved: true,
      scope: "session",
    });
    expect(decided.status).toBe(200);
    const conversation = await request("GET", `/v1/sessions/${conversationId}`);
    expect(conversation.body.messages.at(-1).content).toBe("conversation scope done");
    const requests = await db.query(`select id from approval_requests where run_id = $1`, [
      waiting.body.runId,
    ]);
    expect(requests).toHaveLength(1);
    const decision = await db.one<{ scope: string }>(
      `select scope from approval_decisions where run_id = $1`,
      [waiting.body.runId],
    );
    expect(decision?.scope).toBe("session");
  });

  it("applies edited arguments and rejects edits that fail schema validation", async () => {
    await start([
      { toolCalls: [{ callId: "ed1", name: "write_thing", arguments: { value: "original" } }] },
      { content: "edit done" },
    ]);
    const { deploymentId } = await createAgent("policy-edit-agent", {
      instructions: "Use the tool.",
      model: { model: "scripted" },
      approvalPolicy: { mode: "ask" },
      tools: [
        {
          name: "write_thing",
          description: "Write something",
          kind: "echo",
          risk: "write",
          inputSchema: {
            type: "object",
            required: ["value"],
            properties: { value: { type: "string" } },
          },
        },
      ],
    });
    const conversationId = await createConversation(deploymentId);
    const waiting = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "write it",
    });
    const inbox = await request("GET", "/v1/approvals?status=pending");
    const approval = inbox.body.approvals[0];
    const invalid = await request("POST", `/v1/approvals/${approval.id}/decision`, {
      approved: true,
      editedArguments: { value: 42 },
    });
    expect(invalid.status).toBe(200);
    const conversation = await request("GET", `/v1/sessions/${conversationId}`);
    expect(conversation.body.messages.at(-1).content).toBe("edit done");
    const denied = await db.query<{ type: string; data: { reason?: string } }>(
      `select type, data from run_events where run_id = $1 and type = 'tool.denied'`,
      [waiting.body.runId],
    );
    expect(denied).toHaveLength(1);
    expect(denied[0]?.data.reason).toContain("schema validation");

    await start([
      { toolCalls: [{ callId: "ed2", name: "write_thing", arguments: { value: "before" } }] },
      { content: "edited" },
    ]);
    const second = await createAgent("policy-edit-agent-2", {
      instructions: "Use the tool.",
      model: { model: "scripted" },
      approvalPolicy: { mode: "ask" },
      tools: [
        {
          name: "write_thing",
          description: "Write something",
          kind: "echo",
          risk: "write",
          inputSchema: {
            type: "object",
            required: ["value"],
            properties: { value: { type: "string" } },
          },
        },
      ],
    });
    const secondConversation = await createConversation(second.deploymentId);
    const secondWaiting = await request(
      "POST",
      `/v1/sessions/${secondConversation}/messages`,
      { content: "write it" },
    );
    const secondInbox = await request("GET", "/v1/approvals?status=pending");
    const secondApproval = secondInbox.body.approvals[0];
    const edited = await request("POST", `/v1/approvals/${secondApproval.id}/decision`, {
      approved: true,
      scope: "once",
      editedArguments: { value: "after" },
    });
    expect(edited.status).toBe(200);
    const completed = await db.query<{ type: string; data: { result?: unknown } }>(
      `select type, data from run_events where run_id = $1 and type = 'tool.completed'`,
      [secondWaiting.body.runId],
    );
    expect(completed).toHaveLength(1);
    expect(completed[0]?.data.result).toEqual({
      result: { value: "after" },
      editedArguments: { value: "after" },
    });
    const audit = await db.one<{
      edited_arguments: { value: string };
      fingerprint: string;
    }>(
      `select edited_arguments, fingerprint from approval_decisions where run_id = $1`,
      [secondWaiting.body.runId],
    );
    expect(audit?.edited_arguments).toEqual({ value: "after" });
    expect(audit?.fingerprint).toMatch(/^[a-f0-9]{64}$/);
  });

  it("requires approval for an HTTP write tool", async () => {
    let calls = 0;
    const toolServer = createServer((_req, res) => {
      calls += 1;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => toolServer.listen(0, "127.0.0.1", resolve));
    const address = toolServer.address() as { port: number };
    try {
      await start([
        { toolCalls: [{ callId: "h1", name: "http_write", arguments: {} }] },
        { content: "http approval done" },
      ]);
      const { deploymentId } = await createAgent("http-approval-agent", {
        instructions: "Use the tool.",
        model: { model: "scripted" },
        approvalPolicy: { mode: "ask" },
        tools: [
          {
            name: "http_write",
            description: "Write over HTTP",
            kind: "http",
            method: "POST",
            url: `http://127.0.0.1:${address.port}/tool`,
            allowedHosts: ["127.0.0.1"],
            inputSchema: { type: "object", properties: {} },
          },
        ],
      });
      const conversationId = await createConversation(deploymentId);
      const waiting = await request("POST", `/v1/sessions/${conversationId}/messages`, {
        content: "write it",
      });
      expect(waiting.body.status).toBe("waiting");
      const approval = await db.one<{ source: string; risk: string }>(
        `select source, risk from approval_requests where run_id = $1`,
        [waiting.body.runId],
      );
      expect(approval).toEqual({ source: "http", risk: "write" });
      expect(calls).toBe(0);
      await request("POST", `/v1/runs/${waiting.body.runId}/approve`, {
        approved: true,
        scope: "once",
      });
      const conversation = await request("GET", `/v1/sessions/${conversationId}`);
      expect(conversation.body.messages.at(-1).content).toBe("http approval done");
      expect(calls).toBe(1);
    } finally {
      await new Promise<void>((resolve) => toolServer.close(() => resolve()));
    }
  });

  it("re-applies an always-scoped decision across conversations", async () => {
    await start([
      { toolCalls: [{ callId: "a1", name: "write_thing", arguments: {} }] },
      { content: "always first" },
      { toolCalls: [{ callId: "a2", name: "write_thing", arguments: {} }] },
      { content: "always second" },
    ]);
    const { deploymentId } = await createAgent("policy-always-agent", {
      instructions: "Use the tool.",
      model: { model: "scripted" },
      approvalPolicy: { mode: "ask" },
      tools: [
        {
          name: "write_thing",
          description: "Write something",
          kind: "echo",
          risk: "write",
          inputSchema: { type: "object", properties: {} },
        },
      ],
    });
    const firstConversation = await createConversation(deploymentId);
    const first = await request(
      "POST",
      `/v1/sessions/${firstConversation}/messages`,
      { content: "first" },
    );
    expect(first.body.status).toBe("waiting");
    const inbox = await request("GET", "/v1/approvals?status=pending");
    await request("POST", `/v1/approvals/${inbox.body.approvals[0].id}/decision`, {
      approved: true,
      scope: "always",
    });
    await pollUntil(async () => {
      const conversation = await request("GET", `/v1/sessions/${firstConversation}`);
      return conversation.body.messages.at(-1).content === "always first";
    });

    const secondConversation = await createConversation(deploymentId);
    const second = await request(
      "POST",
      `/v1/sessions/${secondConversation}/messages`,
      { content: "second" },
    );
    expect(second.body.status).toBe("completed");
    const conversation = await request("GET", `/v1/sessions/${secondConversation}`);
    expect(conversation.body.messages.at(-1).content).toBe("always second");
    const requests = await db.query(`select id from approval_requests`);
    expect(requests).toHaveLength(1);
  });

  it("holds multiple approvals from one turn and resumes when all are decided", async () => {
    await start([
      {
        toolCalls: [
          { callId: "m1", name: "write_thing", arguments: { value: "one" } },
          { callId: "m2", name: "write_thing", arguments: { value: "two" } },
        ],
      },
      { content: "multi approval done" },
    ]);
    const { deploymentId } = await createAgent("policy-multi-turn-agent", {
      instructions: "Use the tool twice.",
      model: { model: "scripted" },
      approvalPolicy: { mode: "ask" },
      tools: [
        {
          name: "write_thing",
          description: "Write something",
          kind: "echo",
          risk: "write",
          inputSchema: { type: "object", properties: { value: { type: "string" } } },
        },
      ],
    });
    const conversationId = await createConversation(deploymentId);
    const waiting = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "write twice",
    });
    expect(waiting.body.status).toBe("waiting");
    const inbox = await request("GET", "/v1/approvals?status=pending");
    expect(inbox.body.approvals).toHaveLength(2);
    const first = inbox.body.approvals[0];
    const second = inbox.body.approvals[1];
    const firstDecision = await request("POST", `/v1/approvals/${first.id}/decision`, {
      approved: true,
      scope: "once",
    });
    expect(firstDecision.status).toBe(200);
    const stillWaiting = await request("GET", `/v1/runs/${waiting.body.runId}`);
    expect(stillWaiting.body.run.status).toBe("waiting");
    expect(stillWaiting.body.run.pending_approvals).toHaveLength(1);

    const secondDecision = await request("POST", `/v1/approvals/${second.id}/decision`, {
      approved: true,
      scope: "once",
    });
    expect(secondDecision.status).toBe(200);
    const conversation = await request("GET", `/v1/sessions/${conversationId}`);
    expect(conversation.body.messages.at(-1).content).toBe("multi approval done");
    const completed = await db.query<{ type: string }>(
      `select type from run_events where run_id = $1 and type = 'tool.completed'`,
      [waiting.body.runId],
    );
    expect(completed).toHaveLength(2);
  });

  it("batch-decides approvals from multiple runs together", async () => {
    await start([
      { toolCalls: [{ callId: "m1", name: "write_thing", arguments: {} }] },
      { toolCalls: [{ callId: "m2", name: "write_thing", arguments: {} }] },
      { content: "first batch run" },
      { content: "second batch run" },
    ]);
    const { deploymentId } = await createAgent("policy-batch-runs-agent", {
      instructions: "Use the tool.",
      model: { model: "scripted" },
      approvalPolicy: { mode: "ask" },
      tools: [
        {
          name: "write_thing",
          description: "Write something",
          kind: "echo",
          risk: "write",
          inputSchema: { type: "object", properties: {} },
        },
      ],
    });
    const firstConversation = await createConversation(deploymentId);
    const firstRun = await request(
      "POST",
      `/v1/sessions/${firstConversation}/messages`,
      { content: "first" },
    );
    const secondConversation = await createConversation(deploymentId);
    const secondRun = await request(
      "POST",
      `/v1/sessions/${secondConversation}/messages`,
      { content: "second" },
    );
    expect(firstRun.body.status).toBe("waiting");
    expect(secondRun.body.status).toBe("waiting");
    const inbox = await request("GET", "/v1/approvals?status=pending");
    expect(inbox.body.approvals).toHaveLength(2);
    const batch = await request("POST", "/v1/approvals/decide", {
      decisions: inbox.body.approvals.map((approval: { request_id: string }) => ({
        requestId: approval.request_id,
        approved: true,
        scope: "once",
      })),
    });
    expect(batch.status).toBe(200);
    expect(batch.body.results).toHaveLength(2);
    const first = await request("GET", `/v1/sessions/${firstConversation}`);
    const second = await request("GET", `/v1/sessions/${secondConversation}`);
    const contents = [first.body.messages.at(-1).content, second.body.messages.at(-1).content];
    expect(contents.sort()).toEqual(["first batch run", "second batch run"]);
  });

  it("requires a fresh approval when arguments change", async () => {
    await start([
      { toolCalls: [{ callId: "f1", name: "write_thing", arguments: { value: "one" } }] },
      { toolCalls: [{ callId: "f2", name: "write_thing", arguments: { value: "two" } }] },
      { content: "arguments changed done" },
    ]);
    const { deploymentId } = await createAgent("policy-fingerprint-agent", {
      instructions: "Use the tool.",
      model: { model: "scripted" },
      approvalPolicy: { mode: "ask" },
      tools: [
        {
          name: "write_thing",
          description: "Write something",
          kind: "echo",
          risk: "write",
          inputSchema: { type: "object", properties: { value: { type: "string" } } },
        },
      ],
    });
    const conversationId = await createConversation(deploymentId);
    const first = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "first",
    });
    expect(first.body.status).toBe("waiting");
    const firstInbox = await request("GET", "/v1/approvals?status=pending");
    const firstApproval = firstInbox.body.approvals[0];
    await request("POST", `/v1/approvals/${firstApproval.id}/decision`, {
      approved: true,
      scope: "once",
    });
    await pollUntil(async () => {
      const inbox = await request("GET", "/v1/approvals?status=pending");
      return inbox.body.approvals.length === 1;
    });
    const inbox = await request("GET", "/v1/approvals?status=pending");
    expect(inbox.body.approvals).toHaveLength(1);
    expect(inbox.body.approvals[0].fingerprint).not.toBe(firstApproval.fingerprint);
    await request("POST", `/v1/approvals/${inbox.body.approvals[0].id}/decision`, {
      approved: true,
      scope: "once",
    });
    const conversation = await request("GET", `/v1/sessions/${conversationId}`);
    expect(conversation.body.messages.at(-1).content).toBe("arguments changed done");
    const requests = await db.query<{ fingerprint: string }>(
      `select fingerprint from approval_requests where run_id = $1 order by created_at`,
      [first.body.runId],
    );
    expect(requests).toHaveLength(2);
    expect(requests[0]?.fingerprint).not.toBe(requests[1]?.fingerprint);
  });

  it("emits approval events and expires stale requests", async () => {
    await start([
      { toolCalls: [{ callId: "e1", name: "write_thing", arguments: {} }] },
      { content: "never reached" },
    ]);
    const { deploymentId } = await createAgent("policy-expiry-agent", {
      instructions: "Use the tool.",
      model: { model: "scripted" },
      approvalPolicy: { mode: "ask" },
      tools: [
        {
          name: "write_thing",
          description: "Write something",
          kind: "echo",
          risk: "write",
          inputSchema: { type: "object", properties: {} },
        },
      ],
    });
    const conversationId = await createConversation(deploymentId);
    const waiting = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "write it",
    });
    expect(waiting.body.status).toBe("waiting");
    const eventTypes = await db.query<{ type: string }>(
      `select type from run_events where run_id = $1 order by id`,
      [waiting.body.runId],
    );
    expect(eventTypes.some((event) => event.type === "approval.requested")).toBe(true);
    expect(eventTypes.some((event) => event.type === "run.waiting")).toBe(true);

    const inbox = await request("GET", "/v1/approvals?status=pending");
    const approval = inbox.body.approvals[0];
    await db.query(
      `update approval_requests set expires_at = now() - interval '1 minute' where id = $1`,
      [approval.id],
    );
    const afterExpiry = await request("GET", "/v1/approvals?status=pending");
    expect(afterExpiry.body.approvals).toHaveLength(0);
    const expired = await request("GET", `/v1/approvals/${approval.id}`);
    expect(expired.body.approval.status).toBe("expired");
    const run = await request("GET", `/v1/runs/${waiting.body.runId}`);
    expect(run.body.run.status).toBe("failed");
    expect(run.body.run.error.code).toBe("APPROVAL_EXPIRED");
    const expiredEvents = await db.query<{ type: string }>(
      `select type from run_events where run_id = $1`,
      [waiting.body.runId],
    );
    expect(expiredEvents.some((event) => event.type === "approval.expired")).toBe(true);
    const late = await request("POST", `/v1/runs/${waiting.body.runId}/approve`, {
      approved: true,
    });
    expect(late.status).toBe(409);
  });

  it("decides approvals in a batch", async () => {
    await start([
      { toolCalls: [{ callId: "b1", name: "write_thing", arguments: {} }] },
      { content: "batch approved" },
    ]);
    const writeTool: ToolConfig = {
      name: "write_thing",
      description: "Write something",
      kind: "echo",
      risk: "write",
      inputSchema: { type: "object", properties: {} },
    };
    const { deploymentId } = await createAgent("policy-batch-agent", {
      instructions: "Use the tool.",
      model: { model: "scripted" },
      approvalPolicy: { mode: "ask" },
      tools: [writeTool],
    });
    const conversationId = await createConversation(deploymentId);
    const waiting = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "write it",
    });
    expect(waiting.body.status).toBe("waiting");
    const inbox = await request("GET", "/v1/approvals?status=pending");
    const requestId = inbox.body.approvals[0].request_id;
    const batch = await request("POST", "/v1/approvals/decide", {
      decisions: [{ requestId, approved: true, scope: "once" }],
    });
    expect(batch.status).toBe(200);
    expect(batch.body.results[0]).toMatchObject({ requestId, status: "approved" });
    const conversation = await request("GET", `/v1/sessions/${conversationId}`);
    expect(conversation.body.messages.at(-1).content).toBe("batch approved");
  });

  it("honors full access and deny rules", async () => {
    await start([
      { toolCalls: [{ callId: "f1", name: "write_thing", arguments: {} }] },
      { content: "full access done" },
    ]);
    const writeTool: ToolConfig = {
      name: "write_thing",
      description: "Write something",
      kind: "echo",
      risk: "write",
      inputSchema: { type: "object", properties: {} },
    };
    const { deploymentId } = await createAgent("policy-full-agent", {
      instructions: "Use the tool.",
      model: { model: "scripted" },
      approvalPolicy: { mode: "full" },
      tools: [writeTool],
    });
    const conversationId = await createConversation(deploymentId);
    const response = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "write it",
    });
    expect(response.body.status).toBe("completed");

    await start([
      { toolCalls: [{ callId: "d1", name: "write_thing", arguments: {} }] },
      { content: "denied handled" },
    ]);
    const denied = await createAgent("policy-deny-agent", {
      instructions: "Use the tool.",
      model: { model: "scripted" },
      approvalPolicy: {
        mode: "ask",
        rules: [{ id: "deny-write", match: { tool: "write_thing" }, action: "deny" }],
      },
      tools: [writeTool],
    });
    const deniedConversation = await createConversation(denied.deploymentId);
    const deniedResponse = await request("POST", `/v1/sessions/${deniedConversation}/messages`, {
      content: "write it",
    });
    expect(deniedResponse.body.status).toBe("completed");
    const events = await request("GET", `/v1/runs/${deniedResponse.body.runId}`);
    expect(events.body.events.some((event: { type: string }) => event.type === "tool.denied")).toBe(true);
  });

  it("cancels descendant sessions when a parent run is cancelled", async () => {
    await start([], { executionMode: "queue" });
    const parent = await createAgent("cascade-parent", {
      instructions: "Parent.",
      model: { model: "scripted" },
      delegates: [{ agentId: "pending-child", name: "child" }],
    });
    const conversationId = await createConversation(parent.deploymentId);
    const accepted = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "parent work",
    });
    expect(accepted.body.status).toBe("accepted");
    const rootSessionId = "root-session-1";
    const childSessionId = "child-session-1";
    await db.query(
      `insert into sessions(
         session_id, tenant_id, kind, visibility, parent_session_id, root_session_id, descriptor
       )
       values
         ($1, 'tenant-a', 'child', 'internal', $2, $2, $3::jsonb),
         ($4, 'tenant-a', 'child', 'internal', $2, $2, $5::jsonb)`,
      [
        rootSessionId,
        conversationId,
        JSON.stringify({ sessionId: rootSessionId, agentId: parent.agentId, status: "running", depth: 0 }),
        childSessionId,
        JSON.stringify({
          sessionId: childSessionId,
          agentId: "pending-child",
          status: "running",
          depth: 1,
          rootSessionId,
          parentSessionId: rootSessionId,
        }),
      ],
    );
    const cancelled = await request("POST", `/v1/runs/${accepted.body.runId}/cancel`, {
      reason: "stop parent",
    });
    expect(cancelled.body.status).toBe("cancelled");
    const sessions = await db.query<{ session_id: string; descriptor: { status: string } }>(
      `select session_id, descriptor from sessions
       where root_session_id = $1 and session_id <> $1 order by session_id`,
      [conversationId],
    );
    expect(sessions).toHaveLength(2);
    expect(sessions.every((session) => session.descriptor.status === "cancelled")).toBe(true);
    const events = await db.query<{ type: string }>(
      `select type from run_events where run_id = $1 and type = 'session.cancelled'`,
      [accepted.body.runId],
    );
    expect(events).toHaveLength(2);
  });

  it("exposes the queued public state before a worker claims the run", async () => {
    await start([], { executionMode: "queue" });
    const { deploymentId } = await createAgent("queued-agent", {
      instructions: "Queue.",
      model: { model: "scripted" },
    });
    const conversationId = await createConversation(deploymentId);
    const accepted = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "queue me",
    });
    expect(accepted.body.status).toBe("accepted");
    expect(accepted.body.runStatus).toBe("queued");
    const run = await request("GET", `/v1/runs/${accepted.body.runId}`);
    expect(run.body.run.status).toBe("queued");
  });

  it("pins an in-flight run to its original agent version", async () => {
    const { model } = await start([{ content: "pinned result" }], { executionMode: "queue" });
    const created = await request("POST", "/v1/agents", {
      name: "pinned-agent",
      config: { instructions: "V1.", model: { model: "scripted" } },
    });
    const version1 = created.body.versionId as string;
    const deployed = await request("POST", `/v1/agents/${created.body.id}/deploy`, {});
    const conversationId = await createConversation(deployed.body.id);
    const accepted = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "inflight",
    });
    const version2 = await request("POST", `/v1/agents/${created.body.id}/versions`, {
      config: { instructions: "V2.", model: { model: "scripted" } },
    });
    await request("POST", `/v1/agents/${created.body.id}/deploy`, { versionId: version2.body.id });
    const before = await request("GET", `/v1/runs/${accepted.body.runId}`);
    expect(before.body.run.agent_version_id).toBe(version1);
    const executor = new LocalRunExecutor({ db, config: config({ executionMode: "queue" }), modelFactory: modelFactory(model) });
    const worker = new LocalWorker(db, executor, "pin-worker");
    expect(await worker.runOnce()).toBe(true);
    const after = await request("GET", `/v1/runs/${accepted.body.runId}`);
    expect(after.body.run.agent_version_id).toBe(version1);
    expect(after.body.run.status).toBe("completed");
  });

  it("runs the full agent, task session, handoff, and SSE flow", async () => {
    const { model } = await start([]);
    const billing = await createAgent("e2e-billing", {
      instructions: "Handle billing.",
      model: { model: "scripted" },
    });
    const worker = await createAgent("e2e-worker", {
      instructions: "Do the task.",
      model: { model: "scripted" },
    });
    const orchestrator = await createAgent("e2e-orchestrator", {
      instructions: "Delegate and hand off.",
      model: { model: "scripted" },
      delegates: [{ agentId: worker.agentId, name: "delegate_worker" }],
      handoffs: [{
        agentId: billing.agentId,
        description: "Handles invoices.",
        context: { mode: "all" },
      }],
    });
    const handoffTool = `transfer_to_${billing.agentId.replace(/[^a-zA-Z0-9_]/g, "_").slice(0, 48)}`;
    model.pushTurn({ toolCalls: [{ callId: "d1", name: "delegate_worker", arguments: { message: "do work" } }] });
    model.pushTurn({ content: "child completed task" });
    model.pushTurn({ content: "orchestrator accepted child result" });
    model.pushTurn({ toolCalls: [{ callId: "h1", name: handoffTool, arguments: {} }] });

    const conversationId = await createConversation(orchestrator.deploymentId);
    const first = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "start the task",
    });
    expect(first.body.status).toBe("completed");
    const tree = await request("GET", `/v1/sessions/${conversationId}/tree`);
    expect(tree.body.sessions.length).toBeGreaterThan(0);
    expect(tree.body.sessions.some((session: { mode: string }) => session.mode === "task" || session.mode === "session")).toBe(true);

    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address() as { port: number };
    const controller = new AbortController();
    const stream = await fetch(`http://127.0.0.1:${address.port}/v1/runs/${first.body.runId}/events/stream`, {
      headers: { authorization: "Bearer test-key" },
      signal: controller.signal,
    });
    const reader = stream.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    while (!text.includes("event: run.completed")) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += decoder.decode(chunk.value);
    }
    controller.abort();
    expect(text).toContain("event: session.");
    expect(text).toContain("event: run.completed");

    const second = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "hand off to billing",
    });
    expect(second.body.status).toBe("handoff");
    const conversation = await request("GET", `/v1/sessions/${conversationId}`);
    expect(conversation.body.session.active_agent_id).toBe(billing.agentId);
  });

  it("rejects literal secrets and redacts tool configs", async () => {
    await start([]);
    const unsupported = await request("POST", "/v1/secret-refs", {
      name: "literal-secret",
      provider: "literal",
      reference: "super-secret-value",
    });
    expect(unsupported.body.error.code).toBe("UNSUPPORTED_SECRET_PROVIDER");
    const tool = await request("POST", "/v1/tools", {
      name: "redacted-tool",
      kind: "echo",
      inputSchema: { type: "object" },
      config: { description: "Redacted", authToken: "super-secret-value" },
    });
    expect(tool.status).toBe(200);
    const listed = await request("GET", "/v1/tools");
    expect(JSON.stringify(listed.body)).not.toContain("super-secret-value");
    const detail = await request("GET", `/v1/tools/${tool.body.id}`);
    expect(JSON.stringify(detail.body)).not.toContain("super-secret-value");
  });

  it("rejects missing and invalid API keys", async () => {
    await start([]);
    const missing = await app.inject({ method: "GET", url: "/v1/agents" });
    expect(missing.statusCode).toBe(401);
    const invalid = await app.inject({
      method: "GET",
      url: "/v1/agents",
      headers: { authorization: "Bearer not-a-real-key" },
    });
    expect(invalid.statusCode).toBe(401);
  });

  it("does not invoke a tool without the required grant", async () => {
    let calls = 0;
    const toolServer = createServer((_req, res) => {
      calls += 1;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => toolServer.listen(0, "127.0.0.1", resolve));
    const address = toolServer.address() as { port: number };
    try {
      await start([
        { toolCalls: [{ callId: "g1", name: "restricted_tool", arguments: {} }] },
        { content: "tool was not available" },
      ]);
      const tool: ToolConfig = {
        name: "restricted_tool",
        description: "Restricted",
        kind: "http",
        url: `http://127.0.0.1.nip.io:${address.port}/tool`,
        inputSchema: { type: "object", properties: {} },
        requiredGrants: ["tools:restricted"],
      };
      const created = await request("POST", "/v1/agents", {
        name: "restricted-agent",
        config: { instructions: "Use tool.", model: { model: "scripted" }, tools: [tool] },
      }, "no-grant-key");
      const deployed = await request("POST", `/v1/agents/${created.body.id}/deploy`, {}, "no-grant-key");
      const conversationId = await createConversation(deployed.body.id, "no-grant-key");
      const response = await request("POST", `/v1/sessions/${conversationId}/messages`, {
        content: "try the tool",
      }, "no-grant-key");
      expect(response.body.status).toBe("completed");
      expect(calls).toBe(0);
    } finally {
      await new Promise<void>((resolve) => toolServer.close(() => resolve()));
    }
  });

  it("does not invoke a tool with invalid arguments", async () => {
    let calls = 0;
    const toolServer = createServer((_req, res) => {
      calls += 1;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => toolServer.listen(0, "127.0.0.1", resolve));
    const address = toolServer.address() as { port: number };
    try {
      await start([
        { toolCalls: [{ callId: "s1", name: "typed_tool", arguments: { value: 42 } }] },
        { content: "arguments were rejected" },
      ]);
      const tool: ToolConfig = {
        name: "typed_tool",
        description: "Needs a string",
        kind: "http",
        url: `http://127.0.0.1.nip.io:${address.port}/tool`,
        inputSchema: {
          type: "object",
          required: ["value"],
          properties: { value: { type: "string" } },
        },
      };
      const { deploymentId } = await createAgent("typed-agent", {
        instructions: "Use tool.",
        model: { model: "scripted" },
        tools: [tool],
      });
      const conversationId = await createConversation(deploymentId);
      const response = await request("POST", `/v1/sessions/${conversationId}/messages`, {
        content: "call with bad args",
      });
      expect(response.body.status).toBe("completed");
      expect(calls).toBe(0);
    } finally {
      await new Promise<void>((resolve) => toolServer.close(() => resolve()));
    }
  });

  it("rejects deploying another tenant's agent version", async () => {
    await start([]);
    const created = await request("POST", "/v1/agents", {
      name: "tenant-a-version",
      config: { instructions: "A.", model: { model: "scripted" } },
    });
    const denied = await request("POST", `/v1/agents/${created.body.id}/deploy`, {
      versionId: created.body.versionId,
    }, "test-key-b");
    expect(denied.status).toBe(404);
    expect(denied.body.error.code).toBe("NOT_FOUND");
  });

  it("leaves conversation state intact when a run fails", async () => {
    await start([]);
    const { deploymentId } = await createAgent("failing-agent", {
      instructions: "Fail.",
      model: { model: "scripted" },
    });
    const conversationId = await createConversation(deploymentId);
    const response = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "this will fail",
    });
    expect(response.body.status).toBe("failed");
    const conversation = await request("GET", `/v1/sessions/${conversationId}`);
    expect(conversation.status).toBe(200);
    expect(conversation.body.messages).toHaveLength(1);
    expect(conversation.body.messages[0].content).toBe("this will fail");
  });

  it("lists and replays failed approval outbox entries", async () => {
    await start([{ content: "approval repair run" }]);
    const { deploymentId } = await createAgent("approval-repair-agent", {
      instructions: "Run.",
      model: { model: "scripted" },
    });
    const conversationId = await createConversation(deploymentId);
    const run = await request("POST", `/v1/sessions/${conversationId}/messages`, { content: "run" });
    const outbox = await db.one<{ id: string }>(
      `insert into approval_dispatch(tenant_id, run_id, request_id, decision, status, attempts, last_error)
       values ('tenant-a', $1, 'approval-op', $2::jsonb, 'failed', 4, 'engine down')
       returning id`,
      [run.body.runId, JSON.stringify({ approved: true })],
    );
    const listed = await request("GET", "/v1/approval-dispatch?status=failed");
    expect(listed.status).toBe(200);
    expect(listed.body.entries.some((entry: { id: string }) => entry.id === outbox!.id)).toBe(true);
    const replayed = await request("POST", `/v1/approval-dispatch/${outbox!.id}/replay`, {});
    expect(replayed.status).toBe(200);
    expect(replayed.body.status).toBe("pending");
    const row = await db.one<{ status: string; attempts: number; last_error: string | null }>(
      `select status, attempts, last_error from approval_dispatch where id = $1`,
      [outbox!.id],
    );
    expect(row).toMatchObject({ status: "pending", attempts: 0, last_error: null });
  });

  it("enforces tenant quotas", async () => {
    await start([]);
    const quota = await request("PUT", "/v1/quotas", { maxAgents: 1, maxRuns: 1 });
    expect(quota.status).toBe(200);
    await createAgent("quota-agent", { instructions: "One.", model: { model: "scripted" } });
    const denied = await request("POST", "/v1/agents", {
      name: "quota-agent-2",
      config: { instructions: "Two.", model: { model: "scripted" } },
    });
    expect(denied.status).toBe(429);
    expect(denied.body.error).toMatchObject({ code: "QUOTA_EXCEEDED", resource: "agents", limit: 1 });
  });

  it("rejects requests when the concurrency guard is saturated", async () => {
    await start([], { maxConcurrentRequests: 0 });
    const response = await request("GET", "/v1/agents");
    expect(response.status).toBe(503);
    expect(response.body.error.code).toBe("SERVER_BUSY");
  });

  it("rejects oversized request bodies", async () => {
    await start([]);
    const response = await app.inject({
      method: "POST",
      url: "/v1/agents",
      headers: { authorization: "Bearer test-key" },
      payload: {
        name: "oversized",
        config: {
          instructions: "x".repeat(1_100_000),
          model: { model: "scripted" },
        },
      },
    });
    expect(response.statusCode).toBe(413);
  });

  it("closes a slow client after the configured request timeout", async () => {
    await start([], { requestTimeoutMs: 100 });
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address() as { port: number };
    const socket = createConnection({ port: address.port, host: "127.0.0.1" });
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", () => resolve());
      socket.once("error", reject);
    });
    socket.write("GET /health HTTP/1.1\r\nHost: localhost\r\n");
    const closed = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 3_000);
      socket.once("close", () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
    socket.destroy();
    expect(closed).toBe(true);
  });

  it("keeps rate limits isolated between tenants", async () => {
    await start([], { rateLimitPerMinute: 1 });
    expect((await request("GET", "/v1/agents")).status).toBe(200);
    expect((await request("GET", "/v1/agents")).status).toBe(429);
    expect((await request("GET", "/v1/agents", undefined, "test-key-b")).status).toBe(200);
  });

  it("lists, replays, and reclaims outbox jobs", async () => {
    await start([{ content: "outbox repair" }]);
    const { deploymentId } = await createAgent("outbox-repair-agent", {
      instructions: "Run.",
      model: { model: "scripted" },
    });
    const conversationId = await createConversation(deploymentId);
    const run = await request("POST", `/v1/sessions/${conversationId}/messages`, { content: "run" });
    const job = await db.one<{ id: string }>(
      `insert into outbox_jobs(tenant_id, run_id, status, attempts, last_error)
       values ('tenant-a', $1, 'dead', 3, 'poison')
       returning id`,
      [run.body.runId],
    );
    await db.query(`update runs set status = 'failed' where id = $1`, [run.body.runId]);
    const listed = await request("GET", "/v1/outbox?status=dead");
    expect(listed.status).toBe(200);
    expect(listed.body.jobs.some((entry: { id: string }) => entry.id === job!.id)).toBe(true);
    const replayed = await request("POST", `/v1/outbox/${job!.id}/replay`, {});
    expect(replayed.status).toBe(200);
    expect(replayed.body.status).toBe("pending");
    const runAfter = await request("GET", `/v1/runs/${run.body.runId}`);
    expect(runAfter.body.run.status).toBe("accepted");

    const running = await db.one<{ id: string }>(
      `insert into outbox_jobs(tenant_id, run_id, status, attempts, lease_owner, lease_expires_at)
       values ('tenant-a', $1, 'running', 1, 'dead-worker', now() - interval '1 minute')
       returning id`,
      [run.body.runId],
    );
    const reclaimed = await request("POST", "/v1/outbox/reclaim", {});
    expect(reclaimed.status).toBe(200);
    expect(reclaimed.body.reclaimed).toBeGreaterThanOrEqual(1);
    const row = await db.one<{ status: string }>(`select status from outbox_jobs where id = $1`, [running!.id]);
    expect(row?.status).toBe("pending");
  });

  it("exports tenant data, honors legal hold, and deletes tenant data", async () => {
    await start([{ content: "tenant data" }], { executionMode: "queue" });
    const { deploymentId } = await createAgent("tenant-export-agent", {
      instructions: "Run.",
      model: { model: "scripted" },
    });
    const conversationId = await createConversation(deploymentId);
    const accepted = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "active",
    });
    const exported = await request("GET", "/v1/tenant/export");
    expect(exported.status).toBe(200);
    expect(exported.body.data.agents).toHaveLength(1);
    expect(exported.body.data.sessions).toHaveLength(1);
    expect(exported.body.data.sessionTranscript.length).toBeGreaterThanOrEqual(1);

    const hold = await request("PUT", "/v1/tenant/legal-hold", { enabled: true });
    expect(hold.status).toBe(200);
    const blockedByHold = await request("DELETE", "/v1/tenant");
    expect(blockedByHold.status).toBe(409);
    expect(blockedByHold.body.error.code).toBe("LEGAL_HOLD");
    await request("PUT", "/v1/tenant/legal-hold", { enabled: false });

    const blockedByRun = await request("DELETE", "/v1/tenant");
    expect(blockedByRun.status).toBe(409);
    expect(blockedByRun.body.error.code).toBe("ACTIVE_RUNS");

    await request("POST", `/v1/runs/${accepted.body.runId}/cancel`, { reason: "done" });
    const deleted = await request("DELETE", "/v1/tenant");
    expect(deleted.status).toBe(200);
    const after = await request("GET", "/v1/agents");
    expect(after.status).toBe(401);
  });

  it("propagates W3C trace context into the run", async () => {
    await start([{ content: "traced" }]);
    const { deploymentId } = await createAgent("trace-agent", {
      instructions: "Trace.",
      model: { model: "scripted" },
    });
    const conversationId = await createConversation(deploymentId);
    const traceId = "0123456789abcdef0123456789abcdef";
    const response = await app.inject({
      method: "POST",
      url: `/v1/sessions/${conversationId}/messages`,
      headers: {
        authorization: "Bearer test-key",
        traceparent: `00-${traceId}-0123456789abcdef-01`,
      },
      payload: { content: "trace this" },
    });
    const runId = response.json().runId as string;
    const run = await request("GET", `/v1/runs/${runId}`);
    expect(run.body.run.input.traceparent).toMatch(new RegExp(`^00-${traceId}-[0-9a-f]{16}-01$`));
  });

  it("enforces tenant isolation", async () => {
    await start([{ content: "private" }]);
    const { deploymentId } = await createAgent("private-agent", {
      instructions: "Private.",
      model: { model: "scripted" },
    });
    const conversationId = await createConversation(deploymentId);
    const denied = await request("GET", `/v1/sessions/${conversationId}`, undefined, "test-key-b");
    expect(denied.status).toBe(404);
  });

  it("delegates to a specialist session from a parent agent", async () => {
    await start([
      { toolCalls: [{ callId: "d1", name: "delegate_worker", arguments: { message: "do work" } }] },
      { content: "child result" },
      { content: "parent result" },
    ]);
    const worker = await createAgent("worker", {
      instructions: "Do work.",
      model: { model: "scripted" },
    });
    const parent = await createAgent("parent", {
      instructions: "Delegate.",
      model: { model: "scripted" },
      delegates: [{ agentId: worker.agentId, name: "delegate_worker" }],
    });
    const conversationId = await createConversation(parent.deploymentId);
    const response = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "start",
    });
    expect(response.body.status).toBe("completed");
    const tree = await request("GET", `/v1/sessions/${conversationId}/tree`);
    expect(tree.body.sessions.length).toBeGreaterThan(0);
    const conversation = await request("GET", `/v1/sessions/${conversationId}`);
    expect(conversation.body.messages.at(-1).content).toBe("parent result");

    const activity = await request("GET", `/v1/sessions/${conversationId}/activity?limit=200`);
    const spawned = activity.body.events.find(
      (event: { type: string }) => event.type === "session.spawned",
    );
    expect(spawned).toBeTruthy();
    expect(spawned.agentId).toBe(worker.agentId);
    expect(spawned.parentRunId).toBeTruthy();
    const childRunId = spawned.runId as string;
    const childEvents = activity.body.events.filter(
      (event: { runId?: string }) => event.runId === childRunId,
    );
    expect(childEvents.length).toBeGreaterThan(0);
    expect(
      childEvents.every(
        (event: { parentRunId?: string }) => event.parentRunId === spawned.parentRunId,
      ),
    ).toBe(true);
    expect(
      childEvents.some((event: { agentId?: string }) => event.agentId === worker.agentId),
    ).toBe(true);
  });
});
