import type { Database } from "../../../db/src/db.js";
import type { KnowledgeConfig, ServerConfig } from "../config.js";
import { ActivityStore } from "./activity.js";
import { LruTtlCache } from "./cache.js";
import type { KnowledgeSearchResult } from "./contracts.js";
import { PgEmbeddingCache } from "./embedding-cache.js";
import {
  DeterministicEmbeddingProvider,
  createEmbeddingProvider,
  type EmbeddingProvider,
} from "./embeddings.js";
import { createKnowledgeIndex } from "./index-backend.js";
import { createReranker } from "./rerank.js";
import { KnowledgeService } from "./service.js";
import {
  EncryptedKnowledgeStorage,
  LocalKnowledgeStorage,
  S3KnowledgeStorage,
  type KnowledgeStorage,
} from "./storage.js";

export * from "./activity.js";
export * from "./cache.js";
export * from "./chunking.js";
export * from "./contracts.js";
export * from "./embedding-cache.js";
export * from "./embeddings.js";
export * from "./evaluation.js";
export * from "./index-backend.js";
export * from "./language.js";
export * from "./parsing.js";
export * from "./redaction.js";
export * from "./rerank.js";
export * from "./service.js";
export * from "./storage.js";

const DEFAULT_KNOWLEDGE_CONFIG: KnowledgeConfig = {
  storage: { backend: "local", dir: "./data/knowledge" },
  embedding: {
    provider: "deterministic",
    model: "deterministic-1536",
    dimensions: 1536,
    batchSize: 64,
    concurrency: 4,
    maxRetries: 3,
    maxInputTokens: 8191,
  },
  chunkSize: 700,
  chunkOverlap: 100,
  maxFileBytes: 104_857_600,
  allowedMimeTypes: [
    "application/pdf",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "text/plain",
    "text/markdown",
    "text/html",
    "text/csv",
    "application/json",
    "message/rfc822",
    "text/x-markdown",
    "application/xml",
    "text/xml",
    "image/png",
    "image/jpeg",
    "image/tiff",
    "image/webp",
  ],
  reranker: { provider: "lexical", timeoutMs: 15_000 },
  cache: { ttlMs: 30_000, maxEntries: 1000 },
  redaction: { enabled: true, pii: true, secrets: true },
  citationMode: "document",
  maxSearchLimit: 20,
  retentionDays: 30,
  exactSearchThreshold: 5000,
  indexBackend: "pgvector",
};

export function resolveKnowledgeConfig(config: ServerConfig): KnowledgeConfig {
  if (config.knowledge) return config.knowledge;
  return DEFAULT_KNOWLEDGE_CONFIG;
}

function createStorage(config: KnowledgeConfig, secretsKey?: string): KnowledgeStorage {
  let storage: KnowledgeStorage;
  if (config.storage.backend === "s3") {
    if (!config.storage.s3) throw new Error("S3 knowledge storage requires configuration");
    storage = new S3KnowledgeStorage(config.storage.s3);
  } else {
    storage = new LocalKnowledgeStorage(config.storage.dir);
  }
  return secretsKey ? new EncryptedKnowledgeStorage(storage, secretsKey) : storage;
}

function createOcrHook(config: KnowledgeConfig): ((input: {
  data: Buffer;
  mimeType: string;
  filename: string;
}) => Promise<{ text: string; pages?: string[] }>) | undefined {
  if (!config.ocr) return undefined;
  return async (input) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.ocr!.timeoutMs);
    try {
      const response = await fetch(config.ocr!.endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(config.ocr!.apiKey ? { authorization: `Bearer ${config.ocr!.apiKey}` } : {}),
        },
        body: JSON.stringify({
          mimeType: input.mimeType,
          filename: input.filename,
          contentBase64: input.data.toString("base64"),
        }),
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`OCR provider returned HTTP ${response.status}`);
      const payload = (await response.json()) as { text?: string; pages?: string[] };
      if (!payload.text && !payload.pages) throw new Error("OCR provider returned no text");
      return {
        text: payload.text ?? (payload.pages ?? []).join("\n\n"),
        ...(payload.pages ? { pages: payload.pages } : {}),
      };
    } finally {
      clearTimeout(timer);
    }
  };
}

function createMalwareScanner(config: KnowledgeConfig): ((input: {
  data: Buffer;
  filename: string;
  mimeType: string;
}) => Promise<{ clean: boolean; reason?: string }>) | undefined {
  if (!config.malwareScan) return undefined;
  return async (input) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.malwareScan!.timeoutMs);
    try {
      const response = await fetch(config.malwareScan!.endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(config.malwareScan!.apiKey
            ? { authorization: `Bearer ${config.malwareScan!.apiKey}` }
            : {}),
        },
        body: JSON.stringify({
          filename: input.filename,
          mimeType: input.mimeType,
          contentBase64: input.data.toString("base64"),
        }),
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`malware scanner returned HTTP ${response.status}`);
      const payload = (await response.json()) as { clean?: boolean; reason?: string };
      return {
        clean: payload.clean !== false,
        ...(payload.reason ? { reason: payload.reason } : {}),
      };
    } finally {
      clearTimeout(timer);
    }
  };
}

