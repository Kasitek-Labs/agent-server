# Knowledge and RAG

The knowledge subsystem is a first-class, headless part of the agent server. Every capability works through the HTTP API and the generated TypeScript SDK; the UI is only a client.

## What it does

- Ingests PDF, DOCX, PPTX, Markdown, HTML, text, CSV, JSON, and email.
- Parses with page numbers, headings, tables, lists, links, and section paths.
- Chunks structure-aware with parent/child groups, overlap, context prefixes, deduplication, and boilerplate removal.
- Embeds with a provider registry: OpenAI-compatible, Gemini, Cohere, local OpenAI-compatible servers (Ollama, llama.cpp), and a deterministic test provider.
- Indexes into pgvector by default, or Qdrant for external scale. PostgreSQL full-text search supplies the sparse side of hybrid retrieval.
- Retrieves with dense + sparse reciprocal-rank fusion, a reranker (lexical by default, HTTP cross-encoder optional), MMR diversity, token budgets, ACL filters, no-evidence thresholds, and query/result caches.
- Returns internal provenance for debugging and separate user-facing citations with `none`, `document`, `link`, or `detailed` modes.
- Runs durable ingestion jobs with leases, fencing, retries, dead-letter states, cancellation, and crash recovery.
- Records knowledge events and cross-cutting activity events with SSE replay.
- Evaluates retrieval with recall@k, MRR, nDCG, citation correctness, groundedness, no-evidence precision, and latency gates.

## Architecture

```
API / SDK
  knowledge base CRUD, upload sessions, documents, jobs, search/retrieve,
  reindex, delete, agent attachment, evaluation, feedback, activity

Ingestion worker
  parse -> normalize -> chunk -> redact -> embed -> index -> atomic activate

Retrieval service
  normalize -> dense + sparse in parallel -> ACL/metadata filters ->
  RRF fusion -> rerank -> MMR -> token budget -> snippets + citations

Storage
  object storage: local, S3, R2, MinIO, Wasabi (optional AES-256-GCM)
  PostgreSQL: metadata, versions, jobs, chunks, events, logs, evaluations
  vector index: pgvector HNSW or Qdrant
  sparse index: PostgreSQL tsvector
```

## Data model

| Table | Purpose |
| -- | -- |
| `knowledge_bases` | tenant, name, embedding provider/model/dimension, chunking, retrieval defaults, citation mode, active index version, storage and embedding cost |
| `knowledge_documents` | source identity, MIME, size, SHA-256, current version, status, metadata, ACL, language |
| `knowledge_document_versions` | immutable versions, parser and parser version, token and embedding usage, activation time |
| `knowledge_chunks` | parent/child chunks, ordinal, content hash, source span, section path, embedding, tsvector, index version |
| `knowledge_jobs` | durable ingestion/reindex/reembed jobs, leases, fencing generation, progress, stage, metrics, idempotency key |
| `knowledge_upload_sessions` / `knowledge_upload_parts` | resumable uploads, expiration, checksum, multipart state |
| `agent_knowledge_bases` | agent-version attachment, limit, filters, required evidence, citation mode |
| `knowledge_retrieval_logs` | query, filters, candidates, selected chunks, scores, provenance, latency, cache hit |
| `knowledge_feedback` | answer/citation feedback |
| `knowledge_evaluations` | golden-set runs and release gates |
| `knowledge_events` | ingestion and search event stream |
| `activity_events` | unified run/model/tool/knowledge/approval/child/engine activity |

## API

All routes require `Authorization: Bearer <api-key>`.

