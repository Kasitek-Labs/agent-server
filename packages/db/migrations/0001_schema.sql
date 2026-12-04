create table if not exists tenants (
      id text primary key,
      name text not null,
      created_at timestamptz not null default now()
    );
    create table if not exists principals (
      id text primary key,
      tenant_id text not null references tenants(id) on delete cascade,
      name text not null,
      grants jsonb not null default '[]',
      role text not null default 'user',
      created_at timestamptz not null default now()
    );
    create table if not exists api_keys (
      key_hash text primary key,
      tenant_id text not null references tenants(id) on delete cascade,
      principal_id text not null references principals(id) on delete cascade,
      label text,
      revoked_at timestamptz,
      expires_at timestamptz,
      last_used_at timestamptz,
      created_at timestamptz not null default now()
    );
    create table if not exists ui_sessions (
      id text primary key,
      token_hash text not null unique,
      tenant_id text not null references tenants(id) on delete cascade,
      principal_id text not null references principals(id) on delete cascade,
      role text not null,
      csrf_token text not null,
      encrypted_api_key text not null,
      expires_at timestamptz not null,
      created_at timestamptz not null default now(),
      last_used_at timestamptz not null default now()
    );
    create index if not exists ui_sessions_expires on ui_sessions(expires_at);
    create table if not exists agents (
      id text primary key,
      tenant_id text not null references tenants(id) on delete cascade,
      name text not null,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    );
    create table if not exists agent_versions (
      id text primary key,
      agent_id text not null references agents(id) on delete cascade,
      version integer not null,
      config jsonb not null,
      config_hash text not null,
      published boolean not null default true,
      created_at timestamptz not null default now(),
      unique(agent_id, version)
    );
    create table if not exists deployments (
      id text primary key,
      tenant_id text not null references tenants(id) on delete cascade,
      agent_id text not null references agents(id) on delete cascade,
      version_id text not null references agent_versions(id),
      name text not null,
      created_at timestamptz not null default now()
    );
    create table if not exists audit_log (
      id bigserial primary key,
      tenant_id text not null references tenants(id) on delete cascade,
      principal_id text not null,
      action text not null,
      resource_type text not null,
      resource_id text,
      metadata jsonb not null default '{}',
      created_at timestamptz not null default now()
    );
    create index if not exists audit_log_tenant on audit_log(tenant_id, id);
    create table if not exists secret_refs (
      id text primary key,
      tenant_id text not null references tenants(id) on delete cascade,
      name text not null,
      provider text not null,
      reference text not null,
      created_at timestamptz not null default now(),
      unique(tenant_id, name)
    );
    create table if not exists tools (
      id text primary key,
      tenant_id text not null references tenants(id) on delete cascade,
      name text not null,
      kind text not null,
      schema jsonb not null,
      config jsonb not null,
      created_at timestamptz not null default now(),
      unique(tenant_id, name)
    );
    create table if not exists tool_versions (
      id text primary key,
      tool_id text not null references tools(id) on delete cascade,
      version integer not null,
      schema jsonb not null,
      config jsonb not null,
      config_hash text not null,
      published boolean not null default true,
      created_at timestamptz not null default now(),
      unique(tool_id, version)
    );
    create table if not exists tool_secret_refs (
      tool_id text not null references tools(id) on delete cascade,
      secret_ref_id text not null references secret_refs(id) on delete cascade,
      purpose text not null default 'auth',
      primary key (tool_id, secret_ref_id, purpose)
    );
    create table if not exists agent_version_tools (
      version_id text not null references agent_versions(id) on delete cascade,
      tool_id text not null references tools(id) on delete cascade,
      tool_version_id text references tool_versions(id),
      grants jsonb not null default '[]',
      policy jsonb not null default '{}',
      primary key (version_id, tool_id)
    );
    create table if not exists conversations (
      id text primary key,
      tenant_id text not null references tenants(id) on delete cascade,
      deployment_id text not null references deployments(id),
      active_agent_id text not null,
      parent_agent_id text,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    );
    create table if not exists messages (
      id text primary key,
      conversation_id text not null references conversations(id) on delete cascade,
      role text not null,
      content text not null,
      metadata jsonb not null default '{}',
      sequence bigserial not null,
      created_at timestamptz not null default now()
    );
    create index if not exists messages_conversation_sequence
      on messages(conversation_id, sequence);
    create table if not exists conversation_routes (
      conversation_id text primary key references conversations(id) on delete cascade,
      active_agent_id text not null,
      parent_agent_id text,
      updated_at timestamptz not null default now()
    );
    create table if not exists runs (
      id text primary key,
      tenant_id text not null references tenants(id) on delete cascade,
      conversation_id text not null references conversations(id) on delete cascade,
      principal_id text not null,
      agent_id text not null,
      agent_version_id text not null references agent_versions(id),
      status text not null,
      input jsonb not null,
      output jsonb,
      error jsonb,
      state jsonb,
      pending_approval jsonb,
      idempotency_key text,
      parent_run_id text,
      root_run_id text,
      depth integer not null default 0,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    );
    create unique index if not exists runs_idempotency
      on runs(tenant_id, conversation_id, idempotency_key)
      where idempotency_key is not null;
    create table if not exists run_events (
      id bigserial primary key,
      tenant_id text not null references tenants(id) on delete cascade,
      run_id text not null,
      conversation_id text not null,
      type text not null,
      data jsonb not null default '{}',
      created_at timestamptz not null default now()
    );
    create index if not exists run_events_run
      on run_events(run_id, id);
    create table if not exists engine_run_events (
      run_id text not null,
      sequence bigint not null,
      tenant_id text not null,
      type text not null,
      data jsonb not null default '{}',
      created_at timestamptz not null default now(),
      primary key (run_id, sequence)
    );
    create index if not exists engine_run_events_run
      on engine_run_events(run_id, sequence);
    create table if not exists approval_outbox (
      id bigserial primary key,
      tenant_id text not null references tenants(id) on delete cascade,
      run_id text not null references runs(id) on delete cascade,
      op_id text not null,
      decision jsonb not null,
      status text not null default 'pending',
      attempts integer not null default 0,
      available_at timestamptz not null default now(),
      last_error text,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      unique(run_id, op_id)
    );
    create index if not exists approval_outbox_ready
      on approval_outbox(status, available_at, id);
    create table if not exists run_approvals (
      id text primary key,
      tenant_id text not null references tenants(id) on delete cascade,
      run_id text not null references runs(id) on delete cascade,
      status text not null,
      request jsonb not null,
      decision jsonb,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    );
    create table if not exists sessions (
      session_id text primary key,
      tenant_id text not null references tenants(id) on delete cascade,
      conversation_id text,
      descriptor jsonb not null,
      state jsonb,
      updated_at timestamptz not null default now()
    );
    create table if not exists session_state (
      session_id text primary key references sessions(session_id) on delete cascade,
      state jsonb not null,
      updated_at timestamptz not null default now()
    );
    create table if not exists session_messages (
      session_id text not null references sessions(session_id) on delete cascade,
      message_id text not null,
      sequence bigint not null,
      payload jsonb not null,
      primary key(session_id, message_id)
    );
    create index if not exists session_messages_order
      on session_messages(session_id, sequence);
    create table if not exists outbox_jobs (
      id bigserial primary key,
      tenant_id text not null references tenants(id) on delete cascade,
      run_id text not null references runs(id) on delete cascade,
      status text not null default 'pending',
      attempts integer not null default 0,
      lease_owner text,
      lease_expires_at timestamptz,
      available_at timestamptz not null default now(),
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    );
    create index if not exists outbox_jobs_ready
      on outbox_jobs(status, available_at, id);
    create table if not exists tool_effects (
      tenant_id text not null references tenants(id) on delete cascade,
      scope text not null,
      key text not null,
      status text not null default 'in_progress',
      input jsonb not null default '{}',
      output jsonb,
      error jsonb,
      lease_owner text,
      lease_expires_at timestamptz,
      attempts integer not null default 0,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      primary key (tenant_id, scope, key)
    );
    create index if not exists tool_effects_status
      on tool_effects(tenant_id, status, updated_at);
    create table if not exists run_idempotency (
      tenant_id text not null references tenants(id) on delete cascade,
      scope text not null,
      key text not null,
      run_id text not null references runs(id) on delete cascade,
      created_at timestamptz not null default now(),
      primary key(tenant_id, scope, key)
    );
