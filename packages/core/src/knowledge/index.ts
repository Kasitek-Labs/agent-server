import type { Database } from "../../../db/src/db.js";
import type { ServerConfig } from "../config.js";
import {
  DeterministicEmbeddingProvider,
  OpenAICompatibleEmbeddingProvider,
  type EmbeddingProvider,
} from "./embeddings.js";
import { KnowledgeService } from "./service.js";
import { LocalKnowledgeStorage } from "./storage.js";

export * from "./chunking.js";
export * from "./embeddings.js";
export * from "./parsing.js";
export * from "./service.js";
export * from "./storage.js";

export function createKnowledgeService(
  db: Database,
  config: ServerConfig,
  overrides: { embeddings?: EmbeddingProvider; workerId?: string } = {},
): KnowledgeService {
  const embeddings =
    overrides.embeddings ??
    (config.knowledge.embeddingProvider === "deterministic"
      ? new DeterministicEmbeddingProvider(config.knowledge.embeddingDim)
      : new OpenAICompatibleEmbeddingProvider({
          baseUrl:
            config.knowledge.embeddingBaseUrl ??
            config.model.baseUrl ??
            "https://api.openai.com/v1",
          apiKey: config.knowledge.embeddingApiKey ?? config.model.apiKey,
          model: config.knowledge.embeddingModel,
          dimensions: config.knowledge.embeddingDim,
        }));
  return new KnowledgeService(db, {
    storage: new LocalKnowledgeStorage(config.knowledge.storageDir),
    embeddings,
    chunkSize: config.knowledge.chunkSize,
    chunkOverlap: config.knowledge.chunkOverlap,
    ...(overrides.workerId ? { workerId: overrides.workerId } : {}),
  });
}
