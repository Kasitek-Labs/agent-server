alter table knowledge_bases
  add column if not exists is_default boolean not null default false;

with first_collection as (
  select distinct on (tenant_id) id
  from knowledge_bases
  order by tenant_id, created_at asc
)
update knowledge_bases kb
set is_default = true
from first_collection first
where kb.id = first.id;

create unique index if not exists knowledge_bases_one_default
  on knowledge_bases(tenant_id)
  where is_default;
