import type {
  WebSearchInput,
  WebSearchProvider,
  WebSearchProviderConfig,
  WebSearchProviderResult,
  WebSearchResult,
} from "./contracts.js";
import { WebSearchProviderError, arrayValue, fetchJson, objectValue, stringValue, trimSnippet } from "./http.js";

function baseUrl(config: WebSearchProviderConfig): string {
  return (config.baseUrl || "https://api.search.brave.com").replace(/\/+$/, "");
}

function safeSearch(input: boolean): "strict" | "off" {
  return input ? "strict" : "off";
}

function freshness(input: WebSearchInput["freshness"]): string | undefined {
  return input ? { day: "pd", week: "pw", month: "pm", year: "py" }[input] : undefined;
}

function domainQuery(input: WebSearchInput): string {
  const parts = [input.query];
  for (const domain of input.includeDomains ?? []) parts.push(`site:${domain}`);
  for (const domain of input.excludeDomains ?? []) parts.push(`-site:${domain}`);
  return parts.join(" ");
}

function contextResults(body: unknown, maxSnippetChars: number): WebSearchResult[] {
  const data = objectValue(body);
  const sources = objectValue(data.sources);
  return arrayValue(objectValue(data.grounding).generic)
    .map((entry): WebSearchResult | undefined => {
      const row = objectValue(entry);
      const url = stringValue(row.url);
      if (!url) return undefined;
      const source = objectValue(sources[url]);
      const snippets = arrayValue(row.snippets)
        .map((snippet) => stringValue(snippet))
        .filter(Boolean);
      const fetchedAt = stringValue(source.fetched_content_timestamp) || stringValue(source.page_age);
      return {
        title: stringValue(row.title) || url,
        url,
        snippet: trimSnippet(snippets.join(" "), maxSnippetChars),
        ...(fetchedAt ? { publishedAt: fetchedAt } : {}),
        provider: "brave",
      };
    })
    .filter((entry): entry is WebSearchResult => entry !== undefined);
}

function webResults(body: unknown, maxSnippetChars: number): WebSearchResult[] {
  const data = objectValue(body);
  return arrayValue(objectValue(data.web).results)
    .map((entry): WebSearchResult | undefined => {
      const row = objectValue(entry);
      const url = stringValue(row.url);
      if (!url) return undefined;
      const extra = arrayValue(row.extra_snippets)
        .map((snippet) => stringValue(snippet))
        .filter(Boolean);
      const snippet = [stringValue(row.description), ...extra].filter(Boolean).join(" ");
      const age = stringValue(row.page_age) || stringValue(row.age);
      return {
        title: stringValue(row.title) || url,
        url,
        snippet: trimSnippet(snippet, maxSnippetChars),
        ...(age ? { publishedAt: age } : {}),
        provider: "brave",
      };
    })
    .filter((entry): entry is WebSearchResult => entry !== undefined);
}

export class BraveSearchProvider implements WebSearchProvider {
  readonly id = "brave" as const;
  readonly displayName = "Brave Search";
  readonly defaultBaseUrl = "https://api.search.brave.com";
  readonly capabilities = {
    safeSearch: true,
    freshness: true,
    domainFilters: true,
    richSnippets: true,
    tokenBudgetedContext: true,
  };

  constructor(private readonly fetchImpl: typeof fetch = fetch) {}

  async search(
    input: WebSearchInput,
    config: WebSearchProviderConfig,
  ): Promise<WebSearchProviderResult> {
    try {
      return await this.searchContext(input, config);
    } catch (error) {
      if (
        error instanceof WebSearchProviderError &&
        (error.code === "WEB_SEARCH_OPTION_NOT_IN_PLAN" || error.status === 400)
      ) {
        return this.searchWeb(input, config);
      }
      throw error;
    }
  }

  private async searchContext(
    input: WebSearchInput,
    config: WebSearchProviderConfig,
  ): Promise<WebSearchProviderResult> {
    const response = await fetchJson(
      this.fetchImpl,
      `${baseUrl(config)}/res/v1/llm/context`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          "x-subscription-token": config.apiKey,
        },
        body: JSON.stringify({
          q: domainQuery(input),
          count: input.limit,
          maximum_number_of_urls: input.limit,
          maximum_number_of_tokens: config.contextTokens,
          safesearch: safeSearch(input.safeSearch),
          ...(freshness(input.freshness) ? { freshness: freshness(input.freshness) } : {}),
          enable_source_metadata: true,
        }),
      },
    );
    return { results: contextResults(response.body, input.maxSnippetChars), raw: response.body };
  }

  private async searchWeb(
    input: WebSearchInput,
    config: WebSearchProviderConfig,
  ): Promise<WebSearchProviderResult> {
    const params = new URLSearchParams({
      q: domainQuery(input),
      count: String(input.limit),
      safesearch: safeSearch(input.safeSearch),
      extra_snippets: "true",
    });
    const fresh = freshness(input.freshness);
    if (fresh) params.set("freshness", fresh);
    const response = await fetchJson(
      this.fetchImpl,
      `${baseUrl(config)}/res/v1/web/search?${params.toString()}`,
      {
        headers: {
          accept: "application/json",
          "x-subscription-token": config.apiKey,
        },
      },
    );
    return { results: webResults(response.body, input.maxSnippetChars), raw: response.body };
  }

  async test(config: WebSearchProviderConfig): Promise<{ resultCount: number; latencyMs: number }> {
    const started = Date.now();
    const response = await fetchJson(
      this.fetchImpl,
      `${baseUrl(config)}/res/v1/web/search?q=Kasitek&count=1`,
      {
        headers: {
          accept: "application/json",
          "x-subscription-token": config.apiKey,
        },
      },
    );
    return { resultCount: webResults(response.body, 800).length, latencyMs: Date.now() - started };
  }
}
