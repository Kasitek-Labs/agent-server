# Verification and roadmap

> Status: proposed v0.1. Validate against implementation as it evolves.

Start with create/publish/run/status through one API and worker; integrate the minimal engine and runtime. Add tools, conversations and knowledge; add failure reconciliation and SSE; then permissions, tenant boundaries, webhooks and configurable infrastructure. Every slice is runnable via a reference client; do not build a full UI before the API contract works.

## Test pyramid
- Unit: domain rules and transitions with deterministic fixtures.
- Integration: actual adapters, persistence or protocol boundaries.
- End-to-end: a minimal Agent Server deployment using the runtime and engine.
- Fault injection: restart, disconnect, duplicate delivery and overload.
- Security: adversarial inputs, denied access and resource limits.
- Benchmark: regression comparison against a pinned baseline.

A slice is complete when its contract, tests, documentation and known limitations agree. Larger load tests run outside noisy PR environments. A failing correctness or security invariant blocks performance claims.

[Documentation index](../README.md)
