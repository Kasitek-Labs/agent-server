import { createServer } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import {
  createProviderAwareModelFactory,
  getMaskedProvider,
  getProviderCredential,
  listProviderModels,
  saveProviderCredential,
} from "../packages/core/src/providers.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import { createScriptedModelAdapter } from "@kasitek/agent-runtime";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for provider tests");

let db: Database;

const config = (overrides: Partial<ServerConfig> = {}): ServerConfig => ({
  port: 3100,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-provider",
  principalId: "principal-admin",
  executionMode: "inline",
  model: { apiKey: "", model: "scripted" },
  workerId: "provider-test",
  rateLimitPerMinute: 10_000,
  rateLimitStore: "memory",
  maxConcurrentRequests: 200,
  maxRequestsPerSocket: 1_000,
  requestTimeoutMs: 30_000,
  dbPoolMax: 10,
  registrationMode: "setup",
  publicBaseUrl: "http://localhost:3100",
  secretsKey: "provider-test-secrets-key-32chars",
  ...overrides,
});

async function appFor(): Promise<FastifyInstance> {
  await resetDatabase(db);
  await seedIdentity(db, {
    tenantId: "tenant-provider",
    principalId: "principal-admin",
    apiKey: "test-key",
    role: "admin",
  });
  const app = buildApp({
    db,
    config: config(),
    modelFactory: () => createScriptedModelAdapter([]),
  });
  await app.ready();
  return app;
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
});

beforeEach(async () => {
  await resetDatabase(db);
  await seedIdentity(db, {
    tenantId: "tenant-provider",
    principalId: "principal-admin",
    apiKey: "test-key",
    role: "admin",
  });
});

afterAll(async () => {
  if (db) await db.pool.end();
});

describe("provider credentials", () => {
  it("lists tool-capable OpenRouter models with free and paid metadata", async () => {
    const models = await listProviderModels(
      {
        provider: "openrouter",
        baseUrl: "https://openrouter.ai/api/v1",
        model: "openrouter/free",
        apiKey: "provider-secret-key",
      },
      (async () =>
        new Response(
          JSON.stringify({
            data: [
              {
                id: "free/model",
                name: "Free Model",
                pricing: { prompt: "0", completion: "0" },
                supported_parameters: ["tools"],
                context_length: 1000,
              },
              {
                id: "paid/model",
                name: "Paid Model",
                pricing: { prompt: "0.1", completion: "0.2" },
                supported_parameters: ["tools"],
              },
              {
                id: "no-tools",
                name: "No Tools",
                pricing: { prompt: "0", completion: "0" },
                supported_parameters: [],
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )) as typeof fetch,
    );
    expect(models).toHaveLength(2);
    expect(models[0]).toMatchObject({ id: "free/model", free: true, contextLength: 1000 });
    expect(models[1]).toMatchObject({ id: "paid/model" });
  });

  it("encrypts keys and keeps them out of masked reads", async () => {
    const saved = await saveProviderCredential(
      db,
      "tenant-provider",
      {
        provider: "openrouter",
        baseUrl: "https://openrouter.ai/api/v1",
        model: "openrouter/free",
        apiKey: "provider-secret-key",
      },
      "provider-test-secrets-key-32chars",
    );
    expect(saved.hasApiKey).toBe(true);
    const masked = await getMaskedProvider(db, "tenant-provider");
    expect(JSON.stringify(masked)).not.toContain("provider-secret-key");
    const credential = await getProviderCredential(
      db,
      "tenant-provider",
      "provider-test-secrets-key-32chars",
    );
    expect(credential?.apiKey).toBe("provider-secret-key");
    await saveProviderCredential(
      db,
      "tenant-provider",
      {
        provider: "openrouter",
        baseUrl: "https://openrouter.ai/api/v1",
        model: "openrouter/auto",
      },
      "provider-test-secrets-key-32chars",
    );
    const updated = await getProviderCredential(
      db,
      "tenant-provider",
      "provider-test-secrets-key-32chars",
    );
    expect(updated?.apiKey).toBe("provider-secret-key");
    expect(updated?.model).toBe("openrouter/auto");
  });

  it("selects the runtime adapter for Gemini, Anthropic, and OpenCode", async () => {
    const cases: Array<[string, string]> = [
      ["google", "google-gemini-fetch+resilient"],
      ["anthropic", "anthropic-fetch+resilient"],
      ["opencode", "openai-compatible-fetch+resilient"],
    ];
    for (const [provider, adapterId] of cases) {
      await saveProviderCredential(
        db,
        "tenant-provider",
        { provider, apiKey: "test-key" },
        "provider-test-secrets-key-32chars",
      );
      const factory = createProviderAwareModelFactory(db, config());
      const adapter = await factory(
        { instructions: "Test", model: { model: "test-model" } },
        "tenant-provider",
      );
      expect(adapter.id).toBe(adapterId);
    }
  });

  it("tests a saved OpenAI-compatible provider through the admin API", async () => {
    const server = createServer((request, response) => {
      if (request.url?.endsWith("/models")) {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ data: [{ id: "test-model" }] }));
        return;
      }
      response.statusCode = 404;
      response.end("not found");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as { port: number };
    const app = await appFor();
    try {
      const presets = await app.inject({
        method: "GET",
        url: "/v1/providers",
        headers: { authorization: "Bearer test-key" },
      });
      expect(presets.json().presets.some((preset: { id: string }) => preset.id === "google")).toBe(true);
      expect(presets.json().presets.some((preset: { id: string }) => preset.id === "anthropic")).toBe(true);
      expect(presets.json().presets.some((preset: { id: string }) => preset.id === "opencode-anthropic")).toBe(false);
      const saved = await app.inject({
        method: "PUT",
        url: "/v1/providers",
        headers: { authorization: "Bearer test-key" },
        payload: {
          provider: "custom",
          baseUrl: `http://127.0.0.1:${address.port}/v1`,
          model: "test-model",
          apiKey: "test-api-key",
        },
      });
      expect(saved.statusCode).toBe(200);
      expect(saved.json().provider.hasApiKey).toBe(true);
      const masked = await app.inject({
        method: "GET",
        url: "/v1/providers",
        headers: { authorization: "Bearer test-key" },
      });
      expect(masked.statusCode).toBe(200);
      expect(JSON.stringify(masked.json())).not.toContain("test-api-key");
      const tested = await app.inject({
        method: "POST",
        url: "/v1/providers/test",
        headers: { authorization: "Bearer test-key" },
        payload: {},
      });
      expect(tested.statusCode).toBe(200);
      expect(tested.json()).toMatchObject({ ok: true, models: 1 });
    } finally {
      await app.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
