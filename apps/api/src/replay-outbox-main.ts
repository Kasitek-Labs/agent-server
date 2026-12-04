import { configFromEnv } from "../../../packages/core/src/config.js";
import { createDatabase } from "../../../packages/db/src/db.js";
import { replayOutboxJob } from "../../../packages/core/src/outbox-replay.js";

const jobId = process.argv[2];
if (!jobId) {
  console.error("usage: pnpm replay:outbox <outbox-job-id>");
  process.exit(1);
}
const config = configFromEnv();
const db = createDatabase(config.databaseUrl);
try {
  const result = await replayOutboxJob(db, jobId);
  console.log(`requeued outbox job ${jobId} for run ${result.runId}`);
} finally {
  await db.pool.end();
}
