import { configFromEnv } from "../../../packages/core/src/config.js";
import { createDatabase, migrate } from "../../../packages/db/src/db.js";
import { createKnowledgeService } from "../../../packages/core/src/knowledge/index.js";

const config = configFromEnv();
const db = createDatabase(config.databaseUrl, config.dbPoolMax ?? 10);
if (process.env.MIGRATE_ON_START !== "false") await migrate(db);
const knowledge = createKnowledgeService(db, config, {
  workerId: `${config.workerId}-knowledge`,
});
const controller = new AbortController();
process.on("SIGINT", () => controller.abort());
process.on("SIGTERM", () => controller.abort());
console.log(`agent-server knowledge worker ${config.workerId} started`);
await knowledge.start(controller.signal);
await db.pool.end();
