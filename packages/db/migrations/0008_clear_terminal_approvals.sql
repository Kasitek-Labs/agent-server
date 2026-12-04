update runs
set pending_approval = null
where status in ('completed', 'failed', 'cancelled', 'handoff')
  and pending_approval is not null;
