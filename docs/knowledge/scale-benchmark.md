# 1M and 10M chunk benchmark setup

The committed 10k baseline is measured in [capacity](capacity.md). This page is the runbook for the 1M and 10M runs, which require a dedicated staging database.

## Why this is not run in the repository environment

The current host has:

```text
25 GB free disk
~4 GB available RAM
12 CPU threads
```

A 1M-chunk, 1536-dimensional corpus needs roughly 6 GB of raw float32 vectors, plus HNSW graph overhead and PostgreSQL table/index overhead. In the measured 10k run, the 10k corpus was 422 MB total and 166 MB of index. Scaling that to 1M is multiple GB of index and working memory; 10M is an order of magnitude larger. Running either here would measure swap and disk pressure, not retrieval capacity.

## Local attempt record

On 5 December 2026 I attempted the 1M path locally with `scripts/knowledge-scale-local.ts`:

- 1,000,000 synthetic 1536-dimensional chunks inserted successfully.
- Table size after insert: **8,711 MB**; existing indexes 236 MB.
- HNSW index build failed with `could not resize shared memory segment ... 2144374336 bytes: No space left on device`.
- The scale database was dropped after recording the result; free disk returned to 25 GB.

The failure is the local resource ceiling, not a code failure. The script is retained for a host with enough shared memory and disk. It generates vectors SQL-side, inserts in batches, drops and rebuilds the partial HNSW child index, and reports insert/index/latency/recall metrics. It refuses to run against a database whose URL does not contain `scale`, `bench`, `staging`, or `test`.

## Target hardware

| Corpus | Disk | RAM | CPU | Notes |
| -- | -- | -- | -- | -- |
| 1M | ≥ 100 GB free | 32 GB | 8–16 cores | pgvector HNSW, dedicated database |
| 10M | ≥ 1 TB free | 128 GB+ | 32+ cores | Qdrant/Milvus/Weaviate sharded by tenant; PostgreSQL metadata/sparse |

Use a database with `pgvector` and `pg_trgm`. Do not run against production. Use a temporary tenant and knowledge base; the script deletes them unless `--keep` is passed.

## Database tuning for the run

```sql
alter system set shared_buffers = '8GB';
alter system set maintenance_work_mem = '4GB';
alter system set max_parallel_maintenance_workers = 4;
alter system set effective_cache_size = '24GB';
```

For the build, keep the partial child HNSW index:

```sql
create index knowledge_chunks_embedding_child
  on knowledge_chunks using hnsw (embedding vector_cosine_ops)
  where metadata->>'kind' = 'child';
```

Query-time recall/latency trade-off:

```sql
set hnsw.ef_search = 100;
```

## Commands

```bash
export DATABASE_URL=postgresql://.../kasitek_scale_staging
pnpm migrate

# 1M chunks, 500 queries, rerank on
pnpm tsx scripts/knowledge-benchmark.ts \
  --chunks 1000000 \
  --queries 500 \
  --concurrency 1

# 10M chunks: use an external backend for dense vectors
KNOWLEDGE_INDEX_BACKEND=qdrant \
KNOWLEDGE_QDRANT_URL=https://qdrant-staging.example \
pnpm tsx scripts/knowledge-benchmark.ts \
  --chunks 10000000 \
  --queries 1000 \
  --concurrency 1
```

For a soak/burst run, add:

```bash
--soak-seconds 300 --burst 500
```

For the without-rerank comparison:

```bash
--no-rerank
```

Keep the generated JSON output with the release record. The script reports:

- ingestion wall time and chunks/second
- RSS delta, table/index bytes, user/system CPU
- p50/p95/p99 search latency
- recall@10
- batch per-query latency and recall
- soak/burst latency and errors

## Acceptance

For the release gate, record the results in the release issue and compare them with the 10k baseline. The expected shape is:

- 1M: p95 within the large-corpus target (≤ 600 ms) with recall@10 ≥ 0.90 on the golden set.
- 10M: p95 within the large-corpus target on the external backend, with the same recall gate.
- No errors under the configured concurrency guard.
- Index size, RAM, CPU, and disk fit the target host with headroom.

If the target is missed, use the external backend, shard by tenant, increase `hnsw.ef_search` only after measuring recall, or add a read replica. Do not lower the golden-set gate to make the run pass.
