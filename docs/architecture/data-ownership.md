# Data ownership

> Status: proposed v0.1. Validate against implementation as it evolves.

| Data | Authority |
|---|---|
| Agents, deployments, tenants and grants | Agent Server |
| Conversation history and public run projection | Agent Server |
| Execution progress, attempts, retries and timers | Execution Engine |
| Knowledge documents and indexes | Application-managed capability provider |
| Semantic memory | Scoped memory provider |
| Application domain records and billing | Consuming host application |

Redis is optional and non-authoritative for durable records. Workers use scoped repositories or interfaces; the engine does not query application tables. Keep secret references separate from secret values. Define retention, deletion, migration and backup policies per store, and reconciliation for derived views.

## Diagram

![Data ownership](../diagrams/06-data-ownership.svg)

[Editable Mermaid source](../diagrams/06-data-ownership.mmd) · [Documentation index](../README.md)
