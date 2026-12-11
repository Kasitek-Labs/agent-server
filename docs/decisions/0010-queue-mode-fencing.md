# ADR 0010: Queue mode is production-supported with claim fencing

> Status: accepted · 4 December 2026

## Context

Engine mode is the preferred durable execution path, but queue mode remains a
supported self-hosted fallback. A stalled or killed worker must not be able to
commit after another worker takes over, and cancellation must reach a worker
running in another process.

## Decision

- Each outbox claim carries `lease_owner`, `attempts` (the fencing token), and
  `lease_expires_at`.
- Workers pass the claim into the executor. Run-status, event, message, and
  outcome commits verify the claim before writing.
- Workers poll the outbox claim every second; losing the claim aborts the
  running controller.
- Cancellation marks the run and its outbox job `cancelled`; the active worker
  observes this and aborts. Pending approvals are cancelled and descendant
  sessions are marked cancelled.
- A worker that loses its claim does not mark the job done or failed; the new
  owner continues.
- Engine mode remains the recommended path for multi-node production. Queue
  mode is supported for single-node/self-hosted deployments and as a drained
  fallback, not as an active/active multi-replica executor.

## Consequences

Queue mode has cross-process cancellation and stale-worker protection without
introducing a second lease service. Fencing uses the existing outbox row, so
there is no extra coordination table.

## Verification

`test/worker.test.ts` covers stale claims, reassigned leases, cross-process
cancellation, graceful drain, expiry reclamation, and retry.
