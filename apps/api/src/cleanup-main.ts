import { configFromEnv } from "../../../packages/core/src/config.js";
import { createDatabase, migrate } from "../../../packages/db/src/db.js";
import { runRetention } from "../../../packages/core/src/retention.js";

const config = configFromEnv();
const db = createDatabase(config.databaseUrl, config.dbPoolMax ?? 10);
await migrate(db);
const days = Number(process.env.RETENTION_DAYS ?? 30);
const intervalMs = Number(process.env.CLEANUP_INTERVAL_MS ?? 0);
const dryRun = process.env.DRY_RUN === "true";

const run = async () => {
  const counts = await runRetention(db, days, { dryRun });
  console.log(JSON.stringify({ retentionDays: days, dryRun, ...counts }));
};

if (intervalMs > 0) {
  await run();
  const timer = setInterval(() => {
    void run().catch((error) => console.error(error));
  }, intervalMs);
  const stop = async () => {
    clearInterval(timer);
    await db.pool.end();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
} else {
  await run();
  await db.pool.end();
}
