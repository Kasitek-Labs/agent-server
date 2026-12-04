# Operations runbook

## Start

```bash
pnpm migrate
pnpm build
pnpm start:api
EXECUTION_MODE=queue pnpm start:worker
```

For engine mode:

```bash
EXECUTION_MODE=engine ENGINE_URL=... ENGINE_TOKEN=... pnpm start:api
EXECUTION_MODE=engine ENGINE_URL=... ENGINE_TOKEN=... pnpm start:engine-dispatcher
EXECUTION_MODE=engine ENGINE_URL=... ENGINE_TOKEN=... pnpm start:engine-reconciler
EXECUTION_MODE=engine ENGINE_URL=... ENGINE_TOKEN=... pnpm start:engine-event-projector
EXECUTION_MODE=engine ENGINE_URL=... ENGINE_TOKEN=... pnpm start:engine-worker
```

Engine-mode topology:

- `start:api` accepts runs and commits the run + outbox row.
- `start:engine-dispatcher` submits queued runs to the engine.
- `start:engine-worker` leases and executes runs. Use at least two slots for delegated
  child tasks so a parent can wait while a child runs:
  `ENGINE_WORKER_CONCURRENCY=4`.
- `start:engine-reconciler` repairs server status from engine terminal state.
- `start:engine-event-projector` copies engine events into `engine_run_events`.

For per-tenant engine deployments, set `ENGINE_TENANTS_JSON` with a tenant → engine
connection map. Each tenant engine has its own queue, rate limit, key, and retention
boundary. Tenants without an override use the default engine.

## Health

- `GET /health`
- `GET /ready`
- `GET /metrics` with bearer auth

## Backup/restore

Back up the server PostgreSQL database as one unit. The execution engine owns separate
journal storage; back it up using its own procedure. Restore the server database
before restarting API/worker/engine processes.

Validate locally with:

```bash
DATABASE_URL=postgresql://... pnpm backup:check
```

If the client `pg_dump` is older than the server, set `PG_DUMP=/usr/lib/postgresql/<major>/bin/pg_dump`.

## Release checklist

- `pnpm typecheck`
- `pnpm build`
- `DATABASE_URL=... pnpm test`
- run migrations on the target database
- smoke `/health`, `/ready`
- create agent, deploy, conversation, message
- verify SSE reconnect
- verify approval and cancellation
- run one live model smoke test
- verify backup/restore procedure

## Tenant quotas and throttling

Quotas are optional and unlimited when unset. Set them through the admin API:

```bash
curl -X PUT -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"maxAgents":100,"maxConversations":1000,"maxRuns":10000,"maxSessions":100,"maxToolCalls":50000}' \
  "$BASE/v1/quotas"
```

Use `RATE_LIMIT_STORE=postgres` for a shared limiter across API replicas. The API
returns `429` with `retry-after` for rate limits and `QUOTA_EXCEEDED` for quotas.

## Retention and tenant data

Set legal hold before an investigation:

```bash
curl -X PUT -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"enabled":true}' "$BASE/v1/tenant/legal-hold"
```

Export or delete a tenant (admin only):

```bash
curl -H "Authorization: Bearer $KEY" "$BASE/v1/tenant/export"
curl -X DELETE -H "Authorization: Bearer $KEY" "$BASE/v1/tenant"
```

Deletion is refused for legal hold or active runs. Retention runs via
`pnpm cleanup` or a loop with `CLEANUP_INTERVAL_MS`; it skips tenants under
legal hold.

## Dead local jobs

Queue-mode jobs move to `dead` after bounded retries. Inspect and replay:

```bash
curl -H "Authorization: Bearer $KEY" "$BASE/v1/outbox?status=dead"
curl -X POST -H "Authorization: Bearer $KEY" "$BASE/v1/outbox/<id>/replay"
curl -X POST -H "Authorization: Bearer $KEY" "$BASE/v1/outbox/reclaim"
```

Replay resets a failed run to `accepted`; completed/cancelled runs are not
resurrected. Reclaim releases expired running claims for another worker.

## Stuck approvals

Engine-mode approvals are written to a durable outbox. Inspect and replay:

```bash
curl -H "Authorization: Bearer $KEY" "$BASE/v1/approval-outbox?status=failed"
curl -X POST -H "Authorization: Bearer $KEY" "$BASE/v1/approval-outbox/<id>/replay"
```

## Retention

Define retention for conversations, runs, events, sessions, and engine journals.
Delete by tenant and age; never delete rows needed by an in-flight run.
