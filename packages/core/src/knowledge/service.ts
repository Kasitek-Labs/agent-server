import { createHash, randomUUID } from "node:crypto";
import type {
  JsonObject,
  KnowledgePort,
  KnowledgeQuery,
  KnowledgeSnippet,
} from "kasitek-agent-runtime";
import type { Database } from "../../../db/src/db.js";
import { buildChunkGroups, estimateTokens } from "./chunking.js";
import type { EmbeddingProvider } from "./embeddings.js";
import { parseKnowledgeDocument } from "./parsing.js";
import type { KnowledgeStorage } from "./storage.js";
import { knowledgeStorageKey } from "./storage.js";

export interface KnowledgeBase {
  id: string;
  tenant_id: string;
  name: string;
  description: string | null;
  embedding_provider: string;
  embedding_model: string;
  embedding_dim: number;
  chunk_size: number;
  chunk_overlap: number;
  retrieval_config: Record<string, unknown>;
  index_backend: string;
  status: string;
  created_at: Date;
  updated_at: Date;
}

export interface KnowledgeDocument {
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
  metadata: Record<string, unknown>;
  acl: Record<string, unknown>;
  error: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface KnowledgeJob {
  id: string;
  tenant_id: string;
  kb_id: string;
  document_id: string;
  document_version_id: string;
  type: string;
  status: string;
  attempts: number;
  lease_owner: string | null;
  lease_expires_at: Date | null;
  available_at: Date;
  error: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface KnowledgeServiceOptions {
  storage: KnowledgeStorage;
  embeddings: EmbeddingProvider;
  chunkSize?: number;
  chunkOverlap?: number;
  workerId?: string;
  maxAttempts?: number;
}

function vectorLiteral(values: readonly number[]): string {
  return `[${values.map((value) => Number(value).toFixed(8)).join(",")}]`;
}

function asJson(value: unknown): string {
  return JSON.stringify(value ?? {});
}

export class KnowledgeService {
  readonly workerId: string;
  readonly maxAttempts: number;
  readonly chunkSize: number;
  readonly chunkOverlap: number;

  constructor(
    private readonly db: Database,
    private readonly options: KnowledgeServiceOptions,
  ) {
    this.workerId = options.workerId ?? `knowledge-${process.pid}`;
    this.maxAttempts = options.maxAttempts ?? 3;
    this.chunkSize = options.chunkSize ?? 700;
    this.chunkOverlap = options.chunkOverlap ?? 100;
  }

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
      retrievalConfig?: Record<string, unknown>;
    },
  ): Promise<KnowledgeBase> {
    const name = input.name.trim();
    if (!name) throw new Error("knowledge base name is required");
    const embeddingDim = input.embeddingDim ?? this.options.embeddings.dimensions;
    if (embeddingDim !== 1536) {
      throw new Error("pgvector backend currently requires 1536-dimensional embeddings");
    }
    return (await this.db.one<KnowledgeBase>(
      `insert into knowledge_bases(
         id, tenant_id, name, description, embedding_provider, embedding_model,
         embedding_dim, chunk_size, chunk_overlap, retrieval_config
       ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)
       returning *`,
      [
        randomUUID(),
        tenantId,
        name,
        input.description ?? null,
        input.embeddingProvider ?? this.options.embeddings.id,
        input.embeddingModel ?? "text-embedding-3-small",
        embeddingDim,
        input.chunkSize ?? this.chunkSize,
        input.chunkOverlap ?? this.chunkOverlap,
        asJson(input.retrievalConfig ?? {}),
      ],
    ))!;
  }

  async listKnowledgeBases(tenantId: string): Promise<Array<KnowledgeBase & { document_count: number }>> {
    return this.db.query(
      `select kb.*,
         (select count(*)::int from knowledge_documents d where d.kb_id = kb.id) as document_count
       from knowledge_bases kb where kb.tenant_id = $1 order by kb.created_at desc`,
      [tenantId],
    );
  }

