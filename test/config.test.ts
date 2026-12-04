import { describe, expect, it } from "vitest";
import { configFromEnv, engineConnectionFor } from "../packages/core/src/config.js";

describe("engine tenant configuration", () => {
  it("parses per-tenant engine overrides and falls back to the default", () => {
    const config = configFromEnv({
      DATABASE_URL: "postgres://localhost/test",
      ENGINE_URL: "https://engine-default.example",
      ENGINE_TOKEN: "default-token",
      ENGINE_TENANT_ID: "engine-default",
      ENGINE_TENANTS_JSON: JSON.stringify({
        "tenant-a": {
          baseUrl: "https://engine-a.example",
          token: "token-a",
          tenantId: "engine-a",
        },
      }),
    });

    expect(engineConnectionFor(config, "tenant-a")?.baseUrl).toBe(
      "https://engine-a.example",
    );
    expect(engineConnectionFor(config, "tenant-b")?.baseUrl).toBe(
      "https://engine-default.example",
    );
    expect(config.engines?.["tenant-a"]?.token).toBe("token-a");
  });
});
