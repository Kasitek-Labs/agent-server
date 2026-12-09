# Contributing to KasiTek Agents

Thanks for your interest in contributing to **KasiTek Agents**.

This project follows the [KasiTek Labs Code of Conduct](https://github.com/Kasitek-Labs/.github/blob/main/CODE_OF_CONDUCT.md).

## Licensing & Contributor License Agreement (CLA)

KasiTek Agents is licensed under the [Sustainable Use License v1.0 (`SUL-1.0`)](LICENSE), and the TypeScript client SDK under [`sdk/typescript`](sdk/typescript) is licensed under [Apache-2.0](sdk/typescript/LICENSE).

Because KasiTek Labs also offers commercial and enterprise licenses for KasiTek Agents, external contributors agree that KasiTek Labs may license their contributions under both `SUL-1.0` and KasiTek Labs' commercial licenses (and `Apache-2.0` for contributions to `sdk/typescript`). By opening a pull request, you confirm that you have the right to submit the contribution under these terms.

## Finding something to work on

- Browse open issues on the [contribute page](https://github.com/Kasitek-Labs/agents/contribute) (`good first issue` and `help wanted`).
- For questions, architecture ideas, or larger proposals, start a thread in [KasiTek Labs Discussions](https://github.com/orgs/Kasitek-Labs/discussions) before opening a large PR.
- Comment on an issue before starting work so efforts aren't duplicated.

## Local setup

Requires **Node.js 24+**, **pnpm 10+**, and **PostgreSQL 16+** (with `pgvector`):

```bash
git clone https://github.com/Kasitek-Labs/agents.git
cd agents
pnpm install
cp .env.example .env
pnpm build
```

For engine-mode tests, also clone [`Kasitek-Labs/execution`](https://github.com/Kasitek-Labs/execution) as a sibling directory and build `kasitek-execution-server` (`cargo build -p kasitek-execution-server`).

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
- Keep pull requests focused on one logical change, include tests for behaviour changes, update `CHANGELOG.md` under `Unreleased` for user-facing changes, and update docs when API or operational behaviour changes.

## Pull requests

1. Fork the repository and create a branch from `main`.
2. Make your changes and run the verification commands above.
3. Open a pull request against `main` describing what changed, why, and how you verified it.

## Security

Do not open public issues for security vulnerabilities. See [SECURITY.md](SECURITY.md).
