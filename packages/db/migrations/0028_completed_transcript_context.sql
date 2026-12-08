-- Completed and handoff runs are part of conversation context. Older failure
-- paths could leave some rows excluded even after the run later completed.
update session_transcript t
set include_in_context = true
from runs r
where t.run_id = r.id
  and r.status in ('completed', 'handoff')
  and t.include_in_context = false;
