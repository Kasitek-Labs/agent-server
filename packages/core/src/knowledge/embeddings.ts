import { createHash } from "node:crypto";

export interface EmbeddingProvider {
  readonly id: string;
  readonly model: string;
  readonly dimensions: number;
  readonly maxInputTokens?: number;
  readonly costPerMillionTokens?: number;
  embed(texts: readonly string[]): Promise<number[][]>;
  health?(): Promise<{ ok: boolean; detail?: string }>;
}

export interface EmbeddingCache {
  getMany(model: string, hashes: readonly string[]): Promise<Map<string, number[]>>;
  putMany(
    model: string,
    rows: ReadonlyArray<{ hash: string; embedding: number[]; tokenCount: number }>,
  ): Promise<void>;
}

export class EmbeddingProviderError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly status?: number,
  ) {
    super(message);
    this.name = "EmbeddingProviderError";
  }
}

function normalize(values: number[]): number[] {
  const norm = Math.sqrt(values.reduce((sum, value) => sum + value * value, 0)) || 1;
  return values.map((value) => value / norm);
}

export class DeterministicEmbeddingProvider implements EmbeddingProvider {
  readonly id = "deterministic";
  readonly model = "deterministic-1536";
  readonly maxInputTokens = 8191;
  readonly costPerMillionTokens = 0;
  constructor(readonly dimensions = 1536) {}

  async embed(texts: readonly string[]): Promise<number[][]> {
    return texts.map((text) => {
      const values = new Array<number>(this.dimensions).fill(0);
      const tokens = text
        .toLowerCase()
        .split(/[^a-z0-9\u00c0-\u024f]+/)
        .filter((token) => token.length > 0);
      for (const token of tokens) {
        const digest = createHash("sha256").update(token).digest();
        const index = digest.readUInt32BE(0) % this.dimensions;
        const sign = digest[4]! % 2 === 0 ? 1 : -1;
        values[index] = (values[index] ?? 0) + sign;
      }
      // A small character-trigram component keeps near-matches (plurals,
      // typos, and inflections) from collapsing to zero similarity.
      const compact = text.toLowerCase().replace(/\s+/g, " ").slice(0, 4000);
      for (let index = 0; index + 3 <= compact.length; index += 1) {
        const trigram = compact.slice(index, index + 3);
        const digest = createHash("sha256").update(trigram).digest();
        const slot = digest.readUInt32BE(0) % this.dimensions;
        const sign = digest[4]! % 2 === 0 ? 1 : -1;
        values[slot] = (values[slot] ?? 0) + sign * 0.25;
      }
      return normalize(values);
    });
  }
}

export interface OpenAICompatibleEmbeddingOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  dimensions?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  id?: string;
}

export class OpenAICompatibleEmbeddingProvider implements EmbeddingProvider {
  readonly id: string;
  readonly model: string;
  readonly dimensions: number;
  readonly maxInputTokens = 8191;
  readonly costPerMillionTokens = 0.02;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: OpenAICompatibleEmbeddingOptions) {
    this.id = options.id ?? "openai-compatible";
    this.model = options.model;
    this.dimensions = options.dimensions ?? 1536;
    this.baseUrl = options.baseUrl.replace(/\/$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async embed(texts: readonly string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.options.timeoutMs ?? 60_000);
    try {
      const response = await this.fetchImpl(`${this.baseUrl}/embeddings`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.options.apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: this.model,
          input: texts,
          ...(this.options.dimensions ? { dimensions: this.options.dimensions } : {}),
        }),
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new EmbeddingProviderError(
          `embedding provider returned HTTP ${response.status}`,
          response.status === 429 || response.status >= 500,
          response.status,
        );
      }
      const payload = (await response.json()) as {
        data?: Array<{ index: number; embedding: number[] }>;
      };
      if (!Array.isArray(payload.data)) {
        throw new EmbeddingProviderError("embedding provider returned no data", true);
      }
      return [...payload.data]
        .sort((a, b) => a.index - b.index)
        .map((row) => row.embedding);
    } finally {
      clearTimeout(timer);
    }
  }
}

