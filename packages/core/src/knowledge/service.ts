import { createHash, createHmac, randomUUID } from "node:crypto";
import type {
  Citation,
  JsonObject,
  KnowledgePort,
  KnowledgeQuery,
  KnowledgeSnippet,
  RetrievalConfig,
  RunEvent,
} from "kasitek-agent-runtime";
import type { Database } from "../../../db/src/db.js";
import type { KnowledgeConfig } from "../config.js";
import type { ServerTracer } from "../telemetry.js";
import { ActivityStore, activityFromRunEvent } from "./activity.js";
import { LruTtlCache, cacheKey } from "./cache.js";
import {
  buildChunkGroups,
  contentHash,
  estimateTokens,
} from "./chunking.js";
import type {
  CitationMode,
  EvaluationCase,
  EvaluationGate,
  EvaluationReport,
  KnowledgeCitation,
  KnowledgeJobStatus,
  KnowledgeJobType,
  KnowledgeProvenance,
  KnowledgeSearchRequest,
  KnowledgeSearchResult,
} from "./contracts.js";
import { evaluateKnowledgeDataset } from "./evaluation.js";
import {
  BatchEmbedder,
  type EmbeddingProvider,
} from "./embeddings.js";
import type { EmbeddingCache } from "./embeddings.js";
import type { KnowledgeIndex, KnowledgeIndexPoint } from "./index-backend.js";
import { parseKnowledgeDocument, type OcrHook, type ParsedDocument } from "./parsing.js";
import { redactKnowledgeText } from "./redaction.js";
import { LexicalReranker } from "./rerank.js";
import type { Reranker } from "./contracts.js";
import type { KnowledgeStorage } from "./storage.js";
import { knowledgeStorageKey, knowledgeUploadPartKey } from "./storage.js";

export interface KnowledgeBaseRow {
  id: string;
  tenant_id: string;
  name: string;
  description: string | null;
  embedding_provider: string;
  embedding_model: string;
  embedding_dim: number;
  chunk_size: number;
  chunk_overlap: number;
  retrieval_config: JsonObject;
  index_backend: string;
  status: string;
  is_default: boolean;
  active_index_version: number;
  citation_mode: CitationMode;
  retrieval_defaults: JsonObject;
  redaction_config: JsonObject;
  storage_bytes: string | number;
  embedding_tokens: string | number;
  embedding_cost_usd: string | number;
  created_at: Date;
  updated_at: Date;
}

export interface KnowledgeDocumentRow {
  id: string;
  tenant_id: string;
  kb_id: string;
  filename: string;
  mime_type: string;
  size_bytes: string | number;
  sha256: string;
  storage_key: string;
  current_version: number;
  status: string;
  metadata: JsonObject;
  acl: JsonObject;
  language: string | null;
  scan_status: string;
  indexed_at: Date | null;
  deduplicated_from: string | null;
  error: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface KnowledgeVersionRow {
  id: string;
  tenant_id: string;
  kb_id: string;
  document_id: string;
  version: number;
  storage_key: string;
  sha256: string;
  status: string;
  parser: string | null;
  parser_version: string | null;
  language: string | null;
  token_count: number;
  embedding_tokens: string | number;
  embedding_cost_usd: string | number;
  error: string | null;
  activated_at: Date | null;
  created_at: Date;
}

export interface KnowledgeJobRow {
  id: string;
  tenant_id: string;
  kb_id: string;
  document_id: string | null;
  document_version_id: string | null;
  type: KnowledgeJobType;
  status: KnowledgeJobStatus;
  attempts: number;
  lease_owner: string | null;
  lease_expires_at: Date | null;
  lease_generation: number;
  progress: number;
  stage: string | null;
  metrics: JsonObject;
  idempotency_key: string | null;
  payload: JsonObject;
  available_at: Date;
  error: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface KnowledgeUploadSessionRow {
  id: string;
  tenant_id: string;
  kb_id: string;
  document_id: string | null;
  filename: string;
  mime_type: string;
  size_bytes: string | number;
  storage_key: string;
  status: string;
  parts_total: number;
  parts_received: number;
  checksum: string | null;
  metadata: JsonObject;
  expires_at: Date;
  canceled_at: Date | null;
  created_at: Date;
}

export type KnowledgeSearchOptions = Omit<KnowledgeSearchRequest, "query"> & {
  identity?: { principalId: string; grants: readonly string[] };
  runId?: string;
  threadId?: string;
  emitActivity?: boolean;
};

export interface KnowledgeTarget {
  knowledgeBaseId: string;
  limit?: number;
  filter?: JsonObject;
  required?: boolean;
  citationMode?: CitationMode;
}

export interface KnowledgeServiceOptions {
  storage: KnowledgeStorage;
  embeddingProvider: EmbeddingProvider;
  index: KnowledgeIndex;
  config: KnowledgeConfig;
  reranker?: Reranker;
  ocr?: OcrHook;
  malwareScanner?: (input: {
    data: Buffer;
    filename: string;
    mimeType: string;
  }) => Promise<{ clean: boolean; reason?: string }>;
  embeddingCache?: EmbeddingCache;
  embeddingBatchSize?: number;
  embeddingConcurrency?: number;
  embeddingMaxRetries?: number;
  workerId?: string;
  maxAttempts?: number;
  maxTenantConcurrency?: number;
  activity?: ActivityStore;
  cache?: LruTtlCache<string, KnowledgeSearchResult>;
  publicBaseUrl?: string;
  webhookFetch?: typeof fetch;
  queryRewriteFetch?: typeof fetch;
  tracer?: ServerTracer;
  resolveEmbeddingProvider?: (input: {
    provider: string;
    model: string;
    dimensions: number;
  }) => EmbeddingProvider;
}

export class KnowledgeQuotaError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "KnowledgeQuotaError";
  }
}

export class KnowledgeJobCancelledError extends Error {
  constructor(message = "knowledge job cancelled") {
    super(message);
    this.name = "KnowledgeJobCancelledError";
  }
}

export class KnowledgeNoEvidenceError extends Error {
  constructor(message = "no knowledge evidence found") {
    super(message);
    this.name = "KnowledgeNoEvidenceError";
  }
}

function asJson(value: unknown): string {
  return JSON.stringify(value ?? {});
}

function number(value: unknown): number {
  return typeof value === "number" ? value : Number(value ?? 0);
}

function normalizeQuery(value: string): string {
  return value
    .normalize("NFKC")
    // eslint-disable-next-line no-control-regex
    .replace(/\u0000/g, "")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 4000);
}

function encodeCursor(value: { createdAt: Date; id: string }): string {
  return Buffer.from(`${value.createdAt.toISOString()}|${value.id}`).toString("base64url");
}

function decodeCursor(value: string | undefined): { createdAt: string; id: string } | undefined {
  if (!value) return undefined;
  try {
    const decoded = Buffer.from(value, "base64url").toString("utf8");
    const separator = decoded.lastIndexOf("|");
    if (separator <= 0) return undefined;
    return { createdAt: decoded.slice(0, separator), id: decoded.slice(separator + 1) };
  } catch {
    return undefined;
  }
}

function truncateToTokens(text: string, tokens: number): string {
  const maxCharacters = Math.max(0, tokens * 4);
  if (text.length <= maxCharacters) return text;
  return `${text.slice(0, maxCharacters).trimEnd()}…`;
}

const QUERY_STOPWORDS = new Set([
  "the", "and", "for", "with", "from", "that", "this", "what", "when", "where",
  "why", "who", "which", "how", "long", "many", "much", "does", "do", "did",
  "is", "are", "was", "were", "can", "could", "should", "would", "will", "shall",
  "you", "your", "our", "their", "its", "his", "her", "they", "them", "there",
  "about", "into", "over", "under", "between", "after", "before", "have", "has",
  "had", "not", "but", "all", "any", "some", "such", "than", "then", "also",
]);

function tokenSet(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9\u00c0-\u024f]+/)
      .filter((token) => token.length > 2),
  );
}

function queryCoverageTerms(text: string): Set<string> {
  return new Set([...tokenSet(text)].filter((token) => !QUERY_STOPWORDS.has(token)));
}

function sparseQueryText(text: string): string {
  return [...tokenSet(text)].join(" or ");
}

function lexicalCoverage(queryTerms: Set<string>, content: string): number {
  if (queryTerms.size === 0) return 1;
  const contentTerms = tokenSet(content);
  let matched = 0;
  for (const term of queryTerms) {
    if (contentTerms.has(term)) {
      matched += 1;
      continue;
    }
    if (term.length < 4) continue;
    for (const candidate of contentTerms) {
      if (candidate.length >= 4 && (candidate.startsWith(term) || term.startsWith(candidate))) {
        matched += 1;
        break;
      }
    }
  }
  return matched / queryTerms.size;
}

function splitKnowledgeFilter(filter: JsonObject): {
  metadata: JsonObject;
  language?: string;
  createdAfter?: string;
  createdBefore?: string;
} {
  const metadata: JsonObject = {};
  let language: string | undefined;
  let createdAfter: string | undefined;
  let createdBefore: string | undefined;
  for (const [key, value] of Object.entries(filter)) {
    if (key === "language" && typeof value === "string") language = value;
    else if (key === "createdAfter" && typeof value === "string") createdAfter = value;
    else if (key === "createdBefore" && typeof value === "string") createdBefore = value;
    else metadata[key] = value as never;
  }
  return {
    metadata,
    ...(language ? { language } : {}),
    ...(createdAfter ? { createdAfter } : {}),
    ...(createdBefore ? { createdBefore } : {}),
  };
}

function canAccessKnowledge(
  acl: JsonObject | undefined,
  identity: { principalId: string; grants: readonly string[] },
): boolean {
  const value = acl ?? {};
  if (Object.keys(value).length === 0 || value.public === true) return true;
  const principals = Array.isArray(value.principals) ? value.principals : [];
  if (principals.includes(identity.principalId)) return true;
  const grants = Array.isArray(value.grants) ? value.grants : [];
  return grants.some((grant) => identity.grants.includes(String(grant)));
}

function matchesKnowledgeFilter(
  row: CandidateRow,
  parts: ReturnType<typeof splitKnowledgeFilter>,
  identity: { principalId: string; grants: readonly string[] },
): boolean {
  if (!canAccessKnowledge(row.acl, identity)) return false;
  if (parts.language && row.language !== parts.language) return false;
  if (parts.createdAfter && new Date(row.document_created_at).getTime() < new Date(parts.createdAfter).getTime()) {
    return false;
  }
  if (parts.createdBefore && new Date(row.document_created_at).getTime() > new Date(parts.createdBefore).getTime()) {
    return false;
  }
  for (const [key, value] of Object.entries(parts.metadata)) {
    if (JSON.stringify(row.metadata[key]) !== JSON.stringify(value)) return false;
  }
  return true;
}

function jaccard(left: Set<string>, right: Set<string>): number {
  if (left.size === 0 && right.size === 0) return 1;
  let intersection = 0;
  for (const value of left) if (right.has(value)) intersection += 1;
  return intersection / (left.size + right.size - intersection);
}

interface CandidateRow {
  id: string;
  tenant_id: string;
  kb_id: string;
  document_id: string;
  document_version_id: string;
  parent_chunk_id: string | null;
  ordinal: number;
  content: string;
  token_count: number;
  metadata: JsonObject;
  index_version: number;
  content_hash: string | null;
  filename: string;
  mime_type: string;
  acl: JsonObject;
  document_metadata: JsonObject;
  version: number;
  language: string | null;
  document_created_at: Date;
  parent_content: string | null;
  parent_metadata: JsonObject | null;
  parent_token_count: number | null;
}

interface FusedCandidate {
  row: CandidateRow;
  fusedScore: number;
  denseRank?: number;
  sparseRank?: number;
  score: number;
}

export class KnowledgeService {
  readonly workerId: string;
  readonly maxAttempts: number;
  readonly maxTenantConcurrency: number;
  private readonly reranker: Reranker;
  private readonly cache: LruTtlCache<string, KnowledgeSearchResult>;
  private readonly activity?: ActivityStore;
  private readonly chunkCountCache = new Map<string, { count: number; expiresAt: number }>();

  constructor(
    private readonly db: Database,
    private readonly options: KnowledgeServiceOptions,
  ) {
    this.workerId = options.workerId ?? `knowledge-${process.pid}`;
    this.maxAttempts = options.maxAttempts ?? 3;
    this.maxTenantConcurrency = options.maxTenantConcurrency ?? 2;
    this.reranker = options.reranker ?? new LexicalReranker();
    this.cache =
      options.cache ??
      new LruTtlCache<string, KnowledgeSearchResult>(
        options.config.cache.maxEntries,
        options.config.cache.ttlMs,
      );
    this.activity = options.activity;
  }

  // ---------------------------------------------------------------------------
  // Knowledge bases
  // ---------------------------------------------------------------------------

  async createKnowledgeBase(
    tenantId: string,
    input: {
      name: string;
      description?: string;
      embeddingProvider?: string;
      embeddingModel?: string;
      embeddingDim?: number;
      chunkSize?: number;
      chunkOverlap?: number;
      retrievalDefaults?: JsonObject;
      citationMode?: CitationMode;
      indexBackend?: "pgvector" | "qdrant";
      redactionConfig?: JsonObject;
      isDefault?: boolean;
    },
  ): Promise<KnowledgeBaseRow> {
    const name = input.name.trim();
    if (!name) throw new Error("knowledge base name is required");
    await this.checkQuota(tenantId, "knowledge_bases", 1);
    const embeddingDim = input.embeddingDim ?? this.options.embeddingProvider.dimensions;
    const indexBackend = input.indexBackend ?? this.options.config.indexBackend;
    if (indexBackend === "pgvector" && embeddingDim !== 1536) {
      throw new Error("pgvector backend currently requires 1536-dimensional embeddings");
    }
    const chunkSize = Math.max(100, Math.min(input.chunkSize ?? this.options.config.chunkSize, 4000));
    const chunkOverlap = Math.max(
      0,
      Math.min(input.chunkOverlap ?? this.options.config.chunkOverlap, chunkSize - 1),
    );
    const row = await this.db.tx(async (client) => {
      if (input.isDefault) {
        await client.query(
          `update knowledge_bases set is_default = false
           where tenant_id = $1 and is_default = true`,
          [tenantId],
        );
      }
      const inserted = await client.query<KnowledgeBaseRow>(
        `insert into knowledge_bases(
           id, tenant_id, name, description, embedding_provider, embedding_model,
           embedding_dim, chunk_size, chunk_overlap, retrieval_config, retrieval_defaults,
           index_backend, citation_mode, redaction_config, is_default
         ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $10::jsonb, $11, $12, $13::jsonb, $14)
         returning *`,
        [
          randomUUID(),
          tenantId,
          name,
          input.description ?? null,
          input.embeddingProvider ?? this.options.embeddingProvider.id,
          input.embeddingModel ?? this.options.embeddingProvider.model,
          embeddingDim,
          chunkSize,
          chunkOverlap,
          asJson(input.retrievalDefaults ?? {}),
          indexBackend,
          input.citationMode ?? this.options.config.citationMode,
          asJson(input.redactionConfig ?? {}),
          input.isDefault ?? false,
        ],
      );
      return inserted.rows[0]!;
    });
    await this.emitEvent(tenantId, {
      kbId: row!.id,
      type: "document.ready",
      summary: `Knowledge base "${name}" created`,
      data: { knowledgeBaseId: row!.id },
      activity: true,
    });
    return row!;
  }

  async ensureDefaultCollection(tenantId: string): Promise<KnowledgeBaseRow> {
    const existing = await this.db.one<KnowledgeBaseRow>(
      `select * from knowledge_bases where tenant_id = $1 and is_default = true limit 1`,
      [tenantId],
    );
    if (existing) return existing;
    const general = await this.db.one<KnowledgeBaseRow>(
      `select * from knowledge_bases
       where tenant_id = $1 and lower(name) = 'general'
       order by created_at asc limit 1`,
      [tenantId],
    );
    if (general) {
      return (await this.updateKnowledgeBase(tenantId, general.id, { isDefault: true })) ?? general;
    }
    try {
      return await this.createKnowledgeBase(tenantId, {
        name: "General",
        description: "Shared knowledge for all agents",
        isDefault: true,
      });
    } catch {
      const fallback = await this.db.one<KnowledgeBaseRow>(
        `select * from knowledge_bases where tenant_id = $1 and is_default = true limit 1`,
        [tenantId],
      );
      if (fallback) return fallback;
      throw new Error("could not create the default collection");
    }
  }

  async listKnowledgeBases(
    tenantId: string,
  ): Promise<Array<KnowledgeBaseRow & { document_count: number; chunk_count: number }>> {
    return this.db.query(
      `select kb.*,
         (select count(*)::int from knowledge_documents d
          where d.kb_id = kb.id and d.status <> 'deleted') as document_count,
         (select count(*)::int from knowledge_chunks c
          where c.kb_id = kb.id and c.index_version = kb.active_index_version
            and c.metadata->>'kind' = 'child') as chunk_count
       from knowledge_bases kb
       where kb.tenant_id = $1
       order by kb.created_at desc`,
      [tenantId],
    );
  }

  async getKnowledgeBase(tenantId: string, kbId: string): Promise<KnowledgeBaseRow | undefined> {
    return this.db.one<KnowledgeBaseRow>(
      `select * from knowledge_bases where id = $1 and tenant_id = $2`,
      [kbId, tenantId],
    );
  }

