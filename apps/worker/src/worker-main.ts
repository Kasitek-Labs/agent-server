import { configFromEnv } from "../../../packages/core/src/config.js";
import { createDatabase, migrate } from "../../../packages/db/src/db.js";
import { createProviderAwareModelFactory } from "../../../packages/core/src/providers.js";
import { LocalRunExecutor } from "../../../packages/core/src/executor.js";
import { LocalWorker } from "./worker.js";
import { tracerFromEnv } from "../../../packages/core/src/telemetry.js";

const config = configFromEnv();
const db = createDatabase(config.databaseUrl, config.dbPoolMax ?? 10);
if (process.env.MIGRATE_ON_START !== "false") await migrate(db);
const executor = new LocalRunExecutor({
  db,
  config,
  modelFactory: createProviderAwareModelFactory(db, config),
  ...(config.runSource ? { runSource: config.runSource } : {}),
});
const worker = new LocalWorker(
  db,
  executor,
  config.workerId,
  tracerFromEnv(),
);
const controller = new AbortController();
process.on("SIGINT", () => controller.abort());
process.on("SIGTERM", () => controller.abort());
console.log(`agent-server worker ${config.workerId} started`);
await worker.start(controller.signal);
await worker.stop();
await db.pool.end();
