import { configFromEnv } from "../../../packages/core/src/config.js";
import { createDatabase, migrate } from "../../../packages/db/src/db.js";
import { createEngineClientForTenant } from "../../../packages/core/src/engine-executor.js";
import { ApprovalDispatcher } from "../../../packages/core/src/approval-dispatcher.js";

const config = configFromEnv();
if (config.executionMode !== "engine") {
  throw new Error("approval dispatcher requires EXECUTION_MODE=engine");
}

const db = createDatabase(config.databaseUrl, config.dbPoolMax ?? 10);
if (process.env.MIGRATE_ON_START !== "false") await migrate(db);

const dispatcher = new ApprovalDispatcher(
  db,
  (tenantId) => createEngineClientForTenant(config, tenantId),
  `approval-dispatcher-${config.workerId}`,
);
const controller = new AbortController();
process.on("SIGINT", () => controller.abort());
process.on("SIGTERM", () => controller.abort());
console.log(`agent-server approval dispatcher ${config.workerId} started`);
await dispatcher.start(controller.signal);
dispatcher.stop();
await db.pool.end();
