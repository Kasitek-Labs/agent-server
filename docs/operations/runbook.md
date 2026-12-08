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

## MCP connections

MCP connectors are configured in Settings → Tools. Workspace credentials are shared by all agents in the tenant.

- `GET /v1/mcp/health` reports connection counts by status.
- A `needs_auth` connection must be reconnected with `POST /v1/mcp/connections/{id}/oauth/start` or from the UI.
- `POST /v1/mcp/connections/{id}/discover` refreshes the cached tool list.
- Deleting a connection that an agent version references disables it instead of breaking the agent. Detach it from the agent, then delete it.
- Tokens and client secrets are encrypted with `SECRETS_KEY`; rotate the key only with a planned credential reset.
- CIMD requires an HTTPS `PUBLIC_BASE_URL`. HTTP local deployments fall back to DCR or a pre-registered OAuth client.
- `MCP_ALLOW_PRIVATE_URLS=true` is required for local or private-network MCP servers. Keep it false in production.

Mock Compose smoke (mock MCP + OAuth provider):

```bash
pnpm smoke:mcp
```

Legacy MCP tool migration:

```bash
pnpm migrate:mcp
pnpm rollback:mcp
```

The migration moves static MCP headers into encrypted connection credentials. The rollback restores legacy tool configs and is intended only for migration rollback.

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
- create agent, deploy, session, message
- verify SSE reconnect
- verify approval and cancellation
- verify MCP catalogue, custom MCP discovery, OAuth reconnect, and agent attachment
- run one live model smoke test
- verify backup/restore procedure

## MCP release gate

- [ ] Catalogue entries have been verified against the real provider with a test account.
- [ ] `PUBLIC_BASE_URL` is HTTPS and the OAuth callback is registered with every provider.
- [ ] `MCP_ALLOW_PRIVATE_URLS=false` in production.
- [ ] Migrations `0018` and `0019` are applied.
- [ ] `pnpm migrate:mcp` has been run and reports the expected legacy tool count.
- [ ] `pnpm rollback:mcp` has been rehearsed on a database copy.
- [ ] Mock MCP/OAuth smoke and load tests pass in the target environment.
- [ ] `MCP_CONNECTIONS_ENABLED` and `MCP_CATALOGUE_ENABLED` match the rollout plan.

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

Define retention for session transcripts, runs, events, sessions, and engine journals.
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

## Database-down chaos

With the Compose stack running:

```bash
BASE_URL=http://127.0.0.1:3100 pnpm chaos:db
```

Expected: `/health` 200, `/ready` 500 while Postgres is stopped, then `/ready`
200 after recovery. Dashboards: `ops/grafana-dashboard.json`.

## Web search

Configure **Settings → Web search**:

1. Choose Tavily, Brave, or Exa.
2. Save the provider API key and run **Test connection**.
3. Enable web search for the tenant.
4. Enable **Web access** on the agent.

Brave uses LLM Context when the plan includes `llm_context`; otherwise it falls
back to Web Search. If searches fail, check the provider key, daily quota,
and the provider’s status page. Cache entries are tenant-scoped and expire
automatically; no manual purge is normally needed.
