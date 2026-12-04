import { configFromEnv } from "../../../packages/core/src/config.js";
import { createDatabase, migrate } from "../../../packages/db/src/db.js";

const config = configFromEnv();
const db = createDatabase(config.databaseUrl);
await migrate(db);
const days = Number(process.env.RETENTION_DAYS ?? 30);
const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
const events = await db.query(`delete from run_events where created_at < $1 returning id`, [cutoff]);
const jobs = await db.query(`delete from outbox_jobs where status = 'done' and updated_at < $1 returning id`, [cutoff]);
console.log(JSON.stringify({ retentionDays: days, deletedEvents: events.length, deletedJobs: jobs.length }));
await db.pool.end();
