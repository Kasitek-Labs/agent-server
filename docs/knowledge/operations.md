# Knowledge operations

## Topology

Run these processes against one PostgreSQL database with the `vector` and `pg_trgm` extensions:

| Process | Command | Role |
| -- | -- | -- |
| API | `pnpm start:api` / `node dist/apps/api/src/api-main.js` | HTTP API, SSE, inline ingestion when `KNOWLEDGE_WORKER_INLINE=true` |
| Worker | `pnpm start:worker` / `node dist/apps/worker/src/worker-main.js` | Run queue plus inline knowledge ingestion |
| Knowledge worker | `pnpm start:knowledge-worker` / `node dist/apps/worker/src/knowledge-worker-main.js` | Dedicated ingestion, reindex, reembed, retention |
| Engine supervisor | `pnpm start:engine-worker` with `EXECUTION_MODE=engine` | Engine execution plus knowledge ingestion |

For production, set `KNOWLEDGE_WORKER_INLINE=false` on the API and worker, and run at least one dedicated knowledge worker. Workers claim jobs with `FOR UPDATE SKIP LOCKED`; running more than one is safe. Per-tenant ingestion concurrency defaults to 2 and is bounded by `KNOWLEDGE_WORKER_CONCURRENCY` on the run worker only; the knowledge service uses `maxTenantConcurrency` internally.

## Required infrastructure

- PostgreSQL 16 with pgvector. The Compose image is `pgvector/pgvector:pg16`.
- Object storage: local volume, S3, R2, MinIO, or Wasabi.
- A stable `SECRETS_KEY` if provider credentials or encrypted knowledge objects are used.
- An embedding provider. The deterministic provider is for development and tests only.

```bash
docker compose up -d postgres
pnpm migrate
docker compose up -d api worker knowledge-worker
```

Migrations are ordered and idempotent:

```text
0011_knowledge.sql
0012_knowledge_hardening.sql
```

## Health and readiness

- `GET /v1/knowledge/health` checks object storage, vector index, and embedding provider.
- `GET /v1/knowledge-bases/{id}/health` checks the same for one knowledge base.
- `GET /ready` checks the database.
- `/metrics` exports request, rate-limit, quota, provider, tool-effect, and SSE counters. Knowledge job metrics are stored on `knowledge_jobs.metrics` and in retrieval logs.

Recommended alerts:

| Signal | Warning | Critical |
| -- | -- | -- |
| Oldest pending knowledge job | > 2 min | > 15 min |
| Dead knowledge jobs in 15 min | > 0 | > 5 |
| Search p95 | > 250 ms small/medium, > 600 ms large | > 500 ms / > 1.2 s |
| Search error rate | > 1% | > 5% |
| No-evidence rate | > 40% for a grounded agent | > 70% |
| Storage quota | > 80% | > 95% |
| Embedding provider failures | > 2% | > 10% |
| Expired uploads | > 10 | > 100 |

## Job lifecycle and recovery

1. Upload completion creates a `knowledge_jobs` row and a document version.
2. A worker claims the job, increments `attempts` and `lease_generation`, and holds a five-minute lease.
3. The worker heartbeats every 30 seconds. Completion updates only when `lease_owner` and `lease_generation` still match.
4. A crashed worker leaves an expired lease. `reclaimExpiredJobs()` returns the job to `pending` and marks the document `pending`.
5. Retries use exponential backoff. After `maxAttempts` (default 3) the job becomes `dead` and the document becomes `failed`.
6. Cancellation sets the job to `cancelled`; the worker checks cancellation at stage boundaries.

Operator commands:

```sql
-- Inspect stuck jobs
select id, tenant_id, kb_id, document_id, type, status, attempts, stage, progress,
       lease_owner, lease_expires_at, error
from knowledge_jobs
where status in ('pending', 'running')
order by created_at;

-- Requeue a dead job after fixing the cause
update knowledge_jobs
set status = 'pending', attempts = 0, available_at = now(), error = null
where id = '...';

-- Cancel a running job
update knowledge_jobs set status = 'cancelled' where id = '...';
```

The API also exposes `POST /v1/knowledge-bases/{id}/jobs/{jobId}/cancel`, `POST /v1/knowledge-bases/{id}/documents/{documentId}/reindex`, and `POST /v1/knowledge-bases/{id}/reembed`.

## Backup and restore

Metadata and the index live in PostgreSQL. Originals live in object storage.

