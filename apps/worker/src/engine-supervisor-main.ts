import { configFromEnv } from "../../../packages/core/src/config.js";
import { createDatabase, migrate } from "../../../packages/db/src/db.js";
import { createProviderAwareModelFactory, secretsKeyFor } from "../../../packages/core/src/providers.js";
import { LocalRunExecutor } from "../../../packages/core/src/executor.js";
import { WebSearchService } from "../../../packages/core/src/web-search/service.js";
import {
  createEngineClient,
  createEngineClientForTenant,
  EngineWorker,
} from "../../../packages/core/src/engine-executor.js";
import { EngineDispatcher } from "../../../packages/core/src/engine-dispatcher.js";
import { EngineEventProjector } from "../../../packages/core/src/engine-event-projector.js";
import { EngineReconciler } from "../../../packages/core/src/engine-reconciler.js";
import { ApprovalDispatcher } from "../../../packages/core/src/approval-dispatcher.js";
import { createKnowledgeService } from "../../../packages/core/src/knowledge/index.js";
import { createMcpConnectionService } from "../../../packages/core/src/mcp/index.js";

const config = configFromEnv();
if (config.executionMode !== "engine") {
  throw new Error("engine supervisor requires EXECUTION_MODE=engine");
}
if (!config.engine) {
  throw new Error("ENGINE_URL is required for engine execution mode");
}

const db = createDatabase(config.databaseUrl, config.dbPoolMax ?? 10);
if (process.env.MIGRATE_ON_START !== "false") await migrate(db);

const client = createEngineClient(config);
const mcp = createMcpConnectionService(db, config);
const knowledge = createKnowledgeService(db, config, {
  workerId: `${config.workerId}-knowledge`,
});
const webSearch = new WebSearchService(db, secretsKeyFor(config));
const executor = new LocalRunExecutor({
  db,
  config,
  modelFactory: createProviderAwareModelFactory(db, config),
  knowledge,
  mcp,
  generateSessionTitles: true,
  webSearch,
});
const workerCount = Math.max(
  1,
  Number.parseInt(process.env.ENGINE_WORKER_CONCURRENCY ?? "4", 10) || 4,
);
const workers = Array.from({ length: workerCount }, (_, index) =>
  new EngineWorker(client, db, executor, `${config.workerId}-${index + 1}`),
);
const dispatcher = new EngineDispatcher(
  db,
  (tenantId) => createEngineClientForTenant(config, tenantId),
  `engine-dispatcher-${config.workerId}`,
);
const projector = new EngineEventProjector(db, (tenantId) =>
  createEngineClientForTenant(config, tenantId),
);
const reconciler = new EngineReconciler(db, (tenantId) =>
  createEngineClientForTenant(config, tenantId),
);
const approvals = new ApprovalDispatcher(
  db,
  (tenantId) => createEngineClientForTenant(config, tenantId),
  `approval-dispatcher-${config.workerId}`,
);

const controller = new AbortController();
process.on("SIGINT", () => controller.abort());
process.on("SIGTERM", () => controller.abort());

console.log(
  `agent-server engine supervisor ${config.workerId} started with ${workerCount} slots`,
);
await Promise.all([
  ...workers.map((worker) => worker.start(controller.signal)),
  dispatcher.start(controller.signal),
  projector.start(controller.signal),
  reconciler.start(controller.signal),
  approvals.start(controller.signal),
  ...(process.env.KNOWLEDGE_WORKER_INLINE === "false" ? [] : [knowledge.start(controller.signal)]),
]);
await dispatcher.stop();
approvals.stop();
await db.pool.end();
