import { configFromEnv } from "./config.js";
import { createDatabase, migrate } from "./db.js";
import { createDefaultModelFactory } from "./runtime.js";
import { LocalRunExecutor } from "./executor.js";
import { createEngineClient, EngineWorker } from "./engine-executor.js";

const config = configFromEnv();
const db = createDatabase(config.databaseUrl);
if (process.env.MIGRATE_ON_START !== "false") await migrate(db);
const client = createEngineClient(config);
const executor = new LocalRunExecutor({ db, config, modelFactory: createDefaultModelFactory(config) });
const worker = new EngineWorker(client, db, executor, config.workerId);
const controller = new AbortController();
process.on("SIGINT", () => controller.abort());
process.on("SIGTERM", () => controller.abort());
console.log(`agent-server engine worker ${config.workerId} started`);
await worker.start(controller.signal);
await db.pool.end();
