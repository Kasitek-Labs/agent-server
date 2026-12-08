# Changelog

## 0.1.0

- First public open-source release under Apache-2.0 (`Kasitek-Labs/agent-server`).
- Self-hosted agent control plane with Fastify API, SSE streaming, built-in web UI, PostgreSQL + pgvector storage, knowledge ingestion/retrieval, MCP connections, approval policies, and durable execution via `execution-engine`.
- Published TypeScript client SDK (`@kasitek/agent-server-client`) and container image (`ghcr.io/kasitek-labs/agent-server`).

## 0.0.0

- Initial agent server V1 implementation: registry, tools, conversations,
  runs, sessions, multi-agent handoff, approvals, SSE, Postgres stores,
  queue worker, execution-engine worker, API keys, metrics, Docker, CI.