export function createKnowledgeService(
  db: Database,
  config: ServerConfig,
  overrides: {
    embeddingProvider?: EmbeddingProvider;
    storage?: KnowledgeStorage;
    index?: import("./index-backend.js").KnowledgeIndex;
    maxTenantConcurrency?: number;
    workerId?: string;
    cache?: LruTtlCache<string, KnowledgeSearchResult>;
    webhookFetch?: typeof fetch;
    queryRewriteFetch?: typeof fetch;
    tracer?: import("../telemetry.js").ServerTracer;
    malwareScanner?: (input: {
      data: Buffer;
      filename: string;
      mimeType: string;
    }) => Promise<{ clean: boolean; reason?: string }>;
  } = {},
): KnowledgeService {
  const knowledge = resolveKnowledgeConfig(config);
  const storage = overrides.storage ?? createStorage(knowledge, config.secretsKey);
  let embeddingProvider: EmbeddingProvider;
  if (overrides.embeddingProvider) {
    embeddingProvider = overrides.embeddingProvider;
  } else if (knowledge.embedding.provider === "openai" && !knowledge.embedding.apiKey) {
    // Local development and tests should work without provider credentials.
    embeddingProvider = new DeterministicEmbeddingProvider(knowledge.embedding.dimensions);
  } else {
    embeddingProvider = createEmbeddingProvider({
      provider: knowledge.embedding.provider,
      ...(knowledge.embedding.apiKey ? { apiKey: knowledge.embedding.apiKey } : {}),
      ...(knowledge.embedding.baseUrl ? { baseUrl: knowledge.embedding.baseUrl } : {}),
      model: knowledge.embedding.model,
      dimensions: knowledge.embedding.dimensions,
    });
  }
  const index =
    overrides.index ??
    createKnowledgeIndex({
      backend: knowledge.indexBackend,
      db,
      dimensions: embeddingProvider.dimensions,
      ...(knowledge.qdrant ? { qdrant: knowledge.qdrant } : {}),
    });
  const reranker = createReranker({
    provider: knowledge.reranker?.provider ?? "lexical",
    ...(knowledge.reranker?.endpoint ? { endpoint: knowledge.reranker.endpoint } : {}),
    ...(knowledge.reranker?.apiKey ? { apiKey: knowledge.reranker.apiKey } : {}),
    ...(knowledge.reranker?.model ? { model: knowledge.reranker.model } : {}),
    ...(knowledge.reranker?.timeoutMs ? { timeoutMs: knowledge.reranker.timeoutMs } : {}),
  });
  const ocr = createOcrHook(knowledge);
  const malwareScanner = overrides.malwareScanner ?? createMalwareScanner(knowledge);
  return new KnowledgeService(db, {
    storage,
    embeddingProvider,
    index,
    config: knowledge,
    reranker,
    embeddingCache: new PgEmbeddingCache(db),
    embeddingBatchSize: knowledge.embedding.batchSize,
    embeddingConcurrency: knowledge.embedding.concurrency,
    embeddingMaxRetries: knowledge.embedding.maxRetries,
    ...(ocr ? { ocr } : {}),
    ...(malwareScanner ? { malwareScanner } : {}),
    ...(overrides.workerId ? { workerId: overrides.workerId } : {}),
    ...(overrides.maxTenantConcurrency
      ? { maxTenantConcurrency: overrides.maxTenantConcurrency }
      : {}),
    ...(overrides.cache ? { cache: overrides.cache } : {}),
    ...(overrides.webhookFetch ? { webhookFetch: overrides.webhookFetch } : {}),
    ...(overrides.queryRewriteFetch ? { queryRewriteFetch: overrides.queryRewriteFetch } : {}),
    ...(overrides.tracer ? { tracer: overrides.tracer } : {}),
    activity: new ActivityStore(db),
    publicBaseUrl: config.publicBaseUrl,
    resolveEmbeddingProvider: (input) => {
      try {
        return createEmbeddingProvider({
          provider: input.provider as KnowledgeConfig["embedding"]["provider"],
          ...(knowledge.embedding.apiKey ? { apiKey: knowledge.embedding.apiKey } : {}),
          ...(knowledge.embedding.baseUrl ? { baseUrl: knowledge.embedding.baseUrl } : {}),
          model: input.model,
          dimensions: input.dimensions,
        });
      } catch {
        return embeddingProvider;
      }
    },
  });
}
