# Engine production readiness for the agent server

> Status: proposed · 4 December 2026
>
> Scope: make the Rust execution engine ready for a multi-tenant,
> delegation-heavy Agent Server production rollout. This plan covers both
> repositories: `kasitek-execution-engine` (engine) and
> `kasitek-agent-server` (server).

## Executive summary

The engine is already integrated for the **top-level run** path: the API submits a
run, an engine worker leases it, the runtime journals steps, and approvals,
cancellation, crash replay, and fencing work. The remaining work is not a rewrite
of the core state machine.

The production blockers are:

1. **Child runs and handoffs bypass the engine.** Delegated sessions use
   `createLocalExecutionAdapter()` inside the worker, so they have no engine
   lease, journal, fencing, cascade cancellation, or budget.
2. **Submission is not crash-safe.** The API writes an outbox row but submits to
   the engine inline; there is no engine dispatcher or reconciler.
3. **The engine is single-tenant per deployment.** It has one tenant header,
   token, key, queue, rate limit, and purge. The Agent Server is multi-tenant.

These must be closed before a broad multi-tenant rollout. The rest of the plan
covers budgets, transport performance, determinism, security, and operations.

## Coverage map

| Gap | Workstream |
|---|---|
| Engine-backed child runs and handoffs | WS1 |
| Child waits, cascade cancellation, child budgets | WS1 |
| Crash-safe submission and outbox dispatch | WS2 |
| Status/event reconciliation | WS2 |
| Multi-tenant isolation, keys, quotas | WS3 |
| Tenant-scoped retention and metrics | WS3 / WS7 |
| Budget mapping and cost enforcement | WS4 |
| Run-session batching, long-poll, worker routing | WS5 |
| Workload/version contracts in the server | WS5 |
| Deterministic IDs/timestamps on replay | WS6 |
| mTLS, token rotation, SSE fan-out, engine throughput | WS7 |
| Production-like crash/load/rollout matrix | WS8 |

## Current baseline

Working today:

- `EXECUTION_MODE=engine` submits top-level runs to the engine.
- Engine worker leases, heartbeats, journals steps, completes/fails/suspends.
- Crash → lease expiry → re-lease → replay of committed steps.
- Stale-attempt fencing; approval wait resolution; cancellation.
- Signed worker requests, TLS, SQLite/PostgreSQL, metrics, retention.
- Real-engine contract tests pass:
  `test/engine-contract.test.ts`, `test/engine-run-executor.test.ts`,
  `test/run-session.test.ts`.

Known limitations already recorded in the server: multi-replica SSE fan-out,
determinism audit, and submission/outbox reconciliation.

## Decisions required before implementation

- [ ] **D1 — Tenancy model.** Choose one:
  - **A. One engine deployment per tenant.** Uses the current single-tenant
    engine unchanged; the server maps `tenant_id` → engine URL/token/key.
    Fastest path, higher operational overhead.
  - **B. Tenant-aware engine.** Add `tenant_id` to executions and all reads,
    leases, queues, keys, purge, metrics, and auth. Better long-term SaaS model.
- [ ] **D2 — Child-run execution model.** Confirm that delegated sessions become
  real engine child executions, rather than local in-worker runs.
- [ ] **D3 — Budget semantics.** Decide whether exceeding a budget fails the run,
  pauses it, or emits an event and lets the runtime wrap up.
- [ ] **D4 — Transport target.** Confirm the run-session target: one lease per
  run, batched journal appends, long-poll/worker notification, with per-step
  HTTP retained as a debug surface.

## Workstream 1 — Engine-backed child runs and handoffs

**Primary:** Agent Server (engine child primitives already exist).

**Why:** delegation-heavy use is not durable today.

- [ ] **CHILD-1** Define the child-run contract between the runtime and the
  engine: parent run ID, child run ID, agent/version, input, budget, depth.
- [ ] **CHILD-2** Implement `EngineChildRunExecutor` in the server:
  - submit child via `POST /v1/executions/:id/children` or
    `/children/reserved`;
  - inherit parent/root/depth;
  - carry the child budget;
  - return the child outcome to `delegate.runChild`.
- [ ] **CHILD-3** Wire `createSessionPort` to use the engine-backed child
  executor instead of `createLocalExecutionAdapter()`.
- [ ] **CHILD-4** Use `WaitKind::Child` for child completion:
  - create the child wait;
  - resolve it on child completion/failure/cancellation;
  - replay the child outcome as a committed step.
- [ ] **CHILD-5** Wire parent cancellation to the engine cascade so all
  non-terminal descendants are cancelled.
- [ ] **CHILD-6** Enforce depth and fan-out limits at the server boundary with
  clear API errors, in addition to engine limits.
- [ ] **CHILD-7** Map handoff outcomes to the next run target without moving
  routing into the engine; persist the parent/child link.
- [ ] **CHILD-8** Add tests:
  - child crash → re-lease → replay;
  - parent cancel → child + grandchild cancelled;
  - budget over-reservation rejected;
  - depth/fan-out limit rejection;
  - handoff creates a linked next run.

