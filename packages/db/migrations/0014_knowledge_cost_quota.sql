alter table tenant_quotas
  add column if not exists max_knowledge_embedding_cost_usd numeric(14,2);
