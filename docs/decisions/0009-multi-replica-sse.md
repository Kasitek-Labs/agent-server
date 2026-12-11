# 0009 — Multi-replica API servers with DB-polled SSE

## Decision

Multiple API replicas are supported behind a load balancer, with no
sticky sessions required for SSE. Event streams are served by polling
the shared PostgreSQL tables (`run_events`, `knowledge_events`) every
250–500 ms using a `Last-Event-ID` cursor, so an event written by a
worker connected to one replica is delivered to subscribers of any
replica.

## Consequences

- **Event latency:** SSE delivery lags writes by up to one poll interval
  (~250 ms run events, ~500 ms knowledge events). Acceptable for agent
  run streaming; not a hard-realtime channel.
- **Database as the bus:** replicas poll; writes are the source of truth.
  No in-memory pub/sub is involved, so replica count does not fragment
  the event stream. Polling cost scales with open streams × replicas —
  keep stream counts reasonable and the index on `(tenant_id, id)` warm.
- **Rate limiting:** use `RATE_LIMIT_STORE=postgres` in multi-replica
  deployments; the default in-memory store is per-replica.
- **Sessions:** UI sessions are cookie-based; any replica can validate
  them (shared `UI_SESSION_SECRET`), so no stickiness is needed there
  either.
- **Workers:** queue/engine workers are stateless against the DB/engine
  and scale horizontally today. Webhook delivery and approval dispatch
  already run as separate worker processes.

## Verification

`test/multi-replica-sse.test.ts` boots two API instances against one
database: a session created on replica A streams an event (inserted as
a B-connected worker would) to a subscriber on replica B.
