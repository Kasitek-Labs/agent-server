import {
  createProviderModelAdapter,
  getModelProviderPreset,
  listModelProviderPresets,
  type ModelCapabilities,
  type ModelProviderPreset,
} from "@kasitek/agent-runtime";
import type { Database } from "../../db/src/db.js";
import type { ServerConfig } from "./config.js";
import { createResilientModelProvider } from "./resilience.js";
import { createDefaultModelFactory, type ModelFactory } from "./runtime.js";
import { decryptUiSecret, encryptUiSecret } from "./ui-auth.js";

export interface ProviderCredential {
  provider: string;
  baseUrl: string;
  model: string;
  apiKey: string;
}

export interface MaskedProvider {
  provider: string;
  name: string;
  protocol: string;
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
  updatedAt: Date;
}

export interface ProviderPresetView {
  id: string;
  name: string;
  protocol: string;
  defaultBaseUrl: string;
  apiKeyOptional: boolean;
}

const HIDDEN_PROVIDER_VARIANTS = new Set([
  "openai-responses",
  "google-openai",
  "opencode-responses",
  "opencode-anthropic",
  "opencode-google",
  "opencode-go-responses",
  "opencode-go-anthropic",
  "opencode-go-google",
]);

const PROVIDER_DISPLAY_NAMES: Record<string, string> = {
  openai: "OpenAI",
  opencode: "OpenCode Console",
  "opencode-go": "OpenCode Go",
  google: "Google Gemini",
  anthropic: "Anthropic",
};

export function providerDisplayName(preset: { id: string; name: string }): string {
  return PROVIDER_DISPLAY_NAMES[preset.id] ?? preset.name.replace(/\s*\([^)]*\)\s*$/, "");
}

export function listProviderPresets(): ProviderPresetView[] {
  return [
    ...listModelProviderPresets()
      .filter((preset) => !HIDDEN_PROVIDER_VARIANTS.has(preset.id))
      .map((preset) => ({
        id: preset.id,
        name: providerDisplayName(preset),
        protocol: preset.protocol,
        defaultBaseUrl: preset.defaultBaseUrl,
        apiKeyOptional: Boolean(preset.apiKeyOptional),
      })),
    {
      id: "custom",
      name: "Custom OpenAI-compatible",
      protocol: "openai-chat",
      defaultBaseUrl: "",
      apiKeyOptional: false,
    },
  ];
}

export function secretsKeyFor(config: ServerConfig): string {
  return config.secretsKey ?? config.ui?.sessionSecret ?? "dev-secrets-key-change-me";
}

function resolvePreset(provider: string): ModelProviderPreset | undefined {
  return getModelProviderPreset(provider) ?? (provider === "custom" ? getModelProviderPreset("openai") : undefined);
}

export function providerDefaults(provider: string): { baseUrl: string; model: string } {
  const preset = resolvePreset(provider);
  return { baseUrl: preset?.defaultBaseUrl ?? "", model: "" };
}

