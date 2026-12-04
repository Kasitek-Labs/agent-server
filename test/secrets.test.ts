import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveSecretReference } from "../packages/core/src/secrets.js";
import { redactSecrets } from "../packages/core/src/security.js";

let directory: string;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "kasitek-secrets-"));
});

afterAll(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe("secret providers", () => {
  it("resolves env secrets and rejects missing env values", async () => {
    expect(
      await resolveSecretReference(
        { provider: "env", reference: "TEST_SECRET" },
        { env: { TEST_SECRET: "env-value" } },
      ),
    ).toBe("env-value");
    await expect(
      resolveSecretReference({ provider: "env", reference: "MISSING" }, { env: {} }),
    ).rejects.toThrow(/not set/);
  });

  it("rotates a file secret without a restart", async () => {
    const path = join(directory, "token");
    await writeFile(path, "first\n");
    expect(await resolveSecretReference({ provider: "file", reference: path })).toBe("first");
    await writeFile(path, "second\n");
    expect(await resolveSecretReference({ provider: "file", reference: path })).toBe("second");
  });

  it("resolves a Vault KV v2 secret with the configured token", async () => {
    let requested = "";
    let token = "";
    const value = await resolveSecretReference(
      { provider: "vault", reference: "tools/stripe" },
      {
        env: {
          VAULT_ADDR: "http://vault:8200",
          VAULT_TOKEN: "vault-token",
          VAULT_MOUNT: "secret",
          VAULT_KV_VERSION: "2",
          VAULT_FIELD: "api_key",
        },
        fetchImpl: async (url, init) => {
          requested = String(url);
          token = (init?.headers as Record<string, string>)["x-vault-token"] ?? "";
          return new Response(JSON.stringify({ data: { data: { api_key: "vault-value" } } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      },
    );
    expect(value).toBe("vault-value");
    expect(requested).toBe("http://vault:8200/v1/secret/data/tools/stripe");
    expect(token).toBe("vault-token");
  });

  it("redacts secret-shaped values and references", () => {
    const redacted = redactSecrets(
      JSON.stringify({
        apiKey: "sk-super-secret-value",
        authToken: "Bearer abc.def.ghi",
        password: "hunter2",
        reference: "secret/data/stripe",
      }),
    );
    expect(redacted).not.toContain("sk-super-secret-value");
    expect(redacted).not.toContain("abc.def.ghi");
    expect(redacted).not.toContain("hunter2");
  });

  it("rejects unsupported providers", async () => {
    await expect(
      resolveSecretReference({ provider: "literal", reference: "secret" }),
    ).rejects.toThrow(/unsupported/);
  });
});
