alter table knowledge_chunks rename to knowledge_chunks_unpartitioned;

create table knowledge_chunks (
  id text not null,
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
  tsv tsvector generated always as (to_tsvector('english', content)) stored,
  index_version integer not null default 1,
  content_hash text,
  source_span jsonb not null default '{}'::jsonb,
  section_path text[] not null default '{}',
  language text,
  primary key (id, tenant_id)
) partition by hash (tenant_id);

do $$
begin
  for i in 0..15 loop
    execute format(
      'create table knowledge_chunks_p%s partition of knowledge_chunks for values with (modulus 16, remainder %s)',
      i,
      i
    );
  end loop;
end $$;

insert into knowledge_chunks(
  id, tenant_id, kb_id, document_id, document_version_id, parent_chunk_id,
  ordinal, content, token_count, metadata, embedding, index_version,
  content_hash, source_span, section_path, language
)
select
  id, tenant_id, kb_id, document_id, document_version_id, parent_chunk_id,
  ordinal, content, token_count, metadata, embedding, index_version,
  content_hash, source_span, section_path, language
from knowledge_chunks_unpartitioned;

drop table knowledge_chunks_unpartitioned;

create index if not exists knowledge_chunks_kb on knowledge_chunks(kb_id, document_id);
create index if not exists knowledge_chunks_tsv on knowledge_chunks using gin(tsv);
create index if not exists knowledge_chunks_embedding on knowledge_chunks using hnsw (embedding vector_cosine_ops);
create index if not exists knowledge_chunks_active on knowledge_chunks(kb_id, index_version, document_id);
create index if not exists knowledge_chunks_content_hash on knowledge_chunks(kb_id, content_hash);
