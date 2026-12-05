import type { Database } from "../../../db/src/db.js";
import type { EmbeddingCache } from "./embeddings.js";
import { vectorLiteral } from "./index-backend.js";

function parseVector(value: unknown): number[] | undefined {
  if (Array.isArray(value)) return value.map(Number);
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (Array.isArray(parsed)) return parsed.map(Number);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export class PgEmbeddingCache implements EmbeddingCache {
  constructor(private readonly db: Database) {}

  async getMany(model: string, hashes: readonly string[]): Promise<Map<string, number[]>> {
    const result = new Map<string, number[]>();
    if (hashes.length === 0) return result;
    const rows = await this.db.query<{ content_hash: string; embedding: unknown }>(
      `select content_hash, embedding::text as embedding
       from knowledge_embedding_cache
       where model = $1 and content_hash = any($2::text[])`,
      [model, hashes],
    );
    for (const row of rows) {
      const vector = parseVector(row.embedding);
      if (vector) result.set(row.content_hash, vector);
    }
    return result;
  }

  async putMany(
    model: string,
    rows: ReadonlyArray<{ hash: string; embedding: number[]; tokenCount: number }>,
  ): Promise<void> {
    if (rows.length === 0) return;
    for (const row of rows) {
      await this.db.query(
        `insert into knowledge_embedding_cache(
           content_hash, model, provider, dimensions, embedding, token_count
         ) values ($1, $2, $3, $4, $5::vector, $6)
         on conflict (content_hash, model) do nothing`,
        [
          row.hash,
          model,
          "embedding",
          row.embedding.length,
          vectorLiteral(row.embedding),
          row.tokenCount,
        ],
      );
    }
  }
}
