# 0006 — Unified session tree and canonical transcript

## Status

Accepted.

## Context

User-facing conversations and delegated agent sessions used separate histories:
`conversations`/`messages` for chats, and `sessions`/`session_messages` for
sub-agents. Normal chat runs did not load prior messages, so every turn lost
tool results and assistant context. Delegated sessions also discarded the
normalized tool transcript and never persisted compaction, loaded catalog
tools, or sticky approvals across runs.

## Decision

A **session** is the single execution primitive.

- Root user sessions (`kind = 'root'`, `visibility = 'user'`) are the chat
  container the product exposes. UI copy may still say "Chat" or
  "Conversation".
- Child sessions (`kind = 'child'`, `visibility = 'internal'`) are delegated
  agents and never appear in the main chat list.
- Forks (`kind = 'fork'`) copy a root session up to a sequence boundary.
- `session_transcript` is the canonical, provider-neutral message log for both
  the UI projection and model context. It stores normalized runtime messages,
  including `toolCalls` and tool results, with `ui_visible` and
  `include_in_context` flags.
- Each session persists `head_sequence`, `compaction`,
  `compaction_sequence`, `loaded_tools`, and `approval_decisions`.
- Each run pins `base_sequence`; failures exclude the failed turn from LLM
  context while keeping it visible in the UI.
- Runs are serialized per session. Child sessions are separate sessions and may
  run concurrently.

## Consequences

- Multi-turn chats retain tool results and assistant replies.
- Provider/model switches work because the transcript is normalized.
- Compaction and catalog tools survive across turns.
- Handoffs filter another agent's raw tool pairs by default.
- The legacy `conversations`/`messages` tables were transitional and have been
  removed now that the API/UI/SDK cutover is complete.
