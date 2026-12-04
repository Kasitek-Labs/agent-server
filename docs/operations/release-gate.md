# Production release gate

A deployment is eligible for production when all items below pass.

## Required evidence

- [ ] `pnpm lint`, `pnpm typecheck`, `pnpm build`, `pnpm test` pass.
- [ ] `cargo test -p engine-server` passes.
- [ ] Engine contract tests run with `ENGINE_BINARY_REQUIRED=true`.
- [ ] `EXECUTION_MODE=engine docker compose --profile engine up -d --build` is healthy.
- [ ] Public API engine E2E passes: submit, SSE, approve, deny, cancel, crash replay.
- [ ] Worker crash/fencing/cancellation tests pass.
- [ ] Approval outbox retry and dead-letter replay pass.
- [ ] Migration/checksum/rollback tests pass.
- [ ] Secret rotation and redaction tests pass.
- [ ] Quota/rate-limit/backpressure tests pass.
- [ ] Retention/legal-hold/export/delete tests pass.
- [ ] Load smoke meets the p95 target with zero unexpected 5xx.
- [ ] Backup/restore rehearsal passes against the target Postgres version.
- [ ] UI and SDK contract tests pass.

## Rollout

1. Deploy Postgres migration first.
2. Deploy the API/worker with engine mode disabled.
3. Start engine server and worker supervisor.
4. Enable engine mode per tenant via `ENGINE_TENANTS_JSON` or `EXECUTION_MODE=engine`.
5. Watch `kasitek_queue_oldest_pending_seconds`, `kasitek_pending_approvals`,
   `kasitek_dead_jobs`, provider failures, and 5xx rate.
6. Keep queue mode as the single-node fallback.

## Kill switch and rollback

- Stop accepting new runs at the edge.
- Let in-flight leases drain; stop API/worker first, then engine.
- Switch traffic back to queue mode only after the queue worker is healthy.
- Restore server and engine backups as a pair, then run the reconciler.
- Do not enable engine mode for a tenant until its crash/load gate passes.
