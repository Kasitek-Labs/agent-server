create extension if not exists vector;
create extension if not exists pg_trgm;

create table if not exists knowledge_bases (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  name text not null,
  description text,
  embedding_provider text not null default 'openai',
  embedding_model text not null default 'text-embedding-3-small',
  embedding_dim integer not null default 1536,
  chunk_size integer not null default 700,
  chunk_overlap integer not null default 100,
  retrieval_config jsonb not null default '{}'::jsonb,
  index_backend text not null default 'pgvector',
  status text not null default 'ready',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique(tenant_id, name)
);

create table if not exists knowledge_documents (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  kb_id text not null references knowledge_bases(id) on delete cascade,
  filename text not null,
  mime_type text not null,
  size_bytes bigint not null,
  sha256 text not null,
  storage_key text not null,
  current_version integer not null default 0,
  status text not null default 'pending',
  metadata jsonb not null default '{}'::jsonb,
  acl jsonb not null default '{}'::jsonb,
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists knowledge_documents_kb on knowledge_documents(kb_id, created_at desc);

create table if not exists knowledge_document_versions (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  kb_id text not null references knowledge_bases(id) on delete cascade,
  document_id text not null references knowledge_documents(id) on delete cascade,
  version integer not null,
  storage_key text not null,
  sha256 text not null,
  status text not null default 'pending',
  parser text,
  error text,
  created_at timestamptz not null default now(),
  unique(document_id, version)
);

create table if not exists knowledge_chunks (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  kb_id text not null references knowledge_bases(id) on delete cascade,
  document_id text not null references knowledge_documents(id) on delete cascade,
  document_version_id text not null references knowledge_document_versions(id) on delete cascade,
  parent_chunk_id text,
  ordinal integer not null,
  content text not null,
  token_count integer not null,
  metadata jsonb not null default '{}'::jsonb,
  embedding vector(1536),
  tsv tsvector generated always as (to_tsvector('english', content)) stored
);
create index if not exists knowledge_chunks_kb on knowledge_chunks(kb_id, document_id);
create index if not exists knowledge_chunks_tsv on knowledge_chunks using gin(tsv);
create index if not exists knowledge_chunks_embedding on knowledge_chunks using hnsw (embedding vector_cosine_ops);

create table if not exists knowledge_upload_sessions (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  kb_id text not null references knowledge_bases(id) on delete cascade,
  filename text not null,
  mime_type text not null,
  size_bytes bigint not null,
  storage_key text not null,
  status text not null default 'pending',
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

create table if not exists knowledge_jobs (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  kb_id text not null references knowledge_bases(id) on delete cascade,
  document_id text not null references knowledge_documents(id) on delete cascade,
  document_version_id text not null references knowledge_document_versions(id) on delete cascade,
  type text not null default 'ingest',
  status text not null default 'pending',
  attempts integer not null default 0,
  lease_owner text,
  lease_expires_at timestamptz,
  available_at timestamptz not null default now(),
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists knowledge_jobs_ready on knowledge_jobs(status, available_at, id);

create table if not exists agent_version_knowledge (
  agent_version_id text not null references agent_versions(id) on delete cascade,
  kb_id text not null references knowledge_bases(id) on delete cascade,
  retrieval_limit integer,
  filters jsonb not null default '{}'::jsonb,
  required boolean not null default false,
  primary key(agent_version_id, kb_id)
);

create table if not exists knowledge_retrieval_logs (
  id bigserial primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  run_id text,
  kb_id text,
  query text not null,
  filters jsonb not null default '{}'::jsonb,
  selected_chunk_ids jsonb not null default '[]'::jsonb,
  latency_ms integer,
  created_at timestamptz not null default now()
);

create table if not exists knowledge_feedback (
  id bigserial primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  run_id text,
  kb_id text,
  rating integer,
  comment text,
  created_at timestamptz not null default now()
);

create table if not exists knowledge_evaluations (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  kb_id text not null references knowledge_bases(id) on delete cascade,
  name text not null,
  dataset jsonb not null,
  results jsonb,
  status text not null default 'pending',
  created_at timestamptz not null default now(),
  completed_at timestamptz
);
