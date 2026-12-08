import { configFromEnv } from "../../../packages/core/src/config.js";
import { createDatabase, migrate } from "../../../packages/db/src/db.js";
import { createProviderAwareModelFactory, secretsKeyFor } from "../../../packages/core/src/providers.js";
import { LocalRunExecutor } from "../../../packages/core/src/executor.js";
import { WebSearchService } from "../../../packages/core/src/web-search/service.js";
import { createEngineClient, EngineWorker } from "../../../packages/core/src/engine-executor.js";
import { createMcpConnectionService } from "../../../packages/core/src/mcp/index.js";

const config = configFromEnv();
const db = createDatabase(config.databaseUrl, config.dbPoolMax ?? 10);
if (process.env.MIGRATE_ON_START !== "false") await migrate(db);
const mcp = createMcpConnectionService(db, config);
const client = createEngineClient(config);
const webSearch = new WebSearchService(db, secretsKeyFor(config));
const executor = new LocalRunExecutor({
  db,
  config,
  modelFactory: createProviderAwareModelFactory(db, config),
  ...(config.runSource ? { runSource: config.runSource } : {}),
  mcp,
  generateSessionTitles: true,
  webSearch,
});
const concurrency = Math.max(
  1,
  Number.parseInt(process.env.ENGINE_WORKER_CONCURRENCY ?? "4", 10) || 4,
);
const workers = Array.from({ length: concurrency }, (_, index) => ({
  index,
  worker: new EngineWorker(client, db, executor, `${config.workerId}-${index + 1}`),
}));
const controller = new AbortController();
process.on("SIGINT", () => controller.abort());
process.on("SIGTERM", () => controller.abort());
console.log(
  `agent-server engine worker ${config.workerId} started with ${concurrency} slots`,
);
await Promise.all(workers.map(({ worker }) => worker.start(controller.signal)));
await db.pool.end();
