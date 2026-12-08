import type {
  WebSearchInput,
  WebSearchProvider,
  WebSearchProviderConfig,
  WebSearchProviderResult,
  WebSearchResult,
} from "./contracts.js";
import {
  arrayValue,
  fetchJson,
  numberValue,
  objectValue,
  stringValue,
  trimSnippet,
} from "./http.js";

function baseUrl(config: WebSearchProviderConfig): string {
  return (config.baseUrl || "https://api.tavily.com").replace(/\/+$/, "");
}

function resultsFrom(body: unknown, maxSnippetChars: number): WebSearchResult[] {
  const data = objectValue(body);
  return arrayValue(data.results)
    .map((entry): WebSearchResult | undefined => {
      const row = objectValue(entry);
      const url = stringValue(row.url);
      if (!url) return undefined;
      return {
        title: stringValue(row.title) || url,
        url,
        snippet: trimSnippet(stringValue(row.content), maxSnippetChars),
        ...(stringValue(row.published_date)
          ? { publishedAt: stringValue(row.published_date) }
          : {}),
        ...(numberValue(row.score) !== undefined ? { score: numberValue(row.score) } : {}),
        provider: "tavily",
      };
    })
    .filter((entry): entry is WebSearchResult => entry !== undefined);
}

export class TavilySearchProvider implements WebSearchProvider {
  readonly id = "tavily" as const;
  readonly displayName = "Tavily";
  readonly defaultBaseUrl = "https://api.tavily.com";
  readonly capabilities = {
    safeSearch: true,
    freshness: true,
    domainFilters: true,
    richSnippets: false,
    tokenBudgetedContext: false,
  };

  constructor(private readonly fetchImpl: typeof fetch = fetch) {}

  async search(
    input: WebSearchInput,
    config: WebSearchProviderConfig,
  ): Promise<WebSearchProviderResult> {
    const response = await fetchJson(
      this.fetchImpl,
      `${baseUrl(config)}/search`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${config.apiKey}`,
        },
        body: JSON.stringify({
          query: input.query,
          search_depth: "basic",
          include_answer: false,
          include_raw_content: false,
          include_published_date: true,
          max_results: input.limit,
          safe_search: input.safeSearch,
          ...(input.freshness ? { time_range: input.freshness } : {}),
          ...(input.includeDomains?.length ? { include_domains: [...input.includeDomains] } : {}),
          ...(input.excludeDomains?.length ? { exclude_domains: [...input.excludeDomains] } : {}),
        }),
      },
    );
    const data = objectValue(response.body);
    return {
      results: resultsFrom(response.body, input.maxSnippetChars),
      ...(stringValue(data.request_id) ? { requestId: stringValue(data.request_id) } : {}),
      raw: response.body,
    };
  }

  async test(config: WebSearchProviderConfig): Promise<{ resultCount: number; latencyMs: number }> {
    const started = Date.now();
    const response = await fetchJson(
      this.fetchImpl,
      `${baseUrl(config)}/search`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${config.apiKey}`,
        },
        body: JSON.stringify({
          query: "Kasitek",
          search_depth: "basic",
          include_answer: false,
          max_results: 1,
        }),
      },
      10_000,
    );
    return { resultCount: resultsFrom(response.body, 800).length, latencyMs: Date.now() - started };
  }
}