export async function saveProviderCredential(
  db: Database,
  tenantId: string,
  input: {
    provider: string;
    baseUrl?: string;
    model?: string;
    apiKey?: string;
  },
  secret: string,
): Promise<MaskedProvider> {
  const preset = resolvePreset(input.provider);
  if (!preset) throw new Error(`unsupported provider ${input.provider}`);
  const providerId = preset.id;
  const baseUrl = (input.baseUrl || preset.defaultBaseUrl).trim();
  if (!baseUrl) throw new Error("baseUrl is required");
  const existing = await db.one<{ encrypted_api_key: string; model: string | null }>(
    `select encrypted_api_key, model from provider_credentials where tenant_id = $1`,
    [tenantId],
  );
  const apiKey = input.apiKey?.trim();
  const encrypted = apiKey ? encryptUiSecret(secret, apiKey) : existing?.encrypted_api_key;
  if (!encrypted) throw new Error("apiKey is required");
  const model = (input.model || existing?.model || "").trim();
  const row = await db.one<{
    provider: string;
    base_url: string;
    model: string | null;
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
    [tenantId, providerId, baseUrl, model || null, encrypted],
  );
  if (!row) throw new Error("could not save provider");
  return {
    provider: row.provider,
    name: providerDisplayName(preset),
    protocol: preset.protocol,
    baseUrl: row.base_url,
    model: row.model || "",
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
    provider: string;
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
  const preset = resolvePreset(row.provider);
  return {
    provider: preset?.id ?? row.provider,
    baseUrl: row.base_url || preset?.defaultBaseUrl || "",
    model: row.model || "",
    apiKey,
  };
}

export interface ProviderModel {
  id: string;
  name?: string;
  contextLength?: number;
  maxOutputTokens?: number;
  free?: boolean;
}

interface CapabilityCacheEntry {
  expiresAt: number;
  capabilities: ModelCapabilities;
}

const capabilityCache = new Map<string, CapabilityCacheEntry>();
const capabilityWarnings = new Set<string>();
const CAPABILITY_TTL_MS = 10 * 60_000;

/**
 * Resolve the selected model's real context window. Prefer the per-agent
 * persisted value; fall back to the provider's model catalog; finally use the
 * preset's static capabilities. The caller must never silently substitute 32k
 * when a real value is available.
 */
export async function resolveModelCapabilities(
  db: Database,
  tenantId: string,
  agentConfig: { model: { model?: string; contextWindow?: number; maxOutputTokens?: number; capabilities?: ModelCapabilities } },
  secret: string,
): Promise<{ capabilities?: ModelCapabilities; source: "agent" | "catalog" | "preset" | "none" }> {
  const explicitWindow = agentConfig.model.contextWindow ?? agentConfig.model.capabilities?.contextWindow;
  if (explicitWindow !== undefined) {
    return {
      capabilities: {
        ...agentConfig.model.capabilities,
        contextWindow: explicitWindow,
        ...(agentConfig.model.maxOutputTokens !== undefined
          ? { maxOutputTokens: agentConfig.model.maxOutputTokens }
          : {}),
      },
      source: "agent",
    };
  }
  const credential = await getProviderCredential(db, tenantId, secret);
  if (!credential) return { source: "none" };
  const preset = resolvePreset(credential.provider);
  const model = agentConfig.model.model || credential.model;
  if (!model) {
    return preset?.capabilities
      ? { capabilities: preset.capabilities, source: "preset" }
      : { source: "none" };
  }
  const key = `${tenantId}:${credential.provider}:${credential.baseUrl}:${model}`;
  const cached = capabilityCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return { capabilities: cached.capabilities, source: "catalog" };
  }
  try {
    const models = await listProviderModels(credential);
    const match = models.find((entry) => entry.id === model);
    if (match?.contextLength) {
      const capabilities: ModelCapabilities = {
        ...preset?.capabilities,
        contextWindow: match.contextLength,
        ...(match.maxOutputTokens !== undefined
          ? { maxOutputTokens: match.maxOutputTokens }
          : {}),
        supportsTools: true,
      };
      capabilityCache.set(key, {
        expiresAt: Date.now() + CAPABILITY_TTL_MS,
        capabilities,
      });
      return { capabilities, source: "catalog" };
    }
  } catch {
    // Fall through to preset capabilities.
  }
  if (preset?.capabilities) {
    return { capabilities: preset.capabilities, source: "preset" };
  }
  const warningKey = `${tenantId}:${credential.provider}:${model}`;
  if (!capabilityWarnings.has(warningKey)) {
    capabilityWarnings.add(warningKey);
    console.warn(
      JSON.stringify({
        level: "warn",
        msg: "model_context_window_unknown",
        tenantId,
        provider: credential.provider,
        model,
        fallback: "runtime_default",
      }),
    );
  }
  return { source: "none" };
}

function modelListUrl(credential: ProviderCredential): string {
  const base = credential.baseUrl.replace(/\/$/, "");
  if (credential.provider === "anthropic") return `${base}/v1/models`;
  if (credential.provider === "google") {
    return `${base}/v1beta/models?key=${encodeURIComponent(credential.apiKey)}`;
  }
  return `${base}/models`;
}

