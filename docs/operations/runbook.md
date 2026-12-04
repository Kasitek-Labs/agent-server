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

## Engine TLS and credentials

- Terminate public TLS at the reverse proxy/load balancer.
- The Node engine client uses Node's system trust. For a private CA, set
  `NODE_EXTRA_CA_CERTS=/path/to/ca.pem` on API, dispatcher, reconciler, projector,
  and worker processes.
- Client-certificate mTLS is terminated at the proxy in the current deployment.
- Per-tenant engine connections carry their own token/tenant ID via
  `ENGINE_TENANTS_JSON`. Rotate by rolling the engine deployment and the server
  processes together; there is no live token hot-reload yet.

## SSE and scale

The current API is single-replica for SSE fan-out. Run one API replica for live
streams, or add a Redis/event-relay fan-out layer before scaling API replicas.
Engine workers can scale independently; the engine queue is the coordination
point.

## Alerts

Alert on:

- pending outbox jobs older than the dispatch SLO;
- failed outbox jobs / `ENGINE_SUBMIT_FAILED`;
- engine executions failed or retrying above baseline;
- lease-expiry rate;
- budget-exceeded rate by tenant;
- engine queue depth and worker availability;
- tenant request throttling and dispatcher/reconciler lag.

## Rollout and rollback

1. Enable engine mode for one tenant via `ENGINE_TENANTS_JSON`.
2. Keep the queue worker available as a rollback path.
3. Run a staging tenant through the child-run/crash/approval matrix.
4. Verify engine status and server projections converge.
5. Roll back by removing the tenant override and returning it to queue mode;
   reconcile any in-flight engine runs before deleting their data.

## Retention

Each tenant engine deployment has its own database and retention boundary. Purge
terminal executions with the engine admin purge endpoint, then purge the matching
server run rows/events by tenant. Never delete rows needed by an in-flight run.

## Replaying a failed engine submission

```bash
pnpm replay:outbox <outbox-job-id>
```

This resets the job to pending, clears the failed run error, and returns the run to
queued. Submission is idempotent by run ID, so replaying an already-accepted run is
safe.


## Engine backup and restore

Back up the server PostgreSQL database and each tenant engine database separately.
For an engine restore:

1. Stop dispatcher and worker processes.
2. Restore the engine database and the server database to compatible points.
3. Start the reconciler and event projector.
4. Requeue unmatched queued runs from the outbox, or mark them failed.
5. Verify `/ready`, engine `/health`, and one synthetic run.

Alert rules live in `ops/prometheus-alerts.yml`; wire them into the deployment's
Prometheus/Alertmanager.

## High availability

- API: stateless behind a load balancer. Live SSE currently requires a single API
  replica or a Redis/event-relay fan-out layer.
- Workers: scale horizontally. Use separate worker pools per tenant engine.
- Dispatcher/reconciler/projector: run at least one of each; they are safe to
  duplicate because jobs are leased and projections are idempotent.
- Engine: multiple engine replicas may share a PostgreSQL store; leasing uses
  `FOR UPDATE SKIP LOCKED`. Each process still serializes its own API calls.
- PostgreSQL: use the operator's HA/PITR setup. Back up server and engine
  databases separately and reconcile after restore.

## Tenant retention job

```bash
pnpm retention:tenant <tenant-id> <before-iso>
```

Deletes terminal server runs, outbox rows, approvals, run events, and engine event
projections for that tenant. Purge the matching engine deployment journal
separately with its admin purge endpoint.
