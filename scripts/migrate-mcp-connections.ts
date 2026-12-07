import { configFromEnv } from "../packages/core/src/config.js";
import { createDatabase } from "../packages/db/src/db.js";
import { backfillLegacyMcpTools } from "../packages/core/src/mcp/index.js";

const config = configFromEnv();
const db = createDatabase(config.databaseUrl);
try {
  const result = await backfillLegacyMcpTools(db, config);
  console.log(
    JSON.stringify({
      migrated: result.migrated,
      skipped: result.skipped,
      connections: result.connections,
    }),
  );
} finally {
  await db.pool.end();
}
