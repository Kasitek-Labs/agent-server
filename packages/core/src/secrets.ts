import { readFile } from "node:fs/promises";

export interface SecretReference {
  provider: string;
  reference: string;
}

export interface SecretResolverOptions {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}

export interface SecretProvider {
  resolve(reference: string, options: SecretResolverOptions): Promise<string>;
}

const envProvider: SecretProvider = {
  async resolve(reference, options) {
    const value = (options.env ?? process.env)[reference];
    if (!value) throw new Error(`env secret ${reference} is not set`);
    return value;
  },
};

const fileProvider: SecretProvider = {
  async resolve(reference) {
    const value = (await readFile(reference, "utf8")).trim();
    if (!value) throw new Error(`file secret ${reference} is empty`);
    return value;
  },
};

const vaultProvider: SecretProvider = {
  async resolve(reference, options) {
    const env = options.env ?? process.env;
    const address = env.VAULT_ADDR;
    const token = env.VAULT_TOKEN;
    if (!address || !token) {
      throw new Error("VAULT_ADDR and VAULT_TOKEN are required for vault secrets");
    }
    const mount = env.VAULT_MOUNT ?? "secret";
    const version = env.VAULT_KV_VERSION ?? "2";
    const field = env.VAULT_FIELD ?? "value";
    const path = version === "2" ? `${mount}/data/${reference}` : `${mount}/${reference}`;
    const fetchImpl = options.fetchImpl ?? fetch;
    const response = await fetchImpl(`${address.replace(/\/$/, "")}/v1/${path}`, {
      headers: { "x-vault-token": token },
    });
    if (!response.ok) {
      throw new Error(`vault secret ${reference} returned HTTP ${response.status}`);
    }
    const payload = (await response.json()) as {
      data?: { data?: Record<string, unknown>; [key: string]: unknown };
    };
    const values = (payload.data?.data ?? payload.data ?? {}) as Record<string, unknown>;
    const value = values[field];
    if (typeof value !== "string" || !value) {
      throw new Error(`vault secret ${reference} has no ${field} field`);
    }
    return value;
  },
};

/** Provider registry. Add a provider here to support a new secret backend. */
export const secretProviders: Record<string, SecretProvider> = {
  env: envProvider,
  file: fileProvider,
  vault: vaultProvider,
};

export async function resolveSecretReference(
  ref: SecretReference,
  options: SecretResolverOptions = {},
): Promise<string> {
  const provider = secretProviders[ref.provider];
  if (!provider) throw new Error(`unsupported secret provider ${ref.provider}`);
  return provider.resolve(ref.reference, options);
}

/**
 * Resolve a stored `secret_refs` row in the caller's tenant scope.
 * Values are only read here, at execution time; CRUD responses return the
 * provider/reference pair, never the value.
 */
export async function resolveStoredSecret(
  db: { one<T extends object>(text: string, values?: unknown[]): Promise<T | undefined> },
  tenantId: string,
  secretRef: string,
  options: SecretResolverOptions = {},
): Promise<string> {
  const ref = await db.one<{ provider: string; reference: string }>(
    `select provider, reference from secret_refs where id = $1 and tenant_id = $2`,
    [secretRef, tenantId],
  );
  if (!ref) throw new Error(`Unknown secret ref ${secretRef}`);
  return resolveSecretReference(ref, options);
}
