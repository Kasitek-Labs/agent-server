import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDatabase, migrate } from "../packages/db/src/db.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import {
  DeterministicEmbeddingProvider,
  createKnowledgeService,
  vectorLiteral,
} from "../packages/core/src/knowledge/index.js";

function argument(name: string, fallback: number): number {
  const index = process.argv.indexOf(`--${name}`);
  if (index < 0) return fallback;
  return Number(process.argv[index + 1] ?? fallback);
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required");

const chunkCount = Math.max(100, argument("chunks", 10_000));
const queryCount = Math.max(10, argument("queries", 100));
const concurrency = Math.max(1, argument("concurrency", 1));
const soakSeconds = Math.max(0, argument("soak-seconds", 0));
const burst = Math.max(0, argument("burst", 0));
const rerank = !process.argv.includes("--no-rerank");
const keep = process.argv.includes("--keep");
const tenantId = `tenant-bench-${Date.now()}-${process.pid}`;
const storageDir = await mkdtemp(join(tmpdir(), "kasitek-bench-"));

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "bench",
  tenantId,
  principalId: "bench",
  executionMode: "inline",
  model: { apiKey: "", model: "scripted" },
  workerId: "bench",
  rateLimitPerMinute: 1_000_000,
  registrationMode: "invite",
  knowledge: {
    storage: { backend: "local", dir: storageDir },
    embedding: {
      provider: "deterministic",
      model: "deterministic-1536",
      dimensions: 1536,
      batchSize: 256,
      concurrency: 4,
      maxRetries: 1,
      maxInputTokens: 8191,
    },
    chunkSize: 120,
    chunkOverlap: 20,
    maxFileBytes: 100_000_000,
    allowedMimeTypes: ["text/plain"],
    reranker: { provider: "lexical", timeoutMs: 5000 },
    cache: { ttlMs: 0, maxEntries: 0 },
    redaction: { enabled: false, pii: false, secrets: false },
    citationMode: "document",
    maxSearchLimit: 20,
    indexBackend: "pgvector",
  },
};

const db = createDatabase(databaseUrl, 20);
await migrate(db);
await db.query(
  `insert into tenants(id, name) values ($1, $2) on conflict (id) do nothing`,
  [tenantId, "Knowledge benchmark"],
);
const knowledge = createKnowledgeService(db, config, { workerId: "bench" });
const kb = await knowledge.createKnowledgeBase(tenantId, { name: `bench-${Date.now()}` });
const documentId = randomUUID();
const versionId = randomUUID();
await db.query(
  `insert into knowledge_documents(
     id, tenant_id, kb_id, filename, mime_type, size_bytes, sha256, storage_key,
     current_version, status, metadata, indexed_at
   ) values ($1, $2, $3, 'benchmark.txt', 'text/plain', 0, $4, $5, 1, 'ready', '{}'::jsonb, now())`,
  [documentId, tenantId, kb.id, "0".repeat(64), `bench/${documentId}`],
);
await db.query(
  `insert into knowledge_document_versions(
     id, tenant_id, kb_id, document_id, version, storage_key, sha256, status,
     parser, parser_version, language, token_count, activated_at
   ) values ($1, $2, $3, $4, 1, $5, $6, 'ready', 'benchmark', '1', 'en', $7, now())`,
  [versionId, tenantId, kb.id, documentId, `bench/${documentId}`, "0".repeat(64), chunkCount * 20],
);

const provider = new DeterministicEmbeddingProvider(1536);
const chunkIds: string[] = [];
const rssBefore = process.memoryUsage().rss;
const cpuBefore = process.cpuUsage();
const ingestionStarted = Date.now();
let inserted = 0;
const batchSize = 256;
while (inserted < chunkCount) {
  const batch = Math.min(batchSize, chunkCount - inserted);
  const texts = Array.from({ length: batch }, (_, offset) => {
    const index = inserted + offset;
    return `Policy ${index} explains the handling rules for token${index} and reference${index}.`;
  });
  const embeddings = await provider.embed(texts);
  await db.tx(async (client) => {
    for (let offset = 0; offset < batch; offset += 1) {
      const index = inserted + offset;
      const parentId = randomUUID();
      const childId = randomUUID();
      chunkIds.push(childId);
      const parentContent = texts[offset]!;
      await client.query(
        `insert into knowledge_chunks(
           id, tenant_id, kb_id, document_id, document_version_id, ordinal,
           content, token_count, metadata, index_version, content_hash, source_span,
           section_path, language
         ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, 1, $10, '{}'::jsonb, '{}', 'en')`,
        [
          parentId,
          tenantId,
          kb.id,
          documentId,
          versionId,
          index * 2,
          parentContent,
          24,
          JSON.stringify({ kind: "parent", childCount: 1 }),
          parentId,
        ],
      );
      await client.query(
        `insert into knowledge_chunks(
           id, tenant_id, kb_id, document_id, document_version_id, parent_chunk_id,
           ordinal, content, token_count, metadata, embedding, index_version,
           content_hash, source_span, section_path, language
         ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::vector, 1, $12, '{}'::jsonb, '{}', 'en')`,
        [
          childId,
          tenantId,
          kb.id,
          documentId,
          versionId,
          parentId,
          index * 2 + 1,
          texts[offset]!,
          24,
          JSON.stringify({ kind: "child", sectionKind: "text" }),
          vectorLiteral(embeddings[offset]!),
          childId,
        ],
      );
    }
  });
  inserted += batch;
}
const ingestionMs = Date.now() - ingestionStarted;
const cpuAfter = process.cpuUsage(cpuBefore);
const relation = await db.one<{ bytes: string }>(
  `select coalesce(sum(pg_total_relation_size(c.oid)), 0)::text as bytes
   from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'public' and c.relname like 'knowledge_chunks_p%'`,
);
const indexBytes = await db.one<{ bytes: string }>(
  `select coalesce(sum(pg_indexes_size(c.oid)), 0)::text as bytes
   from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'public' and c.relname like 'knowledge_chunks_p%'`,
);
await db.query(
  `update knowledge_bases set status = 'ready', active_index_version = 1 where id = $1`,
  [kb.id],
);

