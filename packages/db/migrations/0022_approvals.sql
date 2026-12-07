-- Fresh approval schema. No backfill or compatibility tables.

drop table if exists approval_outbox;
drop table if exists run_approvals;

create table if not exists approval_policies (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  scope_type text not null check (scope_type in ('org', 'agent', 'conversation')),
  scope_id text not null,
  mode text not null check (mode in ('ask', 'auto', 'full', 'custom')),
  rules jsonb not null default '[]'::jsonb,
  auto_review jsonb,
  locked boolean not null default false,
  escalation_after_seconds integer,
  escalation_role text,
  require_second_approver boolean not null default false,
  version integer not null default 1,
  updated_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (tenant_id, scope_type, scope_id)
);

create table if not exists approval_requests (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  run_id text not null references runs(id) on delete cascade,
  request_id text not null,
  call_id text not null,
  tool_name text not null,
  display_name text,
  source text not null,
  connection_id text,
  target text,
  risk text not null,
  arguments jsonb not null default '{}'::jsonb,
  fingerprint text not null,
  reason text not null,
  matched_rule_id text,
  policy_mode text not null,
  scopes jsonb not null default '[]'::jsonb,
  status text not null default 'pending' check (status in ('pending', 'approved', 'denied', 'expired', 'cancelled')),
  expires_at timestamptz,
  escalated boolean not null default false,
  escalated_at timestamptz,
  escalation_after_seconds integer,
  escalation_role text,
  require_second_approver boolean not null default false,
  approvals_required integer not null default 1,
  approvals_count integer not null default 0,
  notified_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (run_id, request_id)
);

create index if not exists approval_requests_pending
  on approval_requests (tenant_id, status, created_at);

create table if not exists approval_decisions (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  run_id text,
  request_id text not null,
  scope text not null,
  scope_key text not null,
  approved boolean not null,
  reason text,
  edited_arguments jsonb,
  decided_by text,
  auto_reviewed boolean not null default false,
  policy_rule_id text,
  fingerprint text,
  decided_at timestamptz not null default now(),
  expires_at timestamptz,
  unique (tenant_id, scope_key)
);

create index if not exists approval_decisions_scope
  on approval_decisions (tenant_id, scope_key, decided_at desc);

create table if not exists approval_signoffs (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  request_id text not null,
  principal_id text not null,
  approved boolean not null,
  reason text,
  created_at timestamptz not null default now(),
  unique (tenant_id, request_id, principal_id)
);

create index if not exists approval_signoffs_request
  on approval_signoffs (tenant_id, request_id, created_at);

create table if not exists approval_dispatch (
  id bigserial primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  run_id text not null references runs(id) on delete cascade,
  request_id text not null,
  decision jsonb not null,
  status text not null default 'pending' check (status in ('pending', 'dispatching', 'delivered', 'failed')),
  attempts integer not null default 0,
  available_at timestamptz not null default now(),
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (run_id, request_id)
);

create index if not exists approval_dispatch_ready
  on approval_dispatch (status, available_at, id);

-- Canonical pending approvals are an array. The singular path is removed.
alter table runs drop column if exists pending_approval;
alter table runs add column if not exists pending_approvals jsonb not null default '[]'::jsonb;
