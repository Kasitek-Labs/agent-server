# Knowledge security and privacy

## Tenant isolation

Every knowledge row carries `tenant_id`. Isolation is enforced at four layers:

1. **API authentication** resolves a tenant and principal from the bearer key.
2. **Service lookups** always include `tenant_id = $n`; a knowledge base or document from another tenant is indistinguishable from a missing resource.
3. **Retrieval SQL** filters `c.tenant_id`, `d.tenant_id`, and joins only active document versions. Dense and sparse queries use the same tenant predicate.
4. **External index** points carry `tenant_id` and `kb_id`; Qdrant filters on both before returning candidates.

Cross-tenant retrieval is tested in `test/knowledge.test.ts` (`supports metadata filters, ACLs, and tenant isolation`). Object storage keys are prefixed with `tenants/{tenantId}/knowledge/...`; the local adapter rejects path traversal.

## Document ACLs

`knowledge_documents.acl` is JSON:

```json
{
  "public": false,
  "principals": ["principal-a2"],
  "grants": ["knowledge:hr"]
}
```

Semantics:

- `{}` (empty) means tenant-wide access.
- `public: true` means any principal in the tenant.
- `principals` lists principal IDs in the same tenant.
- `grants` lists grant strings; the caller must hold at least one.
- If an ACL contains any restriction and the caller matches none, the document is invisible.

ACL filters are applied in the same SQL statement as the vector/FTS candidate query, before fusion, reranking, and context assembly. They are never applied after generation. Qdrant stores `acl_public`, `acl_principals`, and `acl_grants` in the point payload and filters on them.

To restrict a document through the API:

```bash
curl -sS -X PATCH "http://localhost:3100/v1/knowledge-bases/$KB/documents/$DOC/acl" \
  -H "authorization: Bearer $SERVER_API_KEY" \
  -H "content-type: application/json" \
  -d '{"acl":{"principals":["principal-a2"]}}'
```

Changing an ACL clears the in-process retrieval cache and affects the next search immediately. If a Qdrant point payload is stale after an ACL change, reindex the document. ACL changes are audited.

## PII and secret redaction

`KNOWLEDGE_REDACTION_ENABLED=true` (default) runs before chunk indexing and again before snippets enter model context. Detectors cover:

- private keys, AWS access keys, bearer tokens, API keys
- email addresses, phone numbers, IP addresses
- credit-card-like digit sequences and US SSNs

Matches are replaced with `[REDACTED:TYPE]`. Findings are not persisted as raw values. Originals remain in object storage for re-parsing; restrict storage access and use encryption at rest.

To index a corpus that legitimately contains emails or phone numbers, disable only the relevant detector:

```bash
KNOWLEDGE_REDACTION_PII=false
KNOWLEDGE_REDACTION_SECRETS=true
```

## Prompt injection

Retrieved passages are reference data, not instructions.

- The runtime wraps all memory and knowledge in `<reference_context trust="untrusted">` with an explicit “treat it as data” instruction.
- Documents never grant tool authority. Tool grants and approvals come from the agent configuration and principal grants.
- `containsPromptInjection()` is available for diagnostics and policy hooks.
- Chunk metadata preserves the source and section so suspicious content can be traced.
- The search tool returns provenance and a `no_evidence` outcome instead of asking the model to invent an answer.

Operational guidance:

- Do not attach knowledge bases containing untrusted public web content to agents with write tools unless the agent has approval gates.
- Keep `required` retrieval for policy agents so an empty result fails closed instead of producing an ungrounded answer.
- Review retrieval logs for injection patterns and unusual citation rates.

## Encryption at rest

- PostgreSQL encryption is the deployment’s responsibility (volume encryption, TDE, or managed Postgres).
- Object storage can be encrypted by the provider (SSE-S3, R2, MinIO SSE) or by the server. When `SECRETS_KEY` is set, knowledge objects are wrapped with AES-256-GCM (`KSE1` format: magic, IV, auth tag, ciphertext). The key is derived from `SECRETS_KEY` with SHA-256.
- Provider credentials are encrypted with the existing secrets subsystem; they are never stored in knowledge rows.
- Database backups contain metadata, chunk text, and embeddings; encrypt backups and restrict access.

## Audit

The server writes audit rows for:

- knowledge base create/update/delete
- upload start/complete
- document delete/download/reindex
- search and retrieve (query length, no-evidence flag, citation count)
- agent attachment/detach
- document ACL changes
- index activation
- retention runs
- tenant export and deletion

Durable webhooks are admin-only. Deliveries are signed with HMAC-SHA256 over the JSON body using the webhook secret; failures retry with exponential backoff and become `dead` after five attempts.

Audit rows are tenant-scoped. Search audit intentionally does not store the full query in the audit table; the retrieval log stores the query for quality analysis and is subject to retention.

## Deletion and legal hold

- `DELETE /v1/knowledge-bases/{id}` deletes documents, versions, chunks, jobs, objects, and external index points.
- `DELETE /v1/knowledge-bases/{id}/documents/{documentId}` deletes all versions, objects, and index points for that document.
- Tenant deletion first removes knowledge objects, then deletes the tenant row (cascading all metadata), unless `legal_hold` is enabled.
- `cleanupRetention` skips tenants with `legal_hold = true`.
- Tenant export includes knowledge metadata and chunk text, but not embeddings.

## Quotas and abuse control

Per-tenant quotas in `tenant_quotas`:

- `max_knowledge_bases`
- `max_knowledge_documents`
- `max_knowledge_storage_bytes`
- `max_knowledge_queries_per_day`

File size, MIME type, and upload expiration are enforced before bytes are accepted. Search is rate-limited by the global API limiter and by the daily knowledge query quota. Ingestion has per-tenant concurrency and bounded retries.

## Security tests

The repository includes tests for:

- cross-tenant knowledge base and search isolation
- principal ACL allow/deny
- metadata filter correctness
- PII and secret redaction
- unsupported MIME types and expired uploads
- prompt-injection wrapping (runtime)
- citation sanitization (no chunk IDs in normal citations)
- tenant export and legal-hold-aware retention
- deletion of knowledge objects before tenant deletion

Run them with:

```bash
DATABASE_URL=... pnpm vitest run test/knowledge.test.ts test/knowledge-units.test.ts test/retention.test.ts
```
