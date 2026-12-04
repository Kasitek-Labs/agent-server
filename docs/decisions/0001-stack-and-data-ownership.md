# ADR 0001: TypeScript server, Postgres system of record

> Status: accepted · 4 December 2026

## Context

The server must be self-hostable, API-first, and colocated with the TypeScript runtime while keeping conversation/session state separate from the execution engine.

## Decision

- TypeScript + Node 24, Fastify, Zod, Vitest.
- Kysely is the typed query builder for repository reads; raw `pg` is retained
  for migrations, advisory locks, and JSONB-heavy transactional paths.
- PostgreSQL is the server system of record.
- Server owns tenants, principals, keys, agents, versions, deployments, tools, conversations, messages, runs, events, approvals, and sessions.
- Runtime is imported as a package; no production file store.

## Consequences

One database and one backup story for application state. Execution durability remains an engine responsibility.

## Verification

Migration tests, API integration tests, and restart tests.
