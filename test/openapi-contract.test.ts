import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for OpenAPI tests");

let db: Database;
let app: FastifyInstance;

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-api",
  principalId: "principal-api",
  executionMode: "inline",
  model: { apiKey: "", model: "scripted" },
  workerId: "openapi-worker",
  rateLimitPerMinute: 10_000,
};

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
  await resetDatabase(db);
  await seedIdentity(db, { tenantId: "tenant-api", principalId: "principal-api", apiKey: "test-key" });
  app = buildApp({ db, config, modelFactory: () => { throw new Error("not used"); } });
  await app.ready();
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
});

describe("OpenAPI contract", () => {
  it("documents the critical public routes", async () => {
    const spec = JSON.parse(await readFile(new URL("../docs/openapi.json", import.meta.url), "utf8")) as {
      paths: Record<string, Record<string, unknown>>;
    };
    const expected: Array<[string, string]> = [
      ["/v1/agents", "get"],
      ["/v1/agents", "post"],
      ["/v1/agents/{id}/deploy", "post"],
      ["/v1/tools", "get"],
      ["/v1/mcp/catalogue", "get"],
      ["/v1/mcp/connections", "get"],
      ["/v1/mcp/connections", "post"],
      ["/v1/mcp/connections/{id}", "get"],
      ["/v1/mcp/connections/{id}", "patch"],
      ["/v1/mcp/connections/{id}", "delete"],
      ["/v1/mcp/connections/{id}/discover", "post"],
      ["/v1/mcp/connections/{id}/tools", "get"],
      ["/v1/mcp/connections/{id}/oauth/start", "post"],
      ["/v1/mcp/connections/{id}/oauth/client", "patch"],
      ["/v1/mcp/connections/{id}/oauth/disconnect", "post"],
      ["/v1/mcp/oauth/callback", "get"],
      ["/v1/mcp/health", "get"],
      ["/oauth/client-metadata.json", "get"],
      ["/v1/models", "get"],
      ["/v1/providers", "get"],
      ["/v1/providers", "put"],
      ["/v1/providers/test", "post"],
      ["/v1/web-search", "get"],
      ["/v1/web-search", "put"],
      ["/v1/web-search/test", "post"],
      ["/v1/web-search/usage", "get"],
      ["/v1/web-search/credentials/{provider}", "delete"],
      ["/v1/system", "get"],
      ["/v1/users", "get"],
      ["/v1/users/invitations", "get"],
      ["/v1/users/invitations", "post"],
      ["/v1/runs/{id}", "get"],
      ["/v1/runs/{id}/approve", "post"],
      ["/v1/runs/{id}/cancel", "post"],
      ["/v1/runs/{id}/events/stream", "get"],
      ["/v1/tenant", "get"],
      ["/v1/tenant/export", "get"],
      ["/v1/tenant/legal-hold", "put"],
      ["/v1/outbox", "get"],
      ["/v1/outbox/{id}/replay", "post"],
      ["/v1/outbox/reclaim", "post"],
      ["/v1/quotas", "get"],
      ["/v1/quotas", "put"],
      ["/v1/sessions", "get"],
      ["/v1/sessions", "post"],
      ["/v1/sessions/{id}", "get"],
      ["/v1/sessions/{id}", "patch"],
      ["/v1/sessions/{id}/messages", "post"],
      ["/v1/sessions/{id}/transcript", "get"],
      ["/v1/sessions/{id}/tree", "get"],
      ["/v1/sessions/{id}/fork", "post"],
      ["/v1/sessions/{id}/activity", "get"],
      ["/v1/sessions/{id}/sessions", "post"],
      ["/v1/approval-dispatch", "get"],
      ["/v1/approval-dispatch/{id}/replay", "post"],
      ["/v1/approvals", "get"],
      ["/v1/approvals/{id}", "get"],
      ["/v1/approvals/preview", "post"],
      ["/v1/approvals/revoke-all", "post"],
      ["/v1/approvals/audit", "get"],
      ["/v1/approvals/{id}/decision", "post"],
      ["/v1/approvals/decide", "post"],
      ["/v1/approval-policies", "get"],
      ["/v1/approval-policies", "put"],
      ["/ui/session", "post"],
      ["/v1/knowledge-bases", "get"],
      ["/v1/knowledge-bases", "post"],
      ["/v1/knowledge-bases/{id}", "get"],
      ["/v1/knowledge-bases/{id}", "patch"],
      ["/v1/knowledge-bases/{id}", "delete"],
      ["/v1/knowledge-bases/{id}/upload-sessions", "post"],
      ["/v1/knowledge-bases/{id}/upload-sessions/{sessionId}", "put"],
      ["/v1/knowledge-bases/{id}/upload-sessions/{sessionId}/complete", "post"],
      ["/v1/knowledge-bases/{id}/documents", "get"],
      ["/v1/knowledge-bases/{id}/documents/{documentId}", "get"],
      ["/v1/knowledge-bases/{id}/documents/{documentId}/reindex", "post"],
      ["/v1/knowledge-bases/{id}/jobs", "get"],
      ["/v1/knowledge-bases/{id}/search", "post"],
      ["/v1/knowledge-bases/{id}/retrieve", "post"],
      ["/v1/knowledge-bases/{id}/stats", "get"],
      ["/v1/knowledge-bases/{id}/evaluate", "post"],
      ["/v1/knowledge-bases/{id}/feedback", "post"],
      ["/v1/knowledge-bases/{id}/events/stream", "get"],
      ["/v1/agents/{id}/knowledge-bases", "get"],
      ["/v1/agents/{id}/knowledge-bases", "post"],
      ["/v1/agents/{id}/knowledge-bases/{kbId}", "delete"],
      ["/v1/runs/{id}/activity", "get"],
      ["/v1/sessions/{id}/activity", "get"],
      ["/v1/activity", "get"],
      ["/v1/activity/stream", "get"],
    ];
    for (const [path, method] of expected) {
      expect(spec.paths[path], path).toBeTruthy();
      expect(spec.paths[path]![method], `${method} ${path}`).toBeTruthy();
    }
    for (const [path, methods] of Object.entries(spec.paths)) {
      if (!path.startsWith("/v1/knowledge") && !path.startsWith("/v1/activity")) continue;
      const operations = Object.keys(methods).filter((method) =>
        ["get", "post", "put", "patch", "delete"].includes(method),
      );
      expect(operations.length, path).toBeGreaterThan(0);
    }
  });

  it("keeps stable error shapes for unauthenticated and missing resources", async () => {
    const unauthenticated = await app.inject({ method: "GET", url: "/v1/agents" });
    expect(unauthenticated.statusCode).toBe(401);
    expect(unauthenticated.json()).toMatchObject({
      error: { code: "UNAUTHORIZED", message: "A valid bearer API key is required" },
    });
    expect((unauthenticated.json() as { error: { requestId?: string } }).error.requestId).toBeTypeOf("string");

    const missing = await app.inject({
      method: "POST",
      url: "/v1/runs/missing/approve",
      headers: { authorization: "Bearer test-key" },
      payload: { approved: true },
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ error: { code: "NOT_FOUND" } });
  });
});
