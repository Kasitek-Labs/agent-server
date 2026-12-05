# Knowledge capacity and performance

## Measured baseline

Environment: local development PostgreSQL with pgvector, deterministic 1536-dimensional embeddings, single process, HNSW index, hybrid dense + PostgreSQL FTS, lexical reranker, 100 queries.

Command:

```bash
DATABASE_URL=... pnpm tsx scripts/knowledge-benchmark.ts --chunks 10000 --queries 100
```

Result:

```json
{
  "chunks": 10000,
  "queries": 100,
  "ingestionMs": 53689,
  "chunksPerSecond": 186,
  "latencyMs": { "p50": 80, "p95": 94, "p99": 124, "max": 125 },
  "recallAt10": 1
}
```

The benchmark inserts parent/child chunks directly, including embeddings and HNSW maintenance, then measures end-to-end `KnowledgeService.search` (dense + sparse + fusion + rerank + citations + logging). It is deliberately harsher than a warm production cache.

Additional measured runs:

| Run | p50 | p95 | p99 | Recall@10 | Ingestion |
| -- | -- | -- | -- | -- | -- |
| 10k, rerank on, concurrency 1 | 80 ms | 94 ms | 124 ms | 1.0 | 186 chunks/s |
| 10k, rerank off, concurrency 1 | 99 ms | 144 ms | 181 ms | 1.0 | 142 chunks/s |
| 10k, rerank on, concurrency 10 | 346 ms | 408 ms | 429 ms | 1.0 | 181 chunks/s |
| 10k, 100-query batch (`retrieveBatch`) | — | — | — | 1.0 | 24.4 ms/query |
| 10k, 20s soak (241 queries) | — | 104 ms | 158 ms | — | 0 errors |
| 10k, 100-query burst | — | 2,488 ms | 2,489 ms | — | 0 errors |
| 2 workers × 5k chunks, 2 tenants | — | 124–143 ms | 129–152 ms | 1.0 | 175 chunks/s each |
| 10k, tenant-hash partitions + partial HNSW | 26 ms | 90 ms | 126 ms | 1.0 | 61 chunks/s |
| 10k, 50-query batch on partitioned index | — | — | — | 1.0 | 6.7 ms/query |

Component benchmark (`pnpm bench:knowledge:components`):

```json
{
  "upload": { "files": 50, "megabytes": 150, "milliseconds": 72, "megabytesPerSecond": 2083 },
  "parse": { "runs": 10, "inputMegabytes": 10, "milliseconds": 122, "megabytesPerSecond": 82 },
  "embeddings": { "texts": 1000, "tokens": 105000, "milliseconds": 709, "textsPerSecond": 1410, "tokensPerSecond": 148096, "costUsd": 0 },
  "process": { "rssMb": 241, "heapUsedMb": 49 }
}
```

The upload number is local object storage, not a network S3/R2 round trip. The embedding number uses the deterministic provider; hosted providers are network-bound and billed per token. Use the provider rate card to convert tokens/second into cost per 1,000 pages.

The two-worker run used two separate benchmark processes and two tenants; each sustained 175 chunks/s, or roughly 350 chunks/s combined, with recall@10 1.0.

After adding tenant-hash partitioning and a partial HNSW index for child chunks, the 10k search plan uses the HNSW index (verified with `EXPLAIN ANALYZE`: 3.2 ms for the index scan) and p50/p95 dropped to 26/90 ms. The index measured 422 MB total and 166 MB of index for the 10k synthetic corpus, including parent chunks and HNSW graph overhead; CPU was 9.2 s user + 1.3 s system, RSS delta 113 MB.

Direct S3-compatible storage benchmark (`scripts/knowledge-s3-bench.ts`, loopback test server): PUT 73.5 MB/s, GET 140.8 MB/s, presign 3,906 URLs/s. The burst run is intentionally beyond the API's normal concurrency guard and shows queueing, not a capacity target; it completed with zero errors but p95 rose to 2.5 s. The soak run sustained 241 queries over 20 seconds with p95 104 ms and zero errors. Use these as load-shape evidence, not as production SLOs.

The batch result runs 100 independent queries through `retrieveBatch` with `Promise.all`. It improves throughput per query in this benchmark but does not change the runtime's default single-query path, because a normal agent turn has one retrieval query. The optional `KnowledgePort.retrieveBatch` contract is available for callers that genuinely have multiple queries; adopt it only after measuring the caller's own latency and provider cost.

## Interpretation

- Search latency at 10k chunks is dominated by fixed query work (embedding, two candidate queries, rerank) rather than corpus size.
- Ingestion is dominated by embedding generation and HNSW insertion. With a hosted embedding provider, network and rate limits dominate; with local embeddings, CPU/GPU dominates.
- Recall@10 is 1.0 on exact synthetic tokens. Real corpora need the golden-set evaluation harness.

## Scaling plan

