# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed
- Rebranded repository and product from `agent-server` to **KasiTek Agents** (`Kasitek-Labs/agents`, `ghcr.io/kasitek-labs/agents`, `@kasitek/agents-client`).
- Adopted the **Sustainable Use License v1.0 (`SUL-1.0`)** for KasiTek Agents while keeping the TypeScript client SDK (`sdk/typescript`) under **Apache-2.0**.
- Switched `@kasitek/agent-runtime` dependency from local `file:../agent-runtime` to published npm `^0.1.0` and made `Dockerfile` standalone.

### Added
- Added image-based Community self-hosting Docker Compose stack under [`deploy/compose.yaml`](deploy/compose.yaml) and [`deploy/.env.example`](deploy/.env.example).

## [0.1.0] - 2026-12-08

### Added
- First public release (`Kasitek-Labs/agent-server`, renamed to `Kasitek-Labs/agents`).
- Self-hosted agent control plane with Fastify API, SSE streaming, built-in web UI, PostgreSQL + pgvector storage, knowledge ingestion/retrieval, MCP connections, approval policies, and durable execution via `execution-engine`.
- Published TypeScript client SDK and container image.

## [0.0.0]

- Initial agent server V1 implementation: registry, tools, conversations,
  runs, sessions, multi-agent handoff, approvals, SSE, Postgres stores,
  queue worker, execution-engine worker, API keys, metrics, Docker, CI.

[Unreleased]: https://github.com/Kasitek-Labs/agents/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/Kasitek-Labs/agents/releases/tag/v0.1.0