**Done when:** a delegated child run survives a worker crash without repeating
committed model/tool steps; parent cancellation cascades; child usage rolls up
to the parent budget.

## Workstream 2 — Submission outbox and reconciliation

**Primary:** Agent Server; Engine for event/status projection.

**Why:** a crash between server commit and engine submit can orphan a run.

- [ ] **OUTBOX-1** Make the API write the run + outbox row in one transaction
  (already present) and stop calling the engine inline in request handling.
- [ ] **OUTBOX-2** Add an engine dispatcher that:
  - leases pending `outbox_jobs`;
  - submits with `idempotency_key = run_id`;
  - retries transient failures with backoff;
  - marks done/failed and records the last error.
- [ ] **OUTBOX-3** Add a dead-letter state and operator replay command.
- [ ] **OUTBOX-4** Add a reconciler that compares server run status with engine
  execution status and repairs stale projections.
- [ ] **OUTBOX-5** Project engine events into server `run_events` (or a dedicated
  projection table) so SSE/audit survives worker loss.
- [ ] **OUTBOX-6** Add tests:
  - kill the API between commit and dispatch → run eventually submitted;
  - duplicate dispatch → one engine execution;
  - engine down → retry, then recover;
  - worker dies after engine completion → server status converges;
  - engine event replay repairs missing server events.

**Done when:** no run can remain accepted-but-never-submitted after a crash; a
server status projector can recover from engine state alone.

## Workstream 3 — Multi-tenant isolation

**Primary:** Engine + Agent Server.

**Why:** the engine is single-tenant; the server is multi-tenant.

- [ ] **TENANT-1** Implement D1.
- [ ] **TENANT-2** If B: add `tenant_id` to `SubmitExecution`, `Execution`,
  events, indexes, leases, and all queries.
- [ ] **TENANT-3** Scope worker auth to tenants. A worker must not lease another
  tenant's run.
- [ ] **TENANT-4** Add per-tenant tokens/keys and rotation; remove the single
  deployment-wide secret as the only isolation boundary.
- [ ] **TENANT-5** Add per-tenant quotas and fair scheduling:
  - max concurrent runs;
  - max leases/worker slots;
  - request/token/cost quotas;
  - queue fairness so one tenant cannot starve others.
- [ ] **TENANT-6** Add tenant-scoped retention/export/delete; no global-only
  purge for compliance workflows.
- [ ] **TENANT-7** Add tenant labels to metrics/traces and per-tenant dashboards.
- [ ] **TENANT-8** Add tests:
  - tenant A cannot read/lease/cancel tenant B's run;
  - per-tenant key decrypt failure for the wrong tenant;
  - quota rejection and fairness under load;
  - tenant-scoped purge/export.

**Done when:** two tenants can share one engine deployment without seeing or
leasing each other's runs, and each has independent quotas, keys, and retention.

## Workstream 4 — Budgets and cost enforcement

**Primary:** Agent Server + Engine.

**Why:** the engine supports budgets, but the server never sets or charges them.

- [ ] **BUDGET-1** Map agent/run limits to engine `Budget` at submit.
- [ ] **BUDGET-2** Charge model/tool usage through the engine worker session.
- [ ] **BUDGET-3** Enforce parent/child reservations with
  `submit_child_with_budget`.
- [ ] **BUDGET-4** Define D3 behavior and implement it:
  - emit `BudgetExceeded`;
  - stop leasing or fail the run;
  - give the runtime a wrap-up window if required.
- [ ] **BUDGET-5** Add cost-accounting tests:
  - usage rolls up from child to parent;
  - over-reservation is rejected;
  - concurrent children cannot exceed the parent cap;
  - budget-exceeded behavior matches the decision.

**Done when:** a run cannot exceed its configured token/cost cap silently, and
operators can see usage by run and tenant.

## Workstream 5 — Run-session transport, routing, and versioning

**Primary:** Engine + Agent Server.

**Why:** the current session is a façade over per-step HTTP; routing is one FIFO
queue.

- [ ] **PROTO-1** Add a versioned run-session protocol with:
  - worker registration/capabilities;
  - lease/long-poll or push notification;
  - batched journal appends;
  - run completion/failure/suspension.
- [ ] **PROTO-2** Keep the existing per-step endpoints as a debug/legacy surface.
- [ ] **PROTO-3** Add workload/tenant queues and worker capability routing.
- [ ] **PROTO-4** Add backpressure and lease fairness; avoid one long run
  monopolizing a worker.
- [ ] **PROTO-5** Wire workload contracts/version pinning in the server:
  - stop hard-coding `agent-run@1`;
  - register the agent/version contract;
  - use deploy-impact checks before switching versions.
- [ ] **PROTO-6** Add a protocol trace test: one lease/invocation, batched journal
  appends, terminal completion; not one HTTP request per step.
- [ ] **PROTO-7** Add a load test for leased runs, concurrent workers, and
  per-tenant fairness.

