import { configFromEnv } from "../../../packages/core/src/config.js";
import { createDatabase, migrate } from "../../../packages/db/src/db.js";
import { seedIdentity } from "../../../packages/core/src/auth.js";
const config = configFromEnv();
const db = createDatabase(config.databaseUrl, config.dbPoolMax ?? 10);
await migrate(db);
await seedIdentity(db, {
  tenantId: config.tenantId,
  tenantName: config.tenantName,
  principalId: config.principalId,
  principalName: config.principalName,
  role: config.role,
  apiKey: config.apiKey,
});
console.log(`seeded tenant ${config.tenantId} principal ${config.principalId}`);
await db.pool.end();
