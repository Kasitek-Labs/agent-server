# End-to-end execution

> Status: proposed v0.1. Validate against implementation as it evolves.

Example: A client application submits “Do you have platters for eight people?” with a request key. The API authorizes and pins the deployment version. It commits the application run and a submission record (candidate transactional outbox), returns a run ID, then submits idempotent work to the engine.

A worker receives the workload, obtains scoped definition and history, and runs the agent library. The runtime retrieves relevant context, calls the model, authorizes tools and produces an outcome. The engine commits durable progress; the application persists its result projection and delivers status and events to the client application.

Design reconciliation for a crash between application commit and engine submission, and between engine completion and application projection. Streaming text is provisional until the final result is committed; in multi-replica deployments, worker token deltas reach the client's API replica through an ephemeral event relay (such as Redis Pub/Sub), while a single-node deployment can relay in-process. Do not assume both databases share a transaction.

## Diagram

![End-to-end execution](../diagrams/05-run-sequence.svg)

[Editable Mermaid source](../diagrams/05-run-sequence.mmd) · [Documentation index](../README.md)
