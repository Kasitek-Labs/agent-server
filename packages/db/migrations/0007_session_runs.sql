alter table runs add column if not exists session_id text;
alter table runs add column if not exists session_turn integer;
create index if not exists runs_session on runs(session_id, session_turn);
