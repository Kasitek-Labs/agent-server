import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import { createKnowledgeService, type KnowledgeService } from "../packages/core/src/knowledge/index.js";
import { AgentServerClient } from "../sdk/typescript/src/index.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for SDK tests");

let db: Database;
let app: FastifyInstance;
let knowledge: KnowledgeService;
let client: AgentServerClient;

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
  const storageDir = await mkdtemp(join(tmpdir(), "kasitek-sdk-knowledge-"));
  const config: ServerConfig = {
    port: 0,
    databaseUrl,
    apiKey: "test-key",
    tenantId: "tenant-a",
    principalId: "principal-a",
    executionMode: "inline",
    model: { apiKey: "", model: "scripted" },
    workerId: "sdk-knowledge",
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
      citationMode: "detailed",
      maxSearchLimit: 20,
      indexBackend: "pgvector",
    },
  };
  knowledge = createKnowledgeService(db, config, { workerId: "sdk-knowledge" });
  app = buildApp({
    db,
    config,
    modelFactory: () => {
      throw new Error("model not used");
    },
    knowledge,
  });
  await app.ready();
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = Object.fromEntries(new Headers(init?.headers as HeadersInit).entries());
    const body = init?.body;
    const response = await app.inject({
      method: (init?.method ?? "GET") as never,
      url: `${url.pathname}${url.search}`,
      headers,
      ...(body !== undefined
        ? {
            payload:
              typeof body === "string"
                ? body
                : Buffer.from(body as Uint8Array),
          }
        : {}),
    });
    return new Response(response.statusCode === 204 ? null : response.body, {
      status: response.statusCode,
      headers: response.headers as Record<string, string>,
    });
  }) as typeof fetch;
  client = new AgentServerClient({
    baseUrl: "http://localhost:3100",
    apiKey: "test-key",
    fetchImpl,
  });
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
});

describe("knowledge SDK", () => {
  it("runs the full headless knowledge flow through the generated client", async () => {
    const created = await client.createKnowledgeBase("SDK Policies", {
      citationMode: "detailed",
    });
    const kbId = created.knowledgeBase.id;
    const content = "# Support\n\nSupport responds to critical incidents within one hour.";
    const session = await client.createKnowledgeUploadSession(kbId, {
      filename: "support.md",
      mimeType: "text/markdown",
      sizeBytes: Buffer.byteLength(content),
    });
    await client.uploadKnowledgeBytes(
      kbId,
      session.uploadSession.id,
      Buffer.from(content),
    );
    const completed = await client.completeKnowledgeUpload(kbId, session.uploadSession.id);
    expect(completed.document.status).toBe("pending");
    expect(await knowledge.processJob(completed.job.id)).toBe(true);

    const document = await client.getKnowledgeDocument(kbId, completed.document.id);
    expect(document.document.status).toBe("ready");
    const chunks = await client.getKnowledgeDocumentChunks(kbId, completed.document.id, {
      includeParents: true,
    });
    expect(chunks.chunks.length).toBeGreaterThan(0);

    const result = await client.searchKnowledge(kbId, "critical incident response", {
      debug: true,
    });
    expect(result.noEvidence).toBe(false);
    expect(result.snippets.length).toBeGreaterThan(0);
    expect(result.citations[0]?.section).toBe("Support");
    expect(result.provenance?.[0]?.chunkId).toBeTruthy();

    const retrieval = await client.retrieveKnowledge(kbId, "critical incident response");
    expect(retrieval.snippets.length).toBeGreaterThan(0);

    const stats = await client.getKnowledgeStats(kbId);
    expect(stats.stats.documents).toBe(1);
    expect(stats.stats.chunks).toBeGreaterThan(0);

    const jobs = await client.listKnowledgeJobs(kbId);
    expect(jobs.jobs[0]?.status).toBe("done");

    const evaluations = await client.listKnowledgeEvaluations(kbId);
    expect(evaluations.evaluations).toEqual([]);

    const activity = await client.listActivity({ runId: "missing" });
    expect(activity.events).toEqual([]);
  });
});
