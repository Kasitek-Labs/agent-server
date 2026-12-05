import { mkdir } from "node:fs/promises";
import { createDatabase, migrate } from "../packages/db/src/db.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import { createKnowledgeService } from "../packages/core/src/knowledge/index.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required");
const mode = process.argv[2] ?? "seed";
const storageDir = process.env.KNOWLEDGE_REHEARSAL_DIR ?? "/tmp/kasitek-knowledge-rehearsal";
const tenantId = "tenant-rehearsal";
const knowledgeBaseName = "Rehearsal knowledge base";

await mkdir(storageDir, { recursive: true });
const db = createDatabase(databaseUrl);
await migrate(db);
const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "rehearsal",
  tenantId,
  principalId: "rehearsal",
  executionMode: "inline",
  model: { apiKey: "", model: "scripted" },
  workerId: "rehearsal",
  rateLimitPerMinute: 10_000,
  registrationMode: "invite",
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
    allowedMimeTypes: ["text/markdown"],
    reranker: { provider: "lexical", timeoutMs: 1000 },
    cache: { ttlMs: 0, maxEntries: 0 },
    redaction: { enabled: false, pii: false, secrets: false },
    citationMode: "document",
    maxSearchLimit: 20,
    retentionDays: 30,
    exactSearchThreshold: 5000,
    indexBackend: "pgvector",
  },
};
await db.query(
  `insert into tenants(id, name) values ($1, $2) on conflict (id) do nothing`,
  [tenantId, "Knowledge rehearsal"],
);
const knowledge = createKnowledgeService(db, config, { workerId: "rehearsal" });

if (mode === "seed") {
  const existing = (await knowledge.listKnowledgeBases(tenantId)).find(
    (entry) => entry.name === knowledgeBaseName,
  );
  const knowledgeBase =
    existing ?? (await knowledge.createKnowledgeBase(tenantId, { name: knowledgeBaseName }));
  const document = await knowledge.createDocumentFromBuffer(tenantId, knowledgeBase.id, {
    filename: "rehearsal.md",
    mimeType: "text/markdown",
    data: Buffer.from(
      "# Rehearsal\n\nThe restore rehearsal verifies that knowledge metadata, chunks, and the vector index survive a backup and restore.",
    ),
    process: true,
  });
  console.log(
    JSON.stringify({
      mode,
      knowledgeBaseId: knowledgeBase.id,
      documentId: document.document.id,
      status: document.document.status,
      chunks: (await knowledge.stats(tenantId, knowledgeBase.id)).chunks,
    }),
  );
} else {
  const knowledgeBase = (await knowledge.listKnowledgeBases(tenantId)).find(
    (entry) => entry.name === knowledgeBaseName,
  );
  if (!knowledgeBase) throw new Error("rehearsal knowledge base was not restored");
  const before = await knowledge.search(tenantId, [knowledgeBase.id], "restore rehearsal", {
    identity: { principalId: "rehearsal", grants: [] },
  });
  const documents = await knowledge.listDocuments(tenantId, knowledgeBase.id);
  const document = documents.documents[0];
  if (!document) throw new Error("rehearsal document was not restored");
  const job = await knowledge.reindexDocument(tenantId, knowledgeBase.id, document.id);
  if (job) await knowledge.processJob(job.id);
  const after = await knowledge.search(tenantId, [knowledgeBase.id], "restore rehearsal", {
    identity: { principalId: "rehearsal", grants: [] },
  });
  console.log(
    JSON.stringify({
      mode,
      knowledgeBaseId: knowledgeBase.id,
      documentId: document.id,
      beforeSnippets: before.snippets.length,
      afterSnippets: after.snippets.length,
      reindexed: Boolean(job),
      chunks: (await knowledge.stats(tenantId, knowledgeBase.id)).chunks,
    }),
  );
}
await db.pool.end();