  async updateKnowledgeBase(
    tenantId: string,
    kbId: string,
    patch: {
      name?: string;
      description?: string;
      retrievalDefaults?: JsonObject;
      citationMode?: CitationMode;
      chunkSize?: number;
      chunkOverlap?: number;
      redactionConfig?: JsonObject;
      status?: string;
      isDefault?: boolean;
    },
  ): Promise<KnowledgeBaseRow | undefined> {
    const current = await this.getKnowledgeBase(tenantId, kbId);
    if (!current) return undefined;
    const chunkSize = Math.max(100, Math.min(patch.chunkSize ?? current.chunk_size, 4000));
    const chunkOverlap = Math.max(
      0,
      Math.min(patch.chunkOverlap ?? current.chunk_overlap, chunkSize - 1),
    );
    if (patch.isDefault === true) {
      await this.db.query(
        `update knowledge_bases set is_default = false
         where tenant_id = $1 and id <> $2 and is_default = true`,
        [tenantId, kbId],
      );
    }
    return this.db.one<KnowledgeBaseRow>(
      `update knowledge_bases
       set name = $3, description = $4, retrieval_config = $5::jsonb,
           retrieval_defaults = $5::jsonb, citation_mode = $6, chunk_size = $7,
           chunk_overlap = $8, redaction_config = $9::jsonb, status = $10,
           is_default = $11, updated_at = now()
       where id = $1 and tenant_id = $2
       returning *`,
      [
        kbId,
        tenantId,
        patch.name?.trim() || current.name,
        patch.description ?? current.description,
        asJson(patch.retrievalDefaults ?? current.retrieval_defaults),
        patch.citationMode ?? current.citation_mode,
        chunkSize,
        chunkOverlap,
        asJson(patch.redactionConfig ?? current.redaction_config),
        patch.status ?? current.status,
        patch.isDefault ?? current.is_default,
      ],
    );
  }

  async deleteKnowledgeBase(tenantId: string, kbId: string): Promise<boolean> {
    const kb = await this.getKnowledgeBase(tenantId, kbId);
    if (!kb) return false;
    if (kb.is_default) {
      throw new Error("cannot delete the default collection; set another default first");
    }
    const documents = await this.db.query<{ id: string; storage_key: string }>(
      `select id, storage_key from knowledge_documents where kb_id = $1 and tenant_id = $2`,
      [kbId, tenantId],
    );
    const versions = await this.db.query<{ storage_key: string }>(
      `select storage_key from knowledge_document_versions where kb_id = $1 and tenant_id = $2`,
      [kbId, tenantId],
    );
    for (const document of documents) {
      await this.options.index.deleteDocument(tenantId, kbId, document.id).catch(() => undefined);
    }
    await this.options.index.deleteKnowledgeBase?.(tenantId, kbId).catch(() => undefined);
    for (const key of new Set([...documents.map((row) => row.storage_key), ...versions.map((row) => row.storage_key)])) {
      await this.options.storage.delete(key).catch(() => undefined);
    }
    const deleted = await this.db.query<{ id: string }>(
      `delete from knowledge_bases where id = $1 and tenant_id = $2 returning id`,
      [kbId, tenantId],
    );
    if (deleted.length > 0) {
      await this.emitEvent(tenantId, {
        kbId,
        type: "document.deleted",
        summary: `Knowledge base "${kb.name}" deleted`,
        data: { knowledgeBaseId: kbId },
        activity: true,
      });
    }
    return deleted.length > 0;
  }

  // ---------------------------------------------------------------------------
  // Upload sessions
  // ---------------------------------------------------------------------------

