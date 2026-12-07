import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import {
  ActivityStore,
  createKnowledgeService,
  type KnowledgeService,
} from "../packages/core/src/knowledge/index.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for knowledge tests");

let db: Database;
let app: FastifyInstance;
let knowledge: KnowledgeService;
let storageDir: string;

function config(overrides: Partial<ServerConfig> = {}): ServerConfig {
  return {
    port: 0,
    databaseUrl,
    apiKey: "test-key",
    tenantId: "tenant-a",
    principalId: "principal-a",
    executionMode: "inline",
    model: { apiKey: "", model: "scripted" },
    workerId: "knowledge-test-worker",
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
      allowedMimeTypes: ["text/markdown", "text/plain", "application/json"],
      reranker: { provider: "lexical", timeoutMs: 1000 },
      cache: { ttlMs: 0, maxEntries: 0 },
      redaction: { enabled: false, pii: false, secrets: false },
      citationMode: "document",
      maxSearchLimit: 20,
      indexBackend: "pgvector",
    },
    ...overrides,
  };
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

async function createKnowledgeBase(name = "Policies", key = "test-key") {
  const response = await request("POST", "/v1/knowledge-bases", { name }, key);
  expect(response.status).toBe(201);
  return response.body.knowledgeBase.id as string;
}

async function upload(
  kbId: string,
  filename: string,
  content: string,
  options: { documentId?: string; metadata?: Record<string, unknown>; key?: string } = {},
) {
  const key = options.key ?? "test-key";
  const session = await request(
    "POST",
    `/v1/knowledge-bases/${kbId}/upload-sessions`,
    {
      filename,
      mimeType: "text/markdown",
      sizeBytes: Buffer.byteLength(content),
      ...(options.documentId ? { documentId: options.documentId } : {}),
      ...(options.metadata ? { metadata: options.metadata } : {}),
    },
    key,
  );
  expect(session.status).toBe(201);
  const sessionId = session.body.uploadSession.id as string;
  const put = await app.inject({
    method: "PUT",
    url: `/v1/knowledge-bases/${kbId}/upload-sessions/${sessionId}`,
    payload: Buffer.from(content),
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/octet-stream",
    },
  });
  expect(put.statusCode).toBe(204);
  const complete = await request(
    "POST",
    `/v1/knowledge-bases/${kbId}/upload-sessions/${sessionId}/complete`,
    {},
    key,
  );
  expect(complete.status).toBe(201);
  await knowledge.processJob(complete.body.job.id);
  const document = await knowledge.getDocument(
    options.key === "test-key-b" ? "tenant-b" : "tenant-a",
    kbId,
    complete.body.document.id,
  );
  const job = await knowledge.getJob(
    options.key === "test-key-b" ? "tenant-b" : "tenant-a",
    kbId,
    complete.body.job.id,
  );
  return {
    document: document as unknown as Record<string, any>,
    job: job as unknown as Record<string, any>,
    deduplicated: complete.body.deduplicated as boolean,
  };
}

async function search(
  kbId: string,
  query: string,
  options: Record<string, unknown> = {},
  key = "test-key",
) {
  const response = await request(
    "POST",
    `/v1/knowledge-bases/${kbId}/search`,
    { query, debug: true, ...options },
    key,
  );
  expect(response.status).toBe(200);
  return response.body as Record<string, any>;
}

beforeEach(async () => {
  if (!db) {
    db = createDatabase(databaseUrl);
    await migrate(db);
  }
  await resetDatabase(db);
  storageDir = await mkdtemp(join(tmpdir(), "kasitek-knowledge-"));
  await seedIdentity(db, {
    tenantId: "tenant-a",
    principalId: "principal-a",
    apiKey: "test-key",
    grants: [],
    role: "admin",
  });
  await seedIdentity(db, {
    tenantId: "tenant-a",
    principalId: "principal-a2",
    apiKey: "test-key-a2",
    grants: [],
    role: "user",
  });
  await seedIdentity(db, {
    tenantId: "tenant-b",
    principalId: "principal-b",
    apiKey: "test-key-b",
    grants: [],
    role: "admin",
  });
  const serverConfig = config();
  knowledge = createKnowledgeService(db, serverConfig, { workerId: "knowledge-test" });
  app = buildApp({
    db,
    config: serverConfig,
    modelFactory: () => {
      throw new Error("model not used");
    },
    knowledge,
  });
  await app.ready();
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
});

