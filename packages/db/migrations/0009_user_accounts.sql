create table if not exists user_accounts (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  principal_id text not null references principals(id) on delete cascade,
  email text not null,
  display_name text,
  password_hash text not null,
  role text not null default 'user',
  status text not null default 'active',
  last_login_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists user_accounts_tenant_email
  on user_accounts(tenant_id, lower(email));
create unique index if not exists user_accounts_principal
  on user_accounts(principal_id);

create table if not exists user_invitations (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  email text not null,
  role text not null default 'user',
  token_hash text not null unique,
  invited_by text,
  expires_at timestamptz not null,
  accepted_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists user_invitations_pending
  on user_invitations(tenant_id, lower(email))
  where accepted_at is null;
