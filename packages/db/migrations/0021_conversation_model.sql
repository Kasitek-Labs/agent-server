-- Per-chat model override selected from the chat header.

alter table conversations
  add column if not exists model text;
