import { configFromEnv } from "../../../packages/core/src/config.js";
import { createDatabase, migrate } from "../../../packages/db/src/db.js";
import { seedIdentity } from "../../../packages/core/src/auth.js";
import { ensureBootstrapAdmin } from "../../../packages/core/src/accounts.js";
import { buildApp } from "./app.js";
import { createProviderAwareModelFactory } from "../../../packages/core/src/providers.js";
import { LocalRunExecutor } from "../../../packages/core/src/executor.js";
import { LocalWorker } from "../../worker/src/worker.js";
import { tracerFromEnv } from "../../../packages/core/src/telemetry.js";
import { createKnowledgeService } from "../../../packages/core/src/knowledge/index.js";
import { createMcpConnectionService } from "../../../packages/core/src/mcp/index.js";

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
await ensureBootstrapAdmin(db, {
  tenantId: config.tenantId,
  email: config.bootstrapAdminEmail,
  password: config.bootstrapAdminPassword,
  displayName: config.bootstrapAdminName,
});

const tracer = tracerFromEnv();
const mcp = createMcpConnectionService(db, config, { tracer: tracer });
const knowledge = createKnowledgeService(db, config, {
  workerId: config.workerId,
  ...(tracer ? { tracer } : {}),
});
const app = buildApp({
  db,
  config,
  modelFactory: createProviderAwareModelFactory(db, config),
  knowledge,
  mcp,
  logger: true,
  generateSessionTitles: true,
  ...(tracer ? { tracer } : {}),
});

const controller = new AbortController();
const worker = new LocalWorker(
  db,
  new LocalRunExecutor({
    db,
    config,
    modelFactory: createProviderAwareModelFactory(db, config),
    ...(config.runSource ? { runSource: config.runSource } : {}),
    knowledge,
    mcp,
  }),
  config.workerId,
  tracer,
);
if (config.executionMode === "queue" && process.env.WORKER_INLINE !== "false") {
  void worker.start(controller.signal);
}
if (process.env.KNOWLEDGE_WORKER_INLINE !== "false") {
  void knowledge.start(controller.signal);
}

const close = async () => {
  controller.abort();
  await worker.stop();
  await app.close();
  await db.pool.end();
  process.exit(0);
};
process.on("SIGINT", close);
process.on("SIGTERM", close);

await app.listen({ port: config.port, host: "0.0.0.0" });
console.log(`agent-server api listening on :${config.port}`);
