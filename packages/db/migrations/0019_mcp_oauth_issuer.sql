alter table mcp_oauth_states
  add column if not exists issuer_required boolean not null default false;
