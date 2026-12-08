# Component architecture

> Status: proposed v0.1. Validate against implementation as it evolves.

| Module | Responsibility |
|---|---|
| Identity and policy | Authenticate callers, resolve tenant and enforce grants |
| Registry | Agent definitions, drafts and immutable versions |
| Capability management | Configure tools, knowledge and secret references |
| Conversations | Own application sessions and message history |
| Run management | Accept, cancel, query and approve runs |
| Event delivery | Expose SSE, webhooks and resumable status where supported |
| Observability | Correlated logs, traces, metrics and audit records |
| Worker integration | Deliver scoped configuration and receive results |

Start as a modular application, not a fleet of microservices. Separate the worker process for execution and scaling. The API and workers share explicit contracts; database access remains under application ownership.

## Diagram

![Component architecture](../diagrams/02-components.svg)

[Editable Mermaid source](../diagrams/02-components.mmd) · [Documentation index](../README.md)

## Web search

`packages/core/src/web-search` owns the provider-neutral search and fetch
surface. It has three adapters (Tavily, Brave, Exa), a provider registry,
tenant settings/credentials, search/fetch caches, usage quotas, SSRF-safe page
fetching, and the `web_search` / `web_fetch` built-in tools.

The workspace has a default provider. Each agent can override it with
`webSearchProvider`. Each provider has its own encrypted credential, so tenants
can save all three and switch without re-entry. Search
results are normalized before they reach the model; page content is wrapped as
untrusted reference material.
