import type { JsonObject } from "@kasitek/agent-runtime";
import type { RerankRequest, RerankResult, Reranker } from "./contracts.js";

const STOPWORDS = new Set([
  "the", "and", "for", "with", "from", "that", "this", "what", "when", "where",
  "why", "who", "which", "how", "long", "many", "much", "does", "do", "did",
  "is", "are", "was", "were", "can", "could", "should", "would", "will", "shall",
  "you", "your", "our", "their", "its", "his", "her", "they", "them", "there",
  "about", "into", "over", "under", "between", "after", "before", "have", "has",
  "had", "not", "but", "all", "any", "some", "such", "than", "then", "also",
]);

function stem(token: string): string {
  if (token.length > 4 && token.endsWith("ies")) return `${token.slice(0, -3)}y`;
  if (token.length > 4 && token.endsWith("es")) return token.slice(0, -2);
  if (token.length > 3 && token.endsWith("s")) return token.slice(0, -1);
  if (token.length > 5 && token.endsWith("ing")) return token.slice(0, -3);
  if (token.length > 4 && token.endsWith("ed")) return token.slice(0, -2);
  return token;
}

function tokens(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9\u00c0-\u024f]+/)
    .filter((token) => token.length > 1 && !STOPWORDS.has(token))
    .map(stem);
}

function matches(token: string, candidates: Set<string>): boolean {
  if (candidates.has(token)) return true;
  if (token.length < 4) return false;
  for (const candidate of candidates) {
    if (candidate.length >= 4 && (candidate.startsWith(token) || token.startsWith(candidate))) {
      return true;
    }
  }
  return false;
}

export class LexicalReranker implements Reranker {
  readonly id = "lexical";

  async rerank(request: RerankRequest): Promise<RerankResult[]> {
    const queryTokens = new Set(tokens(request.query));
    const queryPhrase = request.query.toLowerCase().replace(/\s+/g, " ").trim();
    return request.documents
      .map((document) => {
        const documentTokens = tokens(document.content);
        const documentSet = new Set(documentTokens);
        let overlap = 0;
        for (const token of queryTokens) if (matches(token, documentSet)) overlap += 1;
        const coverage = queryTokens.size === 0 ? 0 : overlap / queryTokens.size;
        const density = documentTokens.length === 0 ? 0 : overlap / Math.sqrt(documentTokens.length);
        const phrase = queryPhrase.length > 8 && document.content.toLowerCase().includes(queryPhrase) ? 0.25 : 0;
        const titleBoost =
          typeof document.metadata?.heading === "string" &&
          tokens(document.metadata.heading).some((token) => queryTokens.has(token))
            ? 0.1
            : 0;
        return {
          id: document.id,
          score: document.score + coverage * 0.6 + density * 0.2 + phrase + titleBoost,
        };
      })
      .sort((left, right) => right.score - left.score);
  }
}

export class NoopReranker implements Reranker {
  readonly id = "none";
  async rerank(request: RerankRequest): Promise<RerankResult[]> {
    return request.documents.map((document) => ({ id: document.id, score: document.score }));
  }
}

export interface HttpRerankerOptions {
  endpoint: string;
  apiKey?: string;
  model?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  fallback?: Reranker;
}

/**
 * HTTP reranker for cross-encoder services. It accepts the common response
 * shapes used by Cohere, Jina, and self-hosted rerankers. A failed call falls
 * back to the lexical reranker instead of failing the whole search.
 */
export class HttpReranker implements Reranker {
  readonly id = "http";
  private readonly fetchImpl: typeof fetch;
  private readonly fallback: Reranker;

  constructor(private readonly options: HttpRerankerOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.fallback = options.fallback ?? new LexicalReranker();
  }

  async rerank(request: RerankRequest): Promise<RerankResult[]> {
    if (request.documents.length === 0) return [];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.options.timeoutMs ?? 15_000);
    try {
      const response = await this.fetchImpl(this.options.endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(this.options.apiKey ? { authorization: `Bearer ${this.options.apiKey}` } : {}),
        },
        body: JSON.stringify({
          ...(this.options.model ? { model: this.options.model } : {}),
          query: request.query,
          documents: request.documents.map((document) => document.content),
          top_n: request.topN ?? request.documents.length,
        }),
        signal: request.signal ?? controller.signal,
      });
      if (!response.ok) throw new Error(`reranker returned HTTP ${response.status}`);
      const payload = (await response.json()) as {
        results?: Array<{ index?: number; relevance_score?: number; score?: number }>;
        data?: Array<{ index?: number; score?: number }>;
        scores?: number[];
      };
      const rows: Array<{ index?: number; relevance_score?: number; score?: number }> =
        payload.results ??
        payload.data ??
        (payload.scores
          ? payload.scores.map((score, index) => ({ index, score }))
          : []);
      if (rows.length === 0) throw new Error("reranker returned no results");
      return rows
        .map((row) => {
          const document = request.documents[row.index ?? -1];
          if (!document) return undefined;
          return {
            id: document.id,
            score: row.relevance_score ?? row.score ?? document.score,
          };
        })
        .filter((row): row is RerankResult => Boolean(row))
        .sort((left, right) => right.score - left.score);
    } catch {
      return this.fallback.rerank(request);
    } finally {
      clearTimeout(timer);
    }
  }
}

export function createReranker(input: {
  provider: "lexical" | "http" | "none";
  endpoint?: string;
  apiKey?: string;
  model?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Reranker {
  if (input.provider === "none") return new NoopReranker();
  if (input.provider === "http" && input.endpoint) {
    return new HttpReranker({
      endpoint: input.endpoint,
      ...(input.apiKey ? { apiKey: input.apiKey } : {}),
      ...(input.model ? { model: input.model } : {}),
      ...(input.timeoutMs ? { timeoutMs: input.timeoutMs } : {}),
      ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
    });
  }
  return new LexicalReranker();
}

export function mergeFilters(...filters: Array<JsonObject | undefined>): JsonObject {
  const result: JsonObject = {};
  for (const filter of filters) {
    if (!filter) continue;
    Object.assign(result, filter);
  }
  return result;
}