| Method | Path | Purpose |
| -- | -- | -- |
| POST | `/v1/knowledge-bases` | Create a knowledge base |
| GET | `/v1/knowledge-bases` | List knowledge bases |
| GET | `/v1/knowledge-bases/{id}` | Get a knowledge base and stats |
| PATCH | `/v1/knowledge-bases/{id}` | Update name, retrieval defaults, citation mode, chunking |
| DELETE | `/v1/knowledge-bases/{id}` | Delete a knowledge base and its objects |
| POST | `/v1/knowledge-bases/{id}/upload-sessions` | Start a resumable upload |
| PUT | `/v1/knowledge-bases/{id}/upload-sessions/{sessionId}?part=N` | Upload bytes or a part |
| POST | `/v1/knowledge-bases/{id}/upload-sessions/{sessionId}/complete` | Complete and enqueue ingestion |
| POST | `/v1/knowledge-bases/{id}/upload-sessions/{sessionId}/cancel` | Cancel an upload |
| GET | `/v1/knowledge-bases/{id}/documents` | List documents (cursor, status, search) |
| GET | `/v1/knowledge-bases/{id}/documents/{documentId}` | Document and versions |
| GET | `/v1/knowledge-bases/{id}/documents/{documentId}/chunks` | Chunk preview with parents |
| GET | `/v1/knowledge-bases/{id}/documents/{documentId}/download` | Original document bytes |
| PATCH | `/v1/knowledge-bases/{id}/documents/{documentId}/acl` | Update a document ACL |
| DELETE | `/v1/knowledge-bases/{id}/documents/{documentId}` | Delete a document |
| POST | `/v1/knowledge-bases/{id}/documents/{documentId}/reindex` | Rebuild one document |
| GET | `/v1/knowledge-bases/{id}/jobs` | List ingestion jobs |
| POST | `/v1/knowledge-bases/{id}/jobs/{jobId}/cancel` | Cancel a job |
| POST | `/v1/knowledge-bases/{id}/reembed` | Blue/green re-embedding job |
| POST | `/v1/knowledge-bases/{id}/index-versions/{version}/activate` | Activate or roll back an index version |
| POST | `/v1/knowledge-bases/{id}/search` | Hybrid search with citations |
| POST | `/v1/knowledge-bases/{id}/retrieve` | Retrieve passages for an agent turn |
| GET | `/v1/knowledge-bases/{id}/stats` | Counts, storage, latency, cache |
| GET | `/v1/knowledge-bases/{id}/retrieval-logs` | Paginated retrieval provenance and latency |
| GET | `/v1/knowledge-bases/{id}/events` | Knowledge event history |
| GET | `/v1/knowledge-bases/{id}/events/stream` | Knowledge SSE stream |
| POST | `/v1/knowledge-bases/{id}/evaluate` | Run a golden set |
| GET | `/v1/knowledge-bases/{id}/evaluations` | List evaluations |
| GET | `/v1/knowledge-bases/{id}/evaluations/{evaluationId}` | Evaluation detail |
| POST | `/v1/knowledge-bases/{id}/feedback` | Submit feedback |
| GET | `/v1/knowledge-bases/{id}/feedback` | List feedback |
| GET | `/v1/agents/{id}/knowledge-bases` | Attachments for an agent version |
| POST | `/v1/agents/{id}/knowledge-bases` | Attach a knowledge base |
| DELETE | `/v1/agents/{id}/knowledge-bases/{kbId}` | Detach a knowledge base |
| GET | `/v1/runs/{id}/activity` | Activity for a run |
| GET | `/v1/conversations/{id}/activity` | Activity for a conversation |
| GET | `/v1/activity` | Cross-run activity query |
| GET | `/v1/activity/stream` | Unified activity SSE stream |
| POST | `/v1/knowledge/webhooks` | Create a durable webhook |
| GET | `/v1/knowledge/webhooks` | List webhooks |
| DELETE | `/v1/knowledge/webhooks/{webhookId}` | Delete a webhook |
| GET | `/v1/knowledge/webhooks/{webhookId}/deliveries` | Inspect deliveries |
| POST | `/v1/knowledge/retention` | Run retention for the tenant |

The full schemas are in [`docs/openapi.json`](../openapi.json). `pnpm generate:sdk` regenerates `sdk/typescript/src/schema.ts` and the operation list.

## Headless example

```bash
# Create a knowledge base
KB=$(curl -sS -X POST http://localhost:3100/v1/knowledge-bases \
  -H "authorization: Bearer $SERVER_API_KEY" \
  -H "content-type: application/json" \
  -d '{"name":"Policies","citationMode":"document"}' | jq -r .knowledgeBase.id)

# Start an upload
SESSION=$(curl -sS -X POST "http://localhost:3100/v1/knowledge-bases/$KB/upload-sessions" \
  -H "authorization: Bearer $SERVER_API_KEY" \
  -H "content-type: application/json" \
  -d "{\"filename\":\"refund.md\",\"mimeType\":\"text/markdown\",\"sizeBytes\":$(wc -c < refund.md)}" \
  | jq -r .uploadSession.id)

# Upload and complete
curl -sS -X PUT "http://localhost:3100/v1/knowledge-bases/$KB/upload-sessions/$SESSION" \
  -H "authorization: Bearer $SERVER_API_KEY" \
  -H "content-type: application/octet-stream" \
  --data-binary @refund.md
curl -sS -X POST "http://localhost:3100/v1/knowledge-bases/$KB/upload-sessions/$SESSION/complete" \
  -H "authorization: Bearer $SERVER_API_KEY" \
  -H "content-type: application/json" \
  -d '{}'

# Search
curl -sS -X POST "http://localhost:3100/v1/knowledge-bases/$KB/search" \
  -H "authorization: Bearer $SERVER_API_KEY" \
  -H "content-type: application/json" \
  -d '{"query":"how many days for a refund?","debug":true}' | jq
```

The same flow through the SDK:

```ts
import { AgentServerClient } from "@kasitek/agent-server-client";

const client = new AgentServerClient({
  baseUrl: "http://localhost:3100",
  apiKey: process.env.SERVER_API_KEY!,
});

const { knowledgeBase } = await client.createKnowledgeBase("Policies", {
  citationMode: "document",
});
const { uploadSession } = await client.createKnowledgeUploadSession(knowledgeBase.id, {
  filename: "refund.md",
  mimeType: "text/markdown",
  sizeBytes: Buffer.byteLength(content),
});
await client.uploadKnowledgeBytes(knowledgeBase.id, uploadSession.id, Buffer.from(content));
const { job } = await client.completeKnowledgeUpload(knowledgeBase.id, uploadSession.id);
const result = await client.searchKnowledge(knowledgeBase.id, "refund window", {
  debug: true,
});
```

