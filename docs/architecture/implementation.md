# V1 implementation notes

> Status: implemented foundation · 4 December 2026

## Runtime integration

The server imports `kasitek-agent-runtime` as a package. Workers construct agent definitions from immutable versions, resolve tools/delegates, and run the runtime in-process for the local executor.

Server-owned Postgres stores implement `AgentSessionStore` and `ConversationStore`; `ConversationRouter` persists `activeAgentId`.

## Execution modes

- `inline`: API accepts the run and executes it in the API process.
- `queue`: API writes a run and outbox job; `worker-main.ts` claims jobs with `FOR UPDATE SKIP LOCKED`.

## Data ownership

Server owns tenants, principals, API keys, agents, versions, deployments, tools, conversations, messages, runs, events, approvals, and sessions. The execution engine will own the durable step journal and leases; it must not own conversation/session state.

## Engine seam

`LocalRunExecutor` is the current `RunExecutor` implementation. The engine adapter will lease/invoke worker runs, journal runtime steps, and support crash replay without changing the API or conversation schema.

## Known gaps

- Execution engine adapter and worker protocol integration.
- MCP tool execution.
- Postgres/SSE multi-replica fan-out.
- Full management UI and generated client SDK.
