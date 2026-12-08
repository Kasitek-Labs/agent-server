import type { JsonObject } from "@kasitek/agent-runtime";
import type { Database } from "../../../db/src/db.js";

export interface KnowledgeIndexPoint {
  chunkId: string;
  tenantId: string;
  knowledgeBaseId: string;
  documentId: string;
  documentVersionId: string;
  indexVersion: number;
  embedding: number[];
  metadata: JsonObject;
  acl?: JsonObject;
  language?: string;
  documentCreatedAt?: string;
}

export interface KnowledgeIndexSearchInput {
  tenantId: string;
  knowledgeBases: ReadonlyArray<{ id: string; indexVersion: number }>;
  embedding: readonly number[];
  limit: number;
  filter?: JsonObject;
  exact?: boolean;
  language?: string;
  createdAfter?: string;
  createdBefore?: string;
  identity: { principalId: string; grants: readonly string[] };
}

export interface KnowledgeIndexHit {
  chunkId: string;
  score: number;
}

export interface KnowledgeIndex {
  readonly id: string;
  upsert(points: readonly KnowledgeIndexPoint[]): Promise<void>;
  search(input: KnowledgeIndexSearchInput): Promise<KnowledgeIndexHit[]>;
  deleteVersion(tenantId: string, knowledgeBaseId: string, documentVersionId: string): Promise<void>;
  deleteDocument(tenantId: string, knowledgeBaseId: string, documentId: string): Promise<void>;
  deleteKnowledgeBase?(tenantId: string, knowledgeBaseId: string): Promise<void>;
  health(): Promise<{ ok: boolean; detail?: string }>;
}

export function vectorLiteral(values: readonly number[]): string {
  return `[${values.map((value) => Number(value).toFixed(8)).join(",")}]`;
}

export class PgVectorKnowledgeIndex implements KnowledgeIndex {
  readonly id = "pgvector";

  constructor(private readonly db: Database) {}

  async upsert(points: readonly KnowledgeIndexPoint[]): Promise<void> {
    if (points.length === 0) return;
    await this.db.tx(async (client) => {
      for (const point of points) {
        await client.query(
          `update knowledge_chunks
           set embedding = $1::vector
           where id = $2 and tenant_id = $3`,
          [vectorLiteral(point.embedding), point.chunkId, point.tenantId],
        );
      }
    });
  }

  async search(input: KnowledgeIndexSearchInput): Promise<KnowledgeIndexHit[]> {
    if (input.knowledgeBases.length === 0 || input.limit <= 0) return [];
    const kbIds = input.knowledgeBases.map((kb) => kb.id);
    const versions = input.knowledgeBases.map((kb) => kb.indexVersion);
    const sql = `select c.id as "chunkId",
         (1 - (c.embedding <=> $1::vector))::float as score
       from knowledge_chunks c
       join knowledge_documents d on d.id = c.document_id
       join knowledge_document_versions dv on dv.id = c.document_version_id
       join unnest($3::text[], $4::int[]) as active(kb_id, index_version)
         on active.kb_id = c.kb_id and active.index_version = c.index_version
       where c.tenant_id = $2
         and c.metadata->>'kind' = 'child'
         and dv.version = d.current_version
         and d.status = 'ready'
         and c.embedding is not null
         and ($5::jsonb = '{}'::jsonb or c.metadata @> $5::jsonb)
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
       order by c.embedding <=> $1::vector
       limit $8`;
    const params = [
      vectorLiteral(input.embedding),
      input.tenantId,
      kbIds,
      versions,
      JSON.stringify(input.filter ?? {}),
      input.identity.principalId,
      input.identity.grants,
      input.limit,
      input.language ?? null,
      input.createdAfter ?? null,
      input.createdBefore ?? null,
    ];
    if (input.exact) {
      return this.db.tx(async (client) => {
        await client.query("set local enable_indexscan = off");
        await client.query("set local enable_bitmapscan = off");
        const result = await client.query<KnowledgeIndexHit>(sql, params);
        return result.rows;
      });
    }
    return this.db.query<KnowledgeIndexHit>(sql, params);
  }

