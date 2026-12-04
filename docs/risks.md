# Risk register and accepted decisions

| Risk | Decision / mitigation |
|---|---|
| Worker crash before engine integration | Local/queue mode documents interrupted in-flight runs; engine mode uses an outbox dispatcher, reconciler, fail/re-lease, and fencing. |
| Runtime IDs/timestamps on replay | Child session request/message IDs are deterministic from run + turn + call; engine adapter journals committed step outputs. Full runtime clock/ID audit remains open. |
| One transaction vs outbox | Inline/queue and engine modes are separate; engine mode now uses a durable outbox dispatcher and status reconciler. |
| Tool side-effect idempotency | Tool requests carry an idempotency key; providers remain responsible for exactly-once external effects. |
| SSE fan-out across API replicas | Current deployment is single-replica for SSE; Redis/event relay is a scale-out concern, not V1. |
| Session/handoff durability across restarts | Postgres session/message/state stores and conversation routing are persisted; tests cover app restart. |
| Postgres queue throughput vs engine leasing | Queue mode is for local/self-hosted scale; engine leasing is the production scale path. |
