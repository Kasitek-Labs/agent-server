import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { createScriptedModelAdapter } from "kasitek-agent-runtime";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import { createKnowledgeService, type KnowledgeService } from "../packages/core/src/knowledge/index.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for knowledge agent tests");

let db: Database;
let app: FastifyInstance;
let knowledge: KnowledgeService;
let captured: unknown;

async function request(method: string, url: string, payload?: unknown) {
  const response = await app.inject({
    method: method as never,
    url,
    ...(payload !== undefined ? { payload } : {}),
    headers: { authorization: "Bearer test-key" },
  });
  return { status: response.statusCode, body: response.json() as Record<string, any> };
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
  await resetDatabase(db);
  await seedIdentity(db, {
    tenantId: "tenant-a",
    principalId: "principal-a",
    apiKey: "test-key",
    grants: [],
    role: "admin",
  });
  const storageDir = await mkdtemp(join(tmpdir(), "kasitek-agent-knowledge-"));
  const config: ServerConfig = {
    port: 0,
    databaseUrl,
    apiKey: "test-key",
    tenantId: "tenant-a",
    principalId: "principal-a",
    executionMode: "inline",
    model: { apiKey: "", model: "scripted" },
    workerId: "knowledge-agent",
    rateLimitPerMinute: 10_000,
    registrationMode: "invite",
    publicBaseUrl: "https://example.test",
    knowledge: {
      storage: { backend: "local", dir: storageDir },
      embedding: {
        provider: "deterministic",
        model: "deterministic-1536",
        dimensions: 1536,
        batchSize: 16,
        concurrency: 2,
        maxRetries: 1,
        maxInputTokens: 8191,
      },
      chunkSize: 120,
      chunkOverlap: 20,
      maxFileBytes: 5_000_000,
      allowedMimeTypes: ["text/markdown", "text/plain"],
      reranker: { provider: "lexical", timeoutMs: 1000 },
      cache: { ttlMs: 0, maxEntries: 0 },
      redaction: { enabled: false, pii: false, secrets: false },
      citationMode: "document",
      maxSearchLimit: 20,
      retentionDays: 30,
      indexBackend: "pgvector",
    },
  };
  const model = createScriptedModelAdapter(
    Array.from({ length: 10 }, () => (modelRequest: unknown) => {
      captured = modelRequest;
      return { content: "Customers have 30 days to request a refund." };
    }),
  );
  knowledge = createKnowledgeService(db, config, { workerId: "knowledge-agent" });
  app = buildApp({
    db,
    config,
    modelFactory: () => model,
    knowledge,
  });
  await app.ready();
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
});

describe("agent knowledge integration", () => {
  it("injects untrusted knowledge, exposes the search tool, and sanitizes citations", async () => {
    const kb = await knowledge.createKnowledgeBase("tenant-a", { name: "Policy" });
    const uploaded = await knowledge.createDocumentFromBuffer("tenant-a", kb.id, {
      filename: "refund.md",
      mimeType: "text/markdown",
      data: Buffer.from(
        "# Refund policy\n\nCustomers may request a refund within 30 days of purchase.",
      ),
      process: true,
    });
    expect(uploaded.document.status).toBe("ready");

    const agent = await request("POST", "/v1/agents", {
      name: "Policy agent",
      config: {
        instructions: "Answer from the policy library.",
        model: { model: "scripted" },
        knowledgeBaseIds: [kb.id],
        retrieval: { mode: "once-per-input", knowledge: { enabled: true, limit: 3, required: true } },
        citationMode: "document",
      },
    });
    expect(agent.status).toBe(200);
    const deployment = await request("POST", `/v1/agents/${agent.body.id}/deploy`, {});
    expect(deployment.status).toBe(200);
    const conversation = await request("POST", "/v1/conversations", {
      deploymentId: deployment.body.id,
    });
    expect(conversation.status).toBe(200);
    const sent = await request("POST", `/v1/conversations/${conversation.body.id}/messages`, {
      content: "How long do I have to request a refund?",
    });
    expect(sent.status).toBe(200);
    expect(sent.body.runId).toBeTruthy();

    const modelInput = JSON.stringify(captured);
    expect(modelInput).toContain("reference_context");
    expect(modelInput).toContain("30 days");
    expect(modelInput).toContain("search_knowledge");

    const run = await request("GET", `/v1/runs/${sent.body.runId}`);
    expect(run.status).toBe(200);
    const output = run.body.run.output as Record<string, any>;
    expect(output.output).toContain("30 days");
    expect(output.citations?.length).toBeGreaterThan(0);
    expect(output.citations[0].id).toBe(uploaded.document.id);
    const chunkIds = await db.query<{ id: string }>(
      `select id from knowledge_chunks where document_id = $1`,
      [uploaded.document.id],
    );
    for (const chunk of chunkIds) {
      expect(JSON.stringify(output)).not.toContain(chunk.id);
    }

    const runEvents = await request("GET", `/v1/runs/${sent.body.runId}/events`);
    const completed = runEvents.body.events.find(
      (event: any) => event.type === "run.completed",
    );
    expect(completed).toBeTruthy();
    expect(JSON.stringify(completed.data)).not.toContain(chunkIds[0]!.id);
    expect(completed.data.citations[0].id).toBe(uploaded.document.id);

    const activity = await request("GET", `/v1/runs/${sent.body.runId}/activity`);
    expect(activity.status).toBe(200);
    expect(
      activity.body.events.some(
        (event: any) => event.kind === "knowledge" && /Retrieved/.test(event.summary),
      ),
    ).toBe(true);

    const knowledgeEvents = await request(
      "GET",
      `/v1/knowledge-bases/${kb.id}/events`,
    );
    expect(
      knowledgeEvents.body.events.some((event: any) => event.type === "search.completed"),
    ).toBe(true);
  });

  it("defaults attached knowledge to on-demand search", async () => {
    const kb = await knowledge.createKnowledgeBase("tenant-a", { name: "On demand" });
    const uploaded = await knowledge.createDocumentFromBuffer("tenant-a", kb.id, {
      filename: "refund.md",
      mimeType: "text/markdown",
      data: Buffer.from("# Refund policy\n\nRefunds take five days."),
      process: true,
    });
    expect(uploaded.document.status).toBe("ready");

    const agent = await request("POST", "/v1/agents", {
      name: "On-demand agent",
      config: {
        instructions: "Use knowledge.",
        model: { model: "scripted" },
        knowledgeBaseIds: [kb.id],
      },
    });
    expect(agent.status).toBe(200);
    const deployment = await request("POST", `/v1/agents/${agent.body.id}/deploy`, {});
    const conversation = await request("POST", "/v1/conversations", {
      deploymentId: deployment.body.id,
    });
    const sent = await request("POST", `/v1/conversations/${conversation.body.id}/messages`, {
      content: "How long do refunds take?",
    });
    expect(sent.status).toBe(200);

    const modelInput = JSON.stringify(captured);
    expect(modelInput).not.toContain("reference_context");
    expect(modelInput).toContain("search_knowledge");
  });
});