  async deleteVersion(tenantId: string, knowledgeBaseId: string, documentVersionId: string): Promise<void> {
    await this.db.query(
      `delete from knowledge_chunks
       where tenant_id = $1 and kb_id = $2 and document_version_id = $3`,
      [tenantId, knowledgeBaseId, documentVersionId],
    );
  }

  async deleteDocument(tenantId: string, knowledgeBaseId: string, documentId: string): Promise<void> {
    await this.db.query(
      `delete from knowledge_chunks where tenant_id = $1 and kb_id = $2 and document_id = $3`,
      [tenantId, knowledgeBaseId, documentId],
    );
  }

  async health(): Promise<{ ok: boolean; detail?: string }> {
    try {
      await this.db.one("select 1 as ok");
      return { ok: true };
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : String(error) };
    }
  }
}

export interface QdrantKnowledgeIndexOptions {
  url: string;
  apiKey?: string;
  collectionPrefix?: string;
  dimensions: number;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

interface QdrantFilter {
  must?: Array<Record<string, unknown>>;
  should?: Array<Record<string, unknown>>;
}

export class QdrantKnowledgeIndex implements KnowledgeIndex {
  readonly id = "qdrant";
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly collections = new Set<string>();

  constructor(private readonly options: QdrantKnowledgeIndexOptions) {
    this.baseUrl = options.url.replace(/\/$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private collection(tenantId: string, knowledgeBaseId: string, dimensions = this.options.dimensions): string {
    const prefix = this.options.collectionPrefix ?? "kasitek";
    return `${prefix}_${tenantId}_${knowledgeBaseId}_d${dimensions}`
      .replace(/[^a-zA-Z0-9_-]/g, "_")
      .slice(0, 240);
  }

  private async request<T>(
    path: string,
    method: string,
    body?: unknown,
    allowConflict = false,
  ): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.options.timeoutMs ?? 30_000);
    try {
      const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: {
          "content-type": "application/json",
          ...(this.options.apiKey ? { "api-key": this.options.apiKey } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal,
      });
      if (allowConflict && response.status === 409) return {} as T;
      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw new Error(`qdrant ${method} ${path} failed: HTTP ${response.status} ${text.slice(0, 200)}`);
      }
      return (await response.json().catch(() => ({}))) as T;
    } finally {
      clearTimeout(timer);
    }
  }

  private async ensureCollection(
    tenantId: string,
    knowledgeBaseId: string,
    dimensions: number,
  ): Promise<string> {
    const name = this.collection(tenantId, knowledgeBaseId, dimensions);
    if (this.collections.has(name)) return name;
    await this.request(
      `/collections/${encodeURIComponent(name)}`,
      "PUT",
      { vectors: { size: this.options.dimensions, distance: "Cosine" } },
      true,
    );
    this.collections.add(name);
    return name;
  }

  async upsert(points: readonly KnowledgeIndexPoint[]): Promise<void> {
    const groups = new Map<string, KnowledgeIndexPoint[]>();
    for (const point of points) {
      const key = `${point.tenantId}:${point.knowledgeBaseId}`;
      const group = groups.get(key) ?? [];
      group.push(point);
      groups.set(key, group);
    }
    for (const group of groups.values()) {
      const first = group[0]!;
      const collection = await this.ensureCollection(
        first.tenantId,
        first.knowledgeBaseId,
        first.embedding.length,
      );
      await this.request(`/collections/${encodeURIComponent(collection)}/points?wait=true`, "PUT", {
        points: group.map((point) => {
          const acl = point.acl ?? {};
          const principals = Array.isArray(acl.principals) ? acl.principals : [];
          const grants = Array.isArray(acl.grants) ? acl.grants : [];
          const isPublic = acl.public === true || Object.keys(acl).length === 0;
          return {
            id: point.chunkId,
            vector: point.embedding,
            payload: {
              tenant_id: point.tenantId,
              kb_id: point.knowledgeBaseId,
              document_id: point.documentId,
              document_version_id: point.documentVersionId,
              index_version: point.indexVersion,
              chunk_id: point.chunkId,
              acl_public: isPublic,
              acl_principals: principals,
              acl_grants: grants,
              language: point.language ?? null,
              document_created_at: point.documentCreatedAt
                ? new Date(point.documentCreatedAt).getTime()
                : null,
              metadata: point.metadata,
            },
          };
        }),
      });
    }
  }