  async createUploadSession(
    tenantId: string,
    kbId: string,
    input: {
      filename: string;
      mimeType: string;
      sizeBytes: number;
      documentId?: string;
      partsTotal?: number;
      checksum?: string;
      metadata?: JsonObject;
    },
  ): Promise<{
    id: string;
    storageKey: string;
    expiresAt: Date;
    uploadUrl?: string;
    parts: Array<{ partNumber: number; uploadUrl?: string }>;
  }> {
    const kb = await this.getKnowledgeBase(tenantId, kbId);
    if (!kb) throw new Error("knowledge base not found");
    const filename = input.filename.trim();
    if (!filename) throw new Error("filename is required");
    const sizeBytes = Math.max(0, Math.floor(input.sizeBytes));
    if (sizeBytes <= 0) throw new Error("file size must be greater than zero");
    if (sizeBytes > this.options.config.maxFileBytes) {
      throw new KnowledgeQuotaError(
        "FILE_TOO_LARGE",
        `file exceeds the ${this.options.config.maxFileBytes} byte limit`,
      );
    }
    if (
      this.options.config.allowedMimeTypes.length > 0 &&
      !this.options.config.allowedMimeTypes.includes(input.mimeType)
    ) {
      throw new Error(`unsupported MIME type: ${input.mimeType}`);
    }
    const extension = filename.toLowerCase().split(".").pop() ?? "";
    if (
      ["exe", "bat", "cmd", "com", "msi", "dll", "scr", "js", "vbs", "ps1", "sh", "jar"].includes(
        extension,
      )
    ) {
      throw new Error(`unsupported file extension: ${extension}`);
    }
    if (input.documentId) {
      const document = await this.getDocument(tenantId, kbId, input.documentId);
      if (!document) throw new Error("document not found");
    }
    await this.checkQuota(tenantId, "knowledge_storage_bytes", sizeBytes);
    const id = randomUUID();
    const partsTotal = Math.max(1, Math.min(Math.floor(input.partsTotal ?? 1), 10_000));
    const storageKey = knowledgeStorageKey({
      tenantId,
      knowledgeBaseId: kbId,
      documentId: input.documentId ?? id,
      version: input.documentId ? 0 : 0,
      filename,
    }).replace(`/v0/`, `/uploads/${id}/`);
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000);
    await this.db.query(
      `insert into knowledge_upload_sessions(
         id, tenant_id, kb_id, document_id, filename, mime_type, size_bytes,
         storage_key, parts_total, checksum, metadata, expires_at
       ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12)`,
      [
        id,
        tenantId,
        kbId,
        input.documentId ?? null,
        filename,
        input.mimeType,
        sizeBytes,
        storageKey,
        partsTotal,
        input.checksum ?? null,
        asJson(input.metadata ?? {}),
        expiresAt,
      ],
    );
    const parts: Array<{ partNumber: number; uploadUrl?: string }> = [];
    for (let partNumber = 1; partNumber <= partsTotal; partNumber += 1) {
      const key = partsTotal === 1
        ? storageKey
        : knowledgeUploadPartKey({ tenantId, knowledgeBaseId: kbId, sessionId: id, partNumber });
      const uploadUrl = await this.options.storage.presignPut?.(key, 900);
      parts.push({ partNumber, ...(uploadUrl ? { uploadUrl } : {}) });
    }
    await this.emitEvent(tenantId, {
      kbId,
      type: "upload.started",
      summary: `Upload started for ${filename}`,
      data: { sessionId: id, filename, sizeBytes, partsTotal },
    });
    return {
      id,
      storageKey,
      expiresAt,
      ...(parts.length === 1 && parts[0]?.uploadUrl ? { uploadUrl: parts[0].uploadUrl } : {}),
      parts,
    };
  }

  async getUploadSession(
    tenantId: string,
    kbId: string,
    sessionId: string,
  ): Promise<KnowledgeUploadSessionRow | undefined> {
    return this.db.one<KnowledgeUploadSessionRow>(
      `select * from knowledge_upload_sessions
       where id = $1 and kb_id = $2 and tenant_id = $3`,
      [sessionId, kbId, tenantId],
    );
  }

  async writeUpload(
    tenantId: string,
    kbId: string,
    sessionId: string,
    data: Buffer,
    partNumber = 1,
  ): Promise<void> {
    const session = await this.getUploadSession(tenantId, kbId, sessionId);
    if (!session) throw new Error("upload session not found");
    if (session.status !== "pending") throw new Error("upload session is not pending");
    if (session.canceled_at) throw new Error("upload session was cancelled");
    if (session.expires_at.getTime() <= Date.now()) throw new Error("upload session expired");
    if (data.length === 0) throw new Error("upload part is empty");
    if (partNumber < 1 || partNumber > session.parts_total) {
      throw new Error(`part number must be between 1 and ${session.parts_total}`);
    }
    const sha256 = createHash("sha256").update(data).digest("hex");
    if (session.parts_total === 1) {
      if (data.length > this.options.config.maxFileBytes) {
        throw new KnowledgeQuotaError("FILE_TOO_LARGE", "uploaded file exceeds the configured limit");
      }
      await this.options.storage.put(session.storage_key, data);
      await this.db.query(
        `update knowledge_upload_sessions
         set status = 'uploaded', parts_received = 1
         where id = $1`,
        [sessionId],
      );
      return;
    }
    const key = knowledgeUploadPartKey({ tenantId, knowledgeBaseId: kbId, sessionId, partNumber });
    await this.options.storage.put(key, data);
    await this.db.query(
      `insert into knowledge_upload_parts(session_id, part_number, storage_key, size_bytes, sha256)
       values ($1, $2, $3, $4, $5)
       on conflict (session_id, part_number) do update
       set storage_key = excluded.storage_key, size_bytes = excluded.size_bytes,
           sha256 = excluded.sha256`,
      [sessionId, partNumber, key, data.length, sha256],
    );
    const received = await this.db.one<{ count: string }>(
      `select count(*)::text as count from knowledge_upload_parts where session_id = $1`,
      [sessionId],
    );
    await this.db.query(
      `update knowledge_upload_sessions
       set status = case when $2::int >= parts_total then 'uploaded' else 'pending' end,
           parts_received = $2::int
       where id = $1`,
      [sessionId, number(received?.count)],
    );
  }

  async completeUpload(
    tenantId: string,
    kbId: string,
    sessionId: string,
    input: { metadata?: JsonObject; checksum?: string; idempotencyKey?: string } = {},
  ): Promise<{ document: KnowledgeDocumentRow; job: KnowledgeJobRow; deduplicated: boolean }> {
    const session = await this.getUploadSession(tenantId, kbId, sessionId);
    if (!session) throw new Error("upload session not found");
    if (session.status === "completed" && session.document_id) {
      const document = await this.getDocument(tenantId, kbId, session.document_id);
      if (document) {
        const job = await this.db.one<KnowledgeJobRow>(
          `select * from knowledge_jobs where document_id = $1 order by created_at desc limit 1`,
          [document.id],
        );
        if (job) return { document, job, deduplicated: Boolean(document.deduplicated_from) };
      }
    }
    if (session.canceled_at) throw new Error("upload session was cancelled");
    if (session.expires_at.getTime() <= Date.now()) throw new Error("upload session expired");
    if (session.status !== "uploaded" || session.parts_received < session.parts_total) {
      throw new Error(`upload is incomplete: received ${session.parts_received} of ${session.parts_total} parts`);
    }
    const buffers: Buffer[] = [];
    if (session.parts_total === 1) {
      buffers.push(await this.options.storage.get(session.storage_key));
    } else {
      const parts = await this.db.query<{ storage_key: string }>(
        `select storage_key from knowledge_upload_parts
         where session_id = $1 order by part_number asc`,
        [sessionId],
      );
      for (const part of parts) buffers.push(await this.options.storage.get(part.storage_key));
    }
    const data = Buffer.concat(buffers);
    if (data.length === 0) throw new Error("uploaded file is empty");
    if (data.length > this.options.config.maxFileBytes) {
      throw new KnowledgeQuotaError("FILE_TOO_LARGE", "uploaded file exceeds the configured limit");
    }
    const sha256 = createHash("sha256").update(data).digest("hex");
    const expectedChecksum = (input.checksum ?? session.checksum)?.replace(/^sha256:/i, "").toLowerCase();
    if (expectedChecksum && expectedChecksum !== sha256) {
      throw new Error("upload checksum does not match");
    }
    await this.checkQuota(tenantId, "knowledge_storage_bytes", data.length);

    const existingDocument = session.document_id
      ? await this.getDocument(tenantId, kbId, session.document_id)
      : undefined;
    const dedupe = existingDocument
      ? undefined
      : await this.db.one<KnowledgeDocumentRow>(
          `select * from knowledge_documents
           where tenant_id = $1 and kb_id = $2 and sha256 = $3 and status = 'ready'
           order by created_at asc limit 1`,
          [tenantId, kbId, sha256],
        );

    const documentId = existingDocument?.id ?? randomUUID();
    const version = existingDocument ? existingDocument.current_version + 1 : 1;
    const versionId = randomUUID();
    const metadata = { ...session.metadata, ...(input.metadata ?? {}) };
    const storageKey = knowledgeStorageKey({
      tenantId,
      knowledgeBaseId: kbId,
      documentId,
      version,
      filename: session.filename,
    });
    if (this.options.malwareScanner) {
      const scan = await this.options.malwareScanner({
        data,
        filename: session.filename,
        mimeType: session.mime_type,
      });
      if (!scan.clean) {
        const reason = scan.reason ?? "malware scanner rejected the upload";
        await this.options.storage.put(storageKey, data);
        const quarantined = await this.db.tx(async (client) => {
          let document: KnowledgeDocumentRow;
          if (existingDocument) {
            document = existingDocument;
            await client.query(
              `insert into knowledge_document_versions(
                 id, tenant_id, kb_id, document_id, version, storage_key, sha256,
                 status, error
               ) values ($1, $2, $3, $4, $5, $6, $7, 'quarantined', $8)`,
              [versionId, tenantId, kbId, documentId, version, storageKey, sha256, reason],
            );
          } else {
            document = (
              await client.query<KnowledgeDocumentRow>(
                `insert into knowledge_documents(
                   id, tenant_id, kb_id, filename, mime_type, size_bytes, sha256,
                   storage_key, current_version, status, metadata, scan_status, error
                 ) values ($1, $2, $3, $4, $5, $6, $7, $8, 0, 'quarantined',
                   $9::jsonb, 'quarantined', $10)
                 returning *`,
                [
                  documentId,
                  tenantId,
                  kbId,
                  session.filename,
                  session.mime_type,
                  data.length,
                  sha256,
                  storageKey,
                  asJson(metadata),
                  reason,
                ],
              )
            ).rows[0]!;
            await client.query(
              `insert into knowledge_document_versions(
                 id, tenant_id, kb_id, document_id, version, storage_key, sha256,
                 status, error
               ) values ($1, $2, $3, $4, 1, $5, $6, 'quarantined', $7)`,
              [versionId, tenantId, kbId, documentId, storageKey, sha256, reason],
            );
          }
          const job = (
            await client.query<KnowledgeJobRow>(
              `insert into knowledge_jobs(
                 id, tenant_id, kb_id, document_id, document_version_id, type,
                 status, attempts, progress, stage, error, metrics
               ) values ($1, $2, $3, $4, $5, 'ingest', 'failed', 1, 0,
                 'quarantined', $6, $7::jsonb)
               returning *`,
              [
                randomUUID(),
                tenantId,
                kbId,
                documentId,
                versionId,
                reason,
                asJson({ quarantined: true, reason }),
              ],
            )
          ).rows[0]!;
          await client.query(
            `update knowledge_upload_sessions
             set status = 'completed', document_id = $2
             where id = $1`,
            [sessionId, documentId],
          );
          return { document, job };
        });
        await this.cleanupUploadObjects(session);
        await this.emitEvent(tenantId, {
          kbId,
          documentId,
          jobId: quarantined.job.id,
          type: "document.quarantined",
          summary: `${session.filename} quarantined: ${reason}`,
          data: { documentId, reason },
          activity: true,
        });
        return { ...quarantined, deduplicated: false };
      }
    }
    await this.options.storage.put(storageKey, data);

    if (dedupe) {
      const result = await this.db.tx(async (client) => {
        const document = await client.query<KnowledgeDocumentRow>(
          `insert into knowledge_documents(
             id, tenant_id, kb_id, filename, mime_type, size_bytes, sha256,
             storage_key, current_version, status, metadata, acl, language,
             scan_status, indexed_at, deduplicated_from
           ) values ($1, $2, $3, $4, $5, $6, $7, $8, 1, 'ready', $9::jsonb,
             $10::jsonb, $11, 'clean', now(), $12)
           returning *`,
          [
            documentId,
            tenantId,
            kbId,
            session.filename,
            session.mime_type,
            data.length,
            sha256,
            storageKey,
            asJson(metadata),
            asJson(dedupe.acl),
            dedupe.language,
            dedupe.id,
          ],
        );
        await client.query(
          `insert into knowledge_document_versions(
             id, tenant_id, kb_id, document_id, version, storage_key, sha256,
             status, parser, parser_version, language, token_count, activated_at
           )
           select $1, $2, $3, $4, 1, $5, $6, 'ready', parser, parser_version,
                  language, token_count, now()
           from knowledge_document_versions
           where document_id = $7 and version = $8`,
          [versionId, tenantId, kbId, documentId, storageKey, sha256, dedupe.id, dedupe.current_version],
        );
        await this.cloneChunks(
          client,
          tenantId,
          kbId,
          dedupe.id,
          dedupe.current_version,
          documentId,
          versionId,
        );
        const job = await client.query<KnowledgeJobRow>(
          `insert into knowledge_jobs(
             id, tenant_id, kb_id, document_id, document_version_id, type, status,
             attempts, progress, stage, metrics
           ) values ($1, $2, $3, $4, $5, 'ingest', 'done', 1, 100, 'complete', $6::jsonb)
           returning *`,
          [randomUUID(), tenantId, kbId, documentId, versionId, asJson({ deduplicated: true })],
        );
        await client.query(
          `update knowledge_upload_sessions
           set status = 'completed', document_id = $2
           where id = $1`,
          [sessionId, documentId],
        );
        return { document: document.rows[0]!, job: job.rows[0]! };
      });
      await this.cleanupUploadObjects(session);
      await this.emitEvent(tenantId, {
        kbId,
        documentId,
        type: "upload.completed",
        summary: `${session.filename} deduplicated against an existing document`,
        data: { documentId, sha256, deduplicatedFrom: dedupe.id },
      });
      return { ...result, deduplicated: true };
    }

    const result = await this.db.tx(async (client) => {
      let document: KnowledgeDocumentRow;
      if (existingDocument) {
        document = (
          await client.query<KnowledgeDocumentRow>(
            `update knowledge_documents
             set filename = $2, mime_type = $3, size_bytes = $4, sha256 = $5,
                 storage_key = $6, status = 'pending', metadata = $7::jsonb,
                 error = null, updated_at = now()
             where id = $1
             returning *`,
            [
              documentId,
              session.filename,
              session.mime_type,
              data.length,
              sha256,
              storageKey,
              asJson(metadata),
            ],
          )
        ).rows[0]!;
      } else {
        document = (
          await client.query<KnowledgeDocumentRow>(
            `insert into knowledge_documents(
               id, tenant_id, kb_id, filename, mime_type, size_bytes, sha256,
               storage_key, current_version, status, metadata
             ) values ($1, $2, $3, $4, $5, $6, $7, $8, 0, 'pending', $9::jsonb)
             returning *`,
            [
              documentId,
              tenantId,
              kbId,
              session.filename,
              session.mime_type,
              data.length,
              sha256,
              storageKey,
              asJson(metadata),
            ],
          )
        ).rows[0]!;
      }
      await client.query(
        `insert into knowledge_document_versions(
           id, tenant_id, kb_id, document_id, version, storage_key, sha256, status
         ) values ($1, $2, $3, $4, $5, $6, $7, 'pending')`,
        [versionId, tenantId, kbId, documentId, version, storageKey, sha256],
      );
      const idempotencyKey =
        input.idempotencyKey ?? `ingest:${documentId}:${version}:${sha256}`;
      const job = await client.query<KnowledgeJobRow>(
        `insert into knowledge_jobs(
           id, tenant_id, kb_id, document_id, document_version_id, type,
           idempotency_key, payload
         ) values ($1, $2, $3, $4, $5, 'ingest', $6, $7::jsonb)
         on conflict (tenant_id, idempotency_key) where idempotency_key is not null
         do update set updated_at = now()
         returning *`,
        [
          randomUUID(),
          tenantId,
          kbId,
          documentId,
          versionId,
          idempotencyKey,
          asJson({ filename: session.filename, version }),
        ],
      );
      await client.query(
        `update knowledge_upload_sessions
         set status = 'completed', document_id = $2
         where id = $1`,
        [sessionId, documentId],
      );
      return { document, job: job.rows[0]! };
    });
    await this.cleanupUploadObjects(session);
    await this.emitEvent(tenantId, {
      kbId,
      documentId,
      type: "upload.completed",
      summary: `Upload completed for ${session.filename}`,
      data: { documentId, version, sizeBytes: data.length, sha256 },
    });
    return { ...result, deduplicated: false };
  }

  async cancelUpload(tenantId: string, kbId: string, sessionId: string): Promise<boolean> {
    const session = await this.getUploadSession(tenantId, kbId, sessionId);
    if (!session) return false;
    if (session.status === "completed") return false;
    await this.db.query(
      `update knowledge_upload_sessions
       set status = 'cancelled', canceled_at = now()
       where id = $1`,
      [sessionId],
    );
    await this.cleanupUploadObjects(session);
    await this.emitEvent(tenantId, {
      kbId,
      type: "upload.cancelled",
      summary: `Upload cancelled for ${session.filename}`,
      data: { sessionId },
    });
    return true;
  }

  async cleanupRetention(olderThanDays = this.options.config.retentionDays ?? 30): Promise<{
    versions: number;
    chunks: number;
    jobs: number;
    logs: number;
    events: number;
    activity: number;
    uploads: number;
  }> {
    const tenants = await this.db.query<{ id: string }>(
      `select id from tenants where legal_hold = false`,
    );
    let versions = 0;
    let chunks = 0;
    let jobs = 0;
    let logs = 0;
    let events = 0;
    let activity = 0;
    for (const tenant of tenants) {
      const oldVersions = await this.db.query<{
        id: string;
        kb_id: string;
        document_id: string;
        storage_key: string;
      }>(
        `select v.id, v.kb_id, v.document_id, v.storage_key
         from knowledge_document_versions v
         join knowledge_documents d on d.id = v.document_id
         where v.tenant_id = $1
           and v.version < d.current_version
           and v.created_at < now() - make_interval(days => $2)`,
        [tenant.id, olderThanDays],
      );
      for (const version of oldVersions) {
        await this.options.index
          .deleteVersion(tenant.id, version.kb_id, version.id)
          .catch(() => undefined);
        await this.options.storage.delete(version.storage_key).catch(() => undefined);
        const deletedChunks = await this.db.query<{ id: string }>(
          `delete from knowledge_chunks where document_version_id = $1 returning id`,
          [version.id],
        );
        chunks += deletedChunks.length;
        await this.db.query(`delete from knowledge_document_versions where id = $1`, [version.id]);
        versions += 1;
      }
      const oldJobs = await this.db.query<{ id: string }>(
        `delete from knowledge_jobs
         where tenant_id = $1 and status in ('done', 'failed', 'dead', 'cancelled')
           and updated_at < now() - make_interval(days => $2)
         returning id`,
        [tenant.id, olderThanDays],
      );
      jobs += oldJobs.length;
      const oldLogs = await this.db.query<{ id: string }>(
        `delete from knowledge_retrieval_logs
         where tenant_id = $1 and created_at < now() - make_interval(days => $2)
         returning id`,
        [tenant.id, olderThanDays],
      );
      logs += oldLogs.length;
      const oldEvents = await this.db.query<{ id: string }>(
        `delete from knowledge_events
         where tenant_id = $1 and created_at < now() - make_interval(days => $2)
         returning id`,
        [tenant.id, olderThanDays],
      );
      events += oldEvents.length;
      const oldActivity = await this.db.query<{ id: string }>(
        `delete from activity_events
         where tenant_id = $1 and kind = 'knowledge'
           and created_at < now() - make_interval(days => $2)
         returning id`,
        [tenant.id, olderThanDays],
      );
      activity += oldActivity.length;
      await this.db.query(
        `delete from knowledge_webhook_deliveries
         where tenant_id = $1 and status in ('done', 'dead')
           and updated_at < now() - make_interval(days => $2)`,
        [tenant.id, olderThanDays],
      );
    }
    const uploads = await this.cleanupExpiredUploads();
    return { versions, chunks, jobs, logs, events, activity, uploads };
  }

  async cleanupExpiredUploads(): Promise<number> {
    const sessions = await this.db.query<KnowledgeUploadSessionRow>(
      `select * from knowledge_upload_sessions
       where status <> 'completed' and (expires_at < now() or status = 'cancelled')`,
    );
    for (const session of sessions) {
      await this.cleanupUploadObjects(session);
      await this.db.query(
        `update knowledge_upload_sessions set status = 'expired' where id = $1`,
        [session.id],
      );
      await this.emitEvent(session.tenant_id, {
        kbId: session.kb_id,
        type: "upload.expired",
        summary: `Upload expired for ${session.filename}`,
        data: { sessionId: session.id },
      });
    }
    return sessions.length;
  }

  private async cleanupUploadObjects(session: KnowledgeUploadSessionRow): Promise<void> {
    await this.options.storage.delete(session.storage_key).catch(() => undefined);
    const parts = await this.db.query<{ storage_key: string }>(
      `select storage_key from knowledge_upload_parts where session_id = $1`,
      [session.id],
    );
    for (const part of parts) {
      await this.options.storage.delete(part.storage_key).catch(() => undefined);
    }
    await this.db.query(`delete from knowledge_upload_parts where session_id = $1`, [session.id]);
  }

  async createDocumentFromBuffer(
    tenantId: string,
    kbId: string,
    input: {
      filename: string;
      mimeType: string;
      data: Buffer;
      metadata?: JsonObject;
      acl?: JsonObject;
      process?: boolean;
      idempotencyKey?: string;
    },
  ): Promise<{ document: KnowledgeDocumentRow; job: KnowledgeJobRow; deduplicated: boolean }> {
    const session = await this.createUploadSession(tenantId, kbId, {
      filename: input.filename,
      mimeType: input.mimeType,
      sizeBytes: input.data.length,
      ...(input.metadata ? { metadata: input.metadata } : {}),
    });
    await this.writeUpload(tenantId, kbId, session.id, input.data);
    const result = await this.completeUpload(tenantId, kbId, session.id, {
      ...(input.metadata ? { metadata: input.metadata } : {}),
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
    });
    if (input.acl && Object.keys(input.acl).length > 0) {
      await this.db.query(`update knowledge_documents set acl = $2::jsonb where id = $1`, [
        result.document.id,
        asJson(input.acl),
      ]);
    }
    if (input.process !== false) await this.processJob(result.job.id);
    const document = await this.getDocument(tenantId, kbId, result.document.id);
    const job = await this.db.one<KnowledgeJobRow>(
      `select * from knowledge_jobs where id = $1`,
      [result.job.id],
    );
    return {
      document: document ?? result.document,
      job: job ?? result.job,
      deduplicated: result.deduplicated,
    };
  }

  // ---------------------------------------------------------------------------
  // Documents
  // ---------------------------------------------------------------------------

  async listDocuments(
    tenantId: string,
    kbId: string,
    options: { limit?: number; cursor?: string; status?: string; q?: string } = {},
  ): Promise<{ documents: KnowledgeDocumentRow[]; nextCursor?: string }> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
    const cursor = decodeCursor(options.cursor);
    const rows = await this.db.query<KnowledgeDocumentRow>(
      `select * from knowledge_documents
       where tenant_id = $1 and kb_id = $2
         and ($3::text is null or status = $3)
         and ($4::text is null or filename ilike '%' || $4 || '%')
         and ($5::timestamptz is null or (created_at, id) < ($5::timestamptz, $6))
       order by created_at desc, id desc
       limit $7`,
      [
        tenantId,
        kbId,
        options.status ?? null,
        options.q ?? null,
        cursor?.createdAt ?? null,
        cursor?.id ?? "",
        limit + 1,
      ],
    );
    const hasMore = rows.length > limit;
    const documents = hasMore ? rows.slice(0, limit) : rows;
    const last = documents[documents.length - 1];
    return {
      documents,
      ...(hasMore && last
        ? { nextCursor: encodeCursor({ createdAt: last.created_at, id: last.id }) }
        : {}),
    };
  }

  async getDocument(
    tenantId: string,
    kbId: string,
    documentId: string,
  ): Promise<KnowledgeDocumentRow | undefined> {
    return this.db.one<KnowledgeDocumentRow>(
      `select * from knowledge_documents
       where id = $1 and kb_id = $2 and tenant_id = $3 and status <> 'deleted'`,
      [documentId, kbId, tenantId],
    );
  }

  async listDocumentVersions(
    tenantId: string,
    kbId: string,
    documentId: string,
  ): Promise<KnowledgeVersionRow[]> {
    return this.db.query<KnowledgeVersionRow>(
      `select * from knowledge_document_versions
       where tenant_id = $1 and kb_id = $2 and document_id = $3
       order by version desc`,
      [tenantId, kbId, documentId],
    );
  }

  async getDocumentContent(
    tenantId: string,
    kbId: string,
    documentId: string,
  ): Promise<{ data: Buffer; filename: string; mimeType: string } | undefined> {
    const document = await this.getDocument(tenantId, kbId, documentId);
    if (!document) return undefined;
    const data = await this.options.storage.get(document.storage_key);
    return { data, filename: document.filename, mimeType: document.mime_type };
  }

  async assertQueryQuota(tenantId: string): Promise<void> {
    await this.checkQuota(tenantId, "knowledge_queries_per_day", 1);
  }

  async getDocumentChunks(
    tenantId: string,
    kbId: string,
    documentId: string,
    options: { limit?: number; cursor?: number; includeParents?: boolean } = {},
  ): Promise<{
    chunks: Array<{
      id: string;
      ordinal: number;
      content: string;
      token_count: number;
      metadata: JsonObject;
      index_version: number;
      parent_chunk_id: string | null;
      content_hash: string | null;
    }>;
    nextCursor?: number;
  }> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
    const rows = await this.db.query<{
      id: string;
      ordinal: number;
      content: string;
      token_count: number;
      metadata: JsonObject;
      index_version: number;
      parent_chunk_id: string | null;
      content_hash: string | null;
    }>(
      `select c.id, c.ordinal, c.content, c.token_count, c.metadata, c.index_version,
         c.parent_chunk_id, c.content_hash
       from knowledge_chunks c
       join knowledge_documents d on d.id = c.document_id
       join knowledge_document_versions dv on dv.id = c.document_version_id
       where c.tenant_id = $1 and c.kb_id = $2 and c.document_id = $3
         and dv.version = d.current_version
         and ($4::boolean or c.metadata->>'kind' = 'child')
         and ($5::int is null or c.ordinal > $5)
       order by c.ordinal asc
       limit $6`,
      [
        tenantId,
        kbId,
        documentId,
        options.includeParents ?? false,
        options.cursor ?? null,
        limit + 1,
      ],
    );
    const hasMore = rows.length > limit;
    const chunks = hasMore ? rows.slice(0, limit) : rows;
    return {
      chunks,
      ...(hasMore && chunks[chunks.length - 1]
        ? { nextCursor: chunks[chunks.length - 1]!.ordinal }
        : {}),
    };
  }

  async updateDocumentAcl(
    tenantId: string,
    kbId: string,
    documentId: string,
    acl: JsonObject,
  ): Promise<KnowledgeDocumentRow | undefined> {
    const document = await this.db.one<KnowledgeDocumentRow>(
      `update knowledge_documents
       set acl = $4::jsonb, updated_at = now()
       where id = $1 and kb_id = $2 and tenant_id = $3 and status <> 'deleted'
       returning *`,
      [documentId, kbId, tenantId, asJson(acl)],
    );
    if (document) this.cache.clear();
    return document;
  }

  async listRetrievalLogs(
    tenantId: string,
    kbId: string,
    options: { limit?: number; cursor?: string } = {},
  ): Promise<{ logs: Array<Record<string, unknown>>; nextCursor?: string }> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
    const cursor = options.cursor ? Number(options.cursor) : 0;
    const rows = await this.db.query<{
      id: string;
      query: string;
      filters: JsonObject;
      selected_chunk_ids: string[];
      latency_ms: number | null;
      candidates: JsonObject;
      scores: JsonObject;
      cache_hit: boolean;
      provenance: JsonObject;
      token_count: number | null;
      created_at: Date;
    }>(
      `select id, query, filters, selected_chunk_ids, latency_ms, candidates,
         scores, cache_hit, provenance, token_count, created_at
       from knowledge_retrieval_logs
       where tenant_id = $1 and kb_id = $2 and id > $3
       order by id asc limit $4`,
      [tenantId, kbId, Number.isFinite(cursor) ? cursor : 0, limit + 1],
    );
    const hasMore = rows.length > limit;
    const logs = hasMore ? rows.slice(0, limit) : rows;
    return {
      logs: logs as unknown as Array<Record<string, unknown>>,
      ...(hasMore && logs[logs.length - 1] ? { nextCursor: logs[logs.length - 1]!.id } : {}),
    };
  }

  async deleteDocument(tenantId: string, kbId: string, documentId: string): Promise<boolean> {
    const document = await this.getDocument(tenantId, kbId, documentId);
    if (!document) return false;
    const versions = await this.db.query<{ storage_key: string }>(
      `select storage_key from knowledge_document_versions
       where document_id = $1 and tenant_id = $2`,
      [documentId, tenantId],
    );
    await this.options.index.deleteDocument(tenantId, kbId, documentId).catch(() => undefined);
    for (const version of versions) {
      await this.options.storage.delete(version.storage_key).catch(() => undefined);
    }
    await this.options.storage.delete(document.storage_key).catch(() => undefined);
    await this.db.query(
      `delete from knowledge_documents where id = $1 and tenant_id = $2`,
      [documentId, tenantId],
    );
    this.cache.clear();
    await this.emitEvent(tenantId, {
      kbId,
      documentId,
      type: "document.deleted",
      summary: `${document.filename} deleted`,
      data: { documentId },
      activity: true,
    });
    return true;
  }

  async reindexDocument(
    tenantId: string,
    kbId: string,
    documentId: string,
    input: { idempotencyKey?: string } = {},
  ): Promise<KnowledgeJobRow | undefined> {
    const document = await this.getDocument(tenantId, kbId, documentId);
    if (!document) return undefined;
    const existing = await this.db.one<KnowledgeJobRow>(
      `select * from knowledge_jobs
       where tenant_id = $1 and document_id = $2 and type = 'reindex'
         and status in ('pending', 'running')
       order by created_at desc limit 1`,
      [tenantId, documentId],
    );
    if (existing) return existing;
    const version = await this.db.one<{ id: string }>(
      `select id from knowledge_document_versions
       where document_id = $1 order by version desc limit 1`,
      [documentId],
    );
    if (!version) return undefined;
    await this.db.query(
      `update knowledge_documents set status = 'pending', error = null, updated_at = now()
       where id = $1`,
      [documentId],
    );
    const idempotencyKey =
      input.idempotencyKey ?? `reindex:${documentId}:${version.id}:${Date.now()}`;
    return this.db.one<KnowledgeJobRow>(
      `insert into knowledge_jobs(
         id, tenant_id, kb_id, document_id, document_version_id, type,
         idempotency_key, payload
       ) values ($1, $2, $3, $4, $5, 'reindex', $6, $7::jsonb)
       on conflict (tenant_id, idempotency_key) where idempotency_key is not null
       do update set updated_at = now()
       returning *`,
      [
        randomUUID(),
        tenantId,
        kbId,
        documentId,
        version.id,
        idempotencyKey,
        asJson({ documentId }),
      ],
    );
  }

  async reembedKnowledgeBase(
    tenantId: string,
    kbId: string,
    input: { embeddingModel?: string; embeddingProvider?: string; dimensions?: number; idempotencyKey?: string },
  ): Promise<KnowledgeJobRow | undefined> {
    const kb = await this.getKnowledgeBase(tenantId, kbId);
    if (!kb) return undefined;
    const existing = await this.db.one<KnowledgeJobRow>(
      `select * from knowledge_jobs
       where tenant_id = $1 and kb_id = $2 and type = 'reembed'
         and status in ('pending', 'running')
       order by created_at desc limit 1`,
      [tenantId, kbId],
    );
    if (existing) return existing;
    const dimensions = input.dimensions ?? kb.embedding_dim;
    if (kb.index_backend === "pgvector" && dimensions !== 1536) {
      throw new Error("pgvector backend currently requires 1536-dimensional embeddings");
    }
    await this.db.query(
      `update knowledge_bases set status = 'reindexing', updated_at = now() where id = $1`,
      [kbId],
    );
    const idempotencyKey =
      input.idempotencyKey ?? `reembed:${kbId}:${input.embeddingModel ?? kb.embedding_model}:${Date.now()}`;
    return this.db.one<KnowledgeJobRow>(
      `insert into knowledge_jobs(
         id, tenant_id, kb_id, type, idempotency_key, payload
       ) values ($1, $2, $3, 'reembed', $4, $5::jsonb)
       on conflict (tenant_id, idempotency_key) where idempotency_key is not null
       do update set updated_at = now()
       returning *`,
      [
        randomUUID(),
        tenantId,
        kbId,
        idempotencyKey,
        asJson({
          embeddingModel: input.embeddingModel ?? kb.embedding_model,
          embeddingProvider: input.embeddingProvider ?? kb.embedding_provider,
          dimensions,
        }),
      ],
    );
  }

  async compactKnowledgeBase(
    tenantId: string,
    kbId: string,
  ): Promise<{ staleChunks: number; orphanParents: number }> {
    const stale = await this.db.query<{ id: string }>(
      `delete from knowledge_chunks c
       using knowledge_documents d, knowledge_document_versions dv
       where c.tenant_id = $1 and c.kb_id = $2
         and d.id = c.document_id and dv.id = c.document_version_id
         and dv.version < d.current_version
       returning c.id`,
      [tenantId, kbId],
    );
    const orphans = await this.db.query<{ id: string }>(
      `delete from knowledge_chunks c
       where c.tenant_id = $1 and c.kb_id = $2
         and c.metadata->>'kind' = 'parent'
         and not exists (
           select 1 from knowledge_chunks child where child.parent_chunk_id = c.id
         )
       returning c.id`,
      [tenantId, kbId],
    );
    this.cache.clear();
    return { staleChunks: stale.length, orphanParents: orphans.length };
  }

  async rollbackIndexVersion(
    tenantId: string,
    kbId: string,
    indexVersion: number,
  ): Promise<KnowledgeBaseRow | undefined> {
    const kb = await this.getKnowledgeBase(tenantId, kbId);
    if (!kb) return undefined;
    if (indexVersion < 1 || indexVersion >= kb.active_index_version) {
      throw new Error("rollback target must be an older index version");
    }
    return this.db.one<KnowledgeBaseRow>(
      `update knowledge_bases set active_index_version = $3, status = 'ready', updated_at = now()
       where id = $1 and tenant_id = $2 returning *`,
      [kbId, tenantId, indexVersion],
    );
  }

  // ---------------------------------------------------------------------------
  // Jobs
  // ---------------------------------------------------------------------------

  async listJobs(
    tenantId: string,
    kbId: string,
    options: { limit?: number; cursor?: string; status?: string; type?: string } = {},
  ): Promise<{ jobs: KnowledgeJobRow[]; nextCursor?: string }> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
    const cursor = decodeCursor(options.cursor);
    const rows = await this.db.query<KnowledgeJobRow>(
      `select * from knowledge_jobs
       where tenant_id = $1 and kb_id = $2
         and ($3::text is null or status = $3)
         and ($4::text is null or type = $4)
         and ($5::timestamptz is null or (created_at, id) < ($5::timestamptz, $6))
       order by created_at desc, id desc
       limit $7`,
      [
        tenantId,
        kbId,
        options.status ?? null,
        options.type ?? null,
        cursor?.createdAt ?? null,
        cursor?.id ?? "",
        limit + 1,
      ],
    );
    const hasMore = rows.length > limit;
    const jobs = hasMore ? rows.slice(0, limit) : rows;
    const last = jobs[jobs.length - 1];
    return {
      jobs,
      ...(hasMore && last ? { nextCursor: encodeCursor({ createdAt: last.created_at, id: last.id }) } : {}),
    };
  }

  async getJob(tenantId: string, kbId: string, jobId: string): Promise<KnowledgeJobRow | undefined> {
    return this.db.one<KnowledgeJobRow>(
      `select * from knowledge_jobs where id = $1 and kb_id = $2 and tenant_id = $3`,
      [jobId, kbId, tenantId],
    );
  }

  async cancelJob(tenantId: string, kbId: string, jobId: string): Promise<boolean> {
    const rows = await this.db.query<{ id: string }>(
      `update knowledge_jobs
       set status = 'cancelled', updated_at = now()
       where id = $1 and kb_id = $2 and tenant_id = $3
         and status in ('pending', 'running')
       returning id`,
      [jobId, kbId, tenantId],
    );
    if (rows.length > 0) {
      await this.emitEvent(tenantId, {
        kbId,
        jobId,
        type: "document.failed",
        summary: "Ingestion job cancelled",
        data: { jobId },
      });
    }
    return rows.length > 0;
  }

  async processJob(jobId?: string): Promise<boolean> {
    const job = await this.claimJob(jobId);
    if (!job) return false;
    const heartbeat = setInterval(() => {
      void this.db
        .query(
          `update knowledge_jobs
           set lease_expires_at = now() + interval '5 minutes', updated_at = now()
           where id = $1 and lease_owner = $2 and lease_generation = $3 and status = 'running'`,
          [job.id, this.workerId, job.lease_generation],
        )
        .catch(() => undefined);
    }, 30_000);
    (heartbeat as unknown as { unref?: () => void }).unref?.();
    try {
      if (job.type === "reembed") {
        await this.reembed(job);
      } else if (job.type === "delete") {
        await this.runDeleteJob(job);
      } else {
        await this.ingest(job);
      }
      await this.finishJob(job);
      return true;
    } catch (error) {
      await this.failJob(job, error);
      return true;
    } finally {
      clearInterval(heartbeat);
    }
  }

  async reclaimExpiredJobs(): Promise<number> {
    const jobs = await this.db.query<KnowledgeJobRow>(
      `update knowledge_jobs
       set status = 'pending', lease_owner = null, lease_expires_at = null,
           available_at = now(), updated_at = now()
       where status = 'running'
         and lease_expires_at is not null
         and lease_expires_at < now()
       returning *`,
    );
    for (const job of jobs) {
      if (job.document_id) {
        await this.db.query(
          `update knowledge_documents
           set status = 'pending', error = 'worker lease expired', updated_at = now()
           where id = $1 and status in ('parsing', 'chunking', 'embedding', 'indexing')`,
          [job.document_id],
        );
      }
      await this.emitEvent(job.tenant_id, {
        kbId: job.kb_id,
        ...(job.document_id ? { documentId: job.document_id } : {}),
        jobId: job.id,
        type: "document.failed",
        summary: "Reclaimed an expired ingestion lease",
        data: { jobId: job.id, attempts: job.attempts },
      });
    }
    return jobs.length;
  }

  async start(signal: AbortSignal, intervalMs = 500): Promise<void> {
    let lastMaintenance = 0;
    let lastRetention = 0;
    while (!signal.aborted) {
      if (Date.now() - lastMaintenance > 60_000) {
        lastMaintenance = Date.now();
        await this.reclaimExpiredJobs().catch(() => undefined);
        await this.cleanupExpiredUploads().catch(() => undefined);
      }
      if (Date.now() - lastRetention > 6 * 60 * 60 * 1000) {
        lastRetention = Date.now();
        await this.cleanupRetention().catch(() => undefined);
      }
      const worked = await this.processJob().catch(() => false);
      const delivered = await this.processWebhookDelivery().catch(() => false);
      if (!worked && !delivered) {
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
      }
    }
  }

  private async claimJob(jobId?: string): Promise<KnowledgeJobRow | undefined> {
    if (jobId) {
      return this.db.one<KnowledgeJobRow>(
        `update knowledge_jobs
         set status = 'running', attempts = attempts + 1,
             lease_generation = lease_generation + 1, lease_owner = $2,
             lease_expires_at = now() + interval '5 minutes', updated_at = now()
         where id = $1 and status = 'pending'
         returning *`,
        [jobId, this.workerId],
      );
    }
    return this.db.one<KnowledgeJobRow>(
      `with ready as (
         select j.id
         from knowledge_jobs j
         where j.status = 'pending' and j.available_at <= now()
           and (
             select count(*) from knowledge_jobs running
             where running.tenant_id = j.tenant_id and running.status = 'running'
           ) < $2
         order by j.available_at asc, j.id asc
         for update skip locked
         limit 1
       )
       update knowledge_jobs j
       set status = 'running', attempts = j.attempts + 1,
           lease_generation = j.lease_generation + 1, lease_owner = $1,
           lease_expires_at = now() + interval '5 minutes', updated_at = now()
       from ready
       where j.id = ready.id
       returning j.*`,
      [this.workerId, this.maxTenantConcurrency],
    );
  }

  private async finishJob(job: KnowledgeJobRow): Promise<void> {
    await this.db.query(
      `update knowledge_jobs
       set status = 'done', progress = 100, stage = 'complete', lease_owner = null,
           lease_expires_at = null, error = null, updated_at = now()
       where id = $1 and lease_owner = $2 and lease_generation = $3 and status = 'running'`,
      [job.id, this.workerId, job.lease_generation],
    );
  }

  private async failJob(job: KnowledgeJobRow, error: unknown): Promise<void> {
    const message = error instanceof Error ? error.message : String(error);
    const current = await this.db.one<{ status: string; attempts: number }>(
      `select status, attempts from knowledge_jobs where id = $1`,
      [job.id],
    );
    if (current?.status === "cancelled" || error instanceof KnowledgeJobCancelledError) {
      await this.db.query(
        `update knowledge_jobs set status = 'cancelled', error = $2, lease_owner = null,
           lease_expires_at = null, updated_at = now()
         where id = $1`,
        [job.id, message],
      );
      return;
    }
    const attempts = current?.attempts ?? job.attempts;
    const terminal =
      typeof error === "object" &&
      error !== null &&
      "retryable" in error &&
      (error as { retryable?: boolean }).retryable === false;
    if (terminal || attempts >= this.maxAttempts) {
      await this.db.query(
        `update knowledge_jobs
         set status = 'dead', error = $2, lease_owner = null, lease_expires_at = null,
             updated_at = now()
         where id = $1`,
        [job.id, message],
      );
      if (job.document_id) {
        await this.db.query(
          `update knowledge_documents set status = 'failed', error = $2, updated_at = now()
           where id = $1`,
          [job.document_id, message],
        );
        await this.db.query(
          `update knowledge_document_versions set status = 'failed', error = $2
           where document_id = $1 and status <> 'ready'`,
          [job.document_id, message],
        );
      }
      await this.emitEvent(job.tenant_id, {
        kbId: job.kb_id,
        ...(job.document_id ? { documentId: job.document_id } : {}),
        jobId: job.id,
        type: "document.failed",
        summary: `Ingestion failed permanently: ${message}`,
        data: { jobId: job.id, error: message, attempts },
        activity: true,
      });
      return;
    }
    const backoffSeconds = Math.min(300, 5 * 2 ** Math.max(0, attempts - 1));
    await this.db.query(
      `update knowledge_jobs
       set status = 'pending', error = $2, lease_owner = null, lease_expires_at = null,
           available_at = now() + ($3::text || ' seconds')::interval, updated_at = now()
       where id = $1`,
      [job.id, message, backoffSeconds],
    );
    if (job.document_id) {
      await this.db.query(
        `update knowledge_documents set status = 'pending', error = $2, updated_at = now()
         where id = $1`,
        [job.document_id, message],
      );
    }
    await this.emitEvent(job.tenant_id, {
      kbId: job.kb_id,
      ...(job.document_id ? { documentId: job.document_id } : {}),
      jobId: job.id,
      type: "document.failed",
      summary: `Ingestion retry scheduled: ${message}`,
      data: { jobId: job.id, error: message, attempts, backoffSeconds },
    });
  }

  private async ensureNotCancelled(job: KnowledgeJobRow): Promise<void> {
    const row = await this.db.one<{ status: string }>(
      `select status from knowledge_jobs where id = $1`,
      [job.id],
    );
    if (row?.status === "cancelled") throw new KnowledgeJobCancelledError();
  }

  private async setStage(
    job: KnowledgeJobRow,
    progress: number,
    stage: string,
    documentStatus?: string,
  ): Promise<void> {
    const changed = job.stage !== stage;
    job.stage = stage;
    job.progress = progress;
    await this.db.query(
      `update knowledge_jobs set progress = $2, stage = $3, updated_at = now()
       where id = $1 and status = 'running'`,
      [job.id, progress, stage],
    );
    if (documentStatus && job.document_id) {
      await this.db.query(
        `update knowledge_documents set status = $2, updated_at = now() where id = $1`,
        [job.document_id, documentStatus],
      );
    }
    if (changed) {
      await this.emitEvent(job.tenant_id, {
        kbId: job.kb_id,
        ...(job.document_id ? { documentId: job.document_id } : {}),
        jobId: job.id,
        type: `document.${stage}` as never,
        summary: `Document ${stage}`,
        data: { jobId: job.id, progress },
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Ingestion
  // ---------------------------------------------------------------------------

  private async ingest(job: KnowledgeJobRow): Promise<void> {
    if (!job.document_id || !job.document_version_id) {
      throw new Error("ingestion job is missing a document version");
    }
    const document = await this.db.one<KnowledgeDocumentRow>(
      `select * from knowledge_documents where id = $1 and tenant_id = $2`,
      [job.document_id, job.tenant_id],
    );
    if (!document) throw new Error("document no longer exists");
    const version = await this.db.one<KnowledgeVersionRow>(
      `select * from knowledge_document_versions where id = $1`,
      [job.document_version_id],
    );
    if (!version) throw new Error("document version no longer exists");
    const kb = await this.getKnowledgeBase(job.tenant_id, job.kb_id);
    if (!kb) throw new Error("knowledge base no longer exists");

    await this.ensureNotCancelled(job);
    await this.setStage(job, 5, "parsing", "parsing");
    if (job.type === "reindex") {
      await this.options.index.deleteVersion(job.tenant_id, job.kb_id, version.id).catch(() => undefined);
      await this.db.query(`delete from knowledge_chunks where document_version_id = $1`, [version.id]);
    }
    const data = await this.options.storage.get(version.storage_key);
    const parseSpan = this.options.tracer?.startSpan("knowledge.parse", {
      jobId: job.id,
      documentId: document.id,
      tenantId: job.tenant_id,
      mimeType: document.mime_type,
    });
    let parsed: ParsedDocument;
    try {
      parsed = await parseKnowledgeDocument(data, document.mime_type, document.filename, {
        ...(this.options.ocr ? { ocr: this.options.ocr } : {}),
      });
    } catch (error) {
      parseSpan?.setAttribute("error", true);
      parseSpan?.end();
      throw error;
    }
    parseSpan?.setAttribute("parser", parsed.parser);
    parseSpan?.setAttribute("pages", parsed.metadata.pageCount ?? 0);
    parseSpan?.setAttribute("sections", parsed.sections.length);
    parseSpan?.end();
    await this.db.query(
      `update knowledge_document_versions
       set parser = $2, parser_version = $3, language = $4, status = 'parsing'
       where id = $1`,
      [version.id, parsed.parser, parsed.parserVersion, parsed.language],
    );
    await this.db.query(
      `update knowledge_documents set language = $2, scan_status = 'clean', updated_at = now()
       where id = $1`,
      [document.id, parsed.language],
    );

    await this.ensureNotCancelled(job);
    await this.setStage(job, 20, "chunking", "chunking");
    const groups = buildChunkGroups(parsed.sections, {
      chunkSize: kb.chunk_size,
      overlap: kb.chunk_overlap,
      documentTitle: document.filename,
    });
    if (groups.length === 0) throw new Error("document produced no chunks");
    const redaction = {
      enabled: this.options.config.redaction.enabled,
      pii: this.options.config.redaction.pii,
      secrets: this.options.config.redaction.secrets,
    };
    for (const group of groups) {
      const parentRedaction = redactKnowledgeText(group.parent.content, redaction);
      group.parent.content = parentRedaction.text;
      group.parent.embeddingText = redactKnowledgeText(group.parent.embeddingText, redaction).text;
      group.parent.contentHash = contentHash(group.parent.content);
      for (const child of group.children) {
        const childRedaction = redactKnowledgeText(child.content, redaction);
        child.content = childRedaction.text;
        child.embeddingText = redactKnowledgeText(child.embeddingText, redaction).text;
        child.contentHash = contentHash(child.content);
      }
    }
    const children = groups.flatMap((group) => group.children);
    const totalTokens = children.reduce((sum, child) => sum + child.tokenCount, 0);
    await this.db.query(
      `update knowledge_document_versions set token_count = $2 where id = $1`,
      [version.id, totalTokens],
    );

    await this.ensureNotCancelled(job);
    await this.setStage(job, 30, "embedding", "embedding");
    const estimatedCost =
      (totalTokens / 1_000_000) *
      (this.options.embeddingProvider.costPerMillionTokens ?? 0);
    await this.checkQuota(job.tenant_id, "knowledge_embedding_cost_usd", estimatedCost);
    const embedder = new BatchEmbedder(this.options.embeddingProvider, {
      batchSize: this.options.embeddingBatchSize ?? 64,
      concurrency: this.options.embeddingConcurrency ?? 4,
      maxRetries: this.options.embeddingMaxRetries ?? 3,
      ...(this.options.embeddingCache ? { cache: this.options.embeddingCache } : {}),
      onProgress: (completed, total) => {
        const progress = 30 + Math.floor((completed / Math.max(1, total)) * 50);
        void this.setStage(job, Math.min(progress, 80), "embedding", "embedding");
      },
    });
    const embedSpan = this.options.tracer?.startSpan("knowledge.embed", {
      jobId: job.id,
      documentId: document.id,
      chunks: children.length,
      model: this.options.embeddingProvider.model,
    });
    const usage = await embedder.embed(children.map((child) => child.embeddingText));
    embedSpan?.setAttribute("tokens", usage.tokens);
    embedSpan?.setAttribute("costUsd", usage.costUsd);
    embedSpan?.setAttribute("cached", usage.cached);
    embedSpan?.end();
    if (usage.vectors.length !== children.length) {
      throw new Error("embedding provider returned the wrong number of vectors");
    }

    await this.ensureNotCancelled(job);
    await this.setStage(job, 85, "indexing", "indexing");
    const indexVersion = kb.active_index_version;
    const points: KnowledgeIndexPoint[] = [];
    await this.db.tx(async (client) => {
      let ordinal = 0;
      let childIndex = 0;
      for (const group of groups) {
        const parentId = randomUUID();
        await client.query(
          `insert into knowledge_chunks(
             id, tenant_id, kb_id, document_id, document_version_id, ordinal,
             content, token_count, metadata, index_version, content_hash, source_span,
             section_path, language
           ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12::jsonb, $13, $14)`,
          [
            parentId,
            job.tenant_id,
            job.kb_id,
            document.id,
            version.id,
            ordinal++,
            group.parent.content,
            group.parent.tokenCount,
            asJson({ ...(document.metadata ?? {}), ...group.parent.metadata }),
            indexVersion,
            group.parent.contentHash,
            asJson(group.parent.sourceSpan),
            group.parent.sectionPath,
            parsed.language,
          ],
        );
        for (const child of group.children) {
          const embedding = usage.vectors[childIndex++]!;
          const childId = randomUUID();
          await client.query(
            `insert into knowledge_chunks(
               id, tenant_id, kb_id, document_id, document_version_id, parent_chunk_id,
               ordinal, content, token_count, metadata, index_version, content_hash,
               source_span, section_path, language
             ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12, $13::jsonb, $14, $15)`,
            [
              childId,
              job.tenant_id,
              job.kb_id,
              document.id,
              version.id,
              parentId,
              ordinal++,
              child.content,
              child.tokenCount,
              asJson({ ...(document.metadata ?? {}), ...child.metadata }),
              indexVersion,
              child.contentHash,
              asJson(child.sourceSpan),
              child.sectionPath,
              parsed.language,
            ],
          );
          points.push({
            chunkId: childId,
            tenantId: job.tenant_id,
            knowledgeBaseId: job.kb_id,
            documentId: document.id,
            documentVersionId: version.id,
            indexVersion,
            embedding,
            metadata: child.metadata as JsonObject,
            acl: document.acl,
            language: parsed.language,
            documentCreatedAt: document.created_at.toISOString(),
          });
        }
      }
    });
    const indexSpan = this.options.tracer?.startSpan("knowledge.index", {
      jobId: job.id,
      documentId: document.id,
      chunks: points.length,
      index: this.options.index.id,
    });
    await this.options.index.upsert(points);
    indexSpan?.setAttribute("chunks", points.length);
    indexSpan?.end();

    await this.db.tx(async (client) => {
      await client.query(
        `update knowledge_document_versions
         set status = 'ready', parser = $2, parser_version = $3, language = $4,
             token_count = $5, embedding_tokens = $6, embedding_cost_usd = $7,
             activated_at = now(), error = null
         where id = $1`,
        [
          version.id,
          parsed.parser,
          parsed.parserVersion,
          parsed.language,
          totalTokens,
          usage.tokens,
          usage.costUsd,
        ],
      );
      await client.query(
        `update knowledge_documents
         set status = 'ready', current_version = greatest(current_version, $2),
             indexed_at = now(), error = null, updated_at = now()
         where id = $1`,
        [document.id, version.version],
      );
      if (job.type !== "reindex") {
        await client.query(
          `update knowledge_bases
           set storage_bytes = storage_bytes + $2,
               embedding_tokens = embedding_tokens + $3,
               embedding_cost_usd = embedding_cost_usd + $4,
               updated_at = now()
           where id = $1`,
          [job.kb_id, data.length, usage.tokens, usage.costUsd],
        );
      }
    });
    await this.db.query(
      `update knowledge_jobs set metrics = $2::jsonb where id = $1`,
      [
        job.id,
        asJson({
          chunks: children.length,
          parents: groups.length,
          tokens: totalTokens,
          embeddingTokens: usage.tokens,
          embeddingCostUsd: usage.costUsd,
          cachedEmbeddings: usage.cached,
          parser: parsed.parser,
          language: parsed.language,
          pages: parsed.metadata.pageCount ?? null,
          bytes: data.length,
        }),
      ],
    );
    this.cache.clear();
    await this.emitEvent(job.tenant_id, {
      kbId: job.kb_id,
      documentId: document.id,
      jobId: job.id,
      type: job.type === "reindex" ? "document.reindexed" : "document.ready",
      summary:
        job.type === "reindex"
          ? `${document.filename} reindexed`
          : `${document.filename} is ready`,
      data: {
        documentId: document.id,
        chunks: children.length,
        tokens: totalTokens,
        language: parsed.language,
      },
      activity: true,
    });
  }

  private async runDeleteJob(job: KnowledgeJobRow): Promise<void> {
    if (!job.document_id) throw new Error("delete job is missing a document");
    await this.deleteDocument(job.tenant_id, job.kb_id, job.document_id);
  }

  private async reembed(job: KnowledgeJobRow): Promise<void> {
    const kb = await this.getKnowledgeBase(job.tenant_id, job.kb_id);
    if (!kb) throw new Error("knowledge base no longer exists");
    const model = typeof job.payload.embeddingModel === "string"
      ? job.payload.embeddingModel
      : kb.embedding_model;
    const dimensions = typeof job.payload.dimensions === "number"
      ? job.payload.dimensions
      : kb.embedding_dim;
    if (kb.index_backend === "pgvector" && dimensions !== 1536) {
      throw new Error("pgvector backend currently requires 1536-dimensional embeddings");
    }
    const provider =
      this.options.resolveEmbeddingProvider?.({
        provider: kb.embedding_provider,
        model,
        dimensions,
      }) ?? this.options.embeddingProvider;
    if (provider.dimensions !== dimensions) {
      throw new Error("resolved embedding provider does not match the requested dimensions");
    }
    const newVersion = kb.active_index_version + 1;
    const rows = await this.db.query<{
      id: string;
      document_id: string;
      document_version_id: string;
      parent_chunk_id: string | null;
      ordinal: number;
      content: string;
      token_count: number;
      metadata: JsonObject;
      content_hash: string | null;
      source_span: JsonObject;
      section_path: string[];
      language: string | null;
      acl: JsonObject;
      document_created_at: Date;
    }>(
      `select c.id, c.document_id, c.document_version_id, c.parent_chunk_id, c.ordinal,
         c.content, c.token_count, c.metadata, c.content_hash, c.source_span,
         c.section_path, c.language, d.acl, d.created_at as document_created_at
       from knowledge_chunks c
       join knowledge_documents d on d.id = c.document_id
       join knowledge_document_versions dv on dv.id = c.document_version_id
       where c.tenant_id = $1 and c.kb_id = $2 and c.index_version = $3
         and dv.version = d.current_version and d.status = 'ready'
       order by c.document_id, c.ordinal`,
      [job.tenant_id, job.kb_id, kb.active_index_version],
    );
    if (rows.length === 0) {
      await this.db.query(
        `update knowledge_bases set active_index_version = $2, embedding_model = $3,
           embedding_dim = $4, status = 'ready', updated_at = now()
         where id = $1`,
        [kb.id, newVersion, model, dimensions],
      );
      return;
    }
    const children = rows.filter((row) => row.metadata?.kind === "child");
    const embedder = new BatchEmbedder(provider, {
      batchSize: this.options.embeddingBatchSize ?? 64,
      concurrency: this.options.embeddingConcurrency ?? 4,
      maxRetries: this.options.embeddingMaxRetries ?? 3,
      ...(this.options.embeddingCache ? { cache: this.options.embeddingCache } : {}),
      onProgress: (completed, total) => {
        void this.setStage(
          job,
          10 + Math.floor((completed / Math.max(1, total)) * 80),
          "embedding",
          "embedding",
        );
      },
    });
    const usage = await embedder.embed(
      children.map((child) => {
        const context = typeof child.metadata.context === "string" ? child.metadata.context : "";
        return context ? `${context}\n\n${child.content}` : child.content;
      }),
    );
    const embeddings = new Map<string, number[]>();
    children.forEach((child, index) => embeddings.set(child.id, usage.vectors[index]!));
    const parentMap = new Map<string, string>();
    const points: KnowledgeIndexPoint[] = [];
    let childIndex = 0;
    await this.db.tx(async (client) => {
      for (const row of rows) {
        const newId = randomUUID();
        if (row.parent_chunk_id) {
          const newParentId = parentMap.get(row.parent_chunk_id);
          if (!newParentId) throw new Error("parent chunk was not copied before its child");
          await client.query(
            `insert into knowledge_chunks(
               id, tenant_id, kb_id, document_id, document_version_id, parent_chunk_id,
               ordinal, content, token_count, metadata, index_version, content_hash,
               source_span, section_path, language
             ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12, $13::jsonb, $14, $15)`,
            [
              newId,
              job.tenant_id,
              job.kb_id,
              row.document_id,
              row.document_version_id,
              newParentId,
              row.ordinal,
              row.content,
              row.token_count,
              asJson(row.metadata),
              newVersion,
              row.content_hash,
              asJson(row.source_span),
              row.section_path,
              row.language,
            ],
          );
          points.push({
            chunkId: newId,
            tenantId: job.tenant_id,
            knowledgeBaseId: job.kb_id,
            documentId: row.document_id,
            documentVersionId: row.document_version_id,
            indexVersion: newVersion,
            embedding: embeddings.get(row.id)!,
            metadata: row.metadata,
            acl: row.acl,
            language: row.language ?? undefined,
            documentCreatedAt: row.document_created_at.toISOString(),
          });
          childIndex += 1;
        } else {
          parentMap.set(row.id, newId);
          await client.query(
            `insert into knowledge_chunks(
               id, tenant_id, kb_id, document_id, document_version_id, ordinal,
               content, token_count, metadata, index_version, content_hash, source_span,
               section_path, language
             ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12::jsonb, $13, $14)`,
            [
              newId,
              job.tenant_id,
              job.kb_id,
              row.document_id,
              row.document_version_id,
              row.ordinal,
              row.content,
              row.token_count,
              asJson(row.metadata),
              newVersion,
              row.content_hash,
              asJson(row.source_span),
              row.section_path,
              row.language,
            ],
          );
        }
      }
    });
    await this.options.index.upsert(points);
    await this.db.query(
      `update knowledge_bases
       set active_index_version = $2, embedding_model = $3, embedding_dim = $4,
           status = 'ready', embedding_tokens = embedding_tokens + $5,
           embedding_cost_usd = embedding_cost_usd + $6, updated_at = now()
       where id = $1`,
      [kb.id, newVersion, model, dimensions, usage.tokens, usage.costUsd],
    );
    this.cache.clear();
    await this.emitEvent(job.tenant_id, {
      kbId: kb.id,
      jobId: job.id,
      type: "document.reindexed",
      summary: `Knowledge base re-embedded with ${model}`,
      data: {
        knowledgeBaseId: kb.id,
        indexVersion: newVersion,
        embeddingModel: model,
        dimensions,
        chunks: childIndex,
      },
      activity: true,
    });
  }

  private async cloneChunks(
    client: import("pg").PoolClient,
    tenantId: string,
    kbId: string,
    sourceDocumentId: string,
    sourceVersion: number,
    targetDocumentId: string,
    targetVersionId: string,
  ): Promise<void> {
    const result = await client.query<{
      id: string;
      parent_chunk_id: string | null;
      ordinal: number;
      content: string;
      token_count: number;
      metadata: JsonObject;
      index_version: number;
      content_hash: string | null;
      source_span: JsonObject;
      section_path: string[];
      language: string | null;
    }>(
      `select c.id, c.parent_chunk_id, c.ordinal, c.content, c.token_count, c.metadata,
         c.index_version, c.content_hash, c.source_span, c.section_path, c.language
       from knowledge_chunks c
       join knowledge_document_versions dv on dv.id = c.document_version_id
       where c.tenant_id = $1 and c.kb_id = $2 and c.document_id = $3
         and dv.version = $4
       order by c.ordinal asc`,
      [tenantId, kbId, sourceDocumentId, sourceVersion],
    );
    const parentMap = new Map<string, string>();
    for (const row of result.rows) {
      const newId = randomUUID();
      if (row.parent_chunk_id) {
        const newParentId = parentMap.get(row.parent_chunk_id);
        if (!newParentId) continue;
        await client.query(
          `insert into knowledge_chunks(
             id, tenant_id, kb_id, document_id, document_version_id, parent_chunk_id,
             ordinal, content, token_count, metadata, index_version, content_hash,
             source_span, section_path, language
           ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12, $13::jsonb, $14, $15)`,
          [
            newId,
            tenantId,
            kbId,
            targetDocumentId,
            targetVersionId,
            newParentId,
            row.ordinal,
            row.content,
            row.token_count,
            asJson(row.metadata),
            row.index_version,
            row.content_hash,
            asJson(row.source_span),
            row.section_path,
            row.language,
          ],
        );
      } else {
        parentMap.set(row.id, newId);
        await client.query(
          `insert into knowledge_chunks(
             id, tenant_id, kb_id, document_id, document_version_id, ordinal,
             content, token_count, metadata, index_version, content_hash, source_span,
             section_path, language
           ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12::jsonb, $13, $14)`,
          [
            newId,
            tenantId,
            kbId,
            targetDocumentId,
            targetVersionId,
            row.ordinal,
            row.content,
            row.token_count,
            asJson(row.metadata),
            row.index_version,
            row.content_hash,
            asJson(row.source_span),
            row.section_path,
            row.language,
          ],
        );
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Retrieval
  // ---------------------------------------------------------------------------

  async search(
    tenantId: string,
    kbIds: readonly string[],
    queryText: string,
    options: KnowledgeSearchOptions = {},
  ): Promise<KnowledgeSearchResult> {
    const started = Date.now();
    const originalQuery = normalizeQuery(queryText);
    const identity = options.identity ?? { principalId: "system", grants: [] };
    const query =
      options.rewrite === false
        ? originalQuery
        : await this.rewriteQuery(originalQuery, {
            runId: options.runId,
            tenantId,
            principalId: identity.principalId,
          });
    let kbRows: KnowledgeBaseRow[];
    try {
      kbRows = (
        await Promise.all(kbIds.map((kbId) => this.getKnowledgeBase(tenantId, kbId)))
      ).filter((row): row is KnowledgeBaseRow => Boolean(row));
    } catch {
      return this.emptyResult(started, true);
    }
    if (query.length === 0) {
      return this.emptyResult(started, true);
    }
    if (kbRows.length === 0) {
      return this.emptyResult(started, true);
    }
    const primary = kbRows[0]!;
    const defaults = primary.retrieval_defaults ?? {};
    const limit = Math.min(
      Math.max(options.limit ?? (number(defaults.limit) || 5), 1),
      this.options.config.maxSearchLimit,
    );
    const filter = {
      ...(typeof defaults.filter === "object" && defaults.filter ? defaults.filter : {}),
      ...(options.filter ?? {}),
    } as JsonObject;
    const citationMode = options.citationMode ?? primary.citation_mode ?? this.options.config.citationMode;
    const rerank = options.rerank ?? defaults.rerank !== false;
    const diversity = Math.min(Math.max(options.diversity ?? number(defaults.diversity), 0), 1);
    const tokenBudget = Math.max(128, options.tokenBudget ?? (number(defaults.tokenBudget) || 4000));
    const noEvidenceThreshold =
      options.noEvidenceThreshold ??
      (number(defaults.noEvidenceThreshold) || (rerank ? 0.5 : 0.05));
    const filterParts = splitKnowledgeFilter(filter);
    const cacheKeyValue = cacheKey({
      tenantId,
      kb: kbRows.map((kb) => [kb.id, kb.active_index_version]),
      query,
      filter,
      limit,
      rerank,
      diversity,
      tokenBudget,
      citationMode,
      principalId: identity.principalId,
      grants: [...identity.grants].sort(),
    });
    const cached = this.cache.get(cacheKeyValue);
    if (cached) {
      return { ...cached, cacheHit: true, latencyMs: Date.now() - started };
    }
    await this.emitEvent(tenantId, {
      kbId: primary.id,
      type: "search.started",
      summary: `Searching knowledge for "${query.slice(0, 120)}"`,
      data: { query, knowledgeBaseIds: kbRows.map((kb) => kb.id) },
      ...(options.runId ? { runId: options.runId } : {}),
      activity: options.emitActivity === true,
    });
    const embedder = new BatchEmbedder(this.options.embeddingProvider, {
      batchSize: 1,
      concurrency: 1,
      maxRetries: this.options.embeddingMaxRetries ?? 3,
      ...(this.options.embeddingCache ? { cache: this.options.embeddingCache } : {}),
    });
    const queryEmbedding = (await embedder.embed([query])).vectors[0]!;
    const activeKbs = kbRows.map((kb) => ({ id: kb.id, indexVersion: kb.active_index_version }));
    const candidateLimit = Math.max(limit * 8, 40);
    const exactSearch = await this.shouldUseExactSearch(tenantId, activeKbs);
    const [denseHits, sparseHits] = await Promise.all([
      this.options.index
        .search({
          tenantId,
          knowledgeBases: activeKbs,
          embedding: queryEmbedding,
          limit: candidateLimit,
          filter: filterParts.metadata,
          exact: exactSearch,
          ...(filterParts.language ? { language: filterParts.language } : {}),
          ...(filterParts.createdAfter ? { createdAfter: filterParts.createdAfter } : {}),
          ...(filterParts.createdBefore ? { createdBefore: filterParts.createdBefore } : {}),
          identity,
        })
        .catch(() => []),
      this.sparseSearch(
        tenantId,
        activeKbs,
        query,
        filterParts.metadata,
        identity,
        candidateLimit,
        filterParts,
      ).catch(() => []),
    ]);
    const fused = new Map<string, FusedCandidate>();
    denseHits.forEach((hit, index) => {
      fused.set(hit.chunkId, {
        row: undefined as never,
        fusedScore: 1 / (60 + index + 1),
        denseRank: index + 1,
        score: hit.score,
      });
    });
    sparseHits.forEach((hit, index) => {
      const existing = fused.get(hit.chunkId);
      const score = 1 / (60 + index + 1);
      if (existing) {
        existing.fusedScore += score;
        existing.sparseRank = index + 1;
      } else {
        fused.set(hit.chunkId, {
          row: undefined as never,
          fusedScore: score,
          sparseRank: index + 1,
          score: hit.score,
        });
      }
    });
    const ids = [...fused.keys()];
    if (ids.length === 0) {
      const result = this.emptyResult(started, true);
      await this.logRetrieval(tenantId, primary, query, filter, identity, result, 0, 0, activeKbs[0]!.indexVersion);
      this.cache.set(cacheKeyValue, result);
      await this.emitEvent(tenantId, {
        kbId: primary.id,
        type: "search.no_evidence",
        summary: "No knowledge evidence found",
        data: { query },
        ...(options.runId ? { runId: options.runId } : {}),
        activity: options.emitActivity === true,
      });
      return result;
    }
    const rows = (await this.loadCandidates(tenantId, ids)).filter((row) =>
      matchesKnowledgeFilter(row, filterParts, identity),
    );
    const candidates: FusedCandidate[] = [];
    for (const row of rows) {
      const fusedRow = fused.get(row.id);
      if (!fusedRow) continue;
      candidates.push({ ...fusedRow, row });
    }
    candidates.sort((left, right) => right.fusedScore - left.fusedScore);
    let ordered = candidates;
    if (rerank && candidates.length > 0) {
      const reranked = await this.reranker
        .rerank({
          query,
          documents: candidates.slice(0, 50).map((candidate) => ({
            id: candidate.row.id,
            content: candidate.row.content,
            score: candidate.fusedScore,
            metadata: candidate.row.metadata,
          })),
          topN: Math.min(50, candidates.length),
        })
        .catch(() => []);
      if (reranked.length > 0) {
        const scores = new Map(reranked.map((row) => [row.id, row.score]));
        ordered = candidates
          .map((candidate) => ({
            ...candidate,
            score: scores.get(candidate.row.id) ?? candidate.fusedScore * 0.1,
          }))
          .sort((left, right) => right.score - left.score);
        await this.emitEvent(tenantId, {
          kbId: primary.id,
          type: "search.reranked",
          summary: `Reranked ${reranked.length} knowledge candidates`,
          data: { query, candidates: candidates.length, reranked: reranked.length },
          ...(options.runId ? { runId: options.runId } : {}),
          activity: options.emitActivity === true,
        });
      }
    }
    const queryTerms = queryCoverageTerms(query);
    const denseOnlyMinCoverage =
      options.denseOnlyMinCoverage ??
      (number(defaults.denseOnlyMinCoverage) || 0.8);
    ordered = ordered.filter(
      (candidate) =>
        candidate.sparseRank !== undefined ||
        lexicalCoverage(queryTerms, candidate.row.content) >= denseOnlyMinCoverage,
    );
    if (ordered.length === 0) {
      const result = this.emptyResult(started, true);
      await this.logRetrieval(tenantId, primary, query, filter, identity, result, candidates.length, 0, activeKbs[0]!.indexVersion);
      this.cache.set(cacheKeyValue, result);
      await this.emitEvent(tenantId, {
        kbId: primary.id,
        type: "search.no_evidence",
        summary: "No knowledge evidence passed relevance checks",
        data: { query, threshold: denseOnlyMinCoverage },
        ...(options.runId ? { runId: options.runId } : {}),
        activity: options.emitActivity === true,
      });
      return result;
    }
    const diversified = this.applyMmr(ordered, diversity, limit * 3);
    const selected: Array<{ candidate: FusedCandidate; content: string }> = [];
    let remainingTokens = tokenBudget;
    const seenParents = new Set<string>();
    for (const candidate of diversified) {
      if (selected.length >= limit || remainingTokens <= 0) break;
      if (candidate.row.parent_chunk_id) {
        if (seenParents.has(candidate.row.parent_chunk_id)) continue;
        seenParents.add(candidate.row.parent_chunk_id);
      }
      const parentContent =
        candidate.row.parent_content && candidate.row.parent_token_count
          ? candidate.row.parent_content
          : undefined;
      const content =
        parentContent && candidate.row.parent_token_count! <= remainingTokens
          ? parentContent
          : truncateToTokens(candidate.row.content, remainingTokens);
      const contentTokens = estimateTokens(content);
      if (contentTokens > remainingTokens) continue;
      selected.push({ candidate, content });
      remainingTokens -= contentTokens;
    }
    const bestScore = selected[0]?.candidate.score ?? 0;
    const noEvidence = selected.length === 0 || bestScore < noEvidenceThreshold;
    if (noEvidence) {
      const result = this.emptyResult(started, true);
      await this.logRetrieval(tenantId, primary, query, filter, identity, result, candidates.length, 0, activeKbs[0]!.indexVersion);
      this.cache.set(cacheKeyValue, result);
      await this.emitEvent(tenantId, {
        kbId: primary.id,
        type: "search.no_evidence",
        summary: "No knowledge evidence above the relevance threshold",
        data: { query, bestScore, threshold: noEvidenceThreshold },
        ...(options.runId ? { runId: options.runId } : {}),
        activity: options.emitActivity === true,
      });
      return result;
    }
    const snippets: KnowledgeSnippet[] = [];
    const provenance: KnowledgeProvenance[] = [];
    selected.forEach(({ candidate, content }, index) => {
      const row = candidate.row;
      const page = typeof row.metadata.page === "number" ? row.metadata.page : undefined;
      const heading = typeof row.metadata.heading === "string" ? row.metadata.heading : undefined;
      const uri = `knowledge://${row.kb_id}/${row.document_id}${page ? `#page=${page}` : ""}`;
      snippets.push({
        id: row.id,
        source: row.filename,
        ...(heading ? { title: heading } : {}),
        uri,
        content,
        score: candidate.score,
        metadata: {
          ...row.metadata,
          chunkId: row.id,
          ...(row.parent_chunk_id ? { parentChunkId: row.parent_chunk_id } : {}),
          documentId: row.document_id,
          documentVersionId: row.document_version_id,
          knowledgeBaseId: row.kb_id,
          ...(page ? { page } : {}),
          ...(heading ? { section: heading } : {}),
        },
      });
      provenance.push({
        knowledgeBaseId: row.kb_id,
        documentId: row.document_id,
        documentVersionId: row.document_version_id,
        chunkId: row.id,
        ...(row.parent_chunk_id ? { parentChunkId: row.parent_chunk_id } : {}),
        source: row.filename,
        rank: index + 1,
        score: candidate.score,
        ...(page ? { page } : {}),
        ...(heading ? { section: heading } : {}),
        filters: filter,
        latencyMs: Date.now() - started,
        indexVersion: row.index_version,
      });
    });
    const citations = this.buildCitations(provenance, snippets, citationMode);
    const result: KnowledgeSearchResult = {
      snippets,
      citations,
      provenance,
      noEvidence: false,
      latencyMs: Date.now() - started,
      cacheHit: false,
      candidates: candidates.length,
      ...(options.debug
        ? {
            diagnostics: {
              denseCandidates: denseHits.length,
              sparseCandidates: sparseHits.length,
              fusedCandidates: candidates.length,
              reranked: rerank,
              exactSearch,
              filtered: rows.length - candidates.length,
              tokenCount: tokenBudget - remainingTokens,
              indexVersion: activeKbs[0]!.indexVersion,
              timings: { total: Date.now() - started },
            },
          }
        : {}),
    };
    await this.logRetrieval(
      tenantId,
      primary,
      query,
      filter,
      identity,
      result,
      candidates.length,
      tokenBudget - remainingTokens,
      activeKbs[0]!.indexVersion,
    );
    this.cache.set(cacheKeyValue, result);
    await this.emitEvent(tenantId, {
      kbId: primary.id,
      type: "search.completed",
      summary: `Found ${snippets.length} knowledge passage${snippets.length === 1 ? "" : "s"}`,
      data: {
        query,
        snippets: snippets.length,
        citations: citations.length,
        latencyMs: result.latencyMs,
        candidates: candidates.length,
      },
      ...(options.runId ? { runId: options.runId } : {}),
      activity: options.emitActivity === true,
    });
    if (citations.length > 0) {
      await this.emitEvent(tenantId, {
        kbId: primary.id,
        type: "citation.referenced",
        summary: `Referenced ${citations.length} source${citations.length === 1 ? "" : "s"}`,
        data: { citationIds: citations.map((citation) => citation.id) },
        ...(options.runId ? { runId: options.runId } : {}),
        activity: options.emitActivity === true,
      });
    }
    return result;
  }

  private async shouldUseExactSearch(
    tenantId: string,
    knowledgeBases: ReadonlyArray<{ id: string; indexVersion: number }>,
  ): Promise<boolean> {
    const threshold = this.options.config.exactSearchThreshold;
    if (threshold <= 0) return false;
    let total = 0;
    for (const kb of knowledgeBases) {
      const key = `${tenantId}:${kb.id}:${kb.indexVersion}`;
      const cached = this.chunkCountCache.get(key);
      if (cached && cached.expiresAt > Date.now()) {
        total += cached.count;
        continue;
      }
      const row = await this.db.one<{ count: string }>(
        `select count(*)::text as count from knowledge_chunks
         where tenant_id = $1 and kb_id = $2 and index_version = $3
           and metadata->>'kind' = 'child'`,
        [tenantId, kb.id, kb.indexVersion],
      ).catch(() => undefined);
      const count = number(row?.count);
      this.chunkCountCache.set(key, { count, expiresAt: Date.now() + 60_000 });
      total += count;
    }
    return total > 0 && total <= threshold;
  }

  private async rewriteQuery(
    query: string,
    context: { runId?: string; tenantId: string; principalId: string },
  ): Promise<string> {
    const rewrite = this.options.config.queryRewrite;
    if (!rewrite || !query) return query;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), rewrite.timeoutMs);
    try {
      const response = await (this.options.queryRewriteFetch ?? fetch)(rewrite.endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(rewrite.apiKey ? { authorization: `Bearer ${rewrite.apiKey}` } : {}),
        },
        body: JSON.stringify({
          query,
          ...(context.runId ? { runId: context.runId } : {}),
          tenantId: context.tenantId,
          principalId: context.principalId,
        }),
        signal: controller.signal,
      });
      if (!response.ok) return query;
      const payload = (await response.json()) as { query?: unknown };
      return typeof payload.query === "string" && payload.query.trim()
        ? normalizeQuery(payload.query)
        : query;
    } catch {
      return query;
    } finally {
      clearTimeout(timer);
    }
  }

  private async sparseSearch(
    tenantId: string,
    knowledgeBases: ReadonlyArray<{ id: string; indexVersion: number }>,
    query: string,
    filter: JsonObject,
    identity: { principalId: string; grants: readonly string[] },
    limit: number,
    filterParts: ReturnType<typeof splitKnowledgeFilter>,
  ): Promise<Array<{ chunkId: string; score: number }>> {
    if (knowledgeBases.length === 0) return [];
    return this.db.query(
      `select c.id as "chunkId",
         ts_rank_cd(c.tsv, websearch_to_tsquery('english', $1))::float as score
       from knowledge_chunks c
       join knowledge_documents d on d.id = c.document_id
       join knowledge_document_versions dv on dv.id = c.document_version_id
       join unnest($4::text[], $5::int[]) as active(kb_id, index_version)
         on active.kb_id = c.kb_id and active.index_version = c.index_version
       where c.tenant_id = $2
         and c.tsv @@ websearch_to_tsquery('english', $1)
         and c.metadata->>'kind' = 'child'
         and dv.version = d.current_version
         and d.status = 'ready'
         and ($3::jsonb = '{}'::jsonb or c.metadata @> $3::jsonb)
         and (
           d.acl = '{}'::jsonb
           or d.acl->>'public' = 'true'
           or jsonb_exists(d.acl->'principals', $6)
           or exists (
             select 1
             from jsonb_array_elements_text(coalesce(d.acl->'grants', '[]'::jsonb)) as g(value)
             where g.value = any($7::text[])
           )
         )
         and ($9::text is null or c.language = $9)
         and ($10::timestamptz is null or d.created_at >= $10::timestamptz)
         and ($11::timestamptz is null or d.created_at <= $11::timestamptz)
       order by score desc
       limit $8`,
      [
        sparseQueryText(query),
        tenantId,
        asJson(filter),
        knowledgeBases.map((kb) => kb.id),
        knowledgeBases.map((kb) => kb.indexVersion),
        identity.principalId,
        identity.grants,
        limit,
        filterParts.language ?? null,
        filterParts.createdAfter ?? null,
        filterParts.createdBefore ?? null,
      ],
    );
  }

  private async loadCandidates(tenantId: string, ids: readonly string[]): Promise<CandidateRow[]> {
    if (ids.length === 0) return [];
    return this.db.query<CandidateRow>(
      `select c.id, c.tenant_id, c.kb_id, c.document_id, c.document_version_id,
         c.parent_chunk_id, c.ordinal, c.content, c.token_count, c.metadata,
         c.index_version, c.content_hash, d.filename, d.mime_type, d.acl,
         d.metadata as document_metadata, dv.version, c.language,
         d.created_at as document_created_at,
         p.content as parent_content, p.metadata as parent_metadata,
         p.token_count as parent_token_count
       from knowledge_chunks c
       join knowledge_documents d on d.id = c.document_id
       join knowledge_document_versions dv on dv.id = c.document_version_id
       left join knowledge_chunks p on p.id = c.parent_chunk_id
       where c.tenant_id = $1 and c.id = any($2::text[])
         and dv.version = d.current_version
         and d.status = 'ready'`,
      [tenantId, ids],
    );
  }

  private applyMmr(candidates: readonly FusedCandidate[], diversity: number, limit: number): FusedCandidate[] {
    if (diversity <= 0 || candidates.length <= 1) return candidates.slice(0, limit);
    const maxScore = Math.max(...candidates.map((candidate) => candidate.score), 1e-9);
    const remaining = [...candidates];
    const selected: FusedCandidate[] = [];
    const selectedTokens: Set<string>[] = [];
    while (remaining.length > 0 && selected.length < limit) {
      let bestIndex = 0;
      let bestValue = -Infinity;
      for (let index = 0; index < remaining.length; index += 1) {
        const candidate = remaining[index]!;
        const candidateTokens = tokenSet(candidate.row.content);
        const maxSimilarity =
          selectedTokens.length === 0
            ? 0
            : Math.max(...selectedTokens.map((tokens) => jaccard(candidateTokens, tokens)));
        const value =
          (1 - diversity) * (candidate.score / maxScore) - diversity * maxSimilarity;
        if (value > bestValue) {
          bestValue = value;
          bestIndex = index;
        }
      }
      const chosen = remaining.splice(bestIndex, 1)[0]!;
      selected.push(chosen);
      selectedTokens.push(tokenSet(chosen.row.content));
    }
    return selected;
  }

  private buildCitations(
    provenance: readonly KnowledgeProvenance[],
    snippets: readonly KnowledgeSnippet[],
    mode: CitationMode,
  ): KnowledgeCitation[] {
    if (mode === "none") return [];
    const snippetById = new Map(snippets.map((snippet) => [snippet.id, snippet]));
    const citations = new Map<string, KnowledgeCitation>();
    for (const entry of provenance) {
      const snippet = snippetById.get(entry.chunkId);
      const page = entry.page;
      const section = entry.section;
      const baseId =
        mode === "detailed"
          ? `${entry.documentId}#${page ? `page=${page}` : section ?? "document"}`
          : entry.documentId;
      if (citations.has(baseId)) continue;
      const publicUrl = this.options.publicBaseUrl
        ? `${this.options.publicBaseUrl.replace(/\/$/, "")}/v1/knowledge-bases/${entry.knowledgeBaseId}/documents/${entry.documentId}`
        : undefined;
      citations.set(baseId, {
        id: baseId,
        source: entry.source,
        ...(snippet?.title ? { title: snippet.title } : {}),
        ...(mode !== "document" && publicUrl
          ? { uri: `${publicUrl}${page ? `#page=${page}` : ""}` }
          : {}),
        ...(mode === "detailed" && page ? { page } : {}),
        ...(mode === "detailed" && section ? { section } : {}),
        ...(snippet?.score !== undefined ? { score: snippet.score } : {}),
      });
    }
    return [...citations.values()];
  }

  private async logRetrieval(
    tenantId: string,
    kb: KnowledgeBaseRow,
    query: string,
    filter: JsonObject,
    identity: { principalId: string; grants: readonly string[] },
    result: KnowledgeSearchResult,
    candidates: number,
    tokenCount: number,
    indexVersion: number,
  ): Promise<void> {
    await this.db
      .query(
        `insert into knowledge_retrieval_logs(
           tenant_id, principal_id, kb_id, query, filters, selected_chunk_ids,
           latency_ms, index_version, candidates, scores, cache_hit, provenance, token_count
         ) values ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, $9::jsonb, $10::jsonb, $11, $12::jsonb, $13)`,
        [
          tenantId,
          identity.principalId,
          kb.id,
          query,
          asJson(filter),
          JSON.stringify(result.provenance.map((entry) => entry.chunkId)),
          result.latencyMs,
          indexVersion,
          asJson({ count: candidates }),
          asJson(Object.fromEntries(result.provenance.map((entry) => [entry.chunkId, entry.score]))),
          result.cacheHit,
          asJson(result.provenance),
          tokenCount,
        ],
      )
      .catch(() => undefined);
  }

  private emptyResult(started: number, noEvidence = false): KnowledgeSearchResult {
    return {
      snippets: [],
      citations: [],
      provenance: [],
      noEvidence,
      latencyMs: Date.now() - started,
      cacheHit: false,
      candidates: 0,
    };
  }

  // ---------------------------------------------------------------------------
  // Agent integration
  // ---------------------------------------------------------------------------

  async attachKnowledgeBase(
    tenantId: string,
    agentVersionId: string,
    kbId: string,
    input: {
      limit?: number;
      filters?: JsonObject;
      required?: boolean;
      citationMode?: CitationMode;
      retrievalConfig?: JsonObject;
    } = {},
  ): Promise<Record<string, unknown>> {
    const version = await this.db.one<{ id: string }>(
      `select av.id from agent_versions av
       join agents a on a.id = av.agent_id
       where av.id = $1 and a.tenant_id = $2`,
      [agentVersionId, tenantId],
    );
    if (!version) throw new Error("agent version not found");
    const kb = await this.getKnowledgeBase(tenantId, kbId);
    if (!kb) throw new Error("knowledge base not found");
    return (
      await this.db.one<Record<string, unknown>>(
        `insert into agent_knowledge_bases(
           agent_version_id, kb_id, retrieval_limit, filters, required,
           citation_mode, retrieval_config
         ) values ($1, $2, $3, $4::jsonb, $5, $6, $7::jsonb)
         on conflict (agent_version_id, kb_id) do update
         set retrieval_limit = excluded.retrieval_limit,
             filters = excluded.filters,
             required = excluded.required,
             citation_mode = excluded.citation_mode,
             retrieval_config = excluded.retrieval_config
         returning *`,
        [
          agentVersionId,
          kbId,
          input.limit ?? null,
          asJson(input.filters ?? {}),
          input.required ?? false,
          input.citationMode ?? null,
          asJson(input.retrievalConfig ?? {}),
        ],
      )
    )!;
  }

  async detachKnowledgeBase(
    tenantId: string,
    agentVersionId: string,
    kbId: string,
  ): Promise<boolean> {
    const rows = await this.db.query<{ kb_id: string }>(
      `delete from agent_knowledge_bases akb
       using agent_versions av, agents a
       where akb.agent_version_id = av.id and av.agent_id = a.id
         and akb.agent_version_id = $1 and akb.kb_id = $2 and a.tenant_id = $3
       returning akb.kb_id`,
      [agentVersionId, kbId, tenantId],
    );
    return rows.length > 0;
  }

  async listAgentKnowledgeBases(
    tenantId: string,
    agentVersionId: string,
  ): Promise<Array<Record<string, unknown>>> {
    return this.db.query(
      `select akb.*, kb.name, kb.description, kb.citation_mode as kb_citation_mode,
         kb.status as kb_status, kb.embedding_model, kb.embedding_dim
       from agent_knowledge_bases akb
       join knowledge_bases kb on kb.id = akb.kb_id
       join agent_versions av on av.id = akb.agent_version_id
       join agents a on a.id = av.agent_id
       where akb.agent_version_id = $1 and a.tenant_id = $2
       order by kb.name asc`,
      [agentVersionId, tenantId],
    );
  }

  async agentKnowledgeConfig(
    tenantId: string,
    agentVersionId: string,
  ): Promise<{
    targets: KnowledgeTarget[];
    retrieval?: RetrievalConfig;
    citationMode: CitationMode;
  }> {
    const rows = await this.db.query<{
      kb_id: string;
      retrieval_limit: number | null;
      filters: JsonObject;
      required: boolean;
      citation_mode: CitationMode | null;
      retrieval_config: JsonObject;
      kb_citation_mode: CitationMode;
    }>(
      `select akb.*, kb.citation_mode as kb_citation_mode
       from agent_knowledge_bases akb
       join knowledge_bases kb on kb.id = akb.kb_id
       join agent_versions av on av.id = akb.agent_version_id
       join agents a on a.id = av.agent_id
       where akb.agent_version_id = $1 and a.tenant_id = $2`,
      [agentVersionId, tenantId],
    );
    if (rows.length === 0) {
      return { targets: [], citationMode: this.options.config.citationMode };
    }
    const targets: KnowledgeTarget[] = rows.map((row) => ({
      knowledgeBaseId: row.kb_id,
      ...(row.retrieval_limit ? { limit: row.retrieval_limit } : {}),
      ...(row.filters && Object.keys(row.filters).length > 0 ? { filter: row.filters } : {}),
      ...(row.required ? { required: true } : {}),
      ...(row.citation_mode ?? row.kb_citation_mode
        ? { citationMode: row.citation_mode ?? row.kb_citation_mode }
        : {}),
    }));
    const limit = Math.max(...targets.map((target) => target.limit ?? 5), 5);
    const required = targets.some((target) => target.required);
    const citationMode =
      targets.find((target) => target.citationMode)?.citationMode ??
      rows[0]?.kb_citation_mode ??
      this.options.config.citationMode;
    return {
      targets,
      citationMode,
      retrieval: {
        knowledge: {
          enabled: true,
          limit,
          required,
        },
        mode: "once-per-input",
      },
    };
  }

  async recordActivity(
    event: RunEvent,
    context: {
      tenantId: string;
      conversationId?: string;
      sessionId?: string;
      parentRunId?: string;
      agentId?: string;
      attempt?: number;
    },
  ): Promise<void> {
    if (!this.activity) return;
    const input = activityFromRunEvent(event, context);
    if (input) await this.activity.record(input).catch(() => undefined);
  }

  sanitizeRuntimeCitations(
    citations: readonly Citation[],
    mode: CitationMode,
  ): KnowledgeCitation[] {
    if (mode === "none") return [];
    const result = new Map<string, KnowledgeCitation>();
    for (const citation of citations) {
      const match = /^knowledge:\/\/([^/]+)\/([^#]+)(?:#page=(\d+))?$/.exec(citation.uri ?? "");
      const knowledgeBaseId = match?.[1];
      const documentId = match?.[2] ?? citation.id;
      const page = match?.[3] ? Number(match[3]) : undefined;
      const id =
        mode === "detailed"
          ? `${documentId}#${page ? `page=${page}` : "document"}`
          : documentId;
      if (result.has(id)) continue;
      const publicUrl =
        this.options.publicBaseUrl && knowledgeBaseId
          ? `${this.options.publicBaseUrl.replace(/\/$/, "")}/v1/knowledge-bases/${knowledgeBaseId}/documents/${documentId}`
          : undefined;
      result.set(id, {
        id,
        source: citation.source,
        ...(citation.title ? { title: citation.title } : {}),
        ...(mode !== "document" && publicUrl
          ? { uri: `${publicUrl}${page ? `#page=${page}` : ""}` }
          : {}),
        ...(mode === "detailed" && page ? { page } : {}),
        ...(citation.score !== undefined ? { score: citation.score } : {}),
      });
    }
    return [...result.values()];
  }

  knowledgePort(
    tenantId: string,
    targets: readonly KnowledgeTarget[] | readonly string[],
    options: { citationMode?: CitationMode; emitActivity?: boolean } = {},
  ): KnowledgePort {
    const resolved: readonly KnowledgeTarget[] =
      typeof targets[0] === "string"
        ? (targets as readonly string[]).map((knowledgeBaseId) => ({ knowledgeBaseId }))
        : (targets as readonly KnowledgeTarget[]);
    const port: KnowledgePort = {
      id: "server-knowledge",
      retrieve: async (query: KnowledgeQuery) => {
        if (query.identity.tenantId !== tenantId) return [];
        const results = await Promise.all(
          resolved.map((target) =>
            this.search(tenantId, [target.knowledgeBaseId], query.queryText, {
              ...(query.limit ?? target.limit
                ? { limit: query.limit ?? target.limit }
                : {}),
              ...(target.filter || query.filter
                ? { filter: { ...(target.filter ?? {}), ...(query.filter ?? {}) } }
                : {}),
              identity: {
                principalId: query.identity.principalId,
                grants: query.identity.grants ?? [],
              },
              runId: query.runId,
              ...(query.threadId ? { threadId: query.threadId } : {}),
              citationMode: target.citationMode ?? options.citationMode,
              emitActivity: options.emitActivity ?? true,
            }),
          ),
        );
        const merged = new Map<string, KnowledgeSnippet>();
        for (const result of results) {
          for (const snippet of result.snippets) {
            const existing = merged.get(snippet.id);
            if (!existing || (snippet.score ?? 0) > (existing.score ?? 0)) {
              merged.set(snippet.id, snippet);
            }
          }
        }
        const snippets = [...merged.values()]
          .sort((left, right) => (right.score ?? 0) - (left.score ?? 0))
          .slice(0, query.limit ?? 5);
        const required = resolved.some((target) => target.required);
        if (required && snippets.length === 0) {
          throw new KnowledgeNoEvidenceError();
        }
        return snippets;
      },
    };
    port.retrieveBatch = async (queries: readonly KnowledgeQuery[]) =>
      Promise.all(queries.map((query) => port.retrieve(query)));
    return port;
  }

  /**
   * Server-side multi-query retrieval. The runtime contract stays single-query
   * until a benchmark shows a measurable win; this method exists so the
   * benchmark and API can exercise batch retrieval without changing the port.
   */
  async retrieveBatch(
    tenantId: string,
    queries: readonly string[],
    kbIds: readonly string[],
    options: KnowledgeSearchOptions = {},
  ): Promise<Array<{ query: string; result: KnowledgeSearchResult }>> {
    return Promise.all(
      queries.map(async (query) => ({
        query,
        result: await this.search(tenantId, kbIds, query, options),
      })),
    );
  }

  // ---------------------------------------------------------------------------
  // Feedback, evaluation, events, stats
  // ---------------------------------------------------------------------------

  async submitFeedback(
    tenantId: string,
    input: {
      runId?: string;
      kbId?: string;
      principalId?: string;
      rating?: number;
      comment?: string;
      answerId?: string;
      citationIds?: string[];
    },
  ): Promise<Record<string, unknown>> {
    return (
      await this.db.one<Record<string, unknown>>(
        `insert into knowledge_feedback(
           tenant_id, run_id, kb_id, principal_id, rating, comment, answer_id, citation_ids
         ) values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
         returning *`,
        [
          tenantId,
          input.runId ?? null,
          input.kbId ?? null,
          input.principalId ?? null,
          input.rating ?? null,
          input.comment ?? null,
          input.answerId ?? null,
          JSON.stringify(input.citationIds ?? []),
        ],
      )
    )!;
  }

  async updateFeedback(
    tenantId: string,
    kbId: string,
    feedbackId: string,
    status: string,
  ): Promise<Record<string, unknown> | undefined> {
    return this.db.one<Record<string, unknown>>(
      `update knowledge_feedback set status = $4
       where id = $1 and tenant_id = $2 and kb_id = $3
       returning *`,
      [feedbackId, tenantId, kbId, status],
    );
  }

  async listFeedback(
    tenantId: string,
    options: { kbId?: string; limit?: number; cursor?: string } = {},
  ): Promise<Record<string, unknown>[]> {
    const cursor = options.cursor ? Number(options.cursor) : 0;
    return this.db.query(
      `select * from knowledge_feedback
       where tenant_id = $1 and ($2::text is null or kb_id = $2) and id > $3
       order by id asc limit $4`,
      [tenantId, options.kbId ?? null, Number.isFinite(cursor) ? cursor : 0, Math.min(options.limit ?? 100, 500)],
    );
  }

  async evaluate(
    tenantId: string,
    kbId: string,
    input: {
      name: string;
      dataset: readonly EvaluationCase[];
      gate?: EvaluationGate;
      topK?: number;
      rerank?: boolean;
      identity?: { principalId: string; grants: readonly string[] };
      datasetVersion?: string;
    },
  ): Promise<EvaluationReport> {
    const kb = await this.getKnowledgeBase(tenantId, kbId);
    if (!kb) throw new Error("knowledge base not found");
    const id = randomUUID();
    await this.db.query(
      `insert into knowledge_evaluations(
         id, tenant_id, kb_id, name, dataset, dataset_version, status
       ) values ($1, $2, $3, $4, $5::jsonb, $6, 'running')`,
      [id, tenantId, kbId, input.name, JSON.stringify(input.dataset), input.datasetVersion ?? null],
    );
    const identity = input.identity ?? { principalId: "evaluator", grants: [] };
    const evaluation = await evaluateKnowledgeDataset({
      cases: input.dataset,
      ...(input.gate ? { gate: input.gate } : {}),
      ...(input.topK ? { topK: input.topK } : {}),
      search: async (searchInput) =>
        this.search(tenantId, [kbId], searchInput.query, {
          limit: searchInput.limit,
          ...(searchInput.filter ? { filter: searchInput.filter as JsonObject } : {}),
          debug: searchInput.debug,
          ...(input.rerank !== undefined ? { rerank: input.rerank } : {}),
          identity,
        }),
    });
    const report: EvaluationReport = {
      id,
      knowledgeBaseId: kbId,
      name: input.name,
      ...evaluation,
      createdAt: new Date().toISOString(),
    };
    await this.db.query(
      `update knowledge_evaluations
       set status = 'completed', results = $2::jsonb, metrics = $3::jsonb,
           gate = $4::jsonb, completed_at = now()
       where id = $1`,
      [
        id,
        JSON.stringify(report),
        JSON.stringify(report.metrics),
        JSON.stringify(report.gate),
      ],
    );
    await this.emitEvent(tenantId, {
      kbId,
      type: "evaluation.completed",
      summary: `Evaluation "${input.name}" ${report.passed ? "passed" : "failed"}`,
      data: {
        evaluationId: id,
        metrics: report.metrics as unknown as JsonObject,
        passed: report.passed,
      },
      activity: true,
    });
    return report;
  }

  async listEvaluations(
    tenantId: string,
    kbId: string,
    limit = 50,
  ): Promise<Record<string, unknown>[]> {
    return this.db.query(
      `select id, kb_id, name, status, metrics, gate, dataset_version, created_at, completed_at
       from knowledge_evaluations
       where tenant_id = $1 and kb_id = $2
       order by created_at desc limit $3`,
      [tenantId, kbId, Math.min(Math.max(limit, 1), 200)],
    );
  }

  async getEvaluation(
    tenantId: string,
    kbId: string,
    evaluationId: string,
  ): Promise<Record<string, unknown> | undefined> {
    return this.db.one(
      `select * from knowledge_evaluations
       where id = $1 and kb_id = $2 and tenant_id = $3`,
      [evaluationId, kbId, tenantId],
    );
  }

  async createWebhook(
    tenantId: string,
    input: { url: string; kbId?: string; secret?: string; events?: string[] },
  ): Promise<Record<string, unknown>> {
    let url: URL;
    try {
      url = new URL(input.url);
    } catch {
      throw new Error("webhook url is invalid");
    }
    if (url.protocol !== "https:" && !["localhost", "127.0.0.1", "::1"].includes(url.hostname)) {
      throw new Error("webhook url must use HTTPS outside localhost");
    }
    if (input.kbId && !(await this.getKnowledgeBase(tenantId, input.kbId))) {
      throw new Error("knowledge base not found");
    }
    return (
      await this.db.one<Record<string, unknown>>(
        `insert into knowledge_webhooks(id, tenant_id, kb_id, url, secret, events)
         values ($1, $2, $3, $4, $5, $6::text[])
         returning id, tenant_id, kb_id, url, events, active, created_at`,
        [
          randomUUID(),
          tenantId,
          input.kbId ?? null,
          input.url,
          input.secret ?? null,
          input.events ?? [],
        ],
      )
    )!;
  }

  async listWebhooks(tenantId: string): Promise<Array<Record<string, unknown>>> {
    return this.db.query(
      `select id, tenant_id, kb_id, url, events, active, created_at
       from knowledge_webhooks where tenant_id = $1 order by created_at desc`,
      [tenantId],
    );
  }

  async deleteWebhook(tenantId: string, webhookId: string): Promise<boolean> {
    const rows = await this.db.query<{ id: string }>(
      `delete from knowledge_webhooks where id = $1 and tenant_id = $2 returning id`,
      [webhookId, tenantId],
    );
    return rows.length > 0;
  }

  async listWebhookDeliveries(
    tenantId: string,
    webhookId: string,
    limit = 100,
  ): Promise<Array<Record<string, unknown>>> {
    return this.db.query(
      `select id, webhook_id, event_type, status, attempts, available_at, last_error,
         created_at, updated_at
       from knowledge_webhook_deliveries
       where tenant_id = $1 and webhook_id = $2
       order by id desc limit $3`,
      [tenantId, webhookId, Math.min(Math.max(limit, 1), 500)],
    );
  }

  async processWebhookDelivery(): Promise<boolean> {
    const delivery = await this.db.one<{
      id: string;
      webhook_id: string;
      tenant_id: string;
      event_id: string | null;
      event_type: string;
      payload: JsonObject;
      attempts: number;
      url: string;
      secret: string | null;
    }>(
      `with ready as (
         select id from knowledge_webhook_deliveries
         where status = 'pending' and available_at <= now()
         order by id asc for update skip locked limit 1
       )
       update knowledge_webhook_deliveries d
       set status = 'running', attempts = d.attempts + 1,
           lease_owner = $1, lease_expires_at = now() + interval '1 minute',
           updated_at = now()
       from ready, knowledge_webhooks w
       where d.id = ready.id and w.id = d.webhook_id
       returning d.id, d.webhook_id, d.tenant_id, d.event_id, d.event_type,
         d.payload, d.attempts, w.url, w.secret`,
      [this.workerId],
    );
    if (!delivery) return false;
    const body = JSON.stringify({
      id: delivery.event_id,
      type: delivery.event_type,
      data: delivery.payload,
    });
    const signature = delivery.secret
      ? createHmac("sha256", delivery.secret).update(body).digest("hex")
      : undefined;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    try {
      const response = await (this.options.webhookFetch ?? fetch)(delivery.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-kasitek-event": delivery.event_type,
          "x-kasitek-delivery": String(delivery.id),
          ...(signature ? { "x-kasitek-signature": `sha256=${signature}` } : {}),
        },
        body,
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`webhook returned HTTP ${response.status}`);
      await this.db.query(
        `update knowledge_webhook_deliveries
         set status = 'done', lease_owner = null, lease_expires_at = null,
             last_error = null, updated_at = now()
         where id = $1`,
        [delivery.id],
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (delivery.attempts >= 5) {
        await this.db.query(
          `update knowledge_webhook_deliveries
           set status = 'dead', lease_owner = null, lease_expires_at = null,
               last_error = $2, updated_at = now()
           where id = $1`,
          [delivery.id, message],
        );
      } else {
        await this.db.query(
          `update knowledge_webhook_deliveries
           set status = 'pending', lease_owner = null, lease_expires_at = null,
               last_error = $2,
               available_at = now() + ($3::text || ' seconds')::interval,
               updated_at = now()
           where id = $1`,
          [delivery.id, message, Math.min(300, 5 * 2 ** Math.max(0, delivery.attempts - 1))],
        );
      }
    } finally {
      clearTimeout(timer);
    }
    return true;
  }

  private async enqueueWebhooks(
    tenantId: string,
    knowledgeBaseId: string | undefined,
    eventId: string,
    eventType: string,
    summary: string,
    data: JsonObject,
  ): Promise<void> {
    const hooks = await this.db.query<{ id: string }>(
      `select id from knowledge_webhooks
       where tenant_id = $1 and active = true
         and (kb_id is null or kb_id = $2)
         and (cardinality(events) = 0 or $3 = any(events))`,
      [tenantId, knowledgeBaseId ?? null, eventType],
    );
    for (const hook of hooks) {
      await this.db
        .query(
          `insert into knowledge_webhook_deliveries(
             webhook_id, tenant_id, event_id, event_type, payload
           ) values ($1, $2, $3, $4, $5::jsonb)`,
          [hook.id, tenantId, eventId, eventType, asJson({ summary, ...data })],
        )
        .catch(() => undefined);
    }
  }

  async listEvents(
    tenantId: string,
    options: { kbId?: string; after?: string; limit?: number } = {},
  ): Promise<Array<Record<string, unknown>>> {
    const after = Number(options.after ?? 0);
    return this.db.query(
      `select * from knowledge_events
       where tenant_id = $1 and ($2::text is null or kb_id = $2) and id > $3
       order by id asc limit $4`,
      [
        tenantId,
        options.kbId ?? null,
        Number.isFinite(after) ? after : 0,
        Math.min(Math.max(options.limit ?? 100, 1), 500),
      ],
    );
  }

  async dashboard(tenantId: string): Promise<Record<string, unknown>> {
    const [knowledgeBases, documents, chunks, failedDocuments, pendingJobs, deadJobs, searches, noEvidence, latency, feedback, evaluations] =
      await Promise.all([
        this.db.one<{ count: string }>(
          `select count(*)::text as count from knowledge_bases where tenant_id = $1`,
          [tenantId],
        ),
        this.db.one<{ count: string }>(
          `select count(*)::text as count from knowledge_documents where tenant_id = $1 and status <> 'deleted'`,
          [tenantId],
        ),
        this.db.one<{ count: string }>(
          `select count(*)::text as count from knowledge_chunks c
           join knowledge_documents d on d.id = c.document_id
           join knowledge_document_versions dv on dv.id = c.document_version_id
           where c.tenant_id = $1 and c.metadata->>'kind' = 'child'
             and dv.version = d.current_version and d.status = 'ready'`,
          [tenantId],
        ),
        this.db.one<{ count: string }>(
          `select count(*)::text as count from knowledge_documents where tenant_id = $1 and status = 'failed'`,
          [tenantId],
        ),
        this.db.one<{ count: string }>(
          `select count(*)::text as count from knowledge_jobs where tenant_id = $1 and status in ('pending', 'running')`,
          [tenantId],
        ),
        this.db.one<{ count: string }>(
          `select count(*)::text as count from knowledge_jobs where tenant_id = $1 and status = 'dead'`,
          [tenantId],
        ),
        this.db.one<{ count: string }>(
          `select count(*)::text as count from knowledge_retrieval_logs where tenant_id = $1 and created_at >= date_trunc('day', now())`,
          [tenantId],
        ),
        this.db.one<{ count: string }>(
          `select count(*)::text as count from knowledge_retrieval_logs
           where tenant_id = $1 and created_at >= date_trunc('day', now())
             and selected_chunk_ids = '[]'::jsonb`,
          [tenantId],
        ),
        this.db.one<{ avg: string | null; p95: string | null }>(
          `select avg(latency_ms)::text as avg,
             percentile_cont(0.95) within group (order by latency_ms)::text as p95
           from knowledge_retrieval_logs where tenant_id = $1 and created_at >= now() - interval '1 day'`,
          [tenantId],
        ),
        this.db.one<{ open: string; total: string }>(
          `select count(*) filter (where status = 'open')::text as open,
             count(*)::text as total
           from knowledge_feedback where tenant_id = $1`,
          [tenantId],
        ),
        this.db.one<{ passed: string; total: string }>(
          `select count(*) filter (where (results->>'passed')::boolean is true)::text as passed,
             count(*)::text as total
           from knowledge_evaluations where tenant_id = $1 and status = 'completed'`,
          [tenantId],
        ),
      ]);
    const searchCount = number(searches?.count);
    const noEvidenceCount = number(noEvidence?.count);
    return {
      knowledgeBases: number(knowledgeBases?.count),
      documents: number(documents?.count),
      chunks: number(chunks?.count),
      failedDocuments: number(failedDocuments?.count),
      pendingJobs: number(pendingJobs?.count),
      deadJobs: number(deadJobs?.count),
      searchesToday: searchCount,
      noEvidenceToday: noEvidenceCount,
      noEvidenceRate: searchCount === 0 ? 0 : noEvidenceCount / searchCount,
      averageLatencyMs: latency?.avg ? Number(latency.avg) : 0,
      p95LatencyMs: latency?.p95 ? Number(latency.p95) : 0,
      feedback: {
        open: number(feedback?.open),
        total: number(feedback?.total),
      },
      evaluations: {
        passed: number(evaluations?.passed),
        total: number(evaluations?.total),
      },
      cache: this.cache.stats(),
    };
  }

  async stats(tenantId: string, kbId: string): Promise<Record<string, unknown>> {
    const [documents, chunks, failed, pending, storage, queries, latency, feedback] =
      await Promise.all([
        this.db.one<{ count: string }>(
          `select count(*)::text as count from knowledge_documents
           where tenant_id = $1 and kb_id = $2 and status <> 'deleted'`,
          [tenantId, kbId],
        ),
        this.db.one<{ count: string }>(
          `select count(*)::text as count from knowledge_chunks c
           join knowledge_documents d on d.id = c.document_id
           join knowledge_document_versions dv on dv.id = c.document_version_id
           where c.tenant_id = $1 and c.kb_id = $2 and c.metadata->>'kind' = 'child'
             and dv.version = d.current_version and d.status = 'ready'`,
          [tenantId, kbId],
        ),
        this.db.one<{ count: string }>(
          `select count(*)::text as count from knowledge_documents
           where tenant_id = $1 and kb_id = $2 and status = 'failed'`,
          [tenantId, kbId],
        ),
        this.db.one<{ count: string }>(
          `select count(*)::text as count from knowledge_jobs
           where tenant_id = $1 and kb_id = $2 and status in ('pending', 'running')`,
          [tenantId, kbId],
        ),
        this.db.one<{ bytes: string }>(
          `select coalesce(sum(size_bytes), 0)::text as bytes from knowledge_documents
           where tenant_id = $1 and kb_id = $2`,
          [tenantId, kbId],
        ),
        this.db.one<{ count: string }>(
          `select count(*)::text as count from knowledge_retrieval_logs
           where tenant_id = $1 and kb_id = $2 and created_at >= date_trunc('day', now())`,
          [tenantId, kbId],
        ),
        this.db.one<{ avg: string | null }>(
          `select avg(latency_ms)::text as avg from knowledge_retrieval_logs
           where tenant_id = $1 and kb_id = $2 and created_at >= now() - interval '1 day'`,
          [tenantId, kbId],
        ),
        this.db.one<{ count: string }>(
          `select count(*)::text as count from knowledge_feedback
           where tenant_id = $1 and kb_id = $2`,
          [tenantId, kbId],
        ),
      ]);
    return {
      documents: number(documents?.count),
      chunks: number(chunks?.count),
      failedDocuments: number(failed?.count),
      pendingJobs: number(pending?.count),
      storageBytes: number(storage?.bytes),
      queriesToday: number(queries?.count),
      averageLatencyMs: latency?.avg ? Number(latency.avg) : 0,
      feedback: number(feedback?.count),
      cache: this.cache.stats(),
    };
  }

  cacheStats(): ReturnType<LruTtlCache<string, KnowledgeSearchResult>["stats"]> {
    return this.cache.stats();
  }

  async health(): Promise<{
    storage: { ok: boolean; detail?: string };
    index: { ok: boolean; detail?: string };
    embeddings: { ok: boolean; detail?: string };
    queue: { ok: boolean; pending: number; dead: number; oldestPendingSeconds: number };
  }> {
    const [storage, index, embeddings, queue] = await Promise.all([
      this.options.storage.health?.() ?? Promise.resolve({ ok: true }),
      this.options.index.health(),
      this.options.embeddingProvider.health?.() ?? Promise.resolve({ ok: true }),
      this.db
        .one<{ pending: string; dead: string; age: string }>(
          `select
             count(*) filter (where status = 'pending')::text as pending,
             count(*) filter (where status = 'dead')::text as dead,
             coalesce(max(extract(epoch from now() - created_at)) filter (where status = 'pending'), 0)::text as age
           from knowledge_jobs`,
        )
        .catch(() => undefined),
    ]);
    const pending = number(queue?.pending);
    const dead = number(queue?.dead);
    const oldestPendingSeconds = number(queue?.age);
    return {
      storage,
      index,
      embeddings,
      queue: {
        ok: Boolean(queue) && dead === 0 && oldestPendingSeconds < 900,
        pending,
        dead,
        oldestPendingSeconds,
      },
    };
  }

  // ---------------------------------------------------------------------------
  // Quotas and events
  // ---------------------------------------------------------------------------

  private async checkQuota(
    tenantId: string,
    resource:
      | "knowledge_bases"
      | "knowledge_documents"
      | "knowledge_storage_bytes"
      | "knowledge_queries_per_day"
      | "knowledge_embedding_cost_usd",
    increment: number,
  ): Promise<void> {
    const quota = await this.db.one<{
      max_knowledge_bases: number | null;
      max_knowledge_documents: number | null;
      max_knowledge_storage_bytes: string | null;
      max_knowledge_queries_per_day: number | null;
      max_knowledge_embedding_cost_usd: string | null;
    }>(
      `select max_knowledge_bases, max_knowledge_documents,
         max_knowledge_storage_bytes, max_knowledge_queries_per_day,
         max_knowledge_embedding_cost_usd
       from tenant_quotas where tenant_id = $1`,
      [tenantId],
    );
    if (!quota) return;
    if (resource === "knowledge_bases" && quota.max_knowledge_bases !== null) {
      const row = await this.db.one<{ count: string }>(
        `select count(*)::text as count from knowledge_bases where tenant_id = $1`,
        [tenantId],
      );
      if (number(row?.count) + increment > quota.max_knowledge_bases) {
        throw new KnowledgeQuotaError("KNOWLEDGE_BASE_QUOTA", "knowledge base quota exceeded");
      }
    }
    if (resource === "knowledge_documents" && quota.max_knowledge_documents !== null) {
      const row = await this.db.one<{ count: string }>(
        `select count(*)::text as count from knowledge_documents
         where tenant_id = $1 and status <> 'deleted'`,
        [tenantId],
      );
      if (number(row?.count) + increment > quota.max_knowledge_documents) {
        throw new KnowledgeQuotaError("KNOWLEDGE_DOCUMENT_QUOTA", "knowledge document quota exceeded");
      }
    }
    if (resource === "knowledge_storage_bytes" && quota.max_knowledge_storage_bytes !== null) {
      const row = await this.db.one<{ bytes: string }>(
        `select coalesce(sum(size_bytes), 0)::text as bytes from knowledge_documents where tenant_id = $1`,
        [tenantId],
      );
      if (number(row?.bytes) + increment > Number(quota.max_knowledge_storage_bytes)) {
        throw new KnowledgeQuotaError("KNOWLEDGE_STORAGE_QUOTA", "knowledge storage quota exceeded");
      }
    }
    if (
      resource === "knowledge_embedding_cost_usd" &&
      quota.max_knowledge_embedding_cost_usd !== null
    ) {
      const row = await this.db.one<{ cost: string }>(
        `select coalesce(sum(embedding_cost_usd), 0)::text as cost
         from knowledge_bases where tenant_id = $1`,
        [tenantId],
      );
      if (
        number(row?.cost) + increment >
        Number(quota.max_knowledge_embedding_cost_usd)
      ) {
        throw new KnowledgeQuotaError(
          "KNOWLEDGE_COST_QUOTA",
          "knowledge embedding cost quota exceeded",
        );
      }
    }
    if (resource === "knowledge_queries_per_day" && quota.max_knowledge_queries_per_day !== null) {
      const row = await this.db.one<{ count: string }>(
        `select count(*)::text as count from knowledge_retrieval_logs
         where tenant_id = $1 and created_at >= date_trunc('day', now())`,
        [tenantId],
      );
      if (number(row?.count) + increment > quota.max_knowledge_queries_per_day) {
        throw new KnowledgeQuotaError("KNOWLEDGE_QUERY_QUOTA", "daily knowledge query quota exceeded");
      }
    }
  }

  private async emitEvent(
    tenantId: string,
    input: {
      kbId?: string;
      documentId?: string;
      jobId?: string;
      type: string;
      summary: string;
      data?: JsonObject;
      runId?: string;
      activity?: boolean;
    },
  ): Promise<void> {
    const event = await this.db
      .one<{ id: string }>(
        `insert into knowledge_events(
           tenant_id, kb_id, document_id, job_id, type, summary, data
         ) values ($1, $2, $3, $4, $5, $6, $7::jsonb)
         returning id`,
        [
          tenantId,
          input.kbId ?? null,
          input.documentId ?? null,
          input.jobId ?? null,
          input.type,
          input.summary,
          asJson(input.data ?? {}),
        ],
      )
      .catch(() => undefined);
    if (event) {
      await this.enqueueWebhooks(
        tenantId,
        input.kbId,
        event.id,
        input.type,
        input.summary,
        input.data ?? {},
      ).catch(() => undefined);
    }
    if (this.activity && (input.activity || input.runId)) {
      await this.activity
        .record({
          tenantId,
          ...(input.runId ? { runId: input.runId } : {}),
          kind: "knowledge",
          type: input.type,
          summary: input.summary,
          data: input.data ?? {},
        })
        .catch(() => undefined);
    }
  }
}
