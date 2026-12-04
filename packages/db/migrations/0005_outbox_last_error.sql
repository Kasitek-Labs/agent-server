alter table outbox_jobs add column if not exists last_error text;
