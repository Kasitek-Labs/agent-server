import { configFromEnv } from "../../../packages/core/src/config.js";
import { createDatabase, migrate } from "../../../packages/db/src/db.js";
import { createEngineClientForTenant } from "../../../packages/core/src/engine-executor.js";
import { EngineReconciler } from "../../../packages/core/src/engine-reconciler.js";

const config = configFromEnv();
if (config.executionMode !== "engine") {
  throw new Error("engine reconciler requires EXECUTION_MODE=engine");
}
if (!config.engine) {
  throw new Error("ENGINE_URL is required for engine execution mode");
}

const db = createDatabase(config.databaseUrl, config.dbPoolMax ?? 10);
if (process.env.MIGRATE_ON_START !== "false") await migrate(db);

const reconciler = new EngineReconciler(db, (tenantId) =>
  createEngineClientForTenant(config, tenantId),
);
const controller = new AbortController();
process.on("SIGINT", () => controller.abort());
process.on("SIGTERM", () => controller.abort());
console.log(`agent-server engine reconciler ${config.workerId} started`);
await reconciler.start(controller.signal);
await db.pool.end();
