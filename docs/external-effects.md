# External-effect contract

The server and engine provide **at-least-once** execution around external tools.
They do not provide exactly-once external side effects.

## What the server guarantees

- A successful tool-effect claim is persisted by `(tenant, tool, idempotency key)`
  and replayed instead of re-invoked.
- In-flight claims are leased; a crashed worker's claim is reclaimed after
  expiry.
- HTTP tools receive an idempotency key, run ID, tool-call ID, tenant, timestamp,
  and optional HMAC signature.
- Tool effects are at-least-once around the provider: a worker can die after the
  provider succeeds and before the ledger records completion.

## Provider obligations

- Honor the `idempotency-key` header for the lifetime of the effect.
- Treat retries with the same key as the same logical operation.
- Return a stable result for a replayed key.
- Document any non-idempotent behavior and required compensation.

## Operator obligations

- Use approving tools for destructive or financial operations.
- Monitor `kasitek_tool_effect_stale_reclaims_total` and dead-letter jobs.
- Reconcile provider records against run/tool-effect IDs when a crash occurs in
  the provider-success/ledger-write window.
