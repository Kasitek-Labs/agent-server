# Chaos verification

| Failure | Automated evidence | Manual rehearsal |
|---|---|---|
| Worker crash mid-run | `test/worker.test.ts` stale claim/reassign; `test/engine-api-e2e.test.ts` crash replay | kill worker container during a run |
| Engine crash / restart | `test/engine-api-e2e.test.ts` crash replay; `test/engine-child-e2e.test.ts` | restart `engine` profile service |
| Database down | readiness behavior exercised by `scripts/chaos-db-down.sh` | `pnpm chaos:db` |
| Queue poison job | `test/worker.test.ts` dead-letter/replay | `POST /v1/outbox/:id/replay` |
| Stale tool claim | `test/tool-effects.test.ts` expired lease reclaim | inspect `kasitek_tool_effect_stale_reclaims_total` |
| Approval divergence | `test/approval-dispatcher.test.ts` retry/max-attempts | `POST /v1/approval-outbox/:id/replay` |

`pnpm chaos:db` expects the Compose stack on `http://127.0.0.1:3100` and asserts
`/health` stays 200, `/ready` drops to 500, and readiness recovers to 200.
