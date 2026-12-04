# ADR 0003: Execution engine owns journal, server owns app state

> Status: accepted · 4 December 2026

## Context

The engine is a Restate/Temporal-style durable execution service, not an application database.

## Decision

- Engine owns run journal, attempts/leases, retries, timers, suspension, recovery.
- Server owns conversations, messages, session tree, `activeAgentId`, auth, and SSE.
- Workers run the runtime loop; `ExecutionAdapter` journals steps through the engine.
- Handoff is a run outcome plus next-run target; engine never owns routing.

## Consequences

No dual-write of conversation state into the engine. Crash replay is possible without coupling app data to engine storage.

## Verification

Engine step journal inspection; server/engine restart tests; ownership assertions.