export async function listProviderModels(
  credential: ProviderCredential,
  fetchImpl: typeof fetch = fetch,
): Promise<ProviderModel[]> {
  const headers: Record<string, string> = {};
  if (credential.provider === "anthropic") {
    headers["x-api-key"] = credential.apiKey;
    headers["anthropic-version"] = "2023-06-01";
  } else if (credential.provider !== "google") {
    headers.authorization = `Bearer ${credential.apiKey}`;
  }
  const response = await fetchImpl(modelListUrl(credential), {
    headers,
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`model list returned HTTP ${response.status}`);
  const payload = (await response.json()) as {
    data?: Array<Record<string, unknown>>;
    models?: Array<Record<string, unknown>>;
  };

  if (credential.provider === "google") {
    return (payload.models ?? [])
      .filter((model) => {
        const methods = model.supportedGenerationMethods;
        return !Array.isArray(methods) || methods.includes("generateContent");
      })
      .map((model) => ({
        id: String(model.name ?? "").replace(/^models\//, ""),
        ...(typeof model.displayName === "string" ? { name: model.displayName } : {}),
        ...(typeof model.inputTokenLimit === "number" ? { contextLength: model.inputTokenLimit } : {}),
      }))
      .filter((model) => model.id);
  }

  const rows = credential.provider === "openai"
    ? (payload.data ?? []).filter(
        (model) => !/embedding|tts|whisper|dall-e|moderation|audio|realtime|transcribe/i.test(String(model.id ?? "")),
      )
    : (payload.data ?? []);

  if (credential.provider === "openrouter") {
    return rows
      .filter((model) => {
        const params = model.supported_parameters;
        return !Array.isArray(params) || params.includes("tools");
      })
      .map((model) => {
        const pricing = (model.pricing ?? {}) as Record<string, unknown>;
        const free = String(pricing.prompt) === "0" && String(pricing.completion) === "0";
        const topProvider = (model.top_provider ?? {}) as Record<string, unknown>;
        return {
          id: String(model.id ?? ""),
          ...(typeof model.name === "string" ? { name: model.name } : {}),
          ...(typeof model.context_length === "number" ? { contextLength: model.context_length } : {}),
          ...(typeof topProvider.max_completion_tokens === "number"
            ? { maxOutputTokens: topProvider.max_completion_tokens }
            : {}),
          ...(free ? { free: true } : {}),
        };
      })
      .filter((model) => model.id);
  }

  return rows
    .map((model) => ({
      id: String(model.id ?? ""),
      ...(typeof model.display_name === "string" ? { name: model.display_name } : {}),
      ...(typeof model.name === "string" ? { name: model.name } : {}),
      ...(typeof model.context_length === "number" ? { contextLength: model.context_length } : {}),
      ...(typeof model.max_output_tokens === "number"
        ? { maxOutputTokens: model.max_output_tokens }
        : {}),
      ...(typeof model.maxOutputTokens === "number"
        ? { maxOutputTokens: model.maxOutputTokens }
        : {}),
    }))
    .filter((model) => model.id);
}

export async function getMaskedProvider(
  db: Database,
  tenantId: string,
): Promise<MaskedProvider | null> {
  const row = await db.one<{
    provider: string;
    base_url: string | null;
    model: string | null;
    updated_at: Date;
  }>(
    `select provider, base_url, model, updated_at
     from provider_credentials where tenant_id = $1`,
    [tenantId],
  );
  if (!row) return null;
  const preset = resolvePreset(row.provider);
  return {
    provider: preset?.id ?? row.provider,
    name: preset ? providerDisplayName(preset) : row.provider,
    protocol: preset?.protocol ?? "openai-chat",
    baseUrl: row.base_url || preset?.defaultBaseUrl || "",
    model: row.model || "",
    hasApiKey: true,
    updatedAt: row.updated_at,
  };
}

export async function testProviderConnection(input: {
  provider: string;
  baseUrl: string;
  apiKey: string;
}): Promise<{ ok: true; models: number }> {
  const preset = resolvePreset(input.provider);
  if (!preset) throw new Error(`unsupported provider ${input.provider}`);
  const baseUrl = input.baseUrl.replace(/\/$/, "");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    if (preset.protocol === "anthropic-messages") {
      const response = await fetch(`${baseUrl}/v1/models`, {
        headers: {
          "x-api-key": input.apiKey,
          "anthropic-version": "2023-06-01",
        },
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`provider returned HTTP ${response.status}`);
      const payload = (await response.json()) as { data?: unknown[] };
      return { ok: true, models: Array.isArray(payload.data) ? payload.data.length : 0 };
    }
    if (preset.protocol === "google-gemini") {
      const response = await fetch(`${baseUrl}/models?key=${encodeURIComponent(input.apiKey)}`, {
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`provider returned HTTP ${response.status}`);
      const payload = (await response.json()) as { models?: unknown[] };
      return { ok: true, models: Array.isArray(payload.models) ? payload.models.length : 0 };
    }
    const response = await fetch(`${baseUrl}/models`, {
      headers: { authorization: `Bearer ${input.apiKey}` },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`provider returned HTTP ${response.status}`);
    const payload = (await response.json()) as { data?: unknown[] };
    return { ok: true, models: Array.isArray(payload.data) ? payload.data.length : 0 };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Model factory that uses the tenant's saved provider preset and protocol.
 * Falls back to the deployment-level OpenAI-compatible model when unset.
 */
export function createProviderAwareModelFactory(
  db: Database,
  config: ServerConfig,
): ModelFactory {
  const secret = secretsKeyFor(config);
  const fallback = createDefaultModelFactory(config);
  return async (agentConfig, tenantId) => {
    const provider = await getProviderCredential(db, tenantId, secret);
    if (!provider) return fallback(agentConfig, tenantId);
    const adapter = createProviderModelAdapter({
      provider: provider.provider,
      apiKey: provider.apiKey,
      ...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}),
    });
    const resolved = await resolveModelCapabilities(db, tenantId, agentConfig, secret);
    if (resolved.capabilities) {
      Object.defineProperty(adapter, "capabilities", {
        value: { ...(adapter.capabilities ?? {}), ...resolved.capabilities },
        configurable: true,
        enumerable: false,
      });
    }
    return createResilientModelProvider(adapter, {
      timeoutMs: config.model.timeoutMs,
      maxRetries: config.model.maxRetries,
      ...(config.model.fallbackModel ? { fallbackModel: config.model.fallbackModel } : {}),
      circuitFailureThreshold: config.model.circuitFailureThreshold,
      circuitCooldownMs: config.model.circuitCooldownMs,
    });
  };
}
