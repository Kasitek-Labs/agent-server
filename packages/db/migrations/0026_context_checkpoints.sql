-- Durable context checkpoints and run-status transcript exclusion.
--
-- Context is a projection over the append-only transcript. A checkpoint is an
-- immutable record of what was summarized and what remains verbatim. The
-- legacy sessions.compaction/compaction_sequence pair remains only for
-- compatibility during shadow mode.

create table if not exists session_checkpoints (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  session_id text not null references sessions(session_id) on delete cascade,
  run_id text references runs(id) on delete set null,
  version integer not null default 1,
  summary text not null,
  summary_version integer not null default 2,
  strategy text not null,
  source_hash text not null,
  covers_from_message_id text,
  covers_through_message_id text,
  keep_from_message_id text,
  summary_tokens integer,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  unique (session_id, source_hash)
);

create index if not exists session_checkpoints_session
  on session_checkpoints (session_id, created_at desc);

-- Every terminal failure/cancellation excludes that run's transcript rows
-- from future model context. A retry re-includes them. This covers API
-- cancels, descendant cancels, engine cancels, dead letters, approval expiry,
-- revocation, and future callers without duplicating logic in each route.
create or replace function sync_run_transcript_context()
returns trigger
language plpgsql
as $$
begin
  if new.status in ('failed', 'cancelled') then
    update session_transcript
    set include_in_context = false
    where session_id = new.session_id and run_id = new.id;
  elsif new.status = 'retrying' and old.status = 'failed' then
    update session_transcript
    set include_in_context = true
    where session_id = new.session_id and run_id = new.id;
  end if;
  return new;
end;
$$;

drop trigger if exists runs_sync_transcript_context on runs;
create trigger runs_sync_transcript_context
after update of status on runs
for each row
execute function sync_run_transcript_context();

-- Backfill existing terminal failures/cancellations.
update session_transcript t
set include_in_context = false
from runs r
where t.run_id = r.id
  and t.session_id = r.session_id
  and r.status in ('failed', 'cancelled')
  and t.include_in_context = true;

-- Invalidate legacy summaries; they may end on an unbalanced user request.
update sessions
set compaction = null, compaction_sequence = 0
where compaction is not null
  and (compaction->>'summaryVersion') is null;

-- Repair v2 sequence caches from the durable message id.
update sessions s
set compaction_sequence = t.sequence
from session_transcript t
where s.compaction is not null
  and t.session_id = s.session_id
  and t.message_id = s.compaction->>'toMessageId'
  and s.compaction_sequence <> t.sequence;

-- A summary without a durable boundary must not silently drop rows.
update sessions s
set compaction = null, compaction_sequence = 0
where s.compaction is not null
  and not exists (
    select 1 from session_transcript t
    where t.session_id = s.session_id
      and t.message_id = s.compaction->>'toMessageId'
  );

-- No compaction means no sequence filter.
update sessions
set compaction_sequence = 0
where compaction is null and compaction_sequence <> 0;
