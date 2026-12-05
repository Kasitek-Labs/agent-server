alter table knowledge_bases
  add column if not exists active_index_version integer not null default 1,
  add column if not exists citation_mode text not null default 'document',
  add column if not exists retrieval_defaults jsonb not null default '{}'::jsonb,
  add column if not exists redaction_config jsonb not null default '{}'::jsonb,
  add column if not exists storage_bytes bigint not null default 0,
  add column if not exists embedding_tokens bigint not null default 0,
  add column if not exists embedding_cost_usd numeric(14,6) not null default 0;

alter table knowledge_documents
  add column if not exists language text,
  add column if not exists scan_status text not null default 'clean',
  add column if not exists indexed_at timestamptz,
  add column if not exists deduplicated_from text;

create index if not exists knowledge_documents_kb_sha
  on knowledge_documents(kb_id, sha256);

alter table knowledge_document_versions
  add column if not exists parser_version text,
  add column if not exists language text,
  add column if not exists token_count integer not null default 0,
  add column if not exists embedding_tokens bigint not null default 0,
  add column if not exists embedding_cost_usd numeric(14,6) not null default 0,
  add column if not exists activated_at timestamptz;

alter table knowledge_chunks
  add column if not exists index_version integer not null default 1,
  add column if not exists content_hash text,
  add column if not exists source_span jsonb not null default '{}'::jsonb,
  add column if not exists section_path text[] not null default '{}',
  add column if not exists language text;

create index if not exists knowledge_chunks_active
  on knowledge_chunks(kb_id, index_version, document_id);
create index if not exists knowledge_chunks_content_hash
  on knowledge_chunks(kb_id, content_hash);

alter table knowledge_upload_sessions
  add column if not exists document_id text,
  add column if not exists parts_total integer not null default 1,
  add column if not exists parts_received integer not null default 0,
  add column if not exists checksum text,
  add column if not exists metadata jsonb not null default '{}'::jsonb,
  add column if not exists canceled_at timestamptz;

create table if not exists knowledge_upload_parts (
  session_id text not null references knowledge_upload_sessions(id) on delete cascade,
  part_number integer not null,
  storage_key text not null,
  size_bytes bigint not null,
  sha256 text not null,
  created_at timestamptz not null default now(),
  primary key(session_id, part_number)
);

alter table knowledge_jobs
  alter column document_id drop not null,
  alter column document_version_id drop not null,
  add column if not exists lease_generation integer not null default 0,
  add column if not exists progress integer not null default 0,
  add column if not exists stage text,
  add column if not exists metrics jsonb not null default '{}'::jsonb,
  add column if not exists idempotency_key text,
  add column if not exists payload jsonb not null default '{}'::jsonb;

create unique index if not exists knowledge_jobs_idempotency
  on knowledge_jobs(tenant_id, idempotency_key)
  where idempotency_key is not null;
create index if not exists knowledge_jobs_status
  on knowledge_jobs(status, available_at);

alter table agent_version_knowledge rename to agent_knowledge_bases;

alter table agent_knowledge_bases
  add column if not exists citation_mode text,
  add column if not exists retrieval_config jsonb not null default '{}'::jsonb;

alter table knowledge_retrieval_logs
  add column if not exists principal_id text,
  add column if not exists index_version integer,
  add column if not exists candidates jsonb not null default '[]'::jsonb,
  add column if not exists scores jsonb not null default '{}'::jsonb,
  add column if not exists cache_hit boolean not null default false,
  add column if not exists provenance jsonb not null default '[]'::jsonb,
  add column if not exists token_count integer;

create index if not exists knowledge_retrieval_logs_tenant
  on knowledge_retrieval_logs(tenant_id, created_at desc);

alter table knowledge_feedback
  add column if not exists principal_id text,
  add column if not exists answer_id text,
  add column if not exists citation_ids jsonb not null default '[]'::jsonb,
  add column if not exists status text not null default 'open';

alter table knowledge_evaluations
  add column if not exists metrics jsonb,
  add column if not exists gate jsonb,
  add column if not exists dataset_version text;

create table if not exists knowledge_events (
  id bigserial primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  kb_id text,
  document_id text,
  job_id text,
  type text not null,
  summary text not null,
  data jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists knowledge_events_tenant
  on knowledge_events(tenant_id, id);
create index if not exists knowledge_events_kb
  on knowledge_events(kb_id, id);

create table if not exists activity_events (
  id bigserial primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  run_id text,
  conversation_id text,
  session_id text,
  agent_id text,
  attempt integer,
  kind text not null,
  type text not null,
  summary text not null,
  visibility text not null default 'user',
  data jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists activity_events_run
  on activity_events(tenant_id, run_id, id);
create index if not exists activity_events_conversation
  on activity_events(tenant_id, conversation_id, id);

create table if not exists knowledge_embedding_cache (
  content_hash text not null,
  model text not null,
  provider text not null,
  dimensions integer not null,
  embedding vector(1536) not null,
  token_count integer not null default 0,
  created_at timestamptz not null default now(),
  primary key(content_hash, model)
);

alter table tenant_quotas
  add column if not exists max_knowledge_bases integer,
  add column if not exists max_knowledge_documents integer,
  add column if not exists max_knowledge_storage_bytes bigint,
  add column if not exists max_knowledge_queries_per_day integer;
