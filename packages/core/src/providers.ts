import type { Database } from "../../db/src/db.js";
import type { ServerConfig } from "./config.js";
import { createDefaultModelFactory, type ModelFactory } from "./runtime.js";
import { decryptUiSecret, encryptUiSecret } from "./ui-auth.js";

export type ProviderKind = "openai" | "openrouter" | "custom";

export interface ProviderCredential {
  provider: ProviderKind;
  baseUrl: string;
  model: string;
  apiKey: string;
}

export interface MaskedProvider {
  provider: ProviderKind;
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
  updatedAt: Date;
}

export const providerDefaults: Record<ProviderKind, { baseUrl: string; model: string }> = {
  openai: { baseUrl: "https://api.openai.com/v1", model: "gpt-4.1-mini" },
  openrouter: { baseUrl: "https://openrouter.ai/api/v1", model: "openrouter/free" },
  custom: { baseUrl: "", model: "" },
};

export function secretsKeyFor(config: ServerConfig): string {
  return config.secretsKey ?? config.ui?.sessionSecret ?? "dev-secrets-key-change-me";
}

export async function saveProviderCredential(
  db: Database,
  tenantId: string,
  input: {
    provider: ProviderKind;
    baseUrl?: string;
    model?: string;
    apiKey?: string;
  },
  secret: string,
): Promise<MaskedProvider> {
  const defaults = providerDefaults[input.provider];
  const baseUrl = (input.baseUrl || defaults.baseUrl).trim();
  const model = (input.model || defaults.model).trim();
  if (!baseUrl) throw new Error("baseUrl is required");
  if (!model) throw new Error("model is required");
  const existing = await db.one<{ encrypted_api_key: string }>(
    `select encrypted_api_key from provider_credentials where tenant_id = $1`,
    [tenantId],
  );
  const apiKey = input.apiKey?.trim();
  const encrypted = apiKey
    ? encryptUiSecret(secret, apiKey)
    : existing?.encrypted_api_key;
  if (!encrypted) throw new Error("apiKey is required");
  const row = await db.one<{
    provider: ProviderKind;
    base_url: string;
    model: string;
    encrypted_api_key: string;
    updated_at: Date;
  }>(
    `insert into provider_credentials(tenant_id, provider, base_url, model, encrypted_api_key)
     values ($1, $2, $3, $4, $5)
     on conflict (tenant_id) do update
       set provider = excluded.provider,
           base_url = excluded.base_url,
           model = excluded.model,
           encrypted_api_key = excluded.encrypted_api_key,
           updated_at = now()
     returning provider, base_url, model, encrypted_api_key, updated_at`,
    [tenantId, input.provider, baseUrl, model, encrypted],
  );
  if (!row) throw new Error("could not save provider");
  return {
    provider: row.provider,
    baseUrl: row.base_url,
    model: row.model,
    hasApiKey: true,
    updatedAt: row.updated_at,
  };
}

export async function getProviderCredential(
  db: Database,
  tenantId: string,
  secret: string,
): Promise<ProviderCredential | undefined> {
  const row = await db.one<{
    provider: ProviderKind;
    base_url: string | null;
    model: string | null;
    encrypted_api_key: string;
  }>(
    `select provider, base_url, model, encrypted_api_key
     from provider_credentials where tenant_id = $1`,
    [tenantId],
  );
  if (!row) return undefined;
  let apiKey: string;
  try {
    apiKey = decryptUiSecret(secret, row.encrypted_api_key);
  } catch {
    return undefined;
  }
  return {
    provider: row.provider,
    baseUrl: row.base_url || providerDefaults[row.provider].baseUrl,
    model: row.model || providerDefaults[row.provider].model,
    apiKey,
  };
}

export async function getMaskedProvider(
  db: Database,
  tenantId: string,
): Promise<MaskedProvider | null> {
  const row = await db.one<{
    provider: ProviderKind;
    base_url: string | null;
    model: string | null;
    updated_at: Date;
  }>(
    `select provider, base_url, model, updated_at
     from provider_credentials where tenant_id = $1`,
    [tenantId],
  );
  if (!row) return null;
  return {
    provider: row.provider,
    baseUrl: row.base_url || providerDefaults[row.provider].baseUrl,
    model: row.model || providerDefaults[row.provider].model,
    hasApiKey: true,
    updatedAt: row.updated_at,
  };
}

export async function testProviderConnection(input: {
  baseUrl: string;
  apiKey: string;
}): Promise<{ ok: true; models: number }> {
  const url = `${input.baseUrl.replace(/\/$/, "")}/models`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${input.apiKey}` },
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`provider returned HTTP ${response.status}`);
    }
    const payload = (await response.json()) as { data?: unknown[] };
    return { ok: true, models: Array.isArray(payload.data) ? payload.data.length : 0 };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Model factory that prefers the tenant's saved provider credential and falls
 * back to the deployment-level model configuration.
 */
export function createProviderAwareModelFactory(
  db: Database,
  config: ServerConfig,
): ModelFactory {
  const secret = secretsKeyFor(config);
  return createDefaultModelFactory(config, async (tenantId) => {
    const provider = await getProviderCredential(db, tenantId, secret);
    if (!provider) return undefined;
    return { apiKey: provider.apiKey, baseUrl: provider.baseUrl };
  });
}