**Done when:** a run uses one lease/session, journal writes are batched, and
workers can be routed by workload/tenant capability.

## Workstream 6 — Determinism and replay audit

**Primary:** Runtime + Agent Server; Engine for journaled values.

**Why:** runtime IDs/timestamps are still generated with `crypto.randomUUID()`
and `Date.now()` in many places.

- [ ] **DET-1** Inventory every runtime-generated ID, timestamp, and random value.
- [ ] **DET-2** Inject a deterministic clock/ID source into the runtime run
  context.
- [ ] **DET-3** Derive stable values from run ID/turn/step key, or journal the
  generated value before use.
- [ ] **DET-4** Audit server-side IDs (messages, sessions, approvals, handoffs).
- [ ] **DET-5** Add replay tests that assert identical IDs/timestamps/state after
  crash and replay.
- [ ] **DET-6** Document which values are stable, derived, or journaled.

**Done when:** replay from the journal reconstructs the same state without fresh
random IDs or wall-clock timestamps.

## Workstream 7 — Security, observability, and operations

- [ ] **OPS-1** Add mTLS or custom-CA support to the Node engine client; document
  the proxy-terminated alternative.
- [ ] **OPS-2** Add service-token rotation and per-tenant/per-worker credentials.
- [ ] **OPS-3** Add per-tenant metrics, traces, and audit events.
- [ ] **OPS-4** Add tenant-scoped retention/export/delete jobs.
- [ ] **OPS-5** Add multi-replica SSE fan-out (Redis or equivalent) or document a
  single-replica constraint.
- [ ] **OPS-6** Remove or shard the engine server's per-process
  `Mutex<Engine<...>>` serialization for production throughput.
- [ ] **OPS-7** Add HA/backup/restore runbooks for the server + engine pair,
  including reconciliation after restore.
- [ ] **OPS-8** Add alerting for queue depth, lease expiry, submission failures,
  budget exhaustion, and tenant throttling.

**Done when:** operators can run, observe, rotate, back up, restore, and delete
tenant data without direct database access.

## Workstream 8 — Verification and rollout

- [ ] **VER-1** Build a production-like e2e matrix:
  - multi-tenant;
  - delegation and handoff;
  - worker crash at every step boundary;
  - approval suspend/resume;
  - cancellation cascade;
  - budget exhaustion;
  - engine restart;
  - submission/outbox crash.
- [ ] **VER-2** Add load/soak tests for concurrent tenants and workers.
- [ ] **VER-3** Add a migration/reconciliation test from the current
  single-tenant engine mode.
- [ ] **VER-4** Define rollout gates and rollback:
  - engine mode opt-in per tenant;
  - shadow/dry-run submission;
  - kill switch back to queue mode;
  - data retention/rollback plan.
- [ ] **VER-5** Update ADRs, runbooks, threat model, and the implementation
  matrix with the final decisions.

**Done when:** the full matrix passes in CI, a staging tenant survives the crash
matrix, and rollback has been rehearsed.

## Milestones

- **M0 — Decisions:** D1–D4 accepted; ADRs updated.
- **M1 — Delegation durability:** Workstream 1 complete.
- **M2 — Crash-safe submission:** Workstream 2 complete.
- **M3 — Tenant isolation:** Workstream 3 complete.
- **M4 — Cost control:** Workstream 4 complete.
- **M5 — Scale transport:** Workstream 5 complete.
- **M6 — Determinism and operations:** Workstreams 6–7 complete.
- **M7 — Production gate:** Workstream 8 complete; rollout approved.

## Release gates

A tenant can be enabled for engine mode only when:

- [ ] Child runs/handoffs are engine-backed.
- [ ] Submission is outbox-dispatched and reconciled.
- [ ] The tenant cannot read or lease another tenant's runs.
- [ ] Budgets are enforced and visible.
- [ ] Replay is deterministic for the covered runtime paths.
- [ ] mTLS/token rotation and tenant-scoped retention are decided.
- [ ] The crash/load matrix passes for that tenant's workload.

## Non-goals

- Engine-owned conversations, messages, session trees, or `activeAgentId`.
- Token-level journal writes or token streaming in the engine.
- Exactly-once external side effects; the engine remains at-least-once around
  effects and relies on provider idempotency.
- A general workflow DSL or engine-replayed user code.
- Multi-region active-active execution.

## Risks

| Risk | Mitigation |
|---|---|
| Child runs remain local and silently lose durability | Make CHILD-1..8 a release gate; test crash/cancel/budget explicitly |
| Outbox row exists but no dispatcher | OUTBOX-1..6; kill-API test |
| Single tenant leaks across tenants | TENANT-1..8; cross-tenant auth tests |
| Budget caps are advisory only | BUDGET-1..5; concurrent child test |
| Replay diverges on IDs/timestamps | DET-1..6; replay determinism tests |
| Transport remains chatty under load | PROTO-1..7; protocol trace + load test |
| Ops cannot restore/reconcile | OPS-7; restore/rollback rehearsal |
