# SLOs, metrics, and alerts

## Metrics

`GET /metrics` exposes:

- `kasitek_http_requests_total`, `kasitek_http_errors_total`,
  `kasitek_http_duration_ms_sum`, `kasitek_http_active_requests`
- `kasitek_http_rate_limited_total`, `kasitek_http_quota_rejected_total`,
  `kasitek_http_busy_total`
- `kasitek_runs_total{status}`, `kasitek_queue_depth`,
  `kasitek_queue_oldest_pending_seconds`, `kasitek_expired_leases`,
  `kasitek_dead_jobs`
- `kasitek_pending_approvals`
- `kasitek_tool_effects{status}`, `kasitek_tool_effect_*_total`
- `kasitek_provider_requests_total`, `kasitek_provider_failures_total`,
  `kasitek_provider_timeouts_total`, `kasitek_provider_retries_total`,
  `kasitek_provider_circuit_opens_total`, `kasitek_provider_fallbacks_total`
- `kasitek_sse_connections`
- `kasitek_conversations`, `kasitek_sessions`

## SLO targets (starting point)

| SLO | Target |
|---|---|
| API availability | 99.9% of non-5xx responses |
| API latency | p95 < 500 ms for reads, p95 < 1 s for writes |
| Queue age | p95 < 60 s |
| Run completion | 99% of accepted runs reach terminal state |
| Approval resolution | p95 < 30 s from decision |
| SSE reconnect | replay gap = 0 events |

## Dashboards

Import `ops/grafana-dashboard.json` for API latency/errors, queue depth and age,
dead jobs, approvals, runs by status, provider failures, tool effects, and SSE
connections. Alert rules live in `ops/prometheus-alerts.yml`.

## Alert rules

- `kasitek_queue_oldest_pending_seconds > 300` for 10m.
- `kasitek_expired_leases > 0` for 5m.
- `kasitek_dead_jobs > 0` for 5m.
- `kasitek_pending_approvals` increasing for 15m.
- `rate(kasitek_http_errors_total[5m]) / rate(kasitek_http_requests_total[5m]) > 0.02`.
- `kasitek_provider_requests_total`, `kasitek_provider_failures_total`,
  `kasitek_provider_timeouts_total`, `kasitek_provider_retries_total`,
  `kasitek_provider_circuit_opens_total`, `kasitek_provider_fallbacks_total`
- `kasitek_sse_connections` drops to zero while clients are connected.
- `kasitek_http_rate_limited_total` or `kasitek_http_quota_rejected_total` spiking.
- Provider failure/timeout rate above 5% or circuit opens increasing.

## Traces

Set `OTEL_TRACES=otlp` and `OTEL_EXPORTER_OTLP_ENDPOINT`. Optional settings:

- `OTEL_EXPORTER_OTLP_HEADERS` — comma-separated `key=value` exporter headers.
- `OTEL_SERVICE_NAME` — resource service name.
- `OTEL_TRACES_SAMPLER` — `always_on` (default), `always_off`, or `traceidratio`.
- `OTEL_TRACES_SAMPLER_ARG` — ratio for `traceidratio`, `0..1`.

The API creates a `traceparent`, writes it into the run input, and the
worker/runtime continue the same trace. Engine submissions carry the traceparent
in the execution input.
