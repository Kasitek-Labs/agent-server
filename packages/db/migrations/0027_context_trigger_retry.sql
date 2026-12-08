-- A failed run can be reclaimed through retrying, queued, accepted, or running.
-- Re-include its transcript rows whenever it leaves the terminal failed state.
-- Cancelled runs remain excluded.

create or replace function sync_run_transcript_context()
returns trigger
language plpgsql
as $$
begin
  if new.status in ('failed', 'cancelled') then
    update session_transcript
    set include_in_context = false
    where session_id = new.session_id and run_id = new.id;
  elsif new.status in ('queued', 'accepted', 'retrying', 'running')
        and old.status = 'failed' then
    update session_transcript
    set include_in_context = true
    where session_id = new.session_id and run_id = new.id;
  end if;
  return new;
end;
$$;
