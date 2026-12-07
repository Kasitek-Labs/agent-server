import type { JsonObject } from "kasitek-agent-runtime";

export type CitationMode = "none" | "document" | "link" | "detailed";

export interface KnowledgeCitation {
  id: string;
  source: string;
  title?: string;
  uri?: string;
  page?: number;
  section?: string;
  score?: number;
}

export interface KnowledgeProvenance {
  knowledgeBaseId: string;
  documentId: string;
  documentVersionId: string;
  chunkId: string;
  parentChunkId?: string;
  source: string;
  rank: number;
  score: number;
  page?: number;
  section?: string;
  filters?: JsonObject;
  latencyMs?: number;
  indexVersion?: number;
}

export interface KnowledgeBaseConfig {
  id: string;
  tenantId: string;
  name: string;
  description?: string;
  embeddingProvider: string;
  embeddingModel: string;
  embeddingDim: number;
  chunkSize: number;
  chunkOverlap: number;
  retrievalDefaults: JsonObject;
  citationMode: CitationMode;
  indexBackend: string;
  activeIndexVersion: number;
  status: string;
}

export interface KnowledgeSearchRequest {
  query: string;
  limit?: number;
  filter?: JsonObject;
  citationMode?: CitationMode;
  rerank?: boolean;
  diversity?: number;
  tokenBudget?: number;
  debug?: boolean;
  noEvidenceThreshold?: number;
  denseOnlyMinCoverage?: number;
  rewrite?: boolean;
  cache?: boolean;
}

export interface KnowledgeSearchResult {
  snippets: import("kasitek-agent-runtime").KnowledgeSnippet[];
  citations: KnowledgeCitation[];
  provenance: KnowledgeProvenance[];
  noEvidence: boolean;
  latencyMs: number;
  cacheHit: boolean;
  candidates: number;
  diagnostics?: {
    denseCandidates: number;
    sparseCandidates: number;
    fusedCandidates: number;
    reranked: boolean;
    exactSearch?: boolean;
    filtered: number;
    tokenCount: number;
    indexVersion: number;
    timings: Record<string, number>;
  };
}

export type KnowledgeJobType = "ingest" | "reindex" | "delete" | "reembed";

export type KnowledgeJobStatus = "pending" | "running" | "done" | "failed" | "dead" | "cancelled";

export type KnowledgeDocumentStatus =
  | "pending"
  | "parsing"
  | "chunking"
  | "embedding"
  | "indexing"
  | "ready"
  | "failed"
  | "quarantined"
  | "deleted";

export type KnowledgeEventType =
  | "upload.started"
  | "upload.completed"
  | "upload.cancelled"
  | "upload.expired"
  | "document.parsing"
  | "document.chunking"
  | "document.embedding"
  | "document.indexing"
  | "document.ready"
  | "document.failed"
  | "document.reindexed"
  | "document.deleted"
  | "document.quarantined"
  | "search.started"
  | "search.completed"
  | "search.reranked"
  | "search.no_evidence"
  | "citation.referenced"
  | "evaluation.completed";

export interface ActivityEvent {
  id: string;
  tenantId: string;
  runId?: string;
  parentRunId?: string;
  conversationId?: string;
  sessionId?: string;
  agentId?: string;
  attempt?: number;
  kind:
    | "run"
    | "model"
    | "tool"
    | "knowledge"
    | "approval"
    | "child"
    | "engine"
    | "session"
    | "system";
  type: string;
  summary: string;
  visibility: "user" | "internal";
  data: JsonObject;
  createdAt: string;
}

export interface EvaluationCase {
  id: string;
  question: string;
  expectedDocumentIds?: string[];
  expectedChunkIds?: string[];
  expectedSources?: string[];
  expectedAnswer?: string;
  answer?: string;
  unanswerable?: boolean;
  filters?: JsonObject;
  metadata?: JsonObject;
}

export interface EvaluationMetrics {
  cases: number;
  recallAtK: number;
  mrr: number;
  ndcg: number;
  citationCorrectness: number;
  groundedness: number;
  noEvidencePrecision: number;
  noEvidenceRecall: number;
  averageLatencyMs: number;
  p95LatencyMs: number;
}

export interface EvaluationGate {
  minRecallAtK?: number;
  minMrr?: number;
  minNdcg?: number;
  minCitationCorrectness?: number;
  minGroundedness?: number;
  minNoEvidencePrecision?: number;
  maxP95LatencyMs?: number;
}

export interface EvaluationReport {
  id: string;
  knowledgeBaseId: string;
  name: string;
  metrics: EvaluationMetrics;
  gate: EvaluationGate;
  passed: boolean;
  failures: string[];
  cases: Array<{
    id: string;
    question: string;
    retrieved: string[];
    expected: string[];
    recall: number;
    reciprocalRank: number;
    ndcg: number;
    citationCorrect: boolean;
    grounded: boolean;
    latencyMs: number;
  }>;
  createdAt: string;
}

export interface RerankRequest {
  query: string;
  documents: Array<{ id: string; content: string; score: number; metadata?: JsonObject }>;
  topN?: number;
  signal?: AbortSignal;
}

export interface RerankResult {
  id: string;
  score: number;
}

export interface Reranker {
  readonly id: string;
  rerank(request: RerankRequest): Promise<RerankResult[]>;
}
