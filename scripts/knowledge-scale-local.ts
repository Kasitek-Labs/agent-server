import { createDatabase, migrate } from "../packages/db/src/db.js";

function argument(name: string, fallback: number): number {
  const index = process.argv.indexOf(`--${name}`);
  if (index < 0) return fallback;
  return Number(process.argv[index + 1] ?? fallback);
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

const databaseUrl = process.env.SCALE_DATABASE_URL ?? process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("SCALE_DATABASE_URL or DATABASE_URL is required");
if (!/scale|bench|staging|test/i.test(databaseUrl)) {
  throw new Error("refusing to run the scale benchmark against a non-scale database");
}
const chunkCount = Math.max(1000, argument("chunks", 1_000_000));
const queryCount = Math.max(5, argument("queries", 50));
const batchSize = Math.max(1000, argument("batch", 100_000));
const tenantId = "tenant-scale-local";
const kbId = "kb-scale-local";
const documentId = "doc-scale-local";
const versionId = "ver-scale-local";

const db = createDatabase(databaseUrl, 10);
await migrate(db);
await db.query(`set synchronous_commit = off`);
await db.query(`set maintenance_work_mem = '2GB'`);
await db.query(`set max_parallel_maintenance_workers = 2`);
await db.query(
  `insert into tenants(id, name) values ($1, 'Scale local') on conflict (id) do nothing`,
  [tenantId],
);
await db.query(`delete from knowledge_bases where tenant_id = $1`, [tenantId]);
await db.query(
  `insert into knowledge_bases(
     id, tenant_id, name, embedding_provider, embedding_model, embedding_dim,
     chunk_size, chunk_overlap, index_backend, status, active_index_version
   ) values ($1, $2, 'Scale local', 'deterministic', 'deterministic-1536', 1536,
     700, 100, 'pgvector', 'ready', 1)`,
  [kbId, tenantId],
);
await db.query(
  `insert into knowledge_documents(
     id, tenant_id, kb_id, filename, mime_type, size_bytes, sha256, storage_key,
     current_version, status, indexed_at
   ) values ($1, $2, $3, 'scale.md', 'text/markdown', 0, $4, $5, 1, 'ready', now())`,
  [documentId, tenantId, kbId, "0".repeat(64), `scale/${documentId}`],
);
await db.query(
  `insert into knowledge_document_versions(
     id, tenant_id, kb_id, document_id, version, storage_key, sha256, status,
     parser, parser_version, language, token_count, activated_at
   ) values ($1, $2, $3, $4, 1, $5, $6, 'ready', 'synthetic', '1', 'en', $7, now())`,
  [versionId, tenantId, kbId, documentId, `scale/${documentId}`, "0".repeat(64), chunkCount * 20],
);

await db.query(`drop table if exists bench_vectors`);
await db.query(`create unlogged table bench_vectors(id integer primary key, vector vector(1536) not null)`);
const vectorStarted = Date.now();
await db.query(
  `insert into bench_vectors(id, vector)
   select i, array(select random() from generate_series(1, 1536))::vector
   from generate_series(0, 999) i`,
);
const vectorMs = Date.now() - vectorStarted;

await db.query(`drop index if exists knowledge_chunks_embedding_child`);
await db.query(`drop index if exists knowledge_chunks_embedding`);
const insertStarted = Date.now();
let inserted = 0;
while (inserted < chunkCount) {
  const start = inserted + 1;
  const end = Math.min(chunkCount, inserted + batchSize);
  await db.query(
    `insert into knowledge_chunks(
       id, tenant_id, kb_id, document_id, document_version_id, ordinal,
       content, token_count, metadata, embedding, index_version, content_hash,
       source_span, section_path, language
     )
     select
       'chunk-' || i,
       $1, $2, $3, $4, i,
       'Synthetic scale chunk ' || i,
       20,
       jsonb_build_object('kind', 'child', 'sectionKind', 'text'),
       v.vector + array_prepend(i::float8 / 1000000.0, array_fill(0.0, array[1535]))::vector,
       1,
       md5(i::text),
       '{}'::jsonb,
       '{}',
       'en'
     from generate_series($5::int, $6::int) i
     join bench_vectors v on v.id = i % 1000`,
    [tenantId, kbId, documentId, versionId, start, end],
  );
  inserted = end;
  if (inserted % (batchSize * 5) === 0 || inserted === chunkCount) {
    console.error(`inserted ${inserted}/${chunkCount}`);
  }
}
const insertMs = Date.now() - insertStarted;
const indexStarted = Date.now();
await db.query(
  `create index knowledge_chunks_embedding_child
   on knowledge_chunks using hnsw (embedding vector_cosine_ops)
   where metadata->>'kind' = 'child'`,
);
const indexMs = Date.now() - indexStarted;
await db.query(`analyze knowledge_chunks`);

const sizes = await db.one<{ table_bytes: string; index_bytes: string }>(
  `select
     coalesce(sum(pg_total_relation_size(c.oid)), 0)::text as table_bytes,
     coalesce(sum(pg_indexes_size(c.oid)), 0)::text as index_bytes
   from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'public' and c.relname like 'knowledge_chunks_p%'`,
);
const latencies: number[] = [];
let hits = 0;
for (let index = 0; index < queryCount; index += 1) {
  const target = 1 + Math.floor(Math.random() * chunkCount);
  const started = Date.now();
  const rows = await db.query<{ id: string }>(
    `select c.id
     from knowledge_chunks c
     where c.tenant_id = $1 and c.kb_id = $2 and c.metadata->>'kind' = 'child'
     order by c.embedding <=> (
       select embedding from knowledge_chunks where id = $3
     )
     limit 10`,
    [tenantId, kbId, `chunk-${target}`],
  );
  latencies.push(Date.now() - started);
  if (rows.some((row) => row.id === `chunk-${target}`)) hits += 1;
}
const rss = process.memoryUsage().rss / (1024 * 1024);
const output = {
  chunks: chunkCount,
  queries: queryCount,
  vectorGenerationMs: vectorMs,
  insertMs,
  chunksPerSecond: Math.round((chunkCount / Math.max(1, insertMs)) * 1000),
  indexBuildMs: indexMs,
  tableBytes: Number(sizes?.table_bytes ?? 0),
  indexBytes: Number(sizes?.index_bytes ?? 0),
  totalBytes: Number(sizes?.table_bytes ?? 0) + Number(sizes?.index_bytes ?? 0),
  rssMb: rss,
  latencyMs: {
    p50: percentile(latencies, 50),
    p95: percentile(latencies, 95),
    p99: percentile(latencies, 99),
    max: Math.max(...latencies),
  },
  recallAt10: hits / queryCount,
};
console.log(JSON.stringify(output, null, 2));
await db.query(`drop table if exists bench_vectors`);
await db.query(`delete from tenants where id = $1`, [tenantId]);
await db.pool.end();
