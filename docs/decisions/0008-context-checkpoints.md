# 0008 — Context checkpoints and model-aware compaction

## Status

Accepted and implemented.

## Context

Context compaction was a mutable summary on the session plus a
`compaction_sequence` cache. The runtime produced a message-ID boundary, the
server converted it to a sequence, and any mismatch silently dropped transcript
history. A cancelled run could also leave its prompt in model context, and a
truncated deterministic summary could end on an unanswered destructive request.

The runtime also defaulted to a 32k window when the server did not supply model
capabilities. Real models used here have 1M-token windows, so compaction ran at a
few percent of the actual budget and became a frequent, high-risk operation.

## Decision

Context is a projection over the append-only `session_transcript`.

1. **Model-aware budget.** The real model window comes from the agent model
   configuration or the provider model catalog, with a cached fallback. The
   effective window may be reduced by an optional `costWindowRatio`
   (default `1.0`, no cap). Compaction thresholds are percentages of usable
   context: maintenance at 50%, background at 65%, synchronous compaction at
   80%, hard cap at 95%, post-compaction target at 55%.
2. **Two-tier compression.** A cheap maintenance pass clears old tool outputs,
   media, and reasoning while preserving the recent token tail and retrieval
   tools. Major compaction runs only at the 80% threshold and produces a
   checkpoint. The hard cap never sends an over-window request.
3. **Immutable checkpoints.** `session_checkpoints` stores the summary, summary
   version, strategy, source hash, covered message IDs, the first kept message,
   and token counts. A checkpoint is written in the same transaction as the
   completed run. `loadContext()` validates the durable message ID and falls back
   to full history rather than trusting a sequence cache.
4. **LLM summary, selected model.** Major compaction uses the agent's selected
   model and provider. The deterministic extractor is only a failure fallback.
   Summarization is journaled through the execution adapter and validated
   against a structured template.
5. **Failure semantics.** A database trigger excludes failed and cancelled runs
   from context and re-includes a retried run. Completed runs are always
   included.
6. **Safety.** Summaries are framed as completed history with a closing marker;
   whole turns are evicted; the first user message is not pinned forever;
   irreversible tools require a one-off confirmation even in full-access mode.

## Consequences

- Printable context is model-relative and no longer compacts at an accidental
  32k default.
- A bad summary boundary cannot silently erase transcript rows.
- Cancelled or failed prompts cannot be replayed as pending work.
- The legacy `sessions.compaction` and `compaction_sequence` fields remain as a
  compatibility cache during migration but are no longer authoritative.
- Provider usage as a token anchor, manual compaction controls, and context
  inspection remain follow-up work.
