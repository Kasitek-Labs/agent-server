import { createHash } from "node:crypto";

export interface EmbeddingProvider {
  readonly id: string;
  readonly dimensions: number;
  embed(texts: readonly string[]): Promise<number[][]>;
}

export class DeterministicEmbeddingProvider implements EmbeddingProvider {
  readonly id = "deterministic";
  constructor(readonly dimensions = 1536) {}

  async embed(texts: readonly string[]): Promise<number[][]> {
    return texts.map((text) => {
      const values = new Array<number>(this.dimensions).fill(0);
      const digest = createHash("sha256").update(text).digest();
      for (let index = 0; index < this.dimensions; index += 1) {
        values[index] = (digest[index % digest.length]! / 255) * 2 - 1;
      }
      const norm = Math.sqrt(values.reduce((sum, value) => sum + value * value, 0)) || 1;
      return values.map((value) => value / norm);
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
}

export class OpenAICompatibleEmbeddingProvider implements EmbeddingProvider {
  readonly id = "openai-compatible-embeddings";
  readonly dimensions: number;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: OpenAICompatibleEmbeddingOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, "");
    this.dimensions = options.dimensions ?? 1536;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async embed(texts: readonly string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.options.timeoutMs ?? 30_000);
    try {
      const response = await this.fetchImpl(`${this.baseUrl}/embeddings`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.options.apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: this.options.model,
          input: texts,
          ...(this.options.dimensions ? { dimensions: this.options.dimensions } : {}),
        }),
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`embedding provider returned HTTP ${response.status}`);
      }
      const payload = (await response.json()) as {
        data?: Array<{ index: number; embedding: number[] }>;
      };
      if (!Array.isArray(payload.data)) throw new Error("embedding provider returned no data");
      const rows = [...payload.data].sort((a, b) => a.index - b.index);
      return rows.map((row) => row.embedding);
    } finally {
      clearTimeout(timer);
    }
  }
}