| Corpus | Dense index | Sparse index | Deployment |
| -- | -- | -- | -- |
| ≤ 100k chunks | pgvector HNSW | PostgreSQL tsvector | Single Postgres, API + knowledge worker |
| 100k–1M | pgvector HNSW, tuned; or Qdrant | PostgreSQL tsvector or Qdrant sparse | Partition by tenant; read replica for search |
| 1M–10M | Qdrant/Milvus/Weaviate, sharded by tenant | Qdrant sparse or partitioned PostgreSQL FTS | Dedicated ingestion workers, search replicas, cache tier |
| > 10M | External vector store, tenant shards | External sparse index | Multi-region read replicas, per-tenant capacity units |

### pgvector tuning

```sql
-- Build with more memory and parallelism
set maintenance_work_mem = '2GB';
set max_parallel_maintenance_workers = 4;

-- HNSW parameters: m controls graph degree, ef_construction build effort
drop index if exists knowledge_chunks_embedding;
create index knowledge_chunks_embedding
  on knowledge_chunks using hnsw (embedding vector_cosine_ops)
  with (m = 32, ef_construction = 200);

-- Per-query recall/latency trade-off
set hnsw.ef_search = 100;
```

Sizing rule of thumb for 1536-dimensional float32 vectors: about 6 KB per vector before graph overhead, so 1M chunks is roughly 6–10 GB of index memory. Keep the index and hot metadata on the same host or a low-latency replica. Use `halfvec` or quantization when memory is constrained, and re-evaluate recall.

Partitioning by tenant or knowledge base keeps HNSW graphs smaller and makes deletion/retention cheaper. The current schema indexes globally and filters by tenant; for very large multi-tenant deployments, add hash partitioning on `tenant_id` or separate tables per tenant tier.

### Qdrant migration

1. Set `KNOWLEDGE_INDEX_BACKEND=qdrant`, `KNOWLEDGE_QDRANT_URL`, and the API key.
2. Keep PostgreSQL as the metadata and sparse index.
3. Reembed or reindex each knowledge base. The Qdrant adapter creates one collection per tenant, knowledge base, and dimension.
4. Run the golden set against the new backend.
5. Keep the pgvector rows until the retention window expires, then drop them.

The Qdrant adapter stores `tenant_id`, `kb_id`, `document_id`, `document_version_id`, `index_version`, ACL fields, and chunk metadata in the payload. Search filters tenant, knowledge base, index version, metadata, and ACL before returning candidates.

## Concurrency and load shedding

- API search is bounded by `MAX_CONCURRENT_REQUESTS`; excess requests receive `503 SERVER_BUSY`.
- Per-principal rate limiting is enforced by `RATE_LIMIT_PER_MINUTE`; per-tenant daily query quota is enforced separately.
- Ingestion concurrency per tenant defaults to 2. Increase only when the embedding provider and database can sustain it.
- If the dense or sparse index fails, search catches the failure and returns `noEvidence` rather than an ungrounded answer. `/v1/knowledge/health` reports the failing dependency.
- The retrieval cache is in-process and TTL-bounded. For multi-replica deployments, use a shared cache (Redis) keyed by tenant, knowledge base versions, query, filters, and principal; invalidate by `active_index_version`.

## Cost visibility

Per knowledge base:

- `storage_bytes`
- `embedding_tokens`
- `embedding_cost_usd`
- query count and average latency from `knowledge_retrieval_logs`

Per job:

- `metrics.embeddingTokens`, `metrics.embeddingCostUsd`, `metrics.cachedEmbeddings`, chunks, pages, bytes

Use these to attribute ingestion and query cost per tenant. Hosted embedding prices are configured per provider in the embedding registry; update the rates when contracts change.

## Running larger benchmarks

The harness accepts any chunk count:

```bash
# 100k
pnpm tsx scripts/knowledge-benchmark.ts --chunks 100000 --queries 200

# 1M (dedicated staging database; hours, not minutes)
pnpm tsx scripts/knowledge-benchmark.ts --chunks 1000000 --queries 500
```

For the dedicated 1M/10M setup, hardware targets, tuning, and acceptance gates, see [scale-benchmark](scale-benchmark.md). For 1M and 10M, run against a staging database with production-like hardware and record:

- ingestion wall time, chunks/second, embedding tokens/second
- p50/p95/p99 search latency with and without reranking
- recall@10 on a golden set, not synthetic tokens
- index size, RSS, disk, CPU, network
- cache hit rate and database connection saturation

Do not run the large benchmark against production. The harness creates a temporary tenant and knowledge base and deletes them at the end, but the HNSW build is still expensive.

## Known limits

- pgvector embeddings are fixed at 1536 dimensions in the current schema. Use Qdrant for other dimensions.
- OCR is an optional external hook; there is no bundled OCR engine.
- Malware scanning is a hook point, not a bundled scanner. Uploads are marked `scan_status = clean` unless a scanner integration updates them.
- The in-process cache is per replica. Use Redis for shared caching.
- The 1M/10M benchmark paths are documented and parameterized but require dedicated infrastructure; the measured baseline in this repository is 10k chunks.
