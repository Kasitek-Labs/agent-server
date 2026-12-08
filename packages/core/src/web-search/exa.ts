import type {
  WebSearchInput,
  WebSearchProvider,
  WebSearchProviderConfig,
  WebSearchProviderResult,
  WebSearchResult,
} from "./contracts.js";
import { arrayValue, fetchJson, numberValue, objectValue, stringValue, trimSnippet } from "./http.js";

function baseUrl(config: WebSearchProviderConfig): string {
  return (config.baseUrl || "https://api.exa.ai").replace(/\/+$/, "");
}

function startPublishedDate(freshness: WebSearchInput["freshness"]): string | undefined {
  if (!freshness) return undefined;
  const days = { day: 1, week: 7, month: 30, year: 365 }[freshness];
  const date = new Date(Date.now() - days * 86_400_000);
  return date.toISOString();
}

function resultsFrom(body: unknown, maxSnippetChars: number): WebSearchResult[] {
  const data = objectValue(body);
  return arrayValue(data.results)
    .map((entry): WebSearchResult | undefined => {
      const row = objectValue(entry);
      const url = stringValue(row.url);
      if (!url) return undefined;
      const highlights = arrayValue(row.highlights)
        .map((value) => stringValue(value))
        .filter(Boolean);
      const snippet = highlights.join(" ") || stringValue(row.summary) || stringValue(row.text);
      return {
        title: stringValue(row.title) || url,
        url,
        snippet: trimSnippet(snippet, maxSnippetChars),
        ...(stringValue(row.publishedDate) ? { publishedAt: stringValue(row.publishedDate) } : {}),
        ...(numberValue(row.score) !== undefined ? { score: numberValue(row.score) } : {}),
        provider: "exa",
      };
    })
    .filter((entry): entry is WebSearchResult => entry !== undefined);
}

export class ExaSearchProvider implements WebSearchProvider {
  readonly id = "exa" as const;
  readonly displayName = "Exa";
  readonly defaultBaseUrl = "https://api.exa.ai";
  readonly capabilities = {
    safeSearch: true,
    freshness: true,
    domainFilters: true,
    richSnippets: true,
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
          type: "auto",
          numResults: input.limit,
          moderation: input.safeSearch,
          contents: {
            highlights: true,
            livecrawl: input.freshness === "day" || input.freshness === "week" ? "always" : "auto",
          },
          ...(input.includeDomains?.length ? { includeDomains: [...input.includeDomains] } : {}),
          ...(input.excludeDomains?.length ? { excludeDomains: [...input.excludeDomains] } : {}),
          ...(startPublishedDate(input.freshness)
            ? { startPublishedDate: startPublishedDate(input.freshness) }
            : {}),
        }),
      },
    );
    return { results: resultsFrom(response.body, input.maxSnippetChars), raw: response.body };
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
          type: "auto",
          numResults: 1,
          contents: { highlights: true },
        }),
      },
    );
    return { resultCount: resultsFrom(response.body, 800).length, latencyMs: Date.now() - started };
  }
}
