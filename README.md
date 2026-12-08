# agent-server

Self-hostable, API-first agent management server built on the [`agent-runtime`](../agent-runtime) repository (package `kasitek-agent-runtime`).

> Status: V1 implementation in progress. This repo now contains a working TypeScript API/worker, PostgreSQL schema, runtime integration, multi-agent sessions, tools, approvals, SSE, and tests.

> Repository: [`iamenochchirima/agent-server`](https://github.com/iamenochchirima/agent-server). The package and container names remain `kasitek-agent-server` until release; only the repository and checkout directory use the unprefixed name.

## Related repositories

- [`agent-runtime`](https://github.com/iamenochchirima/agent-runtime) — embeddable agent loop and contracts.
- [`execution-engine`](https://github.com/iamenochchirima/execution-engine) — durable execution backend for engine mode.
- [`evals`](https://github.com/iamenochchirima/evals) — standalone evaluation harness for agents.

## Quick start

Requirements: Node 24+, pnpm, PostgreSQL.

```bash
pnpm install
cp .env.example .env
# point DATABASE_URL at a dedicated database
pnpm build
pnpm test
pnpm dev:api
```

For a separate Postgres worker:

```bash
EXECUTION_MODE=queue pnpm dev:worker
```

For the durable execution engine:

```bash
EXECUTION_MODE=engine ENGINE_URL=http://127.0.0.1:8080 ENGINE_TOKEN=... pnpm dev:api
EXECUTION_MODE=engine ENGINE_URL=http://127.0.0.1:8080 ENGINE_TOKEN=... pnpm dev:engine-dispatcher
EXECUTION_MODE=engine ENGINE_URL=http://127.0.0.1:8080 ENGINE_TOKEN=... pnpm dev:engine-reconciler
EXECUTION_MODE=engine ENGINE_URL=http://127.0.0.1:8080 ENGINE_TOKEN=... pnpm dev:engine-event-projector
EXECUTION_MODE=engine ENGINE_URL=http://127.0.0.1:8080 ENGINE_TOKEN=... pnpm dev:engine-worker
```

Engine mode uses a dispatcher (outbox → engine), a reconciler (engine → server status),
an event projector (engine SSE → server audit), and worker processes. Keep at least two
worker slots for delegated child tasks:

```bash
ENGINE_WORKER_CONCURRENCY=4 ...
```

Per-tenant engine deployments can be mapped explicitly:

```bash
ENGINE_TENANTS_JSON='{"tenant-a":{"baseUrl":"https://engine-a","token":"...","tenantId":"engine-a"}}'
```

Tenants without an entry fall back to `ENGINE_URL`/`ENGINE_TOKEN`.

Open `http://localhost:3100/ui` for the operator UI. The UI does not store
the API key in the browser: it exchanges the key for an HttpOnly, SameSite
session cookie and proxies requests through `/ui/api/*`. Set
`UI_SESSION_SECRET` (32+ characters) in production; `UI_SECURE_COOKIES`
defaults to true in production. Do not put a long-lived API key in a browser
when exposing the UI beyond localhost/VPN.

## API

```text
GET  /ui
GET  /health
GET  /ready

POST /v1/agents
GET  /v1/agents
POST /v1/agents/:id/versions
POST /v1/agents/:id/deploy

POST /v1/tools
GET  /v1/tools

POST /v1/conversations
POST /v1/conversations/:id/messages
GET  /v1/conversations/:id
GET  /v1/conversations/:id/tree
GET  /v1/conversations/:id/events/stream
POST /v1/conversations/:id/sessions
GET  /v1/sessions/:id
POST /v1/sessions/:id/messages
POST /v1/sessions/:id/steer
POST /v1/sessions/:id/ask
POST /v1/sessions/:id/wait
POST /v1/sessions/:id/resume
POST /v1/sessions/:id/close
POST /v1/sessions/:id/cancel

GET  /v1/runs/:id
GET  /v1/runs/:id/events
GET  /v1/runs/:id/events/stream
POST /v1/runs/:id/cancel
POST /v1/runs/:id/approve
```

All `/v1` routes require `Authorization: Bearer <api-key>`.

## What works

- Agent drafts, immutable versions, deployments, version pinning.
- Postgres tools table and agent tool bindings.
- Conversations, messages, active-agent routing, session tree.
- Inline execution and Postgres outbox worker execution.
- Runtime task/session delegation, handoff, approvals, cancellation.
- Durable conversation/session state in Postgres across app/worker restart.
- SSE event replay with `Last-Event-ID`.
- Tenant-scoped API keys and tests.
- Production RAG: PDF/DOCX/PPTX/Markdown/HTML/CSV/JSON/email ingestion, parent/child chunking, deterministic and hosted embeddings, pgvector or Qdrant, hybrid dense + full-text retrieval, reranking, ACLs, citations, evaluation, durable jobs, and activity events.

## Testing

```bash
DATABASE_URL=postgresql://... pnpm test
pnpm typecheck
pnpm build
```

Tests create and reset a dedicated test database schema. Use a separate database from development/production.

## Current limits

- Engine mode is implemented for run submission, worker leasing, step journaling, completion, and approval wait resolution.
- [Approvals](docs/approvals.md) covers policy modes, scopes, audit, escalation, and the tool-agnostic approval UX.
- MCP tools are discovered and invoked through the runtime adapter.
- Multi-replica SSE fan-out and HA are not implemented.
- pgvector is fixed at 1536 dimensions; use Qdrant for other dimensions.
- OCR and malware scanning are optional hooks, not bundled engines.
- The 1M/10M-chunk benchmark paths are documented but require dedicated infrastructure; the committed baseline is 10k chunks.

## Documentation

- [Knowledge and RAG](docs/knowledge/README.md)
- [Knowledge operations](docs/knowledge/operations.md)
- [Knowledge security](docs/knowledge/security.md)
- [Knowledge evaluation](docs/knowledge/evaluation.md)
- [Knowledge frontend contract](docs/knowledge/frontend-contract.md)
- [Knowledge capacity](docs/knowledge/capacity.md)
- [1M/10M benchmark runbook](docs/knowledge/scale-benchmark.md)
- [Knowledge deployment](docs/knowledge/deployment.md)
- [Activity and provenance](docs/knowledge/activity.md)
- [Architecture](docs/architecture/context.md)
- [Implementation plan](https://linear.app/kasitek/document/kasitek-agent-server-v1-architecture-and-implementation-plan-9c96dc6c03ab)
- [Verification](docs/verification/test-strategy.md)
- [Implementation test matrix](docs/verification/implementation-matrix.md)
- [Operations runbook](docs/operations/runbook.md)
- [SLOs and alerts](docs/operations/slo.md)
- [Release gate](docs/operations/release-gate.md)
- [Production readiness matrix](docs/verification/production-readiness.md)
- [Threat model](docs/security/threat-model.md)
- [Risk register](docs/risks.md)
- [OpenAPI](docs/openapi.json)
- [API versioning](docs/api-versioning.md)
- [Accounts and registration](docs/authentication.md)
- [Database migrations](docs/migrations.md)
- [Secret references](docs/secrets.md)
- [External-effect contract](docs/external-effects.md)

