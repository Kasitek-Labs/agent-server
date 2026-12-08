import { createHash } from "node:crypto";
import type { Database } from "../../../db/src/db.js";
import type {
  WebFetchResult,
  WebSearchInput,
  WebSearchProvider,
  WebSearchProviderId,
  WebSearchResult,
  WebSearchServiceOptions,
  WebSearchServicePort,
  WebSearchSettings,
} from "./contracts.js";
import { createWebSearchProvider } from "./providers.js";
import { isWebSearchProviderId, WEB_SEARCH_PROVIDER_PRESETS } from "./presets.js";
import {
  deleteWebSearchCredential,
  getWebSearchCredential,
  getWebSearchSettings,
  listWebSearchCredentials,
  saveWebSearchSettings,
  webSearchUsageToday,
  type SaveWebSearchSettingsInput,
} from "./settings.js";
import { extractPage, fetchPage } from "./fetch.js";
import { WebSearchProviderError } from "./http.js";

export class WebSearchError extends Error {
  constructor(
    message: string,
    readonly code:
      | "WEB_SEARCH_NOT_CONFIGURED"
      | "WEB_SEARCH_DISABLED"
      | "WEB_SEARCH_QUOTA_EXCEEDED"
      | "WEB_SEARCH_BAD_REQUEST"
      | "WEB_SEARCH_PROVIDER_ERROR"
      | "WEB_FETCH_QUOTA_EXCEEDED"
      | "WEB_FETCH_FAILED"
      | "WEB_SEARCH_CREDENTIAL_MISSING",
  ) {
    super(message);
    this.name = "WebSearchError";
  }
}

export interface WebSearchTestInput {
  provider?: string;
  apiKey?: string;
  baseUrl?: string;
}

export interface WebSearchMaskedView {
  settings: WebSearchSettings;
  providers: Array<{
    id: WebSearchProviderId;
    name: string;
    defaultBaseUrl: string;
    baseUrl?: string;
    hasApiKey: boolean;
    capabilities: (typeof WEB_SEARCH_PROVIDER_PRESETS)[WebSearchProviderId]["capabilities"];
  }>;
  usage: { searches: number; fetches: number; bytesFetched: number };
}

