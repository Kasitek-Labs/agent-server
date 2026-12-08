# agent-server

**The control plane for agents.** Self-hostable, API-first, and built to run agents in production rather than demo them on a laptop.

`agent-server` owns the things an agent loop should not: tenants, agents, versions, deployments, sessions, runs, tools, approvals, knowledge, web search, MCP connections, SSE streams, and the operator UI. Execution happens through [`agent-runtime`](https://github.com/iamenochchirima/agent-runtime), either in-process or through [`execution-engine`](https://github.com/iamenochchirima/execution-engine).

## Where it fits

```mermaid
flowchart TB
  subgraph Clients["Clients"]
    UI["Operator UI"]
    SDK["API clients / SDKs"]
    EV["evals"]
  end

  subgraph Server["agent-server"]
    API["REST + SSE API"]
    STATE["agents · sessions · runs"]
    OUTBOX["outbox / dispatcher"]
    WORKER["workers"]
  end

  subgraph Runtime["agent-runtime"]
    LOOP["agent loop"]
    CTX["context · policy · budgets"]
    PORTS["model · tool · MCP adapters"]
  end

  ENGINE["execution-engine<br/>leases · steps · journal"]
  MODELS["model providers"]
  TOOLS["tools · MCP · knowledge"]

  UI --> API
  SDK --> API
  EV -->|run + grade| API
  API --> STATE --> OUTBOX
  OUTBOX -->|inline / queue| WORKER
  OUTBOX -->|engine mode| ENGINE
  ENGINE -->|lease| WORKER
  WORKER --> LOOP --> CTX --> PORTS
  PORTS --> MODELS
  PORTS --> TOOLS

  classDef current fill:#fff3cd,stroke:#b8860b,stroke-width:2px
  class API,STATE,OUTBOX,WORKER current
```

## What it manages

| Area | What you get |
|---|---|
| Agents | Drafts, immutable versions, deployments, version pinning |
| Sessions | Root/child session tree, transcript history, steering, resume |
| Runs | Submission, status, events, cancellation, approvals |
| Tools | Postgres-backed tools, per-agent bindings, MCP transport |
| Knowledge | PDF/DOCX/PPTX/Markdown/HTML/CSV/JSON/email ingestion, hybrid retrieval, citations, reranking |
| Web search | Tavily, Brave, Exa, SSRF-safe page fetch |
| Operations | Tenant isolation, API keys, quotas, rate limits, metrics, audit events |
| UI | Operator console for agents, sessions, runs, approvals, and activity |

## Three execution modes

| Mode | How a run executes | Best for |
|---|---|---|
| `inline` | Inside the API process | Local development, small deployments |
| `queue` | Postgres outbox → worker process | Durable server-side execution without a separate engine |
| `engine` | Outbox → `execution-engine` → leased worker | Long runs, crashes, approvals, step-level recovery |

In engine mode the API, dispatcher, reconciler, event projector, and workers stay separate processes. The engine owns leases and the step journal; `agent-server` owns sessions, transcripts, and the operator view.

## Run path

```mermaid
sequenceDiagram
  participant C as Client
  participant A as agent-server API
  participant D as Postgres / outbox
  participant E as execution-engine
  participant W as Worker
  participant R as agent-runtime

  C->>A: POST /v1/sessions/:id/messages
  A->>D: create run + outbox job
  D->>E: dispatcher submits run
  E->>W: lease run
  W->>R: execute loop
  R-->>W: model/tool steps + events
  W->>E: journal steps, complete
  E-->>A: status + events
  A-->>C: SSE stream
```

## Quick start

### Docker

The server builds `agent-runtime` from a sibling checkout. For engine mode it also builds `execution-engine`. Keep the repositories side by side:

```text
workspace/
  agent-runtime/
  execution-engine/
  agent-server/
  evals/
```

Then start the default stack (Postgres, API, worker, knowledge worker):

```bash
git clone https://github.com/iamenochchirima/agent-runtime.git
git clone https://github.com/iamenochchirima/execution-engine.git
git clone https://github.com/iamenochchirima/agent-server.git
cd agent-server
docker compose up --build
```

Open **http://localhost:3100/ui**.

For durable engine mode:

```bash
EXECUTION_MODE=engine docker compose --profile engine up --build
```

### Local development

```bash
pnpm install
cp .env.example .env
# point DATABASE_URL at a dedicated database
pnpm build
pnpm dev:api
```

Run queue mode with a separate worker (in two terminals):

```bash
EXECUTION_MODE=queue pnpm dev:api
EXECUTION_MODE=queue pnpm dev:worker
```

Run engine mode with the supervisor (dispatcher, reconciler, event projector, approval dispatcher, and workers in one process):

```bash
EXECUTION_MODE=engine ENGINE_URL=http://127.0.0.1:8080 ENGINE_TOKEN=... pnpm dev:api
EXECUTION_MODE=engine ENGINE_URL=http://127.0.0.1:8080 ENGINE_TOKEN=... pnpm dev:engine-supervisor
```

Per-tenant engine deployments can be mapped explicitly:

```bash
ENGINE_TENANTS_JSON='{"tenant-a":{"baseUrl":"https://engine-a","token":"...","tenantId":"engine-a"}}'
```

Tenants without an entry fall back to `ENGINE_URL` / `ENGINE_TOKEN`.

## UI and auth

The operator UI is served at `/ui`. It does not store a long-lived API key in the browser: it exchanges the key for an HttpOnly, SameSite session cookie and proxies requests through `/ui/api/*`.

Set `UI_SESSION_SECRET` in production. `UI_SECURE_COOKIES` defaults to true in production. Do not expose the UI beyond localhost or a trusted network without TLS.

## API surface

| Area | Main routes |
|---|---|
| Agents | `/v1/agents`, `/v1/agents/:id/versions`, `/v1/agents/:id/deploy` |
| Sessions | `/v1/sessions`, `/:id/messages`, `/:id/tree`, `/:id/events/stream` |
| Runs | `/v1/runs/:id`, `/events`, `/events/stream`, `/cancel`, `/approve` |
| Tools | `/v1/tools` and agent tool bindings |
| Approvals | `/v1/approvals`, policies, decisions, history |
| Operations | `/health`, `/ready`, `/metrics` |

All `/v1` routes require `Authorization: Bearer <api-key>`. The committed [OpenAPI schema](docs/openapi.json) is the source of truth.

## Testing

```bash
DATABASE_URL=postgresql://... pnpm test
pnpm typecheck
pnpm build
```

Tests reset a dedicated test database schema. Use a separate database from development or production.

## Current limits

- Multi-replica SSE fan-out and HA are not implemented.
- pgvector is fixed at 1536 dimensions; use Qdrant for other dimensions.
- OCR and malware scanning are optional hooks, not bundled engines.
- The 1M/10M-chunk benchmark paths require dedicated infrastructure; the committed baseline is 10k chunks.

## Documentation

- [Architecture](docs/architecture/context.md)
- [Concepts](docs/architecture/concepts.md)
- [Approvals](docs/approvals.md)
- [Knowledge and RAG](docs/knowledge/README.md)
- [Operations runbook](docs/operations/runbook.md)
- [Threat model](docs/security/threat-model.md)
- [Production readiness](docs/verification/production-readiness.md)
- [OpenAPI](docs/openapi.json)

- [Security policy](SECURITY.md)

## Related repositories

- [`agent-runtime`](https://github.com/iamenochchirima/agent-runtime) — embeddable agent loop and contracts.
- [`execution-engine`](https://github.com/iamenochchirima/execution-engine) — durable execution backend for engine mode.
- [`evals`](https://github.com/iamenochchirima/evals) — evaluation harness for measuring agent quality.
