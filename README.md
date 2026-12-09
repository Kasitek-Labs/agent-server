# KasiTek Agents

A self-hostable, fair-code platform for deploying, managing, and operating AI agents.

KasiTek Agents provides the control plane and operational layer around agent execution — including versioning, deployments, sessions, approvals, knowledge retrieval, MCP connectors, and an operator UI. It is built with TypeScript and PostgreSQL, powered by the open-source [KasiTek Agent Runtime](https://github.com/Kasitek-Labs/agent-runtime), and scales from a single process to durable workers backed by the [KasiTek Execution Engine](https://github.com/Kasitek-Labs/execution-engine).

## Offerings

- **Community (Free, Self-Hosted):** Full self-hostable server and operator UI under the [Sustainable Use License v1.0 (`SUL-1.0`)](LICENSE) for internal business, personal, and non-commercial use.
- **Enterprise:** Self-hosted deployment with enterprise governance, support, and commercial licensing — contact [contact@kasitek.co.za](mailto:contact@kasitek.co.za).
- **Cloud:** Fully managed KasiTek Agents at [kasitek.co.za](https://kasitek.co.za).

## Features

- **Agent versioning & deployments:** Author drafts, publish immutable versions, and pin deployments cleanly.
- **Sessions & streaming:** Manage root and child session trees, transcripts, steering, resume, and live SSE event streams.
- **Tools & MCP:** Register PostgreSQL-backed tools, bind them per agent, and connect external MCP servers.
- **Knowledge & web search:** Ingest documents (PDF, DOCX, PPTX, Markdown, HTML, CSV, JSON) for hybrid retrieval with citations, plus Tavily, Brave, and Exa web search.
- **Human in the loop:** Configure approval policies, inspect pending requests, and record approve or deny decisions.
- **Flexible execution modes:** Run agents `inline` in the API process, through a PostgreSQL `queue` worker, or via `engine` mode for step-level crash recovery.
- **Multi-tenant operations:** Tenant isolation, scoped API keys, quotas, rate limits, Prometheus metrics, and audit logs.
- **Operator UI:** Built-in web console at `/ui` for managing agents, sessions, runs, approvals, and activity.

## Self-hosting (Community — Docker Compose)

The fastest way to run KasiTek Agents is the published Docker Compose stack in [`deploy/`](deploy/):

```bash
git clone https://github.com/Kasitek-Labs/agents.git
cd agents/deploy
cp .env.example .env
# Edit secrets and provider keys in .env
docker compose up -d
```

Open the operator UI at `http://localhost:3100/ui`.

To run with durable execution via KasiTek Execution Engine, enable the `engine` profile:

```bash
EXECUTION_MODE=engine docker compose --profile engine up -d
```

## Local development

Requires Node.js 24+, pnpm 10+, and PostgreSQL 16+ (with `pgvector`).

```bash
pnpm install
cp .env.example .env
pnpm build
pnpm dev:api
```

For queue mode, run `EXECUTION_MODE=queue pnpm dev:worker` alongside `dev:api`. For engine mode, run `pnpm dev:engine-supervisor`. To build and test from local source with Docker Compose, run `docker compose up --build` from the repository root.

## API & TypeScript SDK

All `/v1` routes authenticate with `Authorization: Bearer <api-key>` and cover agents, sessions, runs, tools, knowledge, and approvals. See the [OpenAPI schema](docs/openapi.json) for the full contract.

The official TypeScript client (`@kasitek/agents-client`, in [`sdk/typescript`](sdk/typescript)) is licensed under **Apache-2.0** so you can integrate KasiTek Agents into any commercial or open-source application.

## Ecosystem

| Project | Purpose | License |
|---|---|---|
| [KasiTek Agent Runtime](https://github.com/Kasitek-Labs/agent-runtime) | Lightweight, zero-dependency runtime for building and executing AI agents. | Apache-2.0 |
| [KasiTek Execution Engine](https://github.com/Kasitek-Labs/execution-engine) | Durable execution, scheduling, and workload management. | Apache-2.0 |
| [KasiTek Evals](https://github.com/Kasitek-Labs/evals) | Evaluation harness for testing agent behaviour, reliability, and performance. | Apache-2.0 |
| **KasiTek Agents** *(this repo)* | Self-hostable platform for deploying, managing, and operating AI agents. | SUL-1.0 *(SDK: Apache-2.0)* |

## Documentation

- [Documentation](docs/README.md) — architecture, approvals, knowledge and RAG, and the operations runbook.
- [Changelog](CHANGELOG.md)
- [Security policy](SECURITY.md)

## Licensing

KasiTek Agents is fair-code / source-available under the [Sustainable Use License v1.0 (`SUL-1.0`)](LICENSE). You can use and modify it for free for internal business purposes, personal use, or non-commercial projects. Commercial redistribution, white-labeling, or offering KasiTek Agents as a hosted service requires a commercial license — contact [contact@kasitek.co.za](mailto:contact@kasitek.co.za).

The TypeScript client SDK in [`sdk/typescript`](sdk/typescript) is licensed separately under [Apache-2.0](sdk/typescript/LICENSE).

## Contributing

Contributions are welcome. See the [contributing guide](CONTRIBUTING.md) to get started.
