import { configFromEnv } from "../../../packages/core/src/config.js";
import { createDatabase, migrate } from "../../../packages/db/src/db.js";
const config = configFromEnv();
const db = createDatabase(config.databaseUrl, config.dbPoolMax ?? 10);
await migrate(db);
console.log("migrations applied");
await db.pool.end();
