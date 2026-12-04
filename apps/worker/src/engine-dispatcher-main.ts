import { configFromEnv } from "../../../packages/core/src/config.js";
import { createDatabase, migrate } from "../../../packages/db/src/db.js";
import { createEngineClientForTenant } from "../../../packages/core/src/engine-executor.js";
import { EngineDispatcher } from "../../../packages/core/src/engine-dispatcher.js";

const config = configFromEnv();
if (config.executionMode !== "engine") {
  throw new Error("engine dispatcher requires EXECUTION_MODE=engine");
}
if (!config.engine) {
  throw new Error("ENGINE_URL is required for engine execution mode");
}

const db = createDatabase(config.databaseUrl, config.dbPoolMax ?? 10);
if (process.env.MIGRATE_ON_START !== "false") await migrate(db);

const dispatcher = new EngineDispatcher(
  db,
  (tenantId) => createEngineClientForTenant(config, tenantId),
  `engine-dispatcher-${config.workerId}`,
);
const controller = new AbortController();
process.on("SIGINT", () => controller.abort());
process.on("SIGTERM", () => controller.abort());
console.log(`agent-server engine dispatcher ${config.workerId} started`);
await dispatcher.start(controller.signal);
await dispatcher.stop();
await db.pool.end();
