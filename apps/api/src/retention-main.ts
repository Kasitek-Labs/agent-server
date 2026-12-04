import { configFromEnv } from "../../../packages/core/src/config.js";
import { createDatabase } from "../../../packages/db/src/db.js";
import { retentionForTenant } from "../../../packages/core/src/retention.js";

const tenantId = process.argv[2];
const before = process.argv[3] ? new Date(process.argv[3]) : undefined;
if (!tenantId || !before || Number.isNaN(before.getTime())) {
  console.error("usage: pnpm retention:tenant <tenant-id> <before-iso>");
  process.exit(1);
}
const config = configFromEnv();
const db = createDatabase(config.databaseUrl);
try {
  const result = await retentionForTenant(db, tenantId, before);
  console.log(`deleted ${result.runs} terminal run(s) for ${tenantId}`);
} finally {
  await db.pool.end();
}