const queryTargets = Array.from({ length: queryCount }, () =>
  Math.floor(Math.random() * chunkCount),
);
const latencies: number[] = [];
let hits = 0;
let cursor = 0;
const workers = Array.from({ length: Math.min(concurrency, queryCount) }, async () => {
  while (true) {
    const index = cursor++;
    if (index >= queryCount) return;
    const target = queryTargets[index]!;
    const started = Date.now();
    const result = await knowledge.search(tenantId, [kb.id], `token${target}`, {
      limit: 10,
      rerank,
      identity: { principalId: "bench", grants: [] },
    });
    latencies.push(Date.now() - started);
    if (result.provenance.some((entry) => entry.chunkId === chunkIds[target])) hits += 1;
  }
});
await Promise.all(workers);
const batchStarted = Date.now();
const batchResults = await knowledge.retrieveBatch(
  tenantId,
  queryTargets.map((target) => `token${target}`),
  [kb.id],
  { limit: 10, rerank, identity: { principalId: "bench", grants: [] } },
);
const batchMs = Date.now() - batchStarted;
const batchHits = batchResults.filter((entry, index) => {
  const target = queryTargets[index]!;
  return entry.result.provenance.some((item) => item.chunkId === chunkIds[target]);
}).length;
const soakLatencies: number[] = [];
let soakErrors = 0;
if (soakSeconds > 0) {
  const deadline = Date.now() + soakSeconds * 1000;
  let soakCursor = 0;
  while (Date.now() < deadline) {
    const target = Math.floor(Math.random() * chunkCount);
    const started = Date.now();
    try {
      await knowledge.search(tenantId, [kb.id], `token${target}`, {
        limit: 10,
        rerank,
        identity: { principalId: "bench", grants: [] },
      });
    } catch {
      soakErrors += 1;
    }
    soakLatencies.push(Date.now() - started);
    soakCursor += 1;
    if (soakCursor % 20 === 0) await new Promise((resolve) => setTimeout(resolve, 1));
  }
}
const burstLatencies: number[] = [];
let burstErrors = 0;
if (burst > 0) {
  const burstStarted = Date.now();
  await Promise.all(
    Array.from({ length: burst }, async () => {
      const target = Math.floor(Math.random() * chunkCount);
      const started = Date.now();
      try {
        await knowledge.search(tenantId, [kb.id], `token${target}`, {
          limit: 10,
          rerank,
          identity: { principalId: "bench", grants: [] },
        });
      } catch {
        burstErrors += 1;
      }
      burstLatencies.push(Date.now() - started);
    }),
  );
  void burstStarted;
}
const rssAfter = process.memoryUsage().rss;

const output = {
  tenantId,
  knowledgeBaseId: kb.id,
  chunks: chunkCount,
  queries: queryCount,
  concurrency,
  rerank,
  rssDeltaMb: (rssAfter - rssBefore) / (1024 * 1024),
  indexBytes: Number(relation?.bytes ?? 0),
  indexBytesMb: Number(relation?.bytes ?? 0) / (1024 * 1024),
  indexIndexBytesMb: Number(indexBytes?.bytes ?? 0) / (1024 * 1024),
  cpuUserMs: cpuAfter.user / 1000,
  cpuSystemMs: cpuAfter.system / 1000,
  ingestionMs,
  chunksPerSecond: Math.round((chunkCount / Math.max(1, ingestionMs)) * 1000),
  latencyMs: {
    p50: percentile(latencies, 50),
    p95: percentile(latencies, 95),
    p99: percentile(latencies, 99),
    max: Math.max(...latencies),
  },
  recallAt10: hits / queryCount,
  batch: {
    totalMs: batchMs,
    perQueryMs: batchMs / queryCount,
    recallAt10: batchHits / queryCount,
  },
  soak: {
    seconds: soakSeconds,
    queries: soakLatencies.length,
    errors: soakErrors,
    p95: percentile(soakLatencies, 95),
    p99: percentile(soakLatencies, 99),
  },
  burst: {
    queries: burst,
    errors: burstErrors,
    p95: percentile(burstLatencies, 95),
    p99: percentile(burstLatencies, 99),
  },
};
console.log(JSON.stringify(output, null, 2));
if (!keep) {
  await knowledge.deleteKnowledgeBase(tenantId, kb.id);
  await db.query(`delete from tenants where id = $1`, [tenantId]);
}
await db.pool.end();
