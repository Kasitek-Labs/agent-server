# KasiTek Labs Agent Server

A self-hostable, open-source server for deploying and managing AI agents.

The server provides the control plane and operational layer around agent execution, including versioning, deployments, sessions, approvals, knowledge retrieval, and an operator UI. It is built with TypeScript and PostgreSQL, runs agents with the KasiTek Labs Agent Runtime, and scales from a single process to durable workers backed by the Execution Engine.

## Features

- **Agent versioning & deployments:** Author drafts, publish immutable versions, and pin deployments cleanly.
- **Sessions & streaming:** Manage root and child session trees, transcripts, steering, resume, and live SSE event streams.
- **Tools & MCP:** Register PostgreSQL-backed tools, bind them per agent, and connect external MCP servers.
- **Knowledge & web search:** Ingest documents (PDF, DOCX, PPTX, Markdown, HTML, CSV, JSON) for hybrid retrieval with citations, plus Tavily, Brave, and Exa web search.
- **Human in the loop:** Configure approval policies, inspect pending requests, and record approve or deny decisions.
- **Flexible execution modes:** Run agents `inline` in the API process, through a PostgreSQL `queue` worker, or via the `engine` mode for step-level crash recovery.
- **Multi-tenant operations:** Tenant isolation, scoped API keys, quotas, rate limits, Prometheus metrics, and audit logs.
- **Operator UI:** Built-in web console at `/ui` for managing agents, sessions, runs, approvals, and activity.

## Getting started

### Docker

The Docker build expects sibling checkouts of the KasiTek Labs repositories in the same workspace directory:

```bash
git clone https://github.com/iamenochchirima/agent-runtime.git
git clone https://github.com/iamenochchirima/execution-engine.git
git clone https://github.com/iamenochchirima/agent-server.git
cd agent-server
docker compose up --build
```

Open the operator UI at `http://localhost:3100/ui`. To run with durable execution via the Execution Engine, start the `engine` profile:

```bash
EXECUTION_MODE=engine docker compose --profile engine up --build
```

### Local development

Requires Node.js 24+, pnpm, and PostgreSQL.

```bash
pnpm install
cp .env.example .env
pnpm build
pnpm dev:api
```

For queue mode, run `EXECUTION_MODE=queue pnpm dev:worker` alongside `dev:api`. For engine mode, run `pnpm dev:engine-supervisor`.

## API

All `/v1` routes authenticate with `Authorization: Bearer <api-key>` and cover agents, sessions, runs, tools, knowledge, and approvals. See the [OpenAPI schema](docs/openapi.json) for the full contract.

## Related projects

The Agent Server connects the runtime and execution engine behind a standalone service.

| Project | Description |
|---|---|
| [Agent Runtime](https://github.com/iamenochchirima/agent-runtime) | Lightweight TypeScript runtime for building and running AI agents. |
| [Execution Engine](https://github.com/iamenochchirima/execution-engine) | Durable execution, scheduling, and workload management. |
| [Evals](https://github.com/iamenochchirima/evals) | Evaluate agent behaviour, reliability, and performance. |

## Documentation

- [Documentation](docs/README.md) — architecture, approvals, knowledge and RAG, and the operations runbook.
- [Security policy](SECURITY.md)

## Contributing

Contributions are welcome. See the [contributing guide](CONTRIBUTING.md) to get started.