function hashKey(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function providerConfig(settings: WebSearchSettings, apiKey: string, baseUrl?: string) {
  return {
    apiKey,
    ...(baseUrl ? { baseUrl } : {}),
    safeSearch: settings.safeSearch,
    contextTokens: settings.searchContextTokens,
  };
}

function unionDomains(left: readonly string[] = [], right: readonly string[] = []): string[] {
  return [...new Set([...left, ...right].map((value) => value.trim().toLowerCase()).filter(Boolean))];
}

function compactText(results: readonly WebSearchResult[], maxChars = 6_000): string {
  const lines: string[] = [];
  for (const [index, result] of results.entries()) {
    lines.push(`${index + 1}. ${result.title}`);
    if (result.snippet) lines.push(`   ${result.snippet}`);
    lines.push(`   ${result.url}`);
  }
  const text = lines.join("\n");
  return text.length > maxChars ? `${text.slice(0, Math.max(0, maxChars - 1))}…` : text;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class WebSearchService implements WebSearchServicePort {
  private readonly fetchImpl: typeof fetch;
  private readonly fetchPageImpl: typeof fetchPage;
  private readonly now: () => number;

  constructor(
    private readonly db: Database,
    private readonly secret: string,
    options: WebSearchServiceOptions = {},
  ) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.fetchPageImpl = options.fetchPage ?? fetchPage;
    this.now = options.now ?? Date.now;
  }

  private provider(id: WebSearchProviderId): WebSearchProvider {
    return createWebSearchProvider(id, this.fetchImpl);
  }

  async masked(tenantId: string): Promise<WebSearchMaskedView> {
    const settings = await getWebSearchSettings(this.db, tenantId);
    const credentials = await listWebSearchCredentials(this.db, tenantId);
    const usage = await webSearchUsageToday(this.db, tenantId);
    const byProvider = new Map(credentials.map((credential) => [credential.provider, credential]));
    return {
      settings,
      providers: (Object.keys(WEB_SEARCH_PROVIDER_PRESETS) as WebSearchProviderId[]).map((id) => {
        const preset = WEB_SEARCH_PROVIDER_PRESETS[id];
        const credential = byProvider.get(id);
        return {
          id,
          name: preset.name,
          defaultBaseUrl: preset.defaultBaseUrl,
          ...(credential?.baseUrl ? { baseUrl: credential.baseUrl } : {}),
          hasApiKey: Boolean(credential?.hasApiKey),
          capabilities: preset.capabilities,
        };
      }),
      usage,
    };
  }

  async save(tenantId: string, input: SaveWebSearchSettingsInput): Promise<WebSearchMaskedView> {
    await saveWebSearchSettings(this.db, tenantId, input, this.secret);
    return this.masked(tenantId);
  }

  async deleteCredential(tenantId: string, provider: string): Promise<WebSearchMaskedView> {
    await deleteWebSearchCredential(this.db, tenantId, provider);
    return this.masked(tenantId);
  }

  async test(
    tenantId: string,
    input: WebSearchTestInput = {},
  ): Promise<{ ok: true; provider: WebSearchProviderId; resultCount: number; latencyMs: number }> {
    const settings = await getWebSearchSettings(this.db, tenantId);
    const providerId = input.provider ?? settings.provider;
    if (!isWebSearchProviderId(providerId)) {
      throw new WebSearchError(`Unsupported provider ${providerId}`, "WEB_SEARCH_BAD_REQUEST");
    }
    const saved = await getWebSearchCredential(this.db, tenantId, providerId, this.secret);
    const apiKey = input.apiKey?.trim() || saved?.apiKey;
    if (!apiKey) {
      throw new WebSearchError(
        `No API key is saved for ${providerId}`,
        "WEB_SEARCH_CREDENTIAL_MISSING",
      );
    }
    const baseUrl = input.baseUrl?.trim() || saved?.baseUrl;
    const result = await this.provider(providerId).test(
      providerConfig(settings, apiKey, baseUrl),
    );
    return { ok: true, provider: providerId, ...result };
  }

  private async incrementSearchUsage(tenantId: string, quota: number): Promise<void> {
    if (quota <= 0) {
      throw new WebSearchError("Daily web search quota is exhausted", "WEB_SEARCH_QUOTA_EXCEEDED");
    }
    await this.db.tx(async (client) => {
      const row = await client.query<{ searches: number }>(
        `insert into web_search_usage(tenant_id, day, searches)
         values ($1, current_date, 1)
         on conflict (tenant_id, day) do update
           set searches = web_search_usage.searches + 1
         returning searches`,
        [tenantId],
      );
      if (Number(row.rows[0]?.searches ?? 0) > quota) {
        throw new WebSearchError("Daily web search quota is exhausted", "WEB_SEARCH_QUOTA_EXCEEDED");
      }
    });
  }

  private async incrementFetchUsage(
    tenantId: string,
    quota: number,
    bytes: number,
  ): Promise<void> {
    if (quota <= 0) {
      throw new WebSearchError("Daily page fetch quota is exhausted", "WEB_FETCH_QUOTA_EXCEEDED");
    }
    await this.db.tx(async (client) => {
      const row = await client.query<{ fetches: number }>(
        `insert into web_search_usage(tenant_id, day, fetches, bytes_fetched)
         values ($1, current_date, 1, $2)
         on conflict (tenant_id, day) do update
           set fetches = web_search_usage.fetches + 1,
               bytes_fetched = web_search_usage.bytes_fetched + excluded.bytes_fetched
         returning fetches`,
        [tenantId, bytes],
      );
      if (Number(row.rows[0]?.fetches ?? 0) > quota) {
        throw new WebSearchError("Daily page fetch quota is exhausted", "WEB_FETCH_QUOTA_EXCEEDED");
      }
    });
  }

  async search(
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
  }> {
    const settings = await getWebSearchSettings(this.db, tenantId);
    if (!settings.enabled) {
      throw new WebSearchError("Web search is disabled for this tenant", "WEB_SEARCH_DISABLED");
    }
    const providerId = input.provider ?? settings.provider;
    if (!isWebSearchProviderId(providerId)) {
      throw new WebSearchError(`Unsupported provider ${providerId}`, "WEB_SEARCH_BAD_REQUEST");
    }
    const credential = await getWebSearchCredential(
      this.db,
      tenantId,
      providerId,
      this.secret,
    );
    if (!credential) {
      throw new WebSearchError(
        `No API key is saved for ${providerId}`,
        "WEB_SEARCH_CREDENTIAL_MISSING",
      );
    }
    const query = input.query.trim();
    if (!query) throw new WebSearchError("query is required", "WEB_SEARCH_BAD_REQUEST");
    const limit = Math.min(
      Math.max(Math.floor(input.limit ?? settings.defaultLimit), 1),
      settings.maxLimit,
    );
    const includeDomains = settings.allowedDomains.length
      ? settings.allowedDomains
      : unionDomains(input.includeDomains);
    const excludeDomains = unionDomains(settings.blockedDomains, input.excludeDomains);
    const searchInput: WebSearchInput = {
      query,
      limit,
      ...(input.freshness ? { freshness: input.freshness } : {}),
      ...(includeDomains.length ? { includeDomains } : {}),
      ...(excludeDomains.length ? { excludeDomains } : {}),
      safeSearch: settings.safeSearch,
      contextTokens: settings.searchContextTokens,
      maxSnippetChars: settings.maxSnippetChars,
    };
    const cacheKey = hashKey({
      provider: providerId,
      query: query.toLowerCase(),
      limit,
      freshness: input.freshness ?? null,
      includeDomains,
      excludeDomains,
      safeSearch: settings.safeSearch,
    });
    const cached = await this.db.one<{
      results: WebSearchResult[];
      created_at: Date;
    }>(
      `select results, created_at from web_search_cache
       where tenant_id = $1 and cache_key = $2 and expires_at > now()`,
      [tenantId, cacheKey],
    );
    if (cached) {
      return {
        query,
        provider: providerId,
        cached: true,
        tookMs: 0,
        results: cached.results,
        text: compactText(cached.results),
      };
    }
    await this.incrementSearchUsage(tenantId, settings.dailySearchQuota);
    const started = this.now();
    let lastError: unknown;
    let result: Awaited<ReturnType<WebSearchProvider["search"]>> | undefined;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        result = await this.provider(providerId).search(
          searchInput,
          providerConfig(settings, credential.apiKey, credential.baseUrl),
        );
        lastError = undefined;
        break;
      } catch (error) {
        lastError = error;
        if (
          error instanceof WebSearchProviderError &&
          error.retryable &&
          attempt === 0
        ) {
          await sleep(250);
          continue;
        }
        break;
      }
    }
    if (!result) {
      if (lastError instanceof WebSearchProviderError) throw lastError;
      throw new WebSearchError(
        lastError instanceof Error ? lastError.message : "Web search failed",
        "WEB_SEARCH_PROVIDER_ERROR",
      );
    }
    const expiresAt = new Date(this.now() + settings.cacheTtlSeconds * 1000);
    await this.db.query(
      `insert into web_search_cache(
         tenant_id, cache_key, provider, query, results, provider_request_id, raw, expires_at
       ) values ($1, $2, $3, $4, $5::jsonb, $6, $7::jsonb, $8)
       on conflict (tenant_id, cache_key) do update
         set results = excluded.results,
             provider_request_id = excluded.provider_request_id,
             raw = excluded.raw,
             expires_at = excluded.expires_at`,
      [
        tenantId,
        cacheKey,
        settings.provider,
        query,
        JSON.stringify(result.results),
        result.requestId ?? null,
        JSON.stringify(result.raw ?? null),
        expiresAt,
      ],
    );
    return {
      query,
      provider: providerId,
      cached: false,
      tookMs: this.now() - started,
      results: result.results,
      text:
        result.results.length > 0
          ? compactText(result.results)
          : "No results found. Try a more specific query.",
    };
  }

  async sessionWebCallCount(tenantId: string, sessionId: string): Promise<number> {
    const row = await this.db.one<{ count: string }>(
      `select count(*)::text as count from session_transcript
       where session_id = $1 and role = 'tool'
         and payload->>'toolName' in ('web_search', 'web_fetch')`,
      [sessionId],
    );
    return Number(row?.count ?? 0);
  }

  async fetch(
    tenantId: string,
    input: { url: string; maxChars?: number; format?: "text" | "markdown" },
  ): Promise<WebFetchResult> {
    const settings = await getWebSearchSettings(this.db, tenantId);
    if (!settings.enabled) {
      throw new WebSearchError("Web search is disabled for this tenant", "WEB_SEARCH_DISABLED");
    }
    const url = input.url.trim();
    if (!url) throw new WebSearchError("url is required", "WEB_SEARCH_BAD_REQUEST");
    const maxChars = Math.min(Math.max(input.maxChars ?? 20_000, 1_000), 50_000);
    const urlHash = createHash("sha256").update(url).digest("hex");
    const cached = await this.db.one<{
      url: string;
      final_url: string;
      title: string | null;
      content: string;
      content_hash: string;
      content_type: string | null;
      fetched_at: Date;
    }>(
      `select url, final_url, title, content, content_hash, content_type, fetched_at
       from web_fetch_cache
       where tenant_id = $1 and url_hash = $2 and expires_at > now()`,
      [tenantId, urlHash],
    );
    if (cached) {
      return {
        url: cached.url,
        finalUrl: cached.final_url,
        ...(cached.title ? { title: cached.title } : {}),
        content: cached.content,
        ...(cached.content_type ? { contentType: cached.content_type } : {}),
        contentHash: cached.content_hash,
        truncated: false,
        fetchedAt: cached.fetched_at.toISOString(),
        cached: true,
      };
    }
    await this.incrementFetchUsage(tenantId, settings.dailyFetchQuota, 0);
    let page;
    try {
      page = await this.fetchPageImpl(url, this.fetchImpl);
    } catch (error) {
      throw new WebSearchError(
        error instanceof Error ? error.message : "Page fetch failed",
        "WEB_FETCH_FAILED",
      );
    }
    const extracted = extractPage(page, input.format ?? "markdown", maxChars);
    const wrapped = `<untrusted_web_content source="${page.finalUrl}">\n${extracted.content}\n</untrusted_web_content>`;
    const expiresAt = new Date(this.now() + settings.fetchCacheTtlSeconds * 1000);
    await this.db.query(
      `insert into web_fetch_cache(
         tenant_id, url_hash, url, final_url, title, content, content_hash, content_type, expires_at
       ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       on conflict (tenant_id, url_hash) do update
         set final_url = excluded.final_url,
             title = excluded.title,
             content = excluded.content,
             content_hash = excluded.content_hash,
             content_type = excluded.content_type,
             fetched_at = now(),
             expires_at = excluded.expires_at`,
      [
        tenantId,
        urlHash,
        url,
        page.finalUrl,
        extracted.title ?? null,
        wrapped,
        extracted.contentHash,
        page.contentType,
        expiresAt,
      ],
    );
    await this.db.query(
      `update web_search_usage set bytes_fetched = bytes_fetched + $2
       where tenant_id = $1 and day = current_date`,
      [tenantId, page.bytes],
    );
    return {
      url,
      finalUrl: page.finalUrl,
      ...(extracted.title ? { title: extracted.title } : {}),
      content: wrapped,
      contentType: page.contentType,
      contentHash: extracted.contentHash,
      truncated: extracted.truncated,
      fetchedAt: new Date(this.now()).toISOString(),
      cached: false,
    };
  }
}
