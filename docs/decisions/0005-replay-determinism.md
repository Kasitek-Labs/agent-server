# ADR 0005: Replay determinism and generated values

> Status: accepted · 4 December 2026

## Context

The engine replays a run by skipping committed steps and continuing from the
journal. That is only correct if stable inputs or journaled values reconstruct the
same runtime state. The runtime still generates IDs, timestamps, and handoff data
in several places.

## Decision

1. Values that identity a durable step must be derived from stable inputs:
   run ID, turn, action index, tool call ID, and step kind.
2. Values that affect externally visible output but cannot be derived must be
   written to the journal before they are used.
3. Wall-clock timestamps used for replay-sensitive comparisons must come from an
   injected clock, not `Date.now()`.
4. Replaying the same tool call must target the same child/session identity.

## Inventory

| Value | Current source | Replay status |
|---|---|---|
| Run ID | Server acceptance | Stable input |
| Engine execution ID | Run ID | Stable |
| Model step key | Run + turn | Derived |
| Tool/approval step key | Run + turn + action + call ID | Derived |
| Child task session ID | Parent run + turn + call ID | Derived (fixed) |
| Child task message ID | Child session ID | Derived (fixed) |
| Model/tool outputs | Journal | Committed |
| Child outcome | Parent journal / child run | Committed |
| Approval decision | Engine wait | Committed |
| Runtime message IDs | `crypto.randomUUID()` | **Open** |
| Runtime `createdAtMs`/`updatedAtMs` | `Date.now()` | **Open** |
| Server approval IDs | Run + operation ID | Derived (fixed) |
| Handoff ID | `crypto.randomUUID()` | **Open** |
| Question/answer IDs | `crypto.randomUUID()` | **Open** |
| Non-task session IDs | `crypto.randomUUID()` | **Open** |
| Server user/assistant message IDs | Run ID | Derived (fixed) |
| Tool-effect keys | Run + call ID | Stable if call ID is journaled |

## Consequences

- Child task delegation is replay-stable at the session identity boundary.
- Full replay of interactive sessions, handoffs, and event timestamps remains
  unsafe until the open values are derived or journaled.
- Tests should assert stable IDs/state after crash/replay, not just step counts.

## Verification

- `test/session-task-id.test.ts` proves the same tool call produces the same child
  session/message IDs.
- `test/engine-child-e2e.test.ts` replays a delegated task through the engine.
- Older replay tests cover committed model/tool step skipping.
