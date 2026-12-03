# Verification

> Status: proposed v0.1. Validate against implementation as it evolves.

## Test pyramid
- Unit: domain rules and transitions with deterministic fixtures.
- Integration: actual adapters, persistence or protocol boundaries.
- End-to-end: a minimal Agent Server deployment using the runtime and engine.
- Fault injection: restart, disconnect, duplicate delivery and overload.
- Security: adversarial inputs, denied access and resource limits.

A change is complete when its contract, tests, documentation and known limitations agree. A failing correctness or security invariant blocks performance claims.

[Documentation index](../README.md)
