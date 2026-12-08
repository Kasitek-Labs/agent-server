import type { WebSearchProvider, WebSearchProviderId } from "./contracts.js";
import { BraveSearchProvider } from "./brave.js";
import { ExaSearchProvider } from "./exa.js";
import { TavilySearchProvider } from "./tavily.js";

export function createWebSearchProvider(
  id: WebSearchProviderId,
  fetchImpl: typeof fetch = fetch,
): WebSearchProvider {
  switch (id) {
    case "tavily":
      return new TavilySearchProvider(fetchImpl);
    case "brave":
      return new BraveSearchProvider(fetchImpl);
    case "exa":
      return new ExaSearchProvider(fetchImpl);
  }
}