export interface GeminiEmbeddingOptions {
  apiKey: string;
  model?: string;
  dimensions?: number;
  baseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class GeminiEmbeddingProvider implements EmbeddingProvider {
  readonly id = "gemini";
  readonly model: string;
  readonly dimensions: number;
  readonly maxInputTokens = 2048;
  readonly costPerMillionTokens = 0.01;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: GeminiEmbeddingOptions) {
    this.model = options.model ?? "text-embedding-004";
    this.dimensions = options.dimensions ?? 768;
    this.baseUrl = (options.baseUrl ?? "https://generativelanguage.googleapis.com/v1beta").replace(/\/$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async embed(texts: readonly string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.options.timeoutMs ?? 60_000);
    try {
      const response = await this.fetchImpl(
        `${this.baseUrl}/models/${encodeURIComponent(this.model)}:batchEmbedContents?key=${encodeURIComponent(this.options.apiKey)}`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            requests: texts.map((text) => ({
              model: `models/${this.model}`,
              content: { parts: [{ text }] },
              ...(this.options.dimensions ? { outputDimensionality: this.options.dimensions } : {}),
            })),
          }),
          signal: controller.signal,
        },
      );
      if (!response.ok) {
        throw new EmbeddingProviderError(
          `gemini embedding provider returned HTTP ${response.status}`,
          response.status === 429 || response.status >= 500,
          response.status,
        );
      }
      const payload = (await response.json()) as { embeddings?: Array<{ values?: number[] }> };
      if (!Array.isArray(payload.embeddings)) {
        throw new EmbeddingProviderError("gemini embedding provider returned no embeddings", true);
      }
      return payload.embeddings.map((row) => row.values ?? []);
    } finally {
      clearTimeout(timer);
    }
  }
}

export interface CohereEmbeddingOptions {
  apiKey: string;
  model?: string;
  dimensions?: number;
  baseUrl?: string;
  inputType?: "search_document" | "search_query";
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class CohereEmbeddingProvider implements EmbeddingProvider {
  readonly id = "cohere";
  readonly model: string;
  readonly dimensions: number;
  readonly maxInputTokens = 512;
  readonly costPerMillionTokens = 0.1;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: CohereEmbeddingOptions) {
    this.model = options.model ?? "embed-english-v3.0";
    this.dimensions = options.dimensions ?? 1024;
    this.baseUrl = (options.baseUrl ?? "https://api.cohere.com/v2").replace(/\/$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async embed(texts: readonly string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.options.timeoutMs ?? 60_000);
    try {
      const response = await this.fetchImpl(`${this.baseUrl}/embed`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.options.apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: this.model,
          texts,
          input_type: this.options.inputType ?? "search_document",
          embedding_types: ["float"],
          ...(this.options.dimensions ? { output_dimension: this.options.dimensions } : {}),
        }),
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new EmbeddingProviderError(
          `cohere embedding provider returned HTTP ${response.status}`,
          response.status === 429 || response.status >= 500,
          response.status,
        );
      }
      const payload = (await response.json()) as {
        embeddings?: { float?: number[][] } | number[][];
      };
      if (Array.isArray(payload.embeddings)) return payload.embeddings;
      if (Array.isArray(payload.embeddings?.float)) return payload.embeddings.float;
      throw new EmbeddingProviderError("cohere embedding provider returned no embeddings", true);
    } finally {
      clearTimeout(timer);
    }
  }
}

export interface EmbeddingProviderOptions {
  provider: "openai" | "deterministic" | "gemini" | "cohere" | "local";
  apiKey?: string;
  baseUrl?: string;
  model: string;
  dimensions: number;
  fetchImpl?: typeof fetch;
}

export function createEmbeddingProvider(options: EmbeddingProviderOptions): EmbeddingProvider {
  switch (options.provider) {
    case "deterministic":
      return new DeterministicEmbeddingProvider(options.dimensions);
    case "gemini":
      if (!options.apiKey) throw new Error("Gemini embeddings require an API key");
      return new GeminiEmbeddingProvider({
        apiKey: options.apiKey,
        model: options.model,
        dimensions: options.dimensions,
        ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      });
    case "cohere":
      if (!options.apiKey) throw new Error("Cohere embeddings require an API key");
      return new CohereEmbeddingProvider({
        apiKey: options.apiKey,
        model: options.model,
        dimensions: options.dimensions,
        ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      });
    case "local":
      return new OpenAICompatibleEmbeddingProvider({
        id: "local",
        baseUrl: options.baseUrl ?? "http://127.0.0.1:11434/v1",
        apiKey: options.apiKey ?? "local",
        model: options.model,
        dimensions: options.dimensions,
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      });
    case "openai":
      return new OpenAICompatibleEmbeddingProvider({
        id: "openai",
        baseUrl: options.baseUrl ?? "https://api.openai.com/v1",
        apiKey: options.apiKey ?? "",
        model: options.model,
        dimensions: options.dimensions,
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      });
  }
}

