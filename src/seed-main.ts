import { configFromEnv } from "./config.js";
import { createDatabase, migrate } from "./db.js";
import { seedIdentity } from "./auth.js";
const config = configFromEnv();
const db = createDatabase(config.databaseUrl);
await migrate(db);
await seedIdentity(db, {
  tenantId: config.tenantId,
  tenantName: config.tenantName,
  principalId: config.principalId,
  principalName: config.principalName,
  apiKey: config.apiKey,
});
console.log(`seeded tenant ${config.tenantId} principal ${config.principalId}`);
await db.pool.end();
