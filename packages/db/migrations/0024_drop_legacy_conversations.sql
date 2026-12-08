-- Final unified-session cutover: remove the legacy conversation store.
--
-- 0023 backfilled conversations/messages into sessions/session_transcript.
-- This migration re-runs the backfill defensively for any rows written after
-- 0023, makes runs.session_id mandatory, and then drops the legacy tables and
-- conversation_id columns.

-- Defensive backfill for conversations created after 0023.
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
  model = coalesce(excluded.model, sessions.model);

-- Defensive backfill for messages written after 0023.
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
set head_sequence = greatest(
  s.head_sequence,
  coalesce((select max(t.sequence) from session_transcript t where t.session_id = s.session_id), 0)
);

-- Every run and event must point at a session before conversation_id goes away.
update runs set session_id = conversation_id where session_id is null;
update run_events set session_id = conversation_id where session_id is null;
update activity_events
set session_id = conversation_id
where session_id is null and conversation_id is not null;

-- Keep idempotency keys stable across the route rename.
update run_idempotency
set scope = 'session:' || substring(scope from length('conversation:') + 1)
where scope like 'conversation:%';

alter table runs alter column session_id set not null;

drop index if exists runs_idempotency;

alter table runs drop column if exists conversation_id;
alter table run_events drop column if exists conversation_id;
alter table activity_events drop column if exists conversation_id;
alter table sessions drop column if exists conversation_id;

create index if not exists activity_events_session
  on activity_events (tenant_id, session_id, id);

drop table if exists conversation_routes;
drop table if exists messages;
drop table if exists conversations;
