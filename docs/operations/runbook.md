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

## Retention

Define retention for conversations, runs, events, sessions, and engine journals.
Delete by tenant and age; never delete rows needed by an in-flight run.
