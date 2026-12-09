# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.0] - 2026-12-09

### Added
- First public release of **KasiTek Agents** (`Kasitek-Labs/agents`) under the **Sustainable Use License v1.0 (`SUL-1.0`)**, with the TypeScript client SDK (`@kasitek/agents-client`) under **Apache-2.0**.
- Self-hosted agent control plane with Fastify API, SSE streaming, built-in operator UI, PostgreSQL + pgvector storage, knowledge ingestion/retrieval, MCP connectors, approval policies, `@kasitek/runtime` execution, and durable workers backed by **KasiTek Execution** (`Kasitek-Labs/execution`).
- Image-based Community self-hosting Docker Compose stack under [`deploy/compose.yaml`](deploy/compose.yaml) and [`deploy/.env.example`](deploy/.env.example).
- Standalone `Dockerfile`, published container image (`ghcr.io/kasitek-labs/agents`), and npm TypeScript SDK (`@kasitek/agents-client`) with provenance.

## [0.0.0]

- Initial agent server V1 implementation: registry, tools, conversations,
  runs, sessions, multi-agent handoff, approvals, SSE, Postgres stores,
  queue worker, execution-engine worker, API keys, metrics, Docker, CI.

[Unreleased]: https://github.com/Kasitek-Labs/agents/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/Kasitek-Labs/agents/releases/tag/v0.1.0
