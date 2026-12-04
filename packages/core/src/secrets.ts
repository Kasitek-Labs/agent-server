import { readFile } from "node:fs/promises";

export interface SecretReference {
  provider: string;
  reference: string;
}

export interface SecretResolverOptions {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}

export async function resolveSecretReference(
  ref: SecretReference,
  options: SecretResolverOptions = {},
): Promise<string> {
  const env = options.env ?? process.env;
  if (ref.provider === "env") {
    const value = env[ref.reference];
    if (!value) throw new Error(`env secret ${ref.reference} is not set`);
    return value;
  }
  if (ref.provider === "file") {
    const value = (await readFile(ref.reference, "utf8")).trim();
    if (!value) throw new Error(`file secret ${ref.reference} is empty`);
    return value;
  }
  if (ref.provider === "vault") {
    const address = env.VAULT_ADDR;
    const token = env.VAULT_TOKEN;
    if (!address || !token) {
      throw new Error("VAULT_ADDR and VAULT_TOKEN are required for vault secrets");
    }
    const mount = env.VAULT_MOUNT ?? "secret";
    const version = env.VAULT_KV_VERSION ?? "2";
    const field = env.VAULT_FIELD ?? "value";
    const path = version === "2" ? `${mount}/data/${ref.reference}` : `${mount}/${ref.reference}`;
    const fetchImpl = options.fetchImpl ?? fetch;
    const response = await fetchImpl(`${address.replace(/\/$/, "")}/v1/${path}`, {
      headers: { "x-vault-token": token },
    });
    if (!response.ok) {
      throw new Error(`vault secret ${ref.reference} returned HTTP ${response.status}`);
    }
    const payload = (await response.json()) as {
      data?: { data?: Record<string, unknown>; [key: string]: unknown };
    };
    const values = (payload.data?.data ?? payload.data ?? {}) as Record<string, unknown>;
    const value = values[field];
    if (typeof value !== "string" || !value) {
      throw new Error(`vault secret ${ref.reference} has no ${field} field`);
    }
    return value;
  }
  throw new Error(`unsupported secret provider ${ref.provider}`);
}
