import { Pool, type PoolClient } from "pg";

export interface Database {
  pool: Pool;
  query<T extends object = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<T[]>;
  one<T extends object = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<T | undefined>;
  tx<T>(fn: (client: PoolClient) => Promise<T>): Promise<T>;
}

export function createDatabase(connectionString: string): Database {
  const pool = new Pool({ connectionString, max: 10 });
  return {
    pool,
    async query<T extends object>(text: string, values?: unknown[]) {
      const result = await pool.query(text, values);
      return result.rows as T[];
    },
    async one<T extends object>(text: string, values?: unknown[]) {
      const result = await pool.query(text, values);
      return result.rows[0] as T | undefined;
    },
    async tx<T>(fn: (client: PoolClient) => Promise<T>) {
      const client = await pool.connect();
      try {
        await client.query("begin");
        const result = await fn(client);
        await client.query("commit");
        return result;
      } catch (error) {
        await client.query("rollback");
        throw error;
      } finally {
        client.release();
      }
    },
  };
}

export async function migrate(db: Database): Promise<void> {
  await db.tx(async (client) => {
    await client.query("select pg_advisory_xact_lock(hashtext('kasitek_agent_server_migrate'))");
    await migrateWithClient(client);
  });
}

async function migrateWithClient(client: PoolClient): Promise<void> {
  await client.query(`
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
  `);
  await client.query(`alter table principals add column if not exists grants jsonb not null default '[]'`);
  await client.query(`alter table principals add column if not exists role text not null default 'user'`);
  await client.query(`alter table api_keys add column if not exists expires_at timestamptz`);
  await client.query(`alter table api_keys add column if not exists last_used_at timestamptz`);
  await client.query(`alter table outbox_jobs add column if not exists lease_owner text`);
  await client.query(`alter table outbox_jobs add column if not exists lease_expires_at timestamptz`);
  await client.query(`alter table runs add column if not exists parent_run_id text`);
  await client.query(`alter table runs add column if not exists root_run_id text`);
  await client.query(`alter table runs add column if not exists depth integer not null default 0`);
  await client.query(`alter table runs add column if not exists session_id text`);
  await client.query(`alter table runs add column if not exists session_turn integer`);
  await client.query(
    `create index if not exists runs_session on runs(session_id, session_turn)`,
  );
  await client.query(`alter table agent_version_tools add column if not exists tool_version_id text references tool_versions(id)`);
  await client.query(`
    do $$
    begin
      if exists (select 1 from information_schema.tables where table_schema = 'public' and table_name = 'idempotency_keys')
         and not exists (select 1 from information_schema.tables where table_schema = 'public' and table_name = 'run_idempotency') then
        alter table idempotency_keys rename to run_idempotency;
      end if;
    end $$;
  `);
  await client.query(`
    create index if not exists agents_tenant on agents(tenant_id);
    create index if not exists deployments_tenant on deployments(tenant_id);
    create index if not exists tools_tenant on tools(tenant_id);
    create index if not exists conversations_tenant on conversations(tenant_id);
    create index if not exists runs_tenant on runs(tenant_id, created_at);
    create index if not exists run_events_tenant on run_events(tenant_id, id);
    create index if not exists sessions_tenant on sessions(tenant_id);
    create index if not exists api_keys_tenant on api_keys(tenant_id);
    create index if not exists api_keys_expiry on api_keys(tenant_id, expires_at);
    create index if not exists secret_refs_tenant on secret_refs(tenant_id);
    create index if not exists outbox_jobs_tenant on outbox_jobs(tenant_id, status);
    create index if not exists tool_effects_tenant on tool_effects(tenant_id, scope);
  `);
}

export async function resetDatabase(db: Database): Promise<void> {
  await db.query(`
    truncate table
      ui_sessions, tool_effects, run_idempotency, outbox_jobs, session_state, session_messages, sessions,
      run_approvals, engine_run_events, run_events, runs, conversation_routes, messages,
      conversations, agent_version_tools, tool_versions, tools, deployments,
      agent_versions, agents, api_keys, principals, tenants
    restart identity cascade
  `);
}
