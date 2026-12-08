import type { WebSearchProviderCapabilities, WebSearchProviderId } from "./contracts.js";

export interface WebSearchProviderPreset {
  id: WebSearchProviderId;
  name: string;
  defaultBaseUrl: string;
  capabilities: WebSearchProviderCapabilities;
}

export const WEB_SEARCH_PROVIDER_PRESETS: Readonly<Record<WebSearchProviderId, WebSearchProviderPreset>> = {
  tavily: {
    id: "tavily",
    name: "Tavily",
    defaultBaseUrl: "https://api.tavily.com",
    capabilities: {
      safeSearch: true,
      freshness: true,
      domainFilters: true,
      richSnippets: false,
      tokenBudgetedContext: false,
    },
  },
  brave: {
    id: "brave",
    name: "Brave Search",
    defaultBaseUrl: "https://api.search.brave.com",
    capabilities: {
      safeSearch: true,
      freshness: true,
      domainFilters: true,
      richSnippets: true,
      tokenBudgetedContext: true,
    },
  },
  exa: {
    id: "exa",
    name: "Exa",
    defaultBaseUrl: "https://api.exa.ai",
    capabilities: {
      safeSearch: true,
      freshness: true,
      domainFilters: true,
      richSnippets: true,
      tokenBudgetedContext: false,
    },
  },
};

export const WEB_SEARCH_PROVIDER_IDS = Object.keys(WEB_SEARCH_PROVIDER_PRESETS) as WebSearchProviderId[];

export function isWebSearchProviderId(value: unknown): value is WebSearchProviderId {
  return typeof value === "string" && value in WEB_SEARCH_PROVIDER_PRESETS;
}
