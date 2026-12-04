create table if not exists tenant_quotas (
  tenant_id text primary key references tenants(id) on delete cascade,
  max_agents integer,
  max_conversations integer,
  max_runs integer,
  max_sessions integer,
  max_tool_calls integer,
  updated_at timestamptz not null default now()
);

create table if not exists rate_limit_windows (
  key text not null,
  window_start timestamptz not null,
  count integer not null,
  primary key(key, window_start)
);

create index if not exists rate_limit_windows_start on rate_limit_windows(window_start);
