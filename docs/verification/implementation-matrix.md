# Implementation test matrix

| Area | Evidence |
|---|---|
| Auth and tenant isolation | `test/server.test.ts` API key, expiry, role, cross-tenant tests |
| Agent registry/deployments | `test/server.test.ts` create/deploy/pin/concurrency tests |
| Tools | inline, HTTP, MCP, versions, grants, schema rejection, retry, idempotency tests |
| MCP connectors | `test/mcp.test.ts`, `test/mcp-oauth.test.ts`, `test/mcp-ui.test.ts`; catalogue, custom MCP, bearer/OAuth, CIMD metadata, issuer validation, refresh, legacy backfill/rollback, SSRF, UI attach/delete guard |
| Live activity | `test/activity-ui.test.ts`, `test/server.test.ts`; conversation SSE, recursive subagent lanes, collapse/expand, stop-button cancellation, child-run attribution |
| Tool-effect lifecycle | `test/tool-effects.test.ts` replay, stale reclaim, concurrent duplicates, provider-success crash |
| Conversations/messages | transcript, pagination, restart, idempotency tests |
| Runs | inline, queue, engine, approval, denial, cancel, late-event, metrics tests |
| Multi-agent | task delegation, handoff routing, session tree, cascade, restart tests |
| Approvals | local exactly-once; engine `test/approval-dispatcher.test.ts` retry, stale reclaim, max-attempt, cancel race |
| SSE | persisted event stream and `Last-Event-ID` replay test |
| Queue durability | `test/worker.test.ts` fencing, cancellation, drain, expiry, dead-letter |
| Execution engine | `test/engine-contract.test.ts`, `test/engine-api-e2e.test.ts`, `test/engine-child-e2e.test.ts`, dispatcher/reconciler/projector tests; crash replay, fencing, approvals, cancel, budgets, tenancy routing |
| API contracts | `test/openapi-contract.test.ts`; `docs/api-versioning.md` |
| Migrations | `test/migrations.test.ts`; checksum, rollback, concurrent, clean DB |
| Secrets | `test/secrets.test.ts`; env/file/Vault, rotation, redaction |
| Quotas/limits | `test/rate-limit.test.ts`, `test/server.test.ts` |
| Retention/legal hold | `test/retention.test.ts`, tenant export/delete tests |
| Observability | `test/telemetry.test.ts`, metrics tests, `docs/operations/slo.md`, `ops/grafana-dashboard.json` |
| Provider resilience | `test/resilience.test.ts` timeout, retry, circuit, fallback, budget stop |
| UI | Playwright create/send/approve/cancel/tree/run-events/dead-jobs flows |
| SDK | `sdk/typescript/test/client.test.mjs` typed client, token rotation, HTTPS, retry, pagination, SSE, browser guard |
| Compose | `scripts/compose-smoke.sh` engine profile |
| Load | `scripts/load-smoke.mjs` |
| Backup/restore | `scripts/backup-restore-check.sh` |
| Chaos | `docs/verification/chaos.md`, `scripts/chaos-db-down.sh` |
| Live model | OpenRouter smoke through Compose engine mode |

Run with:

```bash
DATABASE_URL=postgresql://... ENGINE_BINARY_REQUIRED=true pnpm test
pnpm lint && pnpm typecheck && pnpm build
```
