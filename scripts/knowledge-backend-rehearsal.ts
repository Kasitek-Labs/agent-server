import { createServer } from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDatabase, migrate } from "../packages/db/src/db.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import { createKnowledgeService } from "../packages/core/src/knowledge/index.js";

interface Point {
  id: string;
  vector: number[];
  payload: Record<string, unknown>;
}

const collections = new Map<string, Map<string, Point>>();
const readBody = async (request: import("node:http").IncomingMessage): Promise<unknown> => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
};
const matches = (payload: Record<string, unknown>, filter: unknown): boolean => {
  if (!filter || typeof filter !== "object") return true;
  const value = filter as {
    must?: Array<Record<string, unknown>>;
    should?: Array<Record<string, unknown>>;
  };
  const check = (condition: Record<string, unknown>): boolean => {
    const key = String(condition.key ?? "");
    const actual = key.split(".").reduce<unknown>((current, part) => {
      if (current && typeof current === "object") return (current as Record<string, unknown>)[part];
      return undefined;
    }, payload);
    if (condition.match && typeof condition.match === "object") {
      const match = condition.match as { value?: unknown; any?: unknown[] };
      if (match.any) return Array.isArray(actual) && match.any.some((entry) => actual.includes(entry));
      return actual === match.value;
    }
    if (condition.range && typeof condition.range === "object") {
      const range = condition.range as { gte?: number; lte?: number };
      const numeric = Number(actual);
      if (range.gte !== undefined && numeric < range.gte) return false;
      if (range.lte !== undefined && numeric > range.lte) return false;
      return true;
    }
    return true;
  };
  if (value.must && !value.must.every(check)) return false;
  if (value.should && value.should.length > 0 && !value.should.some(check)) return false;
  return true;
};
const cosine = (left: number[], right: number[]): number => {
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < Math.min(left.length, right.length); index += 1) {
    dot += left[index]! * right[index]!;
    leftNorm += left[index]! ** 2;
    rightNorm += right[index]! ** 2;
  }
  return dot / (Math.sqrt(leftNorm) * Math.sqrt(rightNorm) || 1);
};

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", "http://localhost");
  const parts = url.pathname.split("/").filter(Boolean);
  const send = (status: number, body: unknown) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  };
  try {
    if (parts[0] !== "collections") return send(404, {});
    if (parts.length === 1) {
      return send(200, { result: { collections: [...collections.keys()] } });
    }
    const name = decodeURIComponent(parts[1]!);
    if (request.method === "PUT" && parts.length === 2) {
      if (!collections.has(name)) collections.set(name, new Map());
      return send(200, { result: true });
    }
    if (request.method === "DELETE" && parts.length === 2) {
      collections.delete(name);
      return send(200, { result: true });
    }
    const collection = collections.get(name) ?? new Map<string, Point>();
    collections.set(name, collection);
    const body = (await readBody(request)) as Record<string, unknown>;
    if (request.method === "PUT" && parts[2] === "points") {
      for (const point of (body.points as Point[]) ?? []) {
        collection.set(String(point.id), point);
      }
      return send(200, { result: { status: "completed" } });
    }
    if (request.method === "POST" && parts[2] === "points" && parts[3] === "search") {
      const vector = body.vector as number[];
      const limit = Number(body.limit ?? 10);
      const result = [...collection.values()]
        .filter((point) => matches(point.payload, body.filter))
        .map((point) => ({ id: point.id, score: cosine(vector, point.vector) }))
        .sort((left, right) => right.score - left.score)
        .slice(0, limit);
      return send(200, { result });
    }
    if (request.method === "POST" && parts[2] === "points" && parts[3] === "delete") {
      for (const [id, point] of collection) {
        if (matches(point.payload, body.filter)) collection.delete(id);
      }
      return send(200, { result: true });
    }
    return send(404, {});
  } catch (error) {
    return send(500, { error: error instanceof Error ? error.message : String(error) });
  }
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
if (!address || typeof address === "string") throw new Error("server did not bind");
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required");
const storageDir = await mkdtemp(join(tmpdir(), "kasitek-backend-rehearsal-"));
const tenantId = "tenant-backend-rehearsal";
const baseConfig: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "rehearsal",
  tenantId,
  principalId: "rehearsal",
  executionMode: "inline",
  model: { apiKey: "", model: "scripted" },
  workerId: "backend-rehearsal",
  rateLimitPerMinute: 10_000,
  registrationMode: "invite",
  knowledge: {
    storage: { backend: "local", dir: storageDir },
    embedding: {
      provider: "deterministic",
      model: "deterministic-1536",
      dimensions: 1536,
      batchSize: 16,
      concurrency: 2,
      maxRetries: 1,
      maxInputTokens: 8191,
    },
    chunkSize: 120,
    chunkOverlap: 20,
    maxFileBytes: 5_000_000,
    allowedMimeTypes: ["text/markdown"],
    reranker: { provider: "lexical", timeoutMs: 1000 },
    cache: { ttlMs: 0, maxEntries: 0 },
    redaction: { enabled: false, pii: false, secrets: false },
    citationMode: "document",
    maxSearchLimit: 20,
    retentionDays: 30,
    exactSearchThreshold: 5000,
    indexBackend: "pgvector",
  },
};
const db = createDatabase(databaseUrl);
await migrate(db);
await db.query(
  `insert into tenants(id, name) values ($1, $2) on conflict (id) do nothing`,
  [tenantId, "Backend rehearsal"],
);
const pgvector = createKnowledgeService(db, baseConfig, { workerId: "pgvector-rehearsal" });
const existing = (await pgvector.listKnowledgeBases(tenantId)).find(
  (entry) => entry.name === "Backend rehearsal",
);
const knowledgeBase =
  existing ?? (await pgvector.createKnowledgeBase(tenantId, { name: "Backend rehearsal" }));
