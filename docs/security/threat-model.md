# Threat model

## Assets

- API keys and secret references
- tenant conversations, messages, sessions, and run state
- execution journals
- model provider and tool credentials
- tool side effects (payments, orders, notifications)

## Boundaries

- Public API to server
- Server to PostgreSQL
- Server/worker to execution engine
- Worker to model providers
- Worker to HTTP/MCP tools

## Threats and controls

| Threat | Control |
|---|---|
| Cross-tenant reads/writes | Server-side tenant resolution; tenant-scoped queries; tests |
| Stolen API key | Hashed keys, revocation/rotation, rate limits |
| Secret leakage in logs/events | `redactSecrets` before logging/event persistence; values resolved only at execution time |
| SSRF through HTTP tools | `assertSafeToolUrl`; block localhost/private/link-local ranges |
| Prompt injection via tool output | tool results wrapped as `trust: "untrusted"`; runtime treats as data |
| Unauthorized tools | required grants and approval policy |
| Replay side effects | engine step journal and fencing; tool idempotency at provider |
| Duplicate requests | scoped idempotency keys |
| Runaway usage | budgets, rate limits, body limits |
| Duplicate external effects | tool-effect ledger, provider idempotency, approvals |
| Provider outage | timeout, bounded retries, circuit breaker, optional fallback |
| Orphaned run after API crash | transactional run + outbox row; dispatcher with idempotent submit |
| Cross-tenant run lease | per-tenant engine deployments; tenant-scoped credentials |
| Duplicate child/session work | deterministic child session IDs; engine child fencing |
| Missing engine audit after worker loss | engine event projector into `engine_run_events` |
| Stale run projection | engine status reconciler |

## Assumptions

- The server does not sandbox model or tool providers.
- The engine does not provide exactly-once external effects.
- TLS terminates at the deployment edge or ingress.
- Secret references are resolved only in worker/process scope.
