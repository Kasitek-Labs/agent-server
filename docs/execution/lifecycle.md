# Run lifecycle

> Status: proposed v0.1. Validate against implementation as it evolves.

Public run states include accepted, queued, running, waiting, retrying and terminal completed, failed or cancelled. These are projections of durable engine state, not an independent scheduler. Application acceptance and engine acceptance may occur at different times; distinguish them clearly.

Cancellation is requested until confirmed by the engine. Reconciliation repairs stale projections and replays committed events using stable IDs where supported. Repeated submissions with the same scoped request key must resolve to the original run or a documented conflict.

Test duplicate submission, interrupted dispatch, late events, cancellation races and engine restart. Define a state mapping and event ordering guarantees before exposing a stable API.

## Diagram

![Run lifecycle](../diagrams/08-lifecycle.svg)

[Editable Mermaid source](../diagrams/08-lifecycle.mmd) · [Documentation index](../README.md)
