alter table principals add column if not exists grants jsonb not null default '[]';

alter table principals add column if not exists role text not null default 'user';

alter table tool_effects add column if not exists lease_owner text;

alter table tool_effects add column if not exists lease_expires_at timestamptz;

alter table tool_effects add column if not exists attempts integer not null default 0;

alter table api_keys add column if not exists expires_at timestamptz;

alter table api_keys add column if not exists last_used_at timestamptz;

alter table outbox_jobs add column if not exists lease_owner text;

alter table outbox_jobs add column if not exists lease_expires_at timestamptz;

alter table runs add column if not exists parent_run_id text;

alter table runs add column if not exists root_run_id text;

alter table runs add column if not exists depth integer not null default 0;

alter table agent_version_tools add column if not exists tool_version_id text references tool_versions(id);

do $$
    begin
      if exists (select 1 from information_schema.tables where table_schema = 'public' and table_name = 'idempotency_keys')
         and not exists (select 1 from information_schema.tables where table_schema = 'public' and table_name = 'run_idempotency') then
        alter table idempotency_keys rename to run_idempotency;
      end if;
    end $$;
