import { configFromEnv } from "../../../packages/core/src/config.js";
import { createDatabase, migrate } from "../../../packages/db/src/db.js";
const config = configFromEnv();
const db = createDatabase(config.databaseUrl);
await migrate(db);
console.log("migrations applied");
await db.pool.end();
