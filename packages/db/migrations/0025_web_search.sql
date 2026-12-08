-- Web search settings, per-provider credentials, cache, and usage.
-- The active provider is tenant-wide; each provider keeps its own key.

create table if not exists web_search_settings (
  tenant_id text primary key references tenants(id) on delete cascade,
  provider text not null default 'tavily',
  enabled boolean not null default false,
  default_limit integer not null default 5,
  max_limit integer not null default 10,
  search_context_tokens integer not null default 4096,
  max_snippet_chars integer not null default 800,
  safe_search boolean not null default true,
  allowed_domains jsonb not null default '[]'::jsonb,
  blocked_domains jsonb not null default '[]'::jsonb,
  daily_search_quota integer not null default 500,
  daily_fetch_quota integer not null default 200,
  cache_ttl_seconds integer not null default 900,
  fetch_cache_ttl_seconds integer not null default 86400,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists web_search_credentials (
  tenant_id text not null references tenants(id) on delete cascade,
  provider text not null,
  encrypted_api_key text not null,
  base_url text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (tenant_id, provider)
);

create table if not exists web_search_cache (
  tenant_id text not null references tenants(id) on delete cascade,
  cache_key text not null,
  provider text not null,
  query text not null,
  results jsonb not null,
  provider_request_id text,
  raw jsonb,
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  primary key (tenant_id, cache_key)
);
create index if not exists web_search_cache_expiry
  on web_search_cache (expires_at);

create table if not exists web_fetch_cache (
  tenant_id text not null references tenants(id) on delete cascade,
  url_hash text not null,
  url text not null,
  final_url text not null,
  title text,
  content text not null,
  content_hash text not null,
  content_type text,
  fetched_at timestamptz not null default now(),
  expires_at timestamptz not null,
  primary key (tenant_id, url_hash)
);
create index if not exists web_fetch_cache_expiry
  on web_fetch_cache (expires_at);

create table if not exists web_search_usage (
  tenant_id text not null references tenants(id) on delete cascade,
  day date not null,
  searches integer not null default 0,
  fetches integer not null default 0,
  bytes_fetched bigint not null default 0,
  primary key (tenant_id, day)
);
