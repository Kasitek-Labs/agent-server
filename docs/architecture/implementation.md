# V1 implementation notes

> Status: implemented · 4 December 2026

## Runtime integration

The server imports `kasitek-agent-runtime` as a package. Workers construct agent definitions from immutable versions, resolve tools/delegates, and run the runtime in-process for the local executor.

Server-owned Postgres stores implement `AgentSessionStore` and `ConversationStore`; `ConversationRouter` persists `activeAgentId`.

## Execution modes

- `inline`: API accepts the run and executes it in the API process.
- `queue`: API writes a run and outbox job; `worker-main.ts` claims jobs with `FOR UPDATE SKIP LOCKED`.
- `engine`: API submits the run to `kasitek-execution-engine`; an engine worker leases it and journals steps through `EngineRunSession`.

## Run states

Public states: `accepted`, `queued`, `running`, `waiting`, `retrying`, `completed`, `failed`, `cancelled`.
`handoff` is an internal projection used to route the next turn; `paused` is reserved for engine suspension.

## Tool effect boundary

Every configured tool call is claimed in `tool_effects` by `(tenant, tool, runId:callId)`.
A completed claim returns the stored result without invoking the external tool again.
A failed claim can be retried; an in-flight duplicate waits for the original result.
HTTP tools also receive the idempotency key and signed, scoped request headers.

## Worker leases

The local worker sets `lease_owner` and `lease_expires_at` when it claims an outbox job.
It heartbeats while running. Expired leases from killed workers are reclaimed to `pending`
and their runs move to `retrying`. SIGTERM drains the active job; if the drain times out,
the claim is released for immediate reclamation.

## Data ownership

Server owns tenants, principals, API keys, agents, versions, deployments, tools, conversations, messages, runs, events, approvals, and sessions. The execution engine owns the durable step journal, leases, retries, suspension, and recovery; it does not own conversation/session state.

## Engine seam

`RunExecutor` has `LocalRunExecutor` and `EngineRunExecutor` implementations. `EngineRunSession` uses run-scoped engine worker endpoints for lease, heartbeat, journal, complete, fail, and suspend. Approval waits resolve by engine wait ID.

## Known limits

- SSE fan-out across API replicas is not implemented.
- Exactly-once external effects remain provider-dependent; the server prevents duplicate
  tool invocations for a completed idempotency key but cannot roll back a provider call.
- Workflow/code migration and multi-language SDKs are out of scope.