```bash
# Metadata and index
pg_dump --format=custom --file=kasitek.dump "$DATABASE_URL"

# Local object storage
tar -C ./data -czf knowledge-objects.tgz knowledge

# S3/R2/MinIO
aws s3 sync s3://kasitek-knowledge ./knowledge-objects
```

Restore:

```bash
createdb kasitek_agent_server
pg_restore --dbname=kasitek_agent_server kasitek.dump
tar -C ./data -xzf knowledge-objects.tgz
# or: aws s3 sync ./knowledge-objects s3://kasitek-knowledge
pnpm migrate
```

Then verify:

1. `GET /v1/knowledge/health` returns all green.
2. `GET /v1/knowledge-bases` lists the expected knowledge bases.
3. `GET /v1/knowledge-bases/{id}/stats` matches document and chunk counts.
4. Run a small search for a known term and check the citation.
5. If the vector index is missing or corrupt, run `reindex` for each document or rebuild the index (below).

Rebuild the pgvector index without changing content:

```sql
reindex index concurrently knowledge_chunks_embedding;
```

If an external vector backend is lost, keep PostgreSQL metadata and rebuild:

1. Set `KNOWLEDGE_INDEX_BACKEND=qdrant` and the Qdrant connection.
2. Create a reembed job for each knowledge base with the same model and dimensions.
3. Monitor jobs until `done`.
4. Search and compare recall before activating the new index version.

## Blue/green embedding migration

Changing embedding model or dimension must not take the old index offline.

1. Confirm the target dimension. pgvector requires 1536; Qdrant supports other dimensions.
2. Start the job:

```bash
curl -sS -X POST "http://localhost:3100/v1/knowledge-bases/$KB/reembed" \
  -H "authorization: Bearer $SERVER_API_KEY" \
  -H "content-type: application/json" \
  -d '{"embeddingModel":"text-embedding-3-large","dimensions":1536}'
```

3. The job writes new chunks under `active_index_version + 1`; the old version stays readable.
4. When the job completes, the knowledge base switches `active_index_version` atomically.
5. Run the golden-set evaluation. If it fails, roll back:

```bash
curl -sS -X POST "http://localhost:3100/v1/knowledge-bases/$KB/index-versions/1/activate" \
  -H "authorization: Bearer $SERVER_API_KEY"
```

6. After the retention window, old chunks are removed by `cleanupRetention`.

## Retention and legal hold

- `cleanupRetention(days)` deletes non-current document versions, their chunks and objects, terminal jobs, retrieval logs, knowledge events, and knowledge activity older than the window. It skips tenants with `legal_hold = true`.
- The worker runs retention every six hours. Admins can trigger it with `POST /v1/knowledge/retention` and `{"days": 30}`.
- Expired and cancelled uploads are cleaned every minute.
- Tenant deletion removes knowledge objects before deleting the tenant row, unless legal hold blocks the deletion.
- Tenant export includes knowledge bases, documents, versions, chunks (without embeddings), jobs, attachments, retrieval logs, feedback, evaluations, knowledge events, and activity events.

## Capacity and scaling

See [capacity](capacity.md). Short version:

- Below roughly 100k chunks, pgvector HNSW plus PostgreSQL FTS is the simplest deployment.
- Partition or shard by tenant and knowledge base as tenants grow.
- Above roughly 1M–10M chunks, move dense vectors to Qdrant and keep PostgreSQL for metadata, sparse search, and provenance.
- Scale ingestion horizontally with dedicated knowledge workers. Search scales with API replicas and read replicas.
- Cache query embeddings and retrieval results; invalidate by `active_index_version`.

## Troubleshooting

| Symptom | Check | Fix |
| -- | -- | -- |
| Upload completes but document stays pending | `knowledge_jobs` status and `error`; worker logs | Start a knowledge worker; requeue the job |
| Search always returns no evidence | `stats.chunks`, embedding provider health, ACLs, filter | Reindex; check provider key; verify ACL principal |
| `ocr_required` | PDF has no text layer | Configure `KNOWLEDGE_OCR_ENDPOINT` and reindex |
| `unsupported_type` | MIME/extension | Convert to a supported format or extend the parser |
| `KNOWLEDGE_STORAGE_QUOTA` | `tenant_quotas.max_knowledge_storage_bytes` | Raise quota or delete documents |
| `KNOWLEDGE_QUERY_QUOTA` | `max_knowledge_queries_per_day` | Raise quota or wait for the next day |
| Cross-tenant results | ACL/tenant filters | File an incident; do not patch around it. Run the isolation tests. |
