# Knowledge frontend contract

The frontend is a client of the public API. No knowledge behavior may depend on UI-only state. This contract lets a web, desktop, or mobile client be built without server changes.

## Surfaces

### Knowledge base list

Data: `GET /v1/knowledge-bases`

Each row shows name, description, document count, chunk count, embedding model, status, and citation mode. Actions: open, create, delete.

States:

- **Loading**: skeleton rows.
- **Empty**: “No knowledge bases yet” with a create action.
- **Error**: retry with the API error code.
- **Partial**: show the list even if stats fail; mark stats unavailable.

### Create / edit knowledge base

Data: `POST /v1/knowledge-bases`, `PATCH /v1/knowledge-bases/{id}`

Fields: name (required), description, citation mode, chunk size, chunk overlap, retrieval defaults. Embedding model and dimension are immutable after creation; changing them uses reembed.

Validation: name required, chunk size 100–4000, overlap < chunk size. Show server error codes inline.

### Documents

Data: `GET /v1/knowledge-bases/{id}/documents?limit=&cursor=&status=&q=`, `GET /v1/knowledge-bases/{id}/documents/{documentId}`

Columns: filename, MIME, size, version, status, language, updated time, error. Status values: `pending`, `parsing`, `chunking`, `embedding`, `indexing`, `ready`, `failed`, `quarantined`, `deleted`.

Actions: preview chunks, download original, reindex, delete, upload new version.

Pagination is cursor-based. Keep the cursor opaque; never construct it client-side.

### Upload

1. `POST /v1/knowledge-bases/{id}/upload-sessions` with filename, MIME, size, optional documentId, partsTotal, checksum.
2. If the response has `uploadUrl`, PUT bytes directly to object storage. Otherwise PUT to `/v1/knowledge-bases/{id}/upload-sessions/{sessionId}?part=N` with `application/octet-stream`.
3. For multipart, upload every part, then `POST .../complete`.
4. Poll the returned job or subscribe to `GET /v1/knowledge-bases/{id}/events/stream`.

Progress: use the upload `progress` event from the browser fetch/XHR, then job `progress` (0–100) and `stage` from `GET /v1/knowledge-bases/{id}/jobs`. Show parse, chunk, embed, and index stages. Allow cancel via `POST .../upload-sessions/{sessionId}/cancel` or `POST .../jobs/{jobId}/cancel`.

Errors: expired session, checksum mismatch, unsupported MIME, file too large, quota exceeded, duplicate completion. Duplicate completion is idempotent and returns the existing document/job.

### Document detail

Data: document, versions, chunks (`includeParents=true` for context).

Show parser, parser version, language, token count, embedding tokens/cost, activation time, and chunk preview with parent/child grouping. Never show embeddings or internal object keys. Chunk IDs may be shown only in an admin/debug view.

### Test search

Data: `POST /v1/knowledge-bases/{id}/search`

Controls: query, limit (1–20), metadata filter, citation mode, rerank toggle, diversity, token budget, debug toggle.

Normal mode renders snippets, citations, no-evidence state, and latency. Debug mode may render provenance (document, version, chunk, page/section, score, filters, timings) behind an explicit “internal” label. Debug output is not for end users.

### Agent attachment

Data: `GET /v1/agents/{id}/knowledge-bases`, `POST /v1/agents/{id}/knowledge-bases`, `DELETE /v1/agents/{id}/knowledge-bases/{kbId}`

Show attached knowledge bases for the selected agent version. Per attachment: limit, filters, required evidence, citation mode. Attaching requires a `kbId`; the latest agent version is used unless `versionId` is supplied.

### Activity

Data: `GET /v1/runs/{id}/activity`, `GET /v1/conversations/{id}/activity`, `GET /v1/activity`, `GET /v1/activity/stream`

Render a timeline with grouping by kind (`run`, `model`, `tool`, `knowledge`, `approval`, `child`, `engine`, `session`). Show human-readable `summary`; expand raw `data` only for admins. User-visible events exclude `visibility: internal`. Reconnect with `Last-Event-ID` or `?after=`.

Live conversation activity uses `GET /ui/activity/stream?conversationId=...` so the UI can stream with its HttpOnly session. Group by `runId`/`sessionId`/`agentId` into recursive lanes: the parent run, delegated tasks, and specialist sessions. Completed parent and child lanes collapse by default and expand on demand. While a run is active or waiting, the send button becomes a stop button; stopping cancels the root run and all descendant sessions.

### Evaluation

Data: `POST /v1/knowledge-bases/{id}/evaluate`, `GET .../evaluations`, `GET .../evaluations/{id}`

Show metrics, gate pass/fail, failures, per-case recall/MRR/nDCG/citation/groundedness/latency. Link failures to the query and retrieved sources.

## Citation rendering

| Mode | UI |
| -- | -- |
| `none` | No citation control. |
| `document` | Source name/title, optionally a document icon. |
| `link` | Source name linked to `uri`. The link requires an authenticated session. |
| `detailed` | Source, page, and section. |

Never render chunk IDs, embeddings, object keys, or internal retrieval scores in normal UI. A “view source” action opens the document download endpoint with the user’s credentials.

## States and accessibility

Every surface implements:

- loading, empty, error, no-evidence, partial, and success states
- keyboard navigation for upload, search, attach/detach, and citations
- visible focus rings and ARIA labels for icon buttons
- live-region announcements for upload progress and job completion
- color-independent status (text + icon, not color alone)
- reduced-motion support for progress animations
- table headers and scope for document/job lists
- confirmation dialogs for delete, reindex, reembed, and index rollback

## Contract tests

The server contract is covered by:

- `test/openapi-contract.test.ts` — every critical route and error shape
- `test/sdk-knowledge.test.ts` — the full headless flow through the generated client
- `test/knowledge.test.ts` — upload, ingestion, search, citations, ACLs, versions, dedupe, reindex, recovery, evaluation

A frontend can be built against the committed OpenAPI spec and SDK without server changes. If a screen needs data that is not in the API, add it to the API first, then to the client.
