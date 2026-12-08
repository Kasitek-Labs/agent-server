import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import { BraveSearchProvider } from "../packages/core/src/web-search/brave.js";
import { ExaSearchProvider } from "../packages/core/src/web-search/exa.js";
import { TavilySearchProvider } from "../packages/core/src/web-search/tavily.js";
import { WebSearchService, WebSearchError } from "../packages/core/src/web-search/service.js";
import { getWebSearchSettings } from "../packages/core/src/web-search/settings.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for web search tests");

let db: Database;

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
});

beforeEach(async () => {
  await resetDatabase(db);
  await seedIdentity(db, {
    tenantId: "tenant-web",
    principalId: "principal-web",
    apiKey: "web-key",
  });
});

afterAll(async () => {
  if (db) await db.pool.end();
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("web search provider adapters", () => {
  it("maps Tavily results and request options", async () => {
    let seen: Record<string, unknown> = {};
    const adapter = new TavilySearchProvider(async (_url, init) => {
      seen = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return jsonResponse({
        request_id: "req-1",
        results: [
          {
            title: "PostgreSQL 18",
            url: "https://postgresql.org/18",
            content: "PostgreSQL 18 is available.",
            published_date: "2026-09-25",
            score: 0.94,
          },
        ],
      });
    });
    const result = await adapter.search(
      {
        query: "postgres 18",
        limit: 3,
        freshness: "month",
        includeDomains: ["postgresql.org"],
        safeSearch: true,
        contextTokens: 4096,
        maxSnippetChars: 800,
      },
      { apiKey: "tvly-test", safeSearch: true, contextTokens: 4096 },
    );
    expect(seen).toMatchObject({
      query: "postgres 18",
      search_depth: "basic",
      include_answer: false,
      include_raw_content: false,
      include_published_date: true,
      max_results: 3,
      safe_search: true,
      time_range: "month",
      include_domains: ["postgresql.org"],
    });
    expect(result.results).toEqual([
      {
        title: "PostgreSQL 18",
        url: "https://postgresql.org/18",
        snippet: "PostgreSQL 18 is available.",
        publishedAt: "2026-09-25",
        score: 0.94,
        provider: "tavily",
      },
    ]);
    expect(result.requestId).toBe("req-1");
  });

  it("maps Brave LLM Context results and falls back to Web Search", async () => {
    let lastBody: Record<string, unknown> = {};
    const adapter = new BraveSearchProvider(async (_url, init) => {
      lastBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return jsonResponse({
        grounding: {
          generic: [
            {
              url: "https://example.com/guide",
              title: "Guide",
              snippets: ["First chunk", "Second chunk"],
            },
          ],
        },
        sources: {
          "https://example.com/guide": { fetched_content_timestamp: "2026-12-01T00:00:00Z" },
        },
      });
    });
    const result = await adapter.search(
      {
        query: "agent guide",
        limit: 2,
        freshness: "week",
        safeSearch: true,
        contextTokens: 2048,
        maxSnippetChars: 800,
      },
      { apiKey: "brave-test", safeSearch: true, contextTokens: 2048 },
    );
    expect(lastBody).toMatchObject({
      q: "agent guide",
      count: 2,
      maximum_number_of_tokens: 2048,
      maximum_number_of_urls: 2,
      safesearch: "strict",
      freshness: "pw",
    });
    expect(result.results[0]).toMatchObject({
      title: "Guide",
      url: "https://example.com/guide",
      snippet: "First chunk Second chunk",
      publishedAt: "2026-12-01T00:00:00Z",
      provider: "brave",
    });

    let fallbackCalls = 0;
    const fallback = new BraveSearchProvider(async () => {
      fallbackCalls += 1;
      if (fallbackCalls === 1) return jsonResponse({ error: "OPTION_NOT_IN_PLAN" }, 400);
      return jsonResponse({
        web: {
          results: [
            {
              title: "Fallback",
              url: "https://example.com/fallback",
              description: "Web search fallback",
              page_age: "2026-12-02",
            },
          ],
        },
      });
    });
    const fallbackResult = await fallback.search(
      {
        query: "fallback",
        limit: 1,
        safeSearch: false,
        contextTokens: 1024,
        maxSnippetChars: 800,
      },
      { apiKey: "brave-test", safeSearch: false, contextTokens: 1024 },
    );
    expect(fallbackResult.results[0]).toMatchObject({
      title: "Fallback",
      url: "https://example.com/fallback",
      snippet: "Web search fallback",
      provider: "brave",
    });
  });

  it("maps Exa results with moderation and livecrawl options", async () => {
    let seen: Record<string, unknown> = {};
    const adapter = new ExaSearchProvider(async (_url, init) => {
      seen = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return jsonResponse({
        results: [
          {
            title: "Semantic result",
            url: "https://example.com/semantic",
            highlights: ["Relevant excerpt"],
            publishedDate: "2026-12-03",
            score: 0.88,
          },
        ],
      });
    });
    const result = await adapter.search(
      {
        query: "pages like this",
        limit: 2,
        freshness: "day",
        safeSearch: true,
        contextTokens: 4096,
        maxSnippetChars: 800,
      },
      { apiKey: "exa-test", safeSearch: true, contextTokens: 4096 },
    );
    expect(seen).toMatchObject({
      query: "pages like this",
      type: "auto",
      numResults: 2,
      moderation: true,
      contents: { highlights: true, livecrawl: "always" },
    });
    expect(result.results[0]).toMatchObject({
      title: "Semantic result",
      url: "https://example.com/semantic",
      snippet: "Relevant excerpt",
      provider: "exa",
    });
  });
});

describe("web search service", () => {
  it("caches searches, scopes the cache by provider, and enforces quotas", async () => {
    let calls = 0;
    let seenBody: Record<string, unknown> = {};
    const service = new WebSearchService(db, "test-secret", {
      fetchImpl: async (_url, init) => {
        calls += 1;
        seenBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return jsonResponse({
          results: [
            {
              title: "Result",
              url: "https://example.com/result",
              content: "Result content",
            },
          ],
        });
      },
    });
    await service.save("tenant-web", {
      provider: "tavily",
      apiKey: "tvly-test",
      enabled: true,
      defaultLimit: 2,
      maxLimit: 5,
      dailySearchQuota: 2,
      allowedDomains: ["example.com"],
    });

    const first = await service.search("tenant-web", { query: "cache me" });
    expect(first.cached).toBe(false);
    expect(first.results).toHaveLength(1);
    expect(seenBody).toMatchObject({ max_results: 2, include_domains: ["example.com"] });

    const second = await service.search("tenant-web", { query: "cache me" });
    expect(second.cached).toBe(true);
    expect(calls).toBe(1);

    await service.search("tenant-web", { query: "second query" });
    expect(calls).toBe(2);
    await expect(service.search("tenant-web", { query: "third query" })).rejects.toMatchObject({
      code: "WEB_SEARCH_QUOTA_EXCEEDED",
    });

    const settings = await getWebSearchSettings(db, "tenant-web");
    expect(settings.provider).toBe("tavily");
    expect(settings.allowedDomains).toEqual(["example.com"]);
  });

  it("stores independent provider keys and switches without re-entry", async () => {
    const service = new WebSearchService(db, "test-secret");
    await service.save("tenant-web", {
      provider: "tavily",
      apiKey: "tvly-test",
      enabled: true,
    });
    await service.save("tenant-web", { provider: "brave", apiKey: "brave-test" });
    await service.save("tenant-web", { provider: "exa", apiKey: "exa-test" });
    const view = await service.masked("tenant-web");
    expect(view.settings.provider).toBe("exa");
    expect(view.providers.map((provider) => [provider.id, provider.hasApiKey])).toEqual([
      ["tavily", true],
      ["brave", true],
      ["exa", true],
    ]);
    const afterDelete = await service.deleteCredential("tenant-web", "exa");
    expect(afterDelete.settings.enabled).toBe(false);
    expect(afterDelete.providers.find((provider) => provider.id === "exa")?.hasApiKey).toBe(false);
    expect(afterDelete.providers.find((provider) => provider.id === "tavily")?.hasApiKey).toBe(true);
  });

  it("tests the saved provider key", async () => {
    const service = new WebSearchService(db, "test-secret", {
      fetchImpl: async () =>
        jsonResponse({
          results: [{ title: "Kasitek", url: "https://example.com/kasitek", content: "ok" }],
        }),
    });
    await service.save("tenant-web", {
      provider: "tavily",
      apiKey: "tvly-test",
      enabled: true,
    });
    const result = await service.test("tenant-web");
    expect(result).toMatchObject({ ok: true, provider: "tavily", resultCount: 1 });
  });

  it("rejects disabled tenants and missing credentials", async () => {
    const service = new WebSearchService(db, "test-secret");
    await expect(service.search("tenant-web", { query: "x" })).rejects.toBeInstanceOf(
      WebSearchError,
    );
    await db.query(
      `insert into web_search_settings(tenant_id, provider, enabled)
       values ('tenant-web', 'tavily', true)`,
    );
    await expect(service.search("tenant-web", { query: "x" })).rejects.toMatchObject({
      code: "WEB_SEARCH_CREDENTIAL_MISSING",
    });
  });
});