export interface BatchEmbedderOptions {
  batchSize?: number;
  concurrency?: number;
  maxRetries?: number;
  maxInputTokens?: number;
  cache?: EmbeddingCache;
  onProgress?: (completed: number, total: number) => void;
}

export interface EmbeddingUsage {
  vectors: number[][];
  tokens: number;
  costUsd: number;
  cached: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class BatchEmbedder {
  private readonly batchSize: number;
  private readonly concurrency: number;
  private readonly maxRetries: number;
  private readonly maxInputTokens: number;
  private readonly cache?: EmbeddingCache;
  private readonly onProgress?: (completed: number, total: number) => void;

  constructor(
    readonly provider: EmbeddingProvider,
    options: BatchEmbedderOptions = {},
  ) {
    this.batchSize = Math.max(1, options.batchSize ?? 64);
    this.concurrency = Math.max(1, options.concurrency ?? 4);
    this.maxRetries = Math.max(0, options.maxRetries ?? 3);
    this.maxInputTokens = options.maxInputTokens ?? provider.maxInputTokens ?? 8191;
    this.cache = options.cache;
    this.onProgress = options.onProgress;
  }

  private truncate(text: string): string {
    const maxCharacters = this.maxInputTokens * 4;
    return text.length <= maxCharacters ? text : text.slice(0, maxCharacters);
  }

  private async embedBatch(texts: readonly string[]): Promise<number[][]> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      try {
        const vectors = await this.provider.embed(texts);
        if (vectors.length !== texts.length) {
          throw new EmbeddingProviderError("embedding provider returned the wrong vector count", true);
        }
        return vectors;
      } catch (error) {
        lastError = error;
        const retryable =
          error instanceof EmbeddingProviderError ? error.retryable : true;
        if (!retryable || attempt === this.maxRetries) throw error;
        const base = Math.min(8_000, 250 * 2 ** attempt);
        await sleep(base + Math.floor(Math.random() * 100));
      }
    }
    throw lastError instanceof Error ? lastError : new Error("embedding failed");
  }

  async embed(texts: readonly string[]): Promise<EmbeddingUsage> {
    if (texts.length === 0) return { vectors: [], tokens: 0, costUsd: 0, cached: 0 };
    const prepared = texts.map((text) => this.truncate(text));
    const hashes = prepared.map((text) => createHash("sha256").update(text).digest("hex"));
    const vectors = new Array<number[] | undefined>(prepared.length);
    let cached = 0;
    if (this.cache) {
      const hit = await this.cache.getMany(this.provider.model, hashes).catch(() => new Map());
      for (let index = 0; index < hashes.length; index += 1) {
        const vector = hit.get(hashes[index]!);
        if (vector) {
          vectors[index] = vector;
          cached += 1;
        }
      }
    }
    const missing = prepared
      .map((text, index) => ({ text, index, hash: hashes[index]! }))
      .filter((entry) => vectors[entry.index] === undefined);
    const batches: Array<typeof missing> = [];
    for (let index = 0; index < missing.length; index += this.batchSize) {
      batches.push(missing.slice(index, index + this.batchSize));
    }
    let cursor = 0;
    let completed = cached;
    const total = prepared.length;
    const workers = Array.from({ length: Math.min(this.concurrency, batches.length) }, async () => {
      while (true) {
        const batchIndex = cursor++;
        const batch = batches[batchIndex];
        if (!batch) return;
        const embedded = await this.embedBatch(batch.map((entry) => entry.text));
        for (let index = 0; index < batch.length; index += 1) {
          vectors[batch[index]!.index] = embedded[index]!;
        }
        if (this.cache) {
          await this.cache
            .putMany(
              this.provider.model,
              batch.map((entry, index) => ({
                hash: entry.hash,
                embedding: embedded[index]!,
                tokenCount: Math.ceil(entry.text.length / 4),
              })),
            )
            .catch(() => undefined);
        }
        completed += batch.length;
        this.onProgress?.(completed, total);
      }
    });
    await Promise.all(workers);
    const tokens = prepared.reduce((sum, text) => sum + Math.ceil(text.length / 4), 0);
    return {
      vectors: vectors as number[][],
      tokens,
      costUsd: ((tokens / 1_000_000) * (this.provider.costPerMillionTokens ?? 0)),
      cached,
    };
  }
}
