import { configFromEnv } from "../packages/core/src/config.js";
import { createDatabase } from "../packages/db/src/db.js";
import { rollbackMigratedMcpConnections } from "../packages/core/src/mcp/index.js";

const config = configFromEnv();
const db = createDatabase(config.databaseUrl);
try {
  const result = await rollbackMigratedMcpConnections(db, config);
  console.log(JSON.stringify(result));
} finally {
  await db.pool.end();
}
