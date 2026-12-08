# 0007 — Web search and page fetch

## Status

Accepted.

## Context

Agents need live web information and citable sources. Provider-native search is inconsistent across the models this server supports, and the product switches models per session. A first-party capability must work with every model and fit the existing tool catalog, approvals, transcript, quotas, and activity timeline.

## Decision

- Ship **Tavily**, **Brave Search**, and **Exa** as first-class search providers.
- Store one encrypted credential per provider; the workspace sets a default provider.
- Each agent can override the provider with `webSearchProvider`, using the shared workspace keys.
- No automatic cross-provider fallback in this release.
- Expose two built-in tools: `web_search` and `web_fetch`.
- `web_search` returns normalized results plus a compact numbered text block for the model.
- `web_fetch` extracts page content and wraps it in an explicit untrusted-content boundary.
- Store cited sources in the final assistant message’s `metadata.sources`.
- Enforce tenant quotas, cache TTLs, snippet/context caps, SSRF protection, and approval policy.
- Brave prefers the LLM Context endpoint when the plan includes `llm_context`; otherwise it falls back to Web Search.

## Consequences

- Search behavior is consistent across model providers.
- Tenants can save all three keys and switch the workspace default without re-entering them.
- Different agents can use different providers while sharing the same keys.
- Web content is treated as untrusted input, not instructions.
- Provider adapters are isolated; adding another provider later is a new adapter, not a rewrite.
- No keyless DuckDuckGo fallback: missing credentials produce a clear error instead of silent scraping.
