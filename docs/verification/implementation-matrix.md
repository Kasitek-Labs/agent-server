# Implementation test matrix

| Area | Evidence |
|---|---|
| Auth and tenant isolation | `test/server.test.ts` API key and cross-tenant tests |
| Agent registry/deployments | `test/server.test.ts` create/deploy tests |
| Tools | inline tool, registered `toolIds`, MCP discovery/invocation tests |
| Conversations/messages | transcript, restart, idempotency tests |
| Runs | inline, queue worker, approval, events, metrics tests |
| Multi-agent | task delegation, handoff routing, session tree tests |
| SSE | persisted event stream and `Last-Event-ID` replay test |
| Execution engine | `test/engine-contract.test.ts`, `test/engine-child-e2e.test.ts`, `test/engine-dispatcher.test.ts`, `test/engine-reconciler.test.ts`, `test/engine-event-projector.test.ts`; real-engine child run, crash replay, fencing, outbox, budgeting, tenancy routing, and event projection |
| Live model | OpenRouter smoke run through the API |

Run with:

```bash
DATABASE_URL=postgresql://... pnpm test
pnpm typecheck
pnpm build
```