## Agent integration

Attach a knowledge base to an agent version:

```bash
curl -sS -X POST "http://localhost:3100/v1/agents/$AGENT_ID/knowledge-bases" \
  -H "authorization: Bearer $SERVER_API_KEY" \
  -H "content-type: application/json" \
  -d '{"kbId":"'"$KB"'","limit":5,"required":true,"citationMode":"document"}'
```

The runtime receives a `KnowledgePort`. Retrieval happens automatically before the model turn through `AgentDefinition.retrieval`, and `search_knowledge` is added to the tool list for explicit lookups. Retrieved passages are wrapped as `<reference_context trust="untrusted">` by the runtime. Documents never grant tool authority.

Agent config can also reference knowledge inline:

```json
{
  "instructions": "Answer from the policy library.",
  "model": { "model": "gpt-4o-mini" },
  "knowledgeBaseIds": ["kb_123"],
  "retrieval": {
    "knowledge": { "enabled": true, "limit": 5, "required": true }
  },
  "citationMode": "document"
}
```

## Citation modes

| Mode | User sees |
| -- | -- |
| `none` | No citations. Provenance is still recorded internally. |
| `document` | Document title/source. Default for internal knowledge. |
| `link` | Document title plus an authenticated document URL. |
| `detailed` | Document, page, and section. Never raw chunk IDs. |

Internal provenance (`knowledgeBaseId`, `documentId`, `documentVersionId`, `chunkId`, score, filters, latency) is available only through `debug: true` search or the retrieval logs. `run.completed` citations are sanitized before persistence.

## Activity events

Knowledge contributes `search.started`, `search.completed`, `search.reranked`, `search.no_evidence`, `citation.referenced`, upload, parse, chunk, embed, index, ready, failed, reindex, delete, quarantine, and evaluation events. The shared activity stream also carries run, model, tool, approval, child-session, and engine events. SSE supports `Last-Event-ID` and `?after=` replay. Durable webhooks deliver the same knowledge events with an HMAC-SHA256 signature over the JSON body.

## Configuration

| Variable | Default | Purpose |
| -- | -- | -- |
| `KNOWLEDGE_STORAGE_BACKEND` | `local` | `local` or `s3` |
| `KNOWLEDGE_STORAGE_DIR` | `./data/knowledge` | Local object storage |
| `KNOWLEDGE_S3_*` | — | S3/R2/MinIO endpoint, bucket, region, keys, path style, signed URL TTL |
| `KNOWLEDGE_EMBEDDING_PROVIDER` | `openai` | `openai`, `gemini`, `cohere`, `local`, `deterministic` |
| `KNOWLEDGE_EMBEDDING_MODEL` | `text-embedding-3-small` | Provider model |
| `KNOWLEDGE_EMBEDDING_DIM` | `1536` | Must be 1536 for pgvector |
| `KNOWLEDGE_EMBEDDING_BATCH_SIZE` | `64` | Embedding batch size |
| `KNOWLEDGE_EMBEDDING_CONCURRENCY` | `4` | Bounded parallel batches |
| `KNOWLEDGE_CHUNK_SIZE` / `_OVERLAP` | `700` / `100` | Defaults, overridable per knowledge base |
| `KNOWLEDGE_MAX_FILE_BYTES` | `104857600` | Upload limit |
| `KNOWLEDGE_RERANKER_PROVIDER` | `lexical` | `lexical` or `http` |
| `KNOWLEDGE_CITATION_MODE` | `document` | Default citation mode |
| `KNOWLEDGE_INDEX_BACKEND` | `pgvector` | `pgvector` or `qdrant` |
| `KNOWLEDGE_QDRANT_URL` | — | External vector backend |
| `KNOWLEDGE_REDACTION_*` | enabled | PII and secret redaction before indexing |
| `KNOWLEDGE_OCR_ENDPOINT` | — | Optional OCR hook for scanned PDFs |
| `KNOWLEDGE_WORKER_INLINE` | `true` | Run ingestion in the API/worker process |
| `KNOWLEDGE_EXACT_SEARCH_THRESHOLD` | `5000` | Use exact vector search below this chunk count |
| `KNOWLEDGE_MALWARE_SCAN_ENDPOINT` | — | Optional malware scanner; rejected files are quarantined |
| `KNOWLEDGE_RETENTION_DAYS` | `30` | Retention window for old versions, logs, and events |

See [operations](operations.md) for deployment and recovery, [security](security.md) for ACLs and isolation, [evaluation](evaluation.md) for quality gates, [frontend contract](frontend-contract.md) for UI work, and [capacity](capacity.md) for benchmark results and scaling, and [deployment](deployment.md) for Compose, Railway, and Kubernetes guidance.
