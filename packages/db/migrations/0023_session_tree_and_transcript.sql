-- Unified session tree and canonical transcript.
-- Root user sessions replace conversations; child sessions stay internal.

alter table sessions add column if not exists kind text not null default 'child';
alter table sessions add column if not exists visibility text not null default 'internal';
alter table sessions add column if not exists parent_session_id text references sessions(session_id) on delete set null;
alter table sessions add column if not exists root_session_id text;
alter table sessions add column if not exists fork_session_id text references sessions(session_id) on delete set null;
alter table sessions add column if not exists fork_boundary_sequence bigint;
alter table sessions add column if not exists deployment_id text references deployments(id);
alter table sessions add column if not exists active_agent_id text;
alter table sessions add column if not exists parent_agent_id text;
alter table sessions add column if not exists model text;
alter table sessions add column if not exists title text;
alter table sessions add column if not exists head_sequence bigint not null default 0;
alter table sessions add column if not exists compaction_sequence bigint not null default 0;
alter table sessions add column if not exists compaction jsonb;
alter table sessions add column if not exists loaded_tools jsonb not null default '[]'::jsonb;
alter table sessions add column if not exists approval_decisions jsonb not null default '{}'::jsonb;
alter table sessions add column if not exists created_at timestamptz not null default now();

create index if not exists sessions_root_visible
  on sessions (tenant_id, visibility, updated_at desc);
create index if not exists sessions_root_tree
  on sessions (tenant_id, root_session_id, created_at asc);
create index if not exists sessions_parent
  on sessions (parent_session_id);

-- Existing conversations become root user sessions.
insert into sessions(
  session_id, tenant_id, kind, visibility, root_session_id, deployment_id,
  active_agent_id, parent_agent_id, model, descriptor, created_at, updated_at
)
select
  c.id, c.tenant_id, 'root', 'user', c.id, c.deployment_id,
  c.active_agent_id, c.parent_agent_id, c.model,
  jsonb_build_object(
    'sessionId', c.id,
    'agentId', c.active_agent_id,
    'status', 'idle',
    'createdAtMs', (extract(epoch from c.created_at) * 1000)::bigint,
    'updatedAtMs', (extract(epoch from c.updated_at) * 1000)::bigint
  ),
  c.created_at, c.updated_at
from conversations c
on conflict (session_id) do update set
  kind = 'root',
  visibility = 'user',
  root_session_id = excluded.root_session_id,
  deployment_id = excluded.deployment_id,
  active_agent_id = excluded.active_agent_id,
  parent_agent_id = excluded.parent_agent_id,
  model = excluded.model;

-- Existing task sessions become internal children of their conversation's root.
update sessions
set kind = 'child',
    visibility = 'internal',
    parent_session_id = coalesce(parent_session_id, conversation_id),
    root_session_id = coalesce(root_session_id, conversation_id, session_id),
    active_agent_id = coalesce(active_agent_id, descriptor->>'agentId')
where parent_session_id is null and conversation_id is not null;

create table if not exists session_transcript (
  session_id text not null references sessions(session_id) on delete cascade,
  sequence bigint not null,
  message_id text not null,
  run_id text references runs(id) on delete set null,
  agent_id text,
  role text not null,
  payload jsonb not null,
  ui_visible boolean not null default false,
  include_in_context boolean not null default true,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  primary key (session_id, sequence),
  unique (session_id, message_id)
);

create index if not exists session_transcript_ui
  on session_transcript (session_id, sequence) where ui_visible = true;
create index if not exists session_transcript_context
  on session_transcript (session_id, sequence) where include_in_context = true;
create index if not exists session_transcript_run
  on session_transcript (run_id, sequence);

-- Preserve every existing chat message as a transcript row.
insert into session_transcript(
  session_id, sequence, message_id, role, payload, ui_visible,
  include_in_context, created_at
)
select
  m.conversation_id,
  row_number() over (partition by m.conversation_id order by m.sequence),
  m.id,
  m.role,
  jsonb_build_object('id', m.id, 'role', m.role, 'content', m.content),
  true,
  true,
  m.created_at
from messages m
join sessions s on s.session_id = m.conversation_id
on conflict (session_id, sequence) do nothing;

update sessions s
set head_sequence = coalesce(
  (select max(t.sequence) from session_transcript t where t.session_id = s.session_id),
  0
);

-- Pinned run cursors and root-session linkage.
alter table runs add column if not exists session_id text;
alter table runs add column if not exists base_sequence bigint;
alter table runs add column if not exists committed_sequence bigint;
update runs set session_id = coalesce(session_id, conversation_id) where session_id is null;

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'runs_session_id_fkey'
  ) then
    alter table runs
      add constraint runs_session_id_fkey
      foreign key (session_id) references sessions(session_id) on delete cascade;
  end if;
end $$;

create unique index if not exists runs_session_idempotency
  on runs (tenant_id, session_id, idempotency_key)
  where idempotency_key is not null;
create index if not exists runs_session_status
  on runs (session_id, status, created_at, id);

alter table run_events add column if not exists session_id text;
update run_events set session_id = conversation_id where session_id is null;

alter table approval_requests add column if not exists session_id text;
update approval_requests ar
set session_id = r.session_id
from runs r
where ar.run_id = r.id and ar.session_id is null;

alter table approval_policies drop constraint if exists approval_policies_scope_type_check;
update approval_policies set scope_type = 'session' where scope_type = 'conversation';
alter table approval_policies
  add constraint approval_policies_scope_type_check
  check (scope_type in ('org', 'agent', 'session'));