  private aclFilter(identity: { principalId: string; grants: readonly string[] }): QdrantFilter {
    const should: Array<Record<string, unknown>> = [
      { key: "acl_public", match: { value: true } },
      { key: "acl_principals", match: { any: [identity.principalId] } },
    ];
    if (identity.grants.length > 0) {
      should.push({ key: "acl_grants", match: { any: [...identity.grants] } });
    }
    return { should };
  }

  async search(input: KnowledgeIndexSearchInput): Promise<KnowledgeIndexHit[]> {
    const results: KnowledgeIndexHit[] = [];
    for (const kb of input.knowledgeBases) {
      const collection = this.collection(input.tenantId, kb.id, input.embedding.length);
      const must: Array<Record<string, unknown>> = [
        { key: "tenant_id", match: { value: input.tenantId } },
        { key: "kb_id", match: { value: kb.id } },
        { key: "index_version", match: { value: kb.indexVersion } },
      ];
      for (const [key, value] of Object.entries(input.filter ?? {})) {
        must.push({ key: `metadata.${key}`, match: { value } });
      }
      if (input.language) {
        must.push({ key: "language", match: { value: input.language } });
      }
      if (input.createdAfter || input.createdBefore) {
        must.push({
          key: "document_created_at",
          range: {
            ...(input.createdAfter ? { gte: new Date(input.createdAfter).getTime() } : {}),
            ...(input.createdBefore ? { lte: new Date(input.createdBefore).getTime() } : {}),
          },
        });
      }
      try {
        const payload = await this.request<{
          result?: Array<{ id: string | number; score: number }>;
        }>(`/collections/${encodeURIComponent(collection)}/points/search`, "POST", {
          vector: input.embedding,
          limit: input.limit,
          with_payload: false,
          filter: { must, ...this.aclFilter(input.identity) },
        });
        for (const row of payload.result ?? []) {
          results.push({ chunkId: String(row.id), score: row.score });
        }
      } catch (error) {
        if (/HTTP 404/.test(error instanceof Error ? error.message : "")) continue;
        throw error;
      }
    }
    return results.sort((left, right) => right.score - left.score).slice(0, input.limit);
  }

  async deleteVersion(tenantId: string, knowledgeBaseId: string, documentVersionId: string): Promise<void> {
    const collection = this.collection(tenantId, knowledgeBaseId);
    await this.request(`/collections/${encodeURIComponent(collection)}/points/delete?wait=true`, "POST", {
      filter: { must: [{ key: "document_version_id", match: { value: documentVersionId } }] },
    }).catch(() => undefined);
  }

  async deleteDocument(tenantId: string, knowledgeBaseId: string, documentId: string): Promise<void> {
    const collection = this.collection(tenantId, knowledgeBaseId);
    await this.request(`/collections/${encodeURIComponent(collection)}/points/delete?wait=true`, "POST", {
      filter: { must: [{ key: "document_id", match: { value: documentId } }] },
    }).catch(() => undefined);
  }

  async deleteKnowledgeBase(tenantId: string, knowledgeBaseId: string): Promise<void> {
    const collection = this.collection(tenantId, knowledgeBaseId);
    await this.request(`/collections/${encodeURIComponent(collection)}`, "DELETE").catch(() => undefined);
  }

  async health(): Promise<{ ok: boolean; detail?: string }> {
    try {
      const payload = await this.request<{ result?: { collections?: unknown[] } }>("/collections", "GET");
      return { ok: true, detail: `${payload.result?.collections?.length ?? 0} collections` };
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : String(error) };
    }
  }
}

export function createKnowledgeIndex(input: {
  backend: "pgvector" | "qdrant";
  db: Database;
  dimensions: number;
  qdrant?: { url: string; apiKey?: string; collectionPrefix: string };
  fetchImpl?: typeof fetch;
}): KnowledgeIndex {
  if (input.backend === "qdrant" && input.qdrant) {
    return new QdrantKnowledgeIndex({
      url: input.qdrant.url,
      ...(input.qdrant.apiKey ? { apiKey: input.qdrant.apiKey } : {}),
      collectionPrefix: input.qdrant.collectionPrefix,
      dimensions: input.dimensions,
      ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
    });
  }
  return new PgVectorKnowledgeIndex(input.db);
}