const document = await pgvector.createDocumentFromBuffer(tenantId, knowledgeBase.id, {
  filename: "backend.md",
  mimeType: "text/markdown",
  data: Buffer.from(
    "# Backend migration\n\nThe external vector backend rehearsal switches from pgvector to a Qdrant-compatible service, reindexes the document, and rolls back the index version.",
  ),
  process: true,
});
const pgvectorResult = await pgvector.search(tenantId, [knowledgeBase.id], "external vector backend", {
  identity: { principalId: "rehearsal", grants: [] },
});

const qdrantConfig: ServerConfig = {
  ...baseConfig,
  knowledge: {
    ...baseConfig.knowledge!,
    indexBackend: "qdrant",
    qdrant: {
      url: `http://127.0.0.1:${address.port}`,
      collectionPrefix: "rehearsal",
    },
  },
};
const qdrant = createKnowledgeService(db, qdrantConfig, { workerId: "qdrant-rehearsal" });
await db.query(`update knowledge_bases set index_backend = 'qdrant' where id = $1`, [
  knowledgeBase.id,
]);
const reindex = await qdrant.reindexDocument(tenantId, knowledgeBase.id, document.document.id);
if (reindex) await qdrant.processJob(reindex.id);
const qdrantResult = await qdrant.search(tenantId, [knowledgeBase.id], "external vector backend", {
  identity: { principalId: "rehearsal", grants: [] },
});
const reembed = await qdrant.reembedKnowledgeBase(tenantId, knowledgeBase.id, {
  embeddingModel: "deterministic-1536",
});
if (reembed) await qdrant.processJob(reembed.id);
const reembedded = await qdrant.search(tenantId, [knowledgeBase.id], "external vector backend", {
  identity: { principalId: "rehearsal", grants: [] },
});
const active = await qdrant.getKnowledgeBase(tenantId, knowledgeBase.id);
const rollback = await qdrant.rollbackIndexVersion(
  tenantId,
  knowledgeBase.id,
  Math.max(1, (active?.active_index_version ?? 2) - 1),
);
const rolledBack = await qdrant.search(tenantId, [knowledgeBase.id], "external vector backend", {
  identity: { principalId: "rehearsal", grants: [] },
});
console.log(
  JSON.stringify(
    {
      pgvectorSnippets: pgvectorResult.snippets.length,
      qdrantSnippets: qdrantResult.snippets.length,
      qdrantCollections: [...collections.keys()],
      reembeddedSnippets: reembedded.snippets.length,
      rollbackVersion: rollback?.active_index_version,
      rolledBackSnippets: rolledBack.snippets.length,
    },
    null,
    2,
  ),
);
server.close();
await db.pool.end();