describe("knowledge ingestion and retrieval", () => {
  it("ingests a markdown document and returns hybrid search results with provenance and citations", async () => {
    const kbId = await createKnowledgeBase();
    const content = [
      "# Refund policy",
      "",
      "Customers may request a refund within 30 days of purchase.",
      "",
      "## Exceptions",
      "",
      "Digital goods are refundable only when the download is faulty.",
    ].join("\n");
    const uploaded = await upload(kbId, "refund.md", content);
    expect(uploaded.document.status).toBe("ready");
    expect(uploaded.document.current_version).toBe(1);

    const document = await request(
      "GET",
      `/v1/knowledge-bases/${kbId}/documents/${uploaded.document.id}`,
    );
    expect(document.status).toBe(200);
    expect(document.body.document.status).toBe("ready");
    expect(document.body.versions[0].parser).toBe("markdown");

    const result = await search(kbId, "refund within 30 days");
    expect(result.noEvidence).toBe(false);
    expect(result.snippets.length).toBeGreaterThan(0);
    expect(result.snippets[0].source).toBe("refund.md");
    expect(result.provenance.length).toBeGreaterThan(0);
    expect(result.provenance[0].documentId).toBe(uploaded.document.id);
    expect(result.provenance[0].chunkId).toBeTruthy();
    expect(result.citations.length).toBeGreaterThan(0);
    expect(result.citations[0].id).toBe(uploaded.document.id);
    expect(result.citations[0].source).toBe("refund.md");

    const chunks = await request(
      "GET",
      `/v1/knowledge-bases/${kbId}/documents/${uploaded.document.id}/chunks?includeParents=true`,
    );
    expect(chunks.status).toBe(200);
    expect(chunks.body.chunks.length).toBeGreaterThan(0);
    expect(chunks.body.chunks.some((chunk: any) => chunk.metadata.kind === "parent")).toBe(true);
    expect(chunks.body.chunks.some((chunk: any) => chunk.metadata.kind === "child")).toBe(true);
  });

  it("honors citation modes and never returns provenance in normal search", async () => {
    const kbId = await createKnowledgeBase();
    const uploaded = await upload(
      kbId,
      "security.md",
      "# Security\n\nThe office closes at 18:00 on weekdays.",
    );
    const none = await search(kbId, "office closes", { citationMode: "none" });
    expect(none.citations).toEqual([]);
    const document = await search(kbId, "office closes", { citationMode: "document" });
    expect(document.citations[0].id).toBe(uploaded.document.id);
    expect(document.citations[0].page).toBeUndefined();
    const detailed = await search(kbId, "office closes", { citationMode: "detailed" });
    expect(detailed.citations[0].id).toContain(uploaded.document.id);
    expect(detailed.citations[0].section).toBe("Security");
    const link = await search(kbId, "office closes", { citationMode: "link" });
    expect(link.citations[0].uri).toContain(
      `/v1/knowledge-bases/${kbId}/documents/${uploaded.document.id}`,
    );

    const normal = await request("POST", `/v1/knowledge-bases/${kbId}/search`, {
      query: "office closes",
    });
    expect(normal.status).toBe(200);
    expect(normal.body.provenance).toBeUndefined();
    expect(normal.body.diagnostics).toBeUndefined();
    expect(normal.body.snippets.length).toBeGreaterThan(0);
  });

  it("optionally rewrites queries before retrieval", async () => {
    const base = config();
    const rewrittenConfig: ServerConfig = {
      ...base,
      knowledge: {
        ...base.knowledge!,
        queryRewrite: { endpoint: "https://rewrite.example.test", timeoutMs: 1000 },
      },
    };
    const rewriteKnowledge = createKnowledgeService(db, rewrittenConfig, {
      workerId: "rewrite-test",
      queryRewriteFetch: (async () =>
        new Response(JSON.stringify({ query: "alpha term" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as typeof fetch,
    });
    const kb = await rewriteKnowledge.createKnowledgeBase("tenant-a", { name: "Rewrite" });
    await rewriteKnowledge.createDocumentFromBuffer("tenant-a", kb.id, {
      filename: "rewrite.md",
      mimeType: "text/markdown",
      data: Buffer.from("# Rewrite\n\nThe alpha term is the relevant clause."),
      process: true,
    });
    const result = await rewriteKnowledge.search(
      "tenant-a",
      [kb.id],
      "please locate the relevant clause",
      { identity: { principalId: "principal-a", grants: [] } },
    );
    expect(result.snippets.length).toBeGreaterThan(0);
    const withoutRewrite = await rewriteKnowledge.search(
      "tenant-a",
      [kb.id],
      "please locate the relevant clause",
      { identity: { principalId: "principal-a", grants: [] }, rewrite: false },
    );
    expect(withoutRewrite.snippets.length).toBeLessThanOrEqual(result.snippets.length);
  });

  it("supports multi-query retrieval through the KnowledgePort contract", async () => {
    const kbId = await createKnowledgeBase();
    await upload(
      kbId,
      "batch.md",
      "# Batch\n\nThe alpha term and the beta term both appear in this policy.",
    );
    const port = knowledge.knowledgePort("tenant-a", [kbId]);
    expect(port.retrieveBatch).toBeTypeOf("function");
    const results = await port.retrieveBatch?.([
      {
        runId: "batch-1",
        identity: { tenantId: "tenant-a", principalId: "principal-a", grants: [] },
        queryText: "alpha term",
        limit: 5,
      },
      {
        runId: "batch-2",
        identity: { tenantId: "tenant-a", principalId: "principal-a", grants: [] },
        queryText: "beta term",
        limit: 5,
      },
    ]);
    expect(results).toHaveLength(2);
    expect(results?.[0]?.length).toBeGreaterThan(0);
    expect(results?.[1]?.length).toBeGreaterThan(0);
  });

  it("creates a default General collection and protects it from deletion", async () => {
    const first = await request("POST", "/v1/knowledge-bases/ensure-default", {});
    expect(first.status).toBe(200);
    expect(first.body.knowledgeBase.name).toBe("General");
    expect(first.body.knowledgeBase.is_default).toBe(true);
    const second = await request("POST", "/v1/knowledge-bases/ensure-default", {});
    expect(second.body.knowledgeBase.id).toBe(first.body.knowledgeBase.id);

    const hr = await request("POST", "/v1/knowledge-bases", {
      name: "HR",
      description: "HR-only policies",
    });
    expect(hr.status).toBe(201);
    const list = await request("GET", "/v1/knowledge-bases");
    expect(list.body.knowledgeBases).toHaveLength(2);
    expect(
      list.body.knowledgeBases.find((entry: any) => entry.id === first.body.knowledgeBase.id)
        .is_default,
    ).toBe(true);

    const denied = await request(
      "DELETE",
      `/v1/knowledge-bases/${first.body.knowledgeBase.id}`,
    );
    expect(denied.status).toBe(409);
    expect(denied.body.error.code).toBe("DEFAULT_COLLECTION");

    const changed = await request("PATCH", `/v1/knowledge-bases/${hr.body.knowledgeBase.id}`, {
      isDefault: true,
    });
    expect(changed.status).toBe(200);
    expect(changed.body.knowledgeBase.is_default).toBe(true);
    const deleted = await request(
      "DELETE",
      `/v1/knowledge-bases/${first.body.knowledgeBase.id}`,
    );
    expect(deleted.status).toBe(200);
    expect(deleted.body.deleted).toBe(true);
  });

  it("pre-filters by language and document date", async () => {
    const kbId = await createKnowledgeBase();
    await upload(
      kbId,
      "espanol.md",
      "# Reembolsos\n\nLos clientes pueden solicitar un reembolso dentro de los treinta días posteriores a la compra. El equipo de soporte revisa cada solicitud y responde por correo electrónico. Las compras digitales solo son reembolsables cuando el archivo presenta una falla.",
    );
    const spanish = await search(kbId, "reembolso", { filter: { language: "es" } });
    expect(spanish.snippets.length).toBeGreaterThan(0);
    const english = await search(kbId, "reembolso", { filter: { language: "en" } });
    expect(english.noEvidence).toBe(true);
    const future = new Date(Date.now() + 86_400_000).toISOString();
    const afterFuture = await search(kbId, "reembolso", {
      filter: { createdAfter: future },
    });
    expect(afterFuture.noEvidence).toBe(true);
    const beforeFuture = await search(kbId, "reembolso", {
      filter: { createdBefore: future },
    });
    expect(beforeFuture.snippets.length).toBeGreaterThan(0);
  });

  it("supports metadata filters, ACLs, and tenant isolation", async () => {
    const kbId = await createKnowledgeBase();
    const uploaded = await upload(
      kbId,
      "handbook.md",
      "# Leave\n\nEmployees receive 25 days of annual leave.",
      { metadata: { department: "hr" } },
    );
    const filtered = await search(kbId, "annual leave", {
      filter: { department: "hr" },
    });
    expect(filtered.snippets.length).toBeGreaterThan(0);
    const wrongFilter = await search(kbId, "annual leave", {
      filter: { department: "finance" },
    });
    expect(wrongFilter.noEvidence).toBe(true);

    await db.query(
      `update knowledge_documents set acl = $2::jsonb where id = $1`,
      [uploaded.document.id, JSON.stringify({ principals: ["principal-a2"] })],
    );
    const owner = await search(kbId, "annual leave");
    expect(owner.noEvidence).toBe(true);
    const allowed = await search(kbId, "annual leave", {}, "test-key-a2");
    expect(allowed.snippets.length).toBeGreaterThan(0);

    const tenantB = await request("GET", `/v1/knowledge-bases/${kbId}`, undefined, "test-key-b");
    expect(tenantB.status).toBe(404);
    const tenantBSearch = await request(
      "POST",
      `/v1/knowledge-bases/${kbId}/search`,
      { query: "annual leave" },
      "test-key-b",
    );
    expect(tenantBSearch.status).toBe(200);
    expect(tenantBSearch.body.noEvidence).toBe(true);
  });

  it("versions documents atomically and deduplicates identical uploads", async () => {
    const kbId = await createKnowledgeBase();
    const first = await upload(
      kbId,
      "pricing.md",
      "# Pricing\n\nThe starter plan costs 10 dollars per month.",
    );
    const second = await upload(
      kbId,
      "pricing.md",
      "# Pricing\n\nThe enterprise plan costs 99 dollars per month.",
      { documentId: first.document.id },
    );
    expect(second.document.current_version).toBe(2);
    const current = await search(kbId, "enterprise plan 99 dollars");
    expect(current.snippets.length).toBeGreaterThan(0);
    expect(current.snippets[0].content).toContain("99 dollars");
    const old = await search(kbId, "starter plan 10 dollars");
    expect(old.noEvidence).toBe(true);

    const duplicate = await upload(
      kbId,
      "pricing-copy.md",
      "# Pricing\n\nThe enterprise plan costs 99 dollars per month.",
    );
    expect(duplicate.deduplicated).toBe(true);
    expect(duplicate.job.status).toBe("done");
    const afterDuplicate = await search(kbId, "enterprise plan 99 dollars");
    expect(afterDuplicate.snippets.length).toBeGreaterThan(0);
  });

  it("reindexes a document and records durable jobs", async () => {
    const kbId = await createKnowledgeBase();
    const uploaded = await upload(
      kbId,
      "faq.md",
      "# FAQ\n\nHow do I reset my password? Use the account settings page.",
    );
    const reindex = await request(
      "POST",
      `/v1/knowledge-bases/${kbId}/documents/${uploaded.document.id}/reindex`,
      {},
    );
    expect(reindex.status).toBe(202);
    await knowledge.processJob(reindex.body.job.id);
    const jobs = await request("GET", `/v1/knowledge-bases/${kbId}/jobs`);
    expect(jobs.status).toBe(200);
    expect(jobs.body.jobs.some((job: any) => job.type === "reindex" && job.status === "done")).toBe(
      true,
    );
    const result = await search(kbId, "reset password");
    expect(result.snippets.length).toBeGreaterThan(0);
  });

  it("re-embeds into a new index version and rolls back atomically", async () => {
    const kbId = await createKnowledgeBase();
    await upload(
      kbId,
      "rollback.md",
      "# Rollback\n\nThe failover procedure restores the previous index version.",
    );
    const reembed = await request("POST", `/v1/knowledge-bases/${kbId}/reembed`, {
      embeddingModel: "deterministic-1536",
    });
    expect(reembed.status).toBe(202);
    expect(await knowledge.processJob(reembed.body.job.id)).toBe(true);
    const afterReembed = await request("GET", `/v1/knowledge-bases/${kbId}`);
    expect(afterReembed.body.knowledgeBase.active_index_version).toBe(2);
    const searchNew = await search(kbId, "failover procedure");
    expect(searchNew.snippets.length).toBeGreaterThan(0);
    expect(searchNew.provenance[0].indexVersion).toBe(2);

    const rollback = await request(
      "POST",
      `/v1/knowledge-bases/${kbId}/index-versions/1/activate`,
      {},
    );
    expect(rollback.status).toBe(200);
    expect(rollback.body.knowledgeBase.active_index_version).toBe(1);
    const searchOld = await search(kbId, "failover procedure");
    expect(searchOld.snippets.length).toBeGreaterThan(0);
    expect(searchOld.provenance[0].indexVersion).toBe(1);
  });

  it("reclaims expired leases and recovers pending work", async () => {
    const kbId = await createKnowledgeBase();
    const session = await request("POST", `/v1/knowledge-bases/${kbId}/upload-sessions`, {
      filename: "lease.md",
      mimeType: "text/markdown",
      sizeBytes: 20,
    });
    expect(session.status).toBe(201);
    const sessionId = session.body.uploadSession.id as string;
    await app.inject({
      method: "PUT",
      url: `/v1/knowledge-bases/${kbId}/upload-sessions/${sessionId}`,
      payload: Buffer.from("# Lease\n\nrecover me"),
      headers: { authorization: "Bearer test-key", "content-type": "application/octet-stream" },
    });
    const complete = await request(
      "POST",
      `/v1/knowledge-bases/${kbId}/upload-sessions/${sessionId}/complete`,
      {},
    );
    expect(complete.status).toBe(201);
    await db.query(
      `update knowledge_jobs set status = 'running', lease_owner = 'dead-worker',
         lease_expires_at = now() - interval '1 minute' where id = $1`,
      [complete.body.job.id],
    );
    const reclaimed = await knowledge.reclaimExpiredJobs();
    expect(reclaimed).toBe(1);
    const processed = await knowledge.processJob(complete.body.job.id);
    expect(processed).toBe(true);
    const document = await request(
      "GET",
      `/v1/knowledge-bases/${kbId}/documents/${complete.body.document.id}`,
    );
    expect(document.body.document.status).toBe("ready");
  });

  it("evaluates retrieval quality against a golden dataset", async () => {
    const kbId = await createKnowledgeBase();
    await upload(
      kbId,
      "warranty.md",
      "# Warranty\n\nAll hardware carries a two year warranty from delivery.",
    );
    const baseline = await search(kbId, "two year warranty");
    const chunkId = baseline.provenance[0].chunkId as string;
    const evaluation = await request("POST", `/v1/knowledge-bases/${kbId}/evaluate`, {
      name: "warranty golden set",
      dataset: [
        {
          id: "warranty-1",
          question: "How long is the hardware warranty?",
          expectedChunkIds: [chunkId],
          expectedDocumentIds: [baseline.provenance[0].documentId],
          expectedSources: ["warranty.md"],
          expectedAnswer: "two year warranty",
        },
        {
          id: "warranty-2",
          question: "What is the refund policy for software?",
          unanswerable: true,
        },
      ],
      gate: { minRecallAtK: 0.9, minCitationCorrectness: 0.9 },
    });
    expect(evaluation.status).toBe(200);
    console.log("EVALDEBUG", JSON.stringify(evaluation.body.evaluation, null, 2));
    expect(evaluation.body.evaluation.passed).toBe(true);
    expect(evaluation.body.evaluation.metrics.recallAtK).toBe(1);
    expect(evaluation.body.evaluation.metrics.noEvidencePrecision).toBe(1);
  });

  it("delivers durable webhook events with HMAC signatures and retries", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    let failFirst = true;
    const webhookKnowledge = createKnowledgeService(db, config(), {
      workerId: "webhook-test",
      webhookFetch: (async (url: RequestInfo | URL, init?: RequestInit) => {
        calls.push({ url: String(url), init });
        if (failFirst) {
          failFirst = false;
          return new Response("temporary failure", { status: 503 });
        }
        return new Response("{}", { status: 200 });
      }) as typeof fetch,
    });
    await webhookKnowledge.createKnowledgeBase("tenant-a", { name: "Webhook base" });
    const hook = await webhookKnowledge.createWebhook("tenant-a", {
      url: "https://example.test/hooks/knowledge",
      secret: "webhook-secret",
      events: ["document.ready"],
    });
    await webhookKnowledge.createKnowledgeBase("tenant-a", { name: "Webhook event source" });
    expect(await webhookKnowledge.processWebhookDelivery()).toBe(true);
    const first = await webhookKnowledge.listWebhookDeliveries("tenant-a", hook.id as string);
    expect(first[0]?.status).toBe("pending");
    await db.query(
      `update knowledge_webhook_deliveries set available_at = now() where webhook_id = $1`,
      [hook.id],
    );
    expect(await webhookKnowledge.processWebhookDelivery()).toBe(true);
    const deliveries = await webhookKnowledge.listWebhookDeliveries("tenant-a", hook.id as string);
    expect(deliveries[0]?.status).toBe("done");
    expect(Number(deliveries[0]?.attempts)).toBe(2);
    const headers = calls[1]?.init?.headers as Record<string, string>;
    expect(headers["x-kasitek-signature"]).toMatch(/^sha256=[a-f0-9]{64}$/);
    expect(calls[1]?.init?.body).toContain("Webhook event source");
  });

  it("quarantines documents rejected by the malware scanner", async () => {
    const scanner = createKnowledgeService(db, config(), {
      workerId: "scanner-test",
      malwareScanner: async () => ({ clean: false, reason: "eicar test signature" }),
    });
    const kb = await scanner.createKnowledgeBase("tenant-a", { name: "Scanned" });
    const result = await scanner.createDocumentFromBuffer("tenant-a", kb.id, {
      filename: "malware.md",
      mimeType: "text/markdown",
      data: Buffer.from("# Dangerous\n\nThis file should be quarantined."),
    });
    expect(result.document.status).toBe("quarantined");
    expect(result.job.status).toBe("failed");
    expect(result.document.error).toContain("eicar");
    const search = await scanner.search("tenant-a", [kb.id], "quarantined");
    expect(search.noEvidence).toBe(true);
  });

  it("resumes multipart uploads and requires every part", async () => {
    const kbId = await createKnowledgeBase();
    const content = Buffer.from(
      "# Multipart\n\nThis document arrives one part at a time and must still be searchable.",
    );
    const session = await request("POST", `/v1/knowledge-bases/${kbId}/upload-sessions`, {
      filename: "multipart.md",
      mimeType: "text/markdown",
      sizeBytes: content.length,
      partsTotal: 3,
    });
    expect(session.status).toBe(201);
    const sessionId = session.body.uploadSession.id as string;
    const size = Math.ceil(content.length / 3);
    const parts = [content.subarray(0, size), content.subarray(size, size * 2), content.subarray(size * 2)];
    const uploadPart = async (partNumber: number) =>
      app.inject({
        method: "PUT",
        url: `/v1/knowledge-bases/${kbId}/upload-sessions/${sessionId}?part=${partNumber}`,
        payload: parts[partNumber - 1]!,
        headers: {
          authorization: "Bearer test-key",
          "content-type": "application/octet-stream",
        },
      });
    expect((await uploadPart(2)).statusCode).toBe(204);
    expect((await uploadPart(3)).statusCode).toBe(204);
    const incomplete = await request(
      "POST",
      `/v1/knowledge-bases/${kbId}/upload-sessions/${sessionId}/complete`,
      {},
    );
    expect(incomplete.status).toBe(400);
    expect((await uploadPart(1)).statusCode).toBe(204);
    const complete = await request(
      "POST",
      `/v1/knowledge-bases/${kbId}/upload-sessions/${sessionId}/complete`,
      {},
    );
    expect(complete.status).toBe(201);
    expect(await knowledge.processJob(complete.body.job.id)).toBe(true);
    const result = await search(kbId, "arrives one part at a time");
    expect(result.snippets.length).toBeGreaterThan(0);
  });

  it("invalidates the retrieval cache when content or ACLs change", async () => {
    const kbId = await createKnowledgeBase();
    const before = await search(kbId, "newterm");
    expect(before.noEvidence).toBe(true);
    const uploaded = await upload(
      kbId,
      "cache.md",
      "# Cache\n\nThe newterm appears in this document.",
    );
    const after = await search(kbId, "newterm");
    expect(after.snippets.length).toBeGreaterThan(0);
    const acl = await request(
      "PATCH",
      `/v1/knowledge-bases/${kbId}/documents/${uploaded.document.id}/acl`,
      { acl: { principals: ["principal-a2"] } },
    );
    expect(acl.status).toBe(200);
    const hidden = await search(kbId, "newterm");
    expect(hidden.noEvidence).toBe(true);
    const allowed = await search(kbId, "newterm", {}, "test-key-a2");
    expect(allowed.snippets.length).toBeGreaterThan(0);
    const logs = await request(
      "GET",
      `/v1/knowledge-bases/${kbId}/retrieval-logs?limit=20`,
    );
    expect(logs.status).toBe(200);
    expect(logs.body.logs.some((entry: any) => entry.query === "newterm")).toBe(
      true,
    );
  });

  it("compacts stale version chunks and orphan parents", async () => {
    const kbId = await createKnowledgeBase();
    const first = await upload(
      kbId,
      "compact.md",
      "# Compact\n\nThe original text is replaced by a newer version.",
    );
    await upload(
      kbId,
      "compact.md",
      "# Compact\n\nThe replacement text is the only current version.",
      { documentId: first.document.id },
    );
    const before = await db.one<{ count: string }>(
      `select count(*)::text as count from knowledge_chunks where kb_id = $1`,
      [kbId],
    );
    const compacted = await request("POST", `/v1/knowledge-bases/${kbId}/compact`, {});
    expect(compacted.status).toBe(200);
    expect(compacted.body.compacted.staleChunks).toBeGreaterThan(0);
    const after = await db.one<{ count: string }>(
      `select count(*)::text as count from knowledge_chunks where kb_id = $1`,
      [kbId],
    );
    expect(Number(after?.count)).toBeLessThan(Number(before?.count));
    const result = await search(kbId, "replacement text");
    expect(result.snippets.length).toBeGreaterThan(0);
  });

  it("returns the same job for concurrent reindex requests", async () => {
    const kbId = await createKnowledgeBase();
    const uploaded = await upload(
      kbId,
      "concurrent.md",
      "# Concurrent\n\nOnly one reindex should run at a time.",
    );
    const first = await request(
      "POST",
      `/v1/knowledge-bases/${kbId}/documents/${uploaded.document.id}/reindex`,
      {},
    );
    const second = await request(
      "POST",
      `/v1/knowledge-bases/${kbId}/documents/${uploaded.document.id}/reindex`,
      {},
    );
    expect(first.status).toBe(202);
    expect(second.status).toBe(202);
    expect(second.body.job.id).toBe(first.body.job.id);
    await knowledge.processJob(first.body.job.id);
  });

  it("applies per-tenant ingestion backpressure", async () => {
    const saturated = createKnowledgeService(db, config(), {
      workerId: "saturation-test",
      maxTenantConcurrency: 1,
    });
    const kb = await saturated.createKnowledgeBase("tenant-a", { name: "Saturated" });
    const first = await saturated.createDocumentFromBuffer("tenant-a", kb.id, {
      filename: "one.md",
      mimeType: "text/markdown",
      data: Buffer.from("# One\n\nFirst job."),
      process: false,
    });
    await saturated.createDocumentFromBuffer("tenant-a", kb.id, {
      filename: "two.md",
      mimeType: "text/markdown",
      data: Buffer.from("# Two\n\nSecond job."),
      process: false,
    });
    await db.query(
      `update knowledge_jobs set status = 'running', lease_owner = 'other-worker',
         lease_expires_at = now() + interval '5 minutes' where id = $1`,
      [first.job.id],
    );
    expect(await saturated.processJob()).toBe(false);
    await db.query(
      `update knowledge_jobs set status = 'pending', lease_owner = null,
         lease_expires_at = null where id = $1`,
      [first.job.id],
    );
    expect(await saturated.processJob()).toBe(true);
  });

  it("degrades to no evidence when the vector index is unavailable", async () => {
    const failingIndex = {
      id: "failing",
      async upsert() {},
      async search() {
        throw new Error("vector index unavailable");
      },
      async deleteVersion() {},
      async deleteDocument() {},
      async health() {
        return { ok: false, detail: "vector index unavailable" };
      },
    };
    const degraded = createKnowledgeService(db, config(), {
      workerId: "degraded-test",
      index: failingIndex,
    });
    const kb = await degraded.createKnowledgeBase("tenant-a", { name: "Degraded" });
    await degraded.createDocumentFromBuffer("tenant-a", kb.id, {
      filename: "degraded.md",
      mimeType: "text/markdown",
      data: Buffer.from("# Degraded\n\nThe lexical index still contains this text."),
      process: true,
    });
    const result = await degraded.search("tenant-a", [kb.id], "unrelated semantic phrase", {
      identity: { principalId: "principal-a", grants: [] },
    });
    expect(result.noEvidence).toBe(true);
    const health = await degraded.health();
    expect(health.index.ok).toBe(false);
  });

  it("degrades safely when the database is unavailable", async () => {
    const failingDb = {
      pool: {},
      async query() {
        throw new Error("database unavailable");
      },
      async one() {
        throw new Error("database unavailable");
      },
      async tx() {
        throw new Error("database unavailable");
      },
    } as unknown as Database;
    const degraded = createKnowledgeService(failingDb, config(), {
      workerId: "database-failure-test",
    });
    const result = await degraded.search("tenant-a", ["missing"], "anything");
    expect(result.noEvidence).toBe(true);
    const health = await degraded.health();
    expect(health.queue.ok).toBe(false);
  });

  it("fails an upload when object storage cannot be read", async () => {
    const failingStorage = {
      id: "failing-storage",
      async put() {},
      async get() {
        throw new Error("object storage unavailable");
      },
      async delete() {},
      async health() {
        return { ok: false, detail: "object storage unavailable" };
      },
    };
    const degraded = createKnowledgeService(db, config(), {
      workerId: "storage-failure-test",
      storage: failingStorage,
    });
    const kb = await degraded.createKnowledgeBase("tenant-a", { name: "Storage failure" });
    await expect(
      degraded.createDocumentFromBuffer("tenant-a", kb.id, {
        filename: "storage.md",
        mimeType: "text/markdown",
        data: Buffer.from("# Storage\n\nThis should fail."),
        process: false,
      }),
    ).rejects.toThrow("object storage unavailable");
  });

  it("marks ingestion failed when the embedding provider is down", async () => {
    const failingEmbeddings = {
      id: "failing-embeddings",
      model: "failing",
      dimensions: 1536,
      async embed() {
        throw new Error("embedding provider unavailable");
      },
    };
    const degraded = createKnowledgeService(db, config(), {
      workerId: "embedding-failure-test",
      embeddingProvider: failingEmbeddings,
    });
    const kb = await degraded.createKnowledgeBase("tenant-a", { name: "Embedding failure" });
    const result = await degraded.createDocumentFromBuffer("tenant-a", kb.id, {
      filename: "failure.md",
      mimeType: "text/markdown",
      data: Buffer.from("# Failure\n\nThis should not be indexed."),
      process: true,
    });
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await degraded.processJob(result.job.id);
    }
    const job = await degraded.getJob("tenant-a", kb.id, result.job.id);
    const document = await degraded.getDocument("tenant-a", kb.id, result.document.id);
    expect(job?.status).toBe("dead");
    expect(document?.status).toBe("failed");
  });

  it("stores activity with visibility filtering and replay", async () => {
    const store = new ActivityStore(db);
    const visible = await store.record({
      tenantId: "tenant-a",
      kind: "run",
      type: "run.started",
      summary: "Run started",
    });
    const internal = await store.record({
      tenantId: "tenant-a",
      kind: "model",
      type: "turn.completed",
      summary: "Internal turn detail",
      visibility: "internal",
    });
    const userEvents = await store.list("tenant-a");
    expect(userEvents.some((event) => event.id === internal.id)).toBe(false);
    expect(userEvents.map((event) => Number(event.id))).toEqual(
      [...userEvents.map((event) => Number(event.id))].sort((a, b) => a - b),
    );
    const adminEvents = await store.list("tenant-a", { includeInternal: true });
    expect(adminEvents.some((event) => event.id === internal.id)).toBe(true);
    const replay = await store.list("tenant-a", {
      after: visible.id,
      includeInternal: true,
    });
    expect(replay.some((event) => event.id === internal.id)).toBe(true);
  });

  it("enforces admin permissions and activity replay over HTTP", async () => {
    const denied = await request(
      "POST",
      "/v1/knowledge/webhooks",
      { url: "https://example.test/hook" },
      "test-key-a2",
    );
    expect(denied.status).toBe(403);
    const store = new ActivityStore(db);
    const first = await store.record({
      tenantId: "tenant-a",
      kind: "run",
      type: "run.started",
      summary: "First event",
    });
    const second = await store.record({
      tenantId: "tenant-a",
      kind: "knowledge",
      type: "search.completed",
      summary: "Second event",
    });
    const all = await request("GET", "/v1/activity?includeInternal=true");
    expect(all.status).toBe(200);
    expect(all.body.events.map((event: any) => event.id)).toEqual(
      expect.arrayContaining([first.id, second.id]),
    );
    const replay = await request(
      "GET",
      `/v1/activity?includeInternal=true&after=${first.id}`,
    );
    expect(replay.body.events.some((event: any) => event.id === second.id)).toBe(true);
    expect(replay.body.events.some((event: any) => event.id === first.id)).toBe(false);
  });

  it("exposes a quality dashboard and feedback triage", async () => {
    const kbId = await createKnowledgeBase();
    await upload(kbId, "dashboard.md", "# Dashboard\n\nThis document feeds the quality dashboard.");
    await search(kbId, "quality dashboard");
    const feedback = await request("POST", `/v1/knowledge-bases/${kbId}/feedback`, {
      rating: 5,
      comment: "Useful answer",
    });
    expect(feedback.status).toBe(200);
    const dashboard = await request("GET", "/v1/knowledge/dashboard");
    expect(dashboard.status).toBe(200);
    expect(dashboard.body.dashboard.documents).toBe(1);
    expect(dashboard.body.dashboard.searchesToday).toBeGreaterThan(0);
    expect(dashboard.body.dashboard.feedback.total).toBe(1);
    const triaged = await request(
      "PATCH",
      `/v1/knowledge-bases/${kbId}/feedback/${feedback.body.feedback.id}`,
      { status: "triaged" },
    );
    expect(triaged.status).toBe(200);
    expect(triaged.body.feedback.status).toBe("triaged");
  });

  it("rejects expired uploads and unsupported file types", async () => {
    const kbId = await createKnowledgeBase();
    const unsupported = await request(
      "POST",
      `/v1/knowledge-bases/${kbId}/upload-sessions`,
      { filename: "malware.exe", mimeType: "application/x-msdownload", sizeBytes: 10 },
    );
    expect(unsupported.status).toBe(400);
    const disguised = await request(
      "POST",
      `/v1/knowledge-bases/${kbId}/upload-sessions`,
      { filename: "malware.exe", mimeType: "text/plain", sizeBytes: 10 },
    );
    expect(disguised.status).toBe(400);

    const session = await request("POST", `/v1/knowledge-bases/${kbId}/upload-sessions`, {
      filename: "late.md",
      mimeType: "text/markdown",
      sizeBytes: 10,
    });
    await db.query(
      `update knowledge_upload_sessions set expires_at = now() - interval '1 minute' where id = $1`,
      [session.body.uploadSession.id],
    );
    const put = await app.inject({
      method: "PUT",
      url: `/v1/knowledge-bases/${kbId}/upload-sessions/${session.body.uploadSession.id}`,
      payload: Buffer.from("# late"),
      headers: { authorization: "Bearer test-key", "content-type": "application/octet-stream" },
    });
    expect(put.statusCode).toBe(400);
  });
});
