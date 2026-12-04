# Database migrations

Migrations live in `packages/db/migrations`, are applied in filename order, and
are recorded in `schema_migrations` with a SHA-256 checksum.

- The runner takes a Postgres advisory lock and applies all migrations in one
  transaction.
- An applied migration is never re-run.
- A checksum mismatch fails the run instead of silently accepting edited SQL.
- A failed migration rolls back the entire run.
- Seed data is separate (`pnpm seed`), not part of migrations.
- Rollback is restore-based. For breaking changes use expand/contract: add the
  new shape, deploy code that reads/writes both, backfill, then remove the old
  shape in a later migration.

Commands:

```bash
DATABASE_URL=... pnpm migrate
DATABASE_URL=... pnpm seed
```
