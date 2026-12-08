import type { ToolDefinition } from "@kasitek/agent-runtime";

export type WebSearchProviderId = "tavily" | "brave" | "exa";

export interface WebSearchSettings {
  tenantId: string;
  provider: WebSearchProviderId;
  enabled: boolean;
  defaultLimit: number;
  maxLimit: number;
  searchContextTokens: number;
  maxSnippetChars: number;
  safeSearch: boolean;
  allowedDomains: string[];
  blockedDomains: string[];
  dailySearchQuota: number;
  dailyFetchQuota: number;
  cacheTtlSeconds: number;
  fetchCacheTtlSeconds: number;
}

export interface WebSearchCredential {
  provider: WebSearchProviderId;
  apiKey: string;
  baseUrl?: string;
}

export interface MaskedWebSearchCredential {
  provider: WebSearchProviderId;
  hasApiKey: boolean;
  baseUrl?: string;
}

export interface WebSearchProviderCapabilities {
  safeSearch: boolean;
  freshness: boolean;
  domainFilters: boolean;
  richSnippets: boolean;
  tokenBudgetedContext: boolean;
}

export interface WebSearchInput {
  query: string;
  limit: number;
  freshness?: "day" | "week" | "month" | "year";
  includeDomains?: readonly string[];
  excludeDomains?: readonly string[];
  safeSearch: boolean;
  contextTokens: number;
  maxSnippetChars: number;
}

export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
  publishedAt?: string;
  score?: number;
  provider: WebSearchProviderId;
}

export interface WebSearchProviderResult {
  results: WebSearchResult[];
  requestId?: string;
  raw?: unknown;
}

export interface WebSearchProviderConfig {
  apiKey: string;
  baseUrl?: string;
  safeSearch: boolean;
  contextTokens: number;
}

export interface WebSearchProvider {
  readonly id: WebSearchProviderId;
  readonly displayName: string;
  readonly defaultBaseUrl: string;
  readonly capabilities: WebSearchProviderCapabilities;
  search(input: WebSearchInput, config: WebSearchProviderConfig): Promise<WebSearchProviderResult>;
  test(config: WebSearchProviderConfig): Promise<{ resultCount: number; latencyMs: number }>;
}

export interface WebFetchResult {
  url: string;
  finalUrl: string;
  title?: string;
  content: string;
  contentType?: string;
  contentHash: string;
  truncated: boolean;
  fetchedAt: string;
  cached: boolean;
}

export interface WebSearchServiceOptions {
  fetchImpl?: typeof fetch;
  now?: () => number;
  extraction?: (html: string, url: string) => Promise<{ title?: string; content: string }>;
  fetchPage?: typeof import("./fetch.js").fetchPage;
}

export interface WebSearchToolOptions {
  service: WebSearchServicePort;
  tenantId: string;
}

export interface WebSearchServicePort {
  search(
    tenantId: string,
    input: {
      query: string;
      limit?: number;
      freshness?: "day" | "week" | "month" | "year";
      includeDomains?: readonly string[];
      excludeDomains?: readonly string[];
      provider?: WebSearchProviderId;
    },
  ): Promise<{
    query: string;
    provider: WebSearchProviderId;
    cached: boolean;
    tookMs: number;
    results: WebSearchResult[];
    text: string;
  }>;
  fetch(
    tenantId: string,
    input: { url: string; maxChars?: number; format?: "text" | "markdown" },
  ): Promise<WebFetchResult>;
  sessionWebCallCount?(tenantId: string, sessionId: string): Promise<number>;
}

export type WebSearchTool = ToolDefinition;