  async getKnowledgeBase(tenantId: string, kbId: string): Promise<KnowledgeBase | undefined> {
    return this.db.one<KnowledgeBase>(
      `select * from knowledge_bases where id = $1 and tenant_id = $2`,
      [kbId, tenantId],
    );
  }

  async deleteKnowledgeBase(tenantId: string, kbId: string): Promise<boolean> {
    const documents = await this.db.query<{ storage_key: string }>(
      `select storage_key from knowledge_documents where kb_id = $1 and tenant_id = $2`,
      [kbId, tenantId],
    );
    for (const document of documents) {
      await this.options.storage.delete(document.storage_key).catch(() => undefined);
    }
    const rows = await this.db.query<{ id: string }>(
      `delete from knowledge_bases where id = $1 and tenant_id = $2 returning id`,
      [kbId, tenantId],
    );
    return rows.length > 0;
  }

  async createUploadSession(
    tenantId: string,
    kbId: string,
    input: { filename: string; mimeType: string; sizeBytes: number },
  ): Promise<{ id: string; storageKey: string; expiresAt: Date }> {
    const kb = await this.getKnowledgeBase(tenantId, kbId);
    if (!kb) throw new Error("knowledge base not found");
    const id = randomUUID();
    const storageKey = `tenants/${tenantId}/knowledge/${kbId}/uploads/${id}/${input.filename.replace(/[^a-zA-Z0-9._-]+/g, "_")}`;
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000);
    await this.db.query(
      `insert into knowledge_upload_sessions(
         id, tenant_id, kb_id, filename, mime_type, size_bytes, storage_key, expires_at
       ) values ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [id, tenantId, kbId, input.filename, input.mimeType, input.sizeBytes, storageKey, expiresAt],
    );
    return { id, storageKey, expiresAt };
  }

  async writeUpload(
    tenantId: string,
    kbId: string,
    sessionId: string,
    data: Buffer,
  ): Promise<void> {
    const session = await this.db.one<{ storage_key: string; status: string; expires_at: Date }>(
      `select storage_key, status, expires_at from knowledge_upload_sessions
       where id = $1 and kb_id = $2 and tenant_id = $3`,
      [sessionId, kbId, tenantId],
    );
    if (!session) throw new Error("upload session not found");
    if (session.status !== "pending") throw new Error("upload session is not pending");
    if (session.expires_at.getTime() <= Date.now()) throw new Error("upload session expired");
    await this.options.storage.put(session.storage_key, data);
    await this.db.query(
      `update knowledge_upload_sessions set status = 'uploaded' where id = $1`,
      [sessionId],
    );
  }

  async completeUpload(
    tenantId: string,
    kbId: string,
    sessionId: string,
    metadata: Record<string, unknown> = {},
  ): Promise<{ document: KnowledgeDocument; job: KnowledgeJob }> {
    const session = await this.db.one<{
      filename: string;
      mime_type: string;
      storage_key: string;
      status: string;
      size_bytes: string | number;
    }>(
      `select filename, mime_type, storage_key, status, size_bytes
       from knowledge_upload_sessions
       where id = $1 and kb_id = $2 and tenant_id = $3`,
      [sessionId, kbId, tenantId],
    );
    if (!session) throw new Error("upload session not found");
    if (session.status !== "uploaded") throw new Error("upload has not been written");
    const data = await this.options.storage.get(session.storage_key);
    const sha256 = createHash("sha256").update(data).digest("hex");
    const documentId = randomUUID();
    const versionId = randomUUID();
    const document = await this.db.tx(async (client) => {
      const created = await client.query<KnowledgeDocument>(
        `insert into knowledge_documents(
           id, tenant_id, kb_id, filename, mime_type, size_bytes, sha256,
           storage_key, status, metadata
         ) values ($1, $2, $3, $4, $5, $6, $7, $8, 'pending', $9::jsonb)
         returning *`,
        [
          documentId,
          tenantId,
          kbId,
          session.filename,
          session.mime_type,
          data.length,
          sha256,
          session.storage_key,
          asJson(metadata),
        ],
      );
      await client.query(
        `insert into knowledge_document_versions(
           id, tenant_id, kb_id, document_id, version, storage_key, sha256, status
         ) values ($1, $2, $3, $4, 1, $5, $6, 'pending')`,
        [versionId, tenantId, kbId, documentId, session.storage_key, sha256],
      );
      const job = await client.query<KnowledgeJob>(
        `insert into knowledge_jobs(
           id, tenant_id, kb_id, document_id, document_version_id
         ) values ($1, $2, $3, $4, $5) returning *`,
        [randomUUID(), tenantId, kbId, documentId, versionId],
      );
      await client.query(
        `update knowledge_upload_sessions set status = 'completed' where id = $1`,
        [sessionId],
      );
      return { document: created.rows[0]!, job: job.rows[0]! };
    });
    return document;
  }

  async createDocumentFromBuffer(
    tenantId: string,
    kbId: string,
    input: { filename: string; mimeType: string; data: Buffer; metadata?: Record<string, unknown> },
    process = false,
  ): Promise<{ document: KnowledgeDocument; job: KnowledgeJob }> {
    const session = await this.createUploadSession(tenantId, kbId, {
      filename: input.filename,
      mimeType: input.mimeType,
      sizeBytes: input.data.length,
    });
    await this.writeUpload(tenantId, kbId, session.id, input.data);
    const result = await this.completeUpload(tenantId, kbId, session.id, input.metadata);
    if (process) await this.processJob(result.job.id);
    return result;
  }

  async listDocuments(tenantId: string, kbId: string, limit = 100): Promise<KnowledgeDocument[]> {
    return this.db.query(
      `select * from knowledge_documents where tenant_id = $1 and kb_id = $2
       order by created_at desc limit $3`,
      [tenantId, kbId, Math.min(Math.max(limit, 1), 500)],
    );
  }

  async getDocument(tenantId: string, kbId: string, documentId: string): Promise<KnowledgeDocument | undefined> {
    return this.db.one<KnowledgeDocument>(
      `select * from knowledge_documents where id = $1 and kb_id = $2 and tenant_id = $3`,
      [documentId, kbId, tenantId],
    );
  }

  async listJobs(tenantId: string, kbId: string, limit = 100): Promise<KnowledgeJob[]> {
    return this.db.query(
      `select * from knowledge_jobs where tenant_id = $1 and kb_id = $2
       order by created_at desc limit $3`,
      [tenantId, kbId, Math.min(Math.max(limit, 1), 500)],
    );
  }

  async getDocumentChunks(tenantId: string, kbId: string, documentId: string): Promise<Array<{ id: string; content: string; token_count: number; metadata: Record<string, unknown> }>> {
    return this.db.query(
      `select id, content, token_count, metadata from knowledge_chunks
       where tenant_id = $1 and kb_id = $2 and document_id = $3
       order by ordinal asc limit 500`,
      [tenantId, kbId, documentId],
    );
  }

  async deleteDocument(tenantId: string, kbId: string, documentId: string): Promise<boolean> {
    const versions = await this.db.query<{ storage_key: string }>(
      `select storage_key from knowledge_document_versions where document_id = $1 and tenant_id = $2`,
      [documentId, tenantId],
    );
    for (const version of versions) {
      await this.options.storage.delete(version.storage_key).catch(() => undefined);
    }
    const rows = await this.db.query<{ id: string }>(
      `delete from knowledge_documents where id = $1 and kb_id = $2 and tenant_id = $3 returning id`,
      [documentId, kbId, tenantId],
    );
    return rows.length > 0;
  }

  async reindexDocument(tenantId: string, kbId: string, documentId: string): Promise<KnowledgeJob | undefined> {
    const document = await this.getDocument(tenantId, kbId, documentId);
    if (!document) return undefined;
    const version = await this.db.one<{ id: string }>(
      `select id from knowledge_document_versions
       where document_id = $1 order by version desc limit 1`,
      [documentId],
    );
    if (!version) return undefined;
    await this.db.query(
      `update knowledge_documents set status = 'pending', error = null, updated_at = now() where id = $1`,
      [documentId],
    );
    return this.db.one<KnowledgeJob>(
      `insert into knowledge_jobs(tenant_id, kb_id, document_id, document_version_id, type)
       values ($1, $2, $3, $4, 'reindex') returning *`,
      [tenantId, kbId, documentId, version.id],
    );
  }

  async processJob(jobId?: string): Promise<boolean> {
    const job = jobId
      ? await this.db.one<KnowledgeJob>(
          `update knowledge_jobs set status = 'running', attempts = attempts + 1,
             lease_owner = $2, lease_expires_at = now() + interval '2 minutes', updated_at = now()
           where id = $1 and status = 'pending' returning *`,
          [jobId, this.workerId],
        )
      : await this.db.one<KnowledgeJob>(
          `with ready as (
             select id from knowledge_jobs
             where status = 'pending' and available_at <= now()
             order by id asc for update skip locked limit 1
           )
           update knowledge_jobs j
           set status = 'running', attempts = j.attempts + 1,
               lease_owner = $1, lease_expires_at = now() + interval '2 minutes', updated_at = now()
           from ready where j.id = ready.id returning j.*`,
          [this.workerId],
        );
    if (!job) return false;
    try {
      await this.ingest(job);
      await this.db.query(
        `update knowledge_jobs set status = 'done', lease_owner = null,
           lease_expires_at = null, updated_at = now() where id = $1`,
        [job.id],
      );
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (job.attempts >= this.maxAttempts) {
        await this.db.query(
          `update knowledge_jobs set status = 'failed', error = $2, lease_owner = null,
             lease_expires_at = null, updated_at = now() where id = $1`,
          [job.id, message],
        );
        await this.db.query(
          `update knowledge_documents set status = 'failed', error = $2, updated_at = now() where id = $1`,
          [job.document_id, message],
        );
        await this.db.query(
          `update knowledge_document_versions set status = 'failed', error = $2 where id = $1`,
          [job.document_version_id, message],
        );
      } else {
        await this.db.query(
          `update knowledge_jobs set status = 'pending', error = $2,
             available_at = now() + ($3::text || ' seconds')::interval,
             lease_owner = null, lease_expires_at = null, updated_at = now()
           where id = $1`,
          [job.id, message, Math.min(30, job.attempts * 2)],
        );
      }
      return true;
    }
  }

  async start(signal: AbortSignal, intervalMs = 500): Promise<void> {
    while (!signal.aborted) {
      const worked = await this.processJob().catch(() => false);
      if (!worked) await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }

  private async ingest(job: KnowledgeJob): Promise<void> {
    const document = await this.db.one<KnowledgeDocument>(
      `select * from knowledge_documents where id = $1 and tenant_id = $2`,
      [job.document_id, job.tenant_id],
    );
    if (!document) throw new Error("document no longer exists");
    const version = await this.db.one<{ id: string; storage_key: string; status: string }>(
      `select id, storage_key, status from knowledge_document_versions where id = $1`,
      [job.document_version_id],
    );
    if (!version) throw new Error("document version no longer exists");
    const data = await this.options.storage.get(version.storage_key);
    const parsed = await parseKnowledgeDocument(data, document.mime_type, document.filename);
    const groups = buildChunkGroups(parsed.sections, {
      chunkSize: this.chunkSize,
      overlap: this.chunkOverlap,
    });
    const children = groups.flatMap((group) => group.children);
    const embeddings: number[][] = [];
    for (let index = 0; index < children.length; index += 64) {
      const batch = children.slice(index, index + 64).map((child) => child.content);
      embeddings.push(...(await this.options.embeddings.embed(batch)));
    }
    if (embeddings.length !== children.length) {
      throw new Error("embedding provider returned the wrong number of vectors");
    }
    await this.db.tx(async (client) => {
      await client.query(`delete from knowledge_chunks where document_version_id = $1`, [version.id]);
      let ordinal = 0;
      let childIndex = 0;
      for (const group of groups) {
        const parentId = randomUUID();
        await client.query(
          `insert into knowledge_chunks(
             id, tenant_id, kb_id, document_id, document_version_id, ordinal,
             content, token_count, metadata
           ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)`,
          [
            parentId,
            job.tenant_id,
            job.kb_id,
            job.document_id,
            version.id,
            ordinal++,
            group.parent.content,
            group.parent.tokenCount,
            asJson(group.parent.metadata),
          ],
        );
        for (const child of group.children) {
          const embedding = embeddings[childIndex++]!;
          await client.query(
            `insert into knowledge_chunks(
               id, tenant_id, kb_id, document_id, document_version_id, parent_chunk_id,
               ordinal, content, token_count, metadata, embedding
             ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::vector)`,
            [
              randomUUID(),
              job.tenant_id,
              job.kb_id,
              job.document_id,
              version.id,
              parentId,
              ordinal++,
              child.content,
              child.tokenCount,
              asJson(child.metadata),
              vectorLiteral(embedding),
            ],
          );
        }
      }
      await client.query(
        `update knowledge_document_versions set status = 'ready', parser = $2, error = null where id = $1`,
        [version.id, parsed.parser],
      );
      await client.query(
        `update knowledge_documents set status = 'ready', current_version = 1, error = null, updated_at = now() where id = $1`,
        [job.document_id],
      );
    });
  }

  async search(
    tenantId: string,
    kbIds: readonly string[],
    queryText: string,
    options: { limit?: number; filter?: JsonObject; rerank?: boolean } = {},
  ): Promise<KnowledgeSnippet[]> {
    if (!queryText.trim() || kbIds.length === 0) return [];
    const started = Date.now();
    const limit = Math.min(Math.max(options.limit ?? 5, 1), 20);
    const candidates = Math.max(limit * 4, 20);
    const filter = options.filter ?? {};
    const embedding = (await this.options.embeddings.embed([queryText]))[0]!;
    const vectorRows = await this.db.query<{
      id: string;
      content: string;
      metadata: Record<string, unknown>;
      kb_id: string;
      document_id: string;
      document_version_id: string;
      filename: string;
      score: number;
    }>(
      `select c.id, c.content, c.metadata, c.kb_id, c.document_id, c.document_version_id,
         d.filename, (1 - (c.embedding <=> $1::vector))::float as score
       from knowledge_chunks c
       join knowledge_documents d on d.id = c.document_id
       where c.tenant_id = $2 and c.kb_id = any($3::text[])
         and c.metadata->>'kind' = 'child'
         and ($4::jsonb = '{}'::jsonb or c.metadata @> $4::jsonb)
       order by c.embedding <=> $1::vector
       limit $5`,
      [vectorLiteral(embedding), tenantId, kbIds, asJson(filter), candidates],
    );
    const textRows = await this.db.query<{
      id: string;
      content: string;
      metadata: Record<string, unknown>;
      kb_id: string;
      document_id: string;
      document_version_id: string;
      filename: string;
      score: number;
    }>(
      `select c.id, c.content, c.metadata, c.kb_id, c.document_id, c.document_version_id,
         d.filename, ts_rank_cd(c.tsv, plainto_tsquery('english', $1))::float as score
       from knowledge_chunks c
       join knowledge_documents d on d.id = c.document_id
       where c.tenant_id = $2 and c.kb_id = any($3::text[])
         and c.metadata->>'kind' = 'child'
         and c.tsv @@ plainto_tsquery('english', $1)
         and ($4::jsonb = '{}'::jsonb or c.metadata @> $4::jsonb)
       order by score desc limit $5`,
      [queryText, tenantId, kbIds, asJson(filter), candidates],
    );
    const merged = new Map<string, {
      row: (typeof vectorRows)[number];
      score: number;
    }>();
    vectorRows.forEach((row, index) => {
      merged.set(row.id, { row, score: 1 / (60 + index + 1) });
    });
    textRows.forEach((row, index) => {
      const existing = merged.get(row.id);
      const score = 1 / (60 + index + 1);
      if (existing) existing.score += score;
      else merged.set(row.id, { row, score });
    });
    const queryTerms = new Set(
      queryText.toLowerCase().split(/[^a-z0-9]+/).filter((term) => term.length > 2),
    );
    const ranked = [...merged.values()]
      .map(({ row, score }) => {
        if (options.rerank === false) return { row, score };
        const contentTerms = new Set(
          row.content.toLowerCase().split(/[^a-z0-9]+/).filter((term) => term.length > 2),
        );
        let overlap = 0;
        for (const term of queryTerms) if (contentTerms.has(term)) overlap += 1;
        return { row, score: score + overlap * 0.001 };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
    const snippets: KnowledgeSnippet[] = ranked.map(({ row, score }) => {
      const page = typeof row.metadata.page === "number" ? row.metadata.page : undefined;
      const heading = typeof row.metadata.heading === "string" ? row.metadata.heading : undefined;
      return {
        id: row.id,
        source: row.filename,
        ...(heading ? { title: heading } : {}),
        uri: `knowledge://${row.kb_id}/${row.document_id}${page ? `#page=${page}` : ""}`,
        content: row.content,
        score,
        metadata: {
          ...row.metadata,
          chunkId: row.id,
          documentId: row.document_id,
          documentVersionId: row.document_version_id,
          knowledgeBaseId: row.kb_id,
          ...(page ? { page } : {}),
        },
      };
    });
    await this.db.query(
      `insert into knowledge_retrieval_logs(
         tenant_id, kb_id, query, filters, selected_chunk_ids, latency_ms
       ) values ($1, $2, $3, $4::jsonb, $5::jsonb, $6)`,
      [
        tenantId,
        kbIds[0] ?? null,
        queryText,
        asJson(filter),
        JSON.stringify(snippets.map((snippet) => snippet.id)),
        Date.now() - started,
      ],
    ).catch(() => undefined);
    return snippets;
  }

  knowledgePort(
    tenantId: string,
    kbIds: readonly string[],
    options: { limit?: number; filter?: JsonObject } = {},
  ): KnowledgePort {
    return {
      id: "pgvector-knowledge",
      retrieve: async (query: KnowledgeQuery) => {
        if (query.identity.tenantId !== tenantId) return [];
        return this.search(tenantId, kbIds, query.queryText, {
          limit: query.limit ?? options.limit,
          filter: { ...(options.filter ?? {}), ...(query.filter ?? {}) },
        });
      },
    };
  }

  async stats(tenantId: string, kbId: string): Promise<Record<string, unknown>> {
    const [documents, chunks, failed, jobs] = await Promise.all([
      this.db.one<{ count: string }>(`select count(*)::text as count from knowledge_documents where tenant_id = $1 and kb_id = $2`, [tenantId, kbId]),
      this.db.one<{ count: string }>(`select count(*)::text as count from knowledge_chunks where tenant_id = $1 and kb_id = $2`, [tenantId, kbId]),
      this.db.one<{ count: string }>(`select count(*)::text as count from knowledge_documents where tenant_id = $1 and kb_id = $2 and status = 'failed'`, [tenantId, kbId]),
      this.db.one<{ count: string }>(`select count(*)::text as count from knowledge_jobs where tenant_id = $1 and kb_id = $2 and status = 'pending'`, [tenantId, kbId]),
    ]);
    return {
      documents: Number(documents?.count ?? 0),
      chunks: Number(chunks?.count ?? 0),
      failedDocuments: Number(failed?.count ?? 0),
      pendingJobs: Number(jobs?.count ?? 0),
    };
  }
}
