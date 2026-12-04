# Production-readiness verification matrix

| Area | Evidence |
|---|---|
| Domain/security unit tests | `test/security.test.ts`, `test/resilience.test.ts`, `test/secrets.test.ts` |
| Postgres repositories and migrations | `test/repositories.test.ts`, `test/migrations.test.ts` |
| API integration | `test/server.test.ts` |
| Worker durability/fencing | `test/worker.test.ts` |
| Chaos failures | `docs/verification/chaos.md`; `scripts/chaos-db-down.sh` |
| Engine dispatcher/reconciler/projector | `test/engine-dispatcher.test.ts`, engine tests |
| Engine run transport/approval/replay | `test/engine-contract.test.ts`, `test/run-session.test.ts` |
| Public API engine E2E | `test/engine-api-e2e.test.ts` |
| Tool-effect lifecycle | `test/tool-effects.test.ts` |
| Approval outbox | `test/approval-dispatcher.test.ts` |
| Rate limits/quotas | `test/rate-limit.test.ts`, `server.test.ts` |
| Retention/legal hold/export/delete/dry-run | `test/retention.test.ts`, `server.test.ts` |
| SDK contract | `sdk/typescript/test/client.test.mjs` |
| UI browser flows | Playwright tests in `test/server.test.ts` |
| Compose engine profile | `scripts/compose-smoke.sh` |
| Load smoke | `scripts/load-smoke.mjs` |
| Backup/restore | `scripts/backup-restore-check.sh` |
| Live model | OpenRouter smoke run |
| Multi-replica API | shared Postgres rate limiter; SSE fan-out remains single-replica |

## Commands

```bash
pnpm lint && pnpm typecheck && pnpm build && pnpm test
(cd ../kasitek-execution-engine && cargo test -p engine-server)
EXECUTION_MODE=engine ./scripts/compose-smoke.sh
pnpm smoke:load
DATABASE_URL=... PG_DUMP=/usr/lib/postgresql/17/bin/pg_dump pnpm backup:check
BASE_URL=http://127.0.0.1:3100 pnpm chaos:db
```
