import { configFromEnv } from "./config.js";
import { createDatabase, migrate } from "./db.js";
import { createDefaultModelFactory } from "./runtime.js";
import { LocalRunExecutor } from "./executor.js";
import { LocalWorker } from "./worker.js";

const config = configFromEnv();
const db = createDatabase(config.databaseUrl);
if (process.env.MIGRATE_ON_START !== "false") await migrate(db);
const executor = new LocalRunExecutor({ db, config, modelFactory: createDefaultModelFactory(config) });
const worker = new LocalWorker(db, executor, config.workerId);
const controller = new AbortController();
process.on("SIGINT", () => controller.abort());
process.on("SIGTERM", () => controller.abort());
console.log(`agent-server worker ${config.workerId} started`);
await worker.start(controller.signal);
await db.pool.end();
