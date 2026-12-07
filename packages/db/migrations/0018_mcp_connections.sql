-- MCP connections, discovered tools, and OAuth state.

create table if not exists mcp_connections (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  catalogue_id text,
  name text not null,
  description text,
  icon_data text,
  server_url text not null,
  transport text not null default 'streamable_http',
  auth_type text not null default 'none',
  auth_config jsonb not null default '{}'::jsonb,
  encrypted_credentials text,
  status text not null default 'pending',
  last_error text,
  created_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique(tenant_id, name)
);

create index if not exists mcp_connections_tenant_status
  on mcp_connections(tenant_id, status);

alter table mcp_connections
  drop constraint if exists mcp_connections_status_check;
alter table mcp_connections
  add constraint mcp_connections_status_check
  check (status in ('pending', 'connected', 'needs_auth', 'error', 'disabled'));

alter table mcp_connections
  drop constraint if exists mcp_connections_auth_type_check;
alter table mcp_connections
  add constraint mcp_connections_auth_type_check
  check (auth_type in ('none', 'bearer', 'oauth'));

alter table mcp_connections
  drop constraint if exists mcp_connections_transport_check;
alter table mcp_connections
  add constraint mcp_connections_transport_check
  check (transport in ('streamable_http', 'sse'));

alter table mcp_connections
  drop constraint if exists mcp_connections_icon_size_check;
alter table mcp_connections
  add constraint mcp_connections_icon_size_check
  check (icon_data is null or length(icon_data) <= 20000);

create table if not exists mcp_connection_tools (
  connection_id text not null references mcp_connections(id) on delete cascade,
  name text not null,
  title text,
  description text,
  input_schema jsonb not null default '{"type":"object","properties":{}}'::jsonb,
  output_schema jsonb,
  annotations jsonb not null default '{}'::jsonb,
  security_schemes jsonb not null default '[]'::jsonb,
  discovered_at timestamptz not null default now(),
  primary key (connection_id, name)
);

create index if not exists mcp_connection_tools_connection
  on mcp_connection_tools(connection_id);

create table if not exists mcp_oauth_states (
  state text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  connection_id text not null references mcp_connections(id) on delete cascade,
  principal_id text not null,
  code_verifier text not null,
  redirect_uri text not null,
  expected_issuer text,
  scopes text,
  resource text,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);

create index if not exists mcp_oauth_states_expiry
  on mcp_oauth_states(expires_at);

create index if not exists mcp_oauth_states_connection
  on mcp_oauth_states(connection_id);

alter table tools
  add column if not exists connection_id text references mcp_connections(id) on delete cascade;

create index if not exists tools_connection
  on tools(connection_id);
