# ADR 0002: Execution modes and RunExecutor seam

> Status: accepted · 4 December 2026

## Context

The server must run locally without any external engine, while allowing a durable engine to be added later without changing the public API.

## Decision

`RunExecutor` is the execution seam:

- `inline` runs in the API process.
- `queue` writes a run/outbox job and a Postgres worker claims it with `SKIP LOCKED`.
- `engine` submits the run to the execution engine and an engine worker leases it.

The API, conversations, sessions, routing, and SSE do not depend on the execution mode.

## Consequences

Local development has no engine dependency. Production can switch to engine mode through configuration.

## Verification

Inline, queue, and engine-mode tests; restart tests; engine journal inspection.
