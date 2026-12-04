import { configFromEnv } from "./config.js";
import { createDatabase, migrate } from "./db.js";
const config = configFromEnv();
const db = createDatabase(config.databaseUrl);
await migrate(db);
console.log("migrations applied");
await db.pool.end();
