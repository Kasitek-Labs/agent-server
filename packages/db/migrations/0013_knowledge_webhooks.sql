create table if not exists knowledge_webhooks (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  kb_id text references knowledge_bases(id) on delete cascade,
  url text not null,
  secret text,
  events text[] not null default '{}',
  active boolean not null default true,
  created_at timestamptz not null default now()
);
create index if not exists knowledge_webhooks_tenant
  on knowledge_webhooks(tenant_id, active);

create table if not exists knowledge_webhook_deliveries (
  id bigserial primary key,
  webhook_id text not null references knowledge_webhooks(id) on delete cascade,
  tenant_id text not null references tenants(id) on delete cascade,
  event_id bigint,
  event_type text not null,
  payload jsonb not null default '{}'::jsonb,
  status text not null default 'pending',
  attempts integer not null default 0,
  available_at timestamptz not null default now(),
  lease_owner text,
  lease_expires_at timestamptz,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists knowledge_webhook_deliveries_ready
  on knowledge_webhook_deliveries(status, available_at, id);
