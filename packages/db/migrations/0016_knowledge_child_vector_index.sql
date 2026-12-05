create index if not exists knowledge_chunks_embedding_child
  on knowledge_chunks using hnsw (embedding vector_cosine_ops)
  where metadata->>'kind' = 'child';
