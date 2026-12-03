# Deployment topology

> Status: proposed v0.1. Validate against implementation as it evolves.

A candidate single-machine deployment includes the API, Node.js workers, independent Rust engine service and application PostgreSQL. Optional Redis supports ephemeral caching, rate limits and cross-replica SSE live event fanout when stateless API replicas scale separately from worker processes (a minimal single-node deployment can use in-process pub/sub without Redis); vector, object and secrets providers can be configured. Engine storage is separately owned even if a shared database host is used with distinct credentials and schemas or databases.

Scale API replicas, worker processes and engine instances independently subject to each subsystem’s guarantees. Stateless API handlers must not require local sessions. Workers load pinned configurations through scoped access. Publish health checks, migrations, graceful shutdown and backup/restore procedures once implemented.

Docker Compose is the initial self-hosting target. Kubernetes and external service providers are later options; the exact required dependencies and high-availability topology remain undecided.

## Diagram

![Deployment topology](../diagrams/03-deployment.svg)

[Editable Mermaid source](../diagrams/03-deployment.mmd) · [Documentation index](../README.md)
