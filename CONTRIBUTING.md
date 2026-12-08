# Contributing to KasiTek Labs Agent Server

Thanks for your interest in contributing to **KasiTek Labs Agent Server**.

This project follows the [KasiTek Labs Code of Conduct](https://github.com/Kasitek-Labs/.github/blob/main/CODE_OF_CONDUCT.md).

## Finding something to work on

- Browse open issues on the [contribute page](https://github.com/Kasitek-Labs/agent-server/contribute) (`good first issue` and `help wanted`).
- For questions, architecture ideas, or larger proposals, start a thread in [KasiTek Labs Discussions](https://github.com/orgs/Kasitek-Labs/discussions) before opening a large PR.
- Comment on an issue before starting work so efforts aren't duplicated.

## Local setup

Requires **Node.js 24+**, **pnpm 10+**, and **PostgreSQL** (with `pgvector`). `agent-server` resolves `@kasitek/agent-runtime` from a sibling checkout:

```bash
git clone https://github.com/Kasitek-Labs/agent-runtime.git
git clone https://github.com/Kasitek-Labs/agent-server.git

cd agent-runtime && pnpm install && pnpm build
cd ../agent-server && pnpm install && cp .env.example .env && pnpm build
```

For engine-mode tests, also clone `https://github.com/Kasitek-Labs/execution-engine.git` alongside the other checkouts and build `engine-server` (`cargo build -p engine-server`).

## Verification

Run linting, typechecking, build, and tests against a **dedicated test database** (tests reset the database schema):

```bash
pnpm lint
pnpm typecheck
pnpm build
DATABASE_URL=postgresql://... pnpm migrate
DATABASE_URL=postgresql://... pnpm test
```

If you changed HTTP routes or request/response schemas, regenerate the OpenAPI spec and TypeScript SDK:

```bash
pnpm generate:openapi
pnpm generate:sdk
```

## Architecture & guidelines

- See the [documentation index](docs/README.md) and [contributor documentation guide](docs/contributing/documentation.md).
- Keep pull requests focused on one logical change, include tests for behaviour changes, and update docs when API or operational behaviour changes.

## Pull requests

1. Fork the repository and create a branch from `main`.
2. Make your changes and run the verification commands above.
3. Open a pull request against `main` describing what changed, why, and how you verified it.

## Security

Do not open public issues for security vulnerabilities. See [SECURITY.md](SECURITY.md).
