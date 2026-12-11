# Architecture decisions

> Status: proposed v0.1. Validate against implementation as it evolves.

Use short numbered architecture decision records (ADRs). Status: proposed, accepted, superseded or rejected. A diagram does not constitute acceptance of a design decision.

## Accepted

- [0001 Stack and data ownership](0001-stack-and-data-ownership.md)
- [0002 Execution modes and RunExecutor](0002-execution-modes-and-run-executor.md)
- [0003 Engine boundary](0003-engine-boundary.md)
- [0004 Tenancy and auth](0004-tenancy-and-auth.md)
- [0005 Replay determinism and generated values](0005-replay-determinism.md)
- [0006 Unified session tree and canonical transcript](0006-unified-session-tree.md)
- [0007 Web search](0007-web-search.md)
- [0008 Context checkpoints and model-aware compaction](0008-context-checkpoints.md)
- [0009 Multi-replica API servers with DB-polled SSE](0009-multi-replica-sse.md)
- [0010 Queue mode is production-supported with claim fencing](0010-queue-mode-fencing.md)

## ADR template
- Context: problem and constraints.
- Options: alternatives and relevant evidence.
- Decision: chosen option and status.
- Consequences: benefits, costs, risks and migration implications.
- Verification: tests, benchmark links and review criteria.

[Documentation index](../README.md)
