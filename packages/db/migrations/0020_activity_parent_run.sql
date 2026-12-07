-- Parent run attribution for activity events produced by delegated child runs.

alter table activity_events
  add column if not exists parent_run_id text;

create index if not exists activity_events_parent_run
  on activity_events(tenant_id, parent_run_id, id);
