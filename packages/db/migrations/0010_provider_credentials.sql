create table if not exists provider_credentials (
  tenant_id text primary key references tenants(id) on delete cascade,
  provider text not null,
  base_url text,
  model text,
  encrypted_api_key text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
