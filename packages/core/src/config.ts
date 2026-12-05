import type { RunSource } from "kasitek-agent-runtime";
import { z } from "zod";

export interface EngineConnectionConfig {
  baseUrl: string;
  token: string;
  tenantId?: string;
  workerSecret?: string;
}

export interface UiConfig {
  sessionSecret: string;
  sessionTtlSeconds: number;
  secureCookies: boolean;
}

export interface ServerConfig {
  port: number;
  databaseUrl: string;
  apiKey: string;
  tenantId: string;
  principalId: string;
  tenantName?: string;
  principalName?: string;
  executionMode: "inline" | "queue" | "engine";
  model: {
    apiKey: string;
    baseUrl?: string;
    model: string;
    timeoutMs?: number;
    maxRetries?: number;
    fallbackModel?: string;
    circuitFailureThreshold?: number;
    circuitCooldownMs?: number;
  };
  workerId: string;
  rateLimitPerMinute: number;
  rateLimitStore: "memory" | "postgres";
  maxConcurrentRequests: number;
  maxRequestsPerSocket: number;
  requestTimeoutMs: number;
  dbPoolMax: number;
  engine?: EngineConnectionConfig;
  /** Per-tenant engine deployments; falls back to `engine` when absent. */
  engines?: Record<string, EngineConnectionConfig>;
  ui?: UiConfig;
  registrationMode: "setup" | "invite" | "open" | "closed";
  secretsKey?: string;
  knowledge: {
    storageDir: string;
    embeddingProvider: "openai" | "deterministic";
    embeddingBaseUrl?: string;
    embeddingApiKey?: string;
    embeddingModel: string;
    embeddingDim: number;
    chunkSize: number;
    chunkOverlap: number;
  };
  publicBaseUrl?: string;
  bootstrapAdminEmail?: string;
  bootstrapAdminPassword?: string;
  bootstrapAdminName?: string;
  /** Optional deterministic source for run/message IDs and timestamps. */
  runSource?: RunSource;
}

const envSchema = z.object({
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  PORT: z.coerce.number().int().positive().max(65535).default(3100),
  SERVER_API_KEY: z.string().min(1).default("dev-key"),
  SERVER_TENANT_ID: z.string().min(1).default("tenant-dev"),
  SERVER_PRINCIPAL_ID: z.string().min(1).default("principal-dev"),
  SERVER_TENANT_NAME: z.string().min(1).default("Development tenant"),
  SERVER_PRINCIPAL_NAME: z.string().min(1).default("Development principal"),
  EXECUTION_MODE: z.enum(["inline", "queue", "engine"]).default("inline"),
  OPENAI_API_KEY: z.string().optional(),
  OPENROUTER_API_KEY: z.string().optional(),
  OPENAI_BASE_URL: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.string().url().optional(),
  ),
  OPENAI_MODEL: z.string().min(1).optional(),
  MODEL_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
  MODEL_MAX_RETRIES: z.coerce.number().int().nonnegative().default(1),
  MODEL_FALLBACK: z.string().min(1).optional(),
  MODEL_CIRCUIT_FAILURES: z.coerce.number().int().positive().default(5),
  MODEL_CIRCUIT_COOLDOWN_MS: z.coerce.number().int().positive().default(30_000),
  KASIAI_MODEL: z.string().min(1).optional(),
  WORKER_ID: z.string().min(1).optional(),
  RATE_LIMIT_PER_MINUTE: z.coerce.number().int().nonnegative().default(600),
  RATE_LIMIT_STORE: z.enum(["memory", "postgres"]).default("memory"),
  MAX_CONCURRENT_REQUESTS: z.coerce.number().int().positive().default(200),
  MAX_REQUESTS_PER_SOCKET: z.coerce.number().int().positive().default(1000),
  REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  DB_POOL_MAX: z.coerce.number().int().positive().default(10),
  ENGINE_URL: z.string().url().optional(),
  ENGINE_TOKEN: z.string().optional(),
  ENGINE_TENANT_ID: z.string().min(1).optional(),
  ENGINE_WORKER_SECRET: z.string().optional(),
  ENGINE_TENANTS_JSON: z.string().optional(),
  UI_SESSION_SECRET: z.string().min(32).optional(),
  UI_SESSION_TTL_SECONDS: z.coerce.number().int().positive().default(28_800),
  UI_SECURE_COOKIES: z.enum(["true", "false"]).optional(),
  REGISTRATION_MODE: z.enum(["setup", "invite", "open", "closed"]).default("setup"),
  SECRETS_KEY: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.string().min(32).optional(),
  ),
  KNOWLEDGE_STORAGE_DIR: z.string().min(1).default("./data/knowledge"),
  KNOWLEDGE_EMBEDDING_PROVIDER: z.enum(["openai", "deterministic"]).default("openai"),
  KNOWLEDGE_EMBEDDING_BASE_URL: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.string().url().optional(),
  ),
  KNOWLEDGE_EMBEDDING_API_KEY: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.string().optional(),
  ),
  KNOWLEDGE_EMBEDDING_MODEL: z.string().min(1).default("text-embedding-3-small"),
  KNOWLEDGE_EMBEDDING_DIM: z.coerce.number().int().positive().default(1536),
  KNOWLEDGE_CHUNK_SIZE: z.coerce.number().int().positive().default(700),
  KNOWLEDGE_CHUNK_OVERLAP: z.coerce.number().int().nonnegative().default(100),
  PUBLIC_BASE_URL: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.string().url().optional(),
  ),
  BOOTSTRAP_ADMIN_EMAIL: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.string().email().optional(),
  ),
  BOOTSTRAP_ADMIN_PASSWORD: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.string().min(10).optional(),
  ),
  BOOTSTRAP_ADMIN_NAME: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.string().min(1).optional(),
  ),
});

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const parsed = envSchema.parse(env);
  const baseUrl =
    parsed.OPENAI_BASE_URL ??
    (parsed.OPENROUTER_API_KEY ? "https://openrouter.ai/api/v1" : undefined);
  const engineSchema = z.object({
    baseUrl: z.string().url(),
    token: z.string().default(""),
    tenantId: z.string().optional(),
    workerSecret: z.string().optional(),
  });
  const engines = parsed.ENGINE_TENANTS_JSON
    ? z.record(engineSchema).parse(JSON.parse(parsed.ENGINE_TENANTS_JSON))
    : undefined;
  const production = env.NODE_ENV === "production";
  return {
    port: parsed.PORT,
    databaseUrl: parsed.DATABASE_URL,
    apiKey: parsed.SERVER_API_KEY,
    tenantId: parsed.SERVER_TENANT_ID,
    principalId: parsed.SERVER_PRINCIPAL_ID,
    tenantName: parsed.SERVER_TENANT_NAME,
    principalName: parsed.SERVER_PRINCIPAL_NAME,
    executionMode: parsed.EXECUTION_MODE,
    model: {
      apiKey: parsed.OPENAI_API_KEY ?? parsed.OPENROUTER_API_KEY ?? "",
      ...(baseUrl ? { baseUrl } : {}),
      model: parsed.OPENAI_MODEL ?? parsed.KASIAI_MODEL ?? "openrouter/free",
      timeoutMs: parsed.MODEL_TIMEOUT_MS,
      maxRetries: parsed.MODEL_MAX_RETRIES,
      ...(parsed.MODEL_FALLBACK ? { fallbackModel: parsed.MODEL_FALLBACK } : {}),
      circuitFailureThreshold: parsed.MODEL_CIRCUIT_FAILURES,
      circuitCooldownMs: parsed.MODEL_CIRCUIT_COOLDOWN_MS,
    },
    workerId: parsed.WORKER_ID ?? `worker-${process.pid}`,
    rateLimitPerMinute: parsed.RATE_LIMIT_PER_MINUTE,
    rateLimitStore: parsed.RATE_LIMIT_STORE,
    maxConcurrentRequests: parsed.MAX_CONCURRENT_REQUESTS,
    maxRequestsPerSocket: parsed.MAX_REQUESTS_PER_SOCKET,
    requestTimeoutMs: parsed.REQUEST_TIMEOUT_MS,
    dbPoolMax: parsed.DB_POOL_MAX,
    ...(parsed.ENGINE_URL
      ? {
          engine: {
            baseUrl: parsed.ENGINE_URL,
            token: parsed.ENGINE_TOKEN ?? "",
            ...(parsed.ENGINE_TENANT_ID ? { tenantId: parsed.ENGINE_TENANT_ID } : {}),
            ...(parsed.ENGINE_WORKER_SECRET ? { workerSecret: parsed.ENGINE_WORKER_SECRET } : {}),
          },
        }
      : {}),
    ...(engines ? { engines } : {}),
    ui: {
      sessionSecret: parsed.UI_SESSION_SECRET ?? "dev-ui-session-secret-change-me",
      sessionTtlSeconds: parsed.UI_SESSION_TTL_SECONDS,
      secureCookies: parsed.UI_SECURE_COOKIES
        ? parsed.UI_SECURE_COOKIES === "true"
        : production,
    },
    registrationMode: parsed.REGISTRATION_MODE,
    ...(parsed.SECRETS_KEY ? { secretsKey: parsed.SECRETS_KEY } : {}),
    knowledge: {
      storageDir: parsed.KNOWLEDGE_STORAGE_DIR,
      embeddingProvider: parsed.KNOWLEDGE_EMBEDDING_PROVIDER,
      ...(parsed.KNOWLEDGE_EMBEDDING_BASE_URL
        ? { embeddingBaseUrl: parsed.KNOWLEDGE_EMBEDDING_BASE_URL }
        : {}),
      ...(parsed.KNOWLEDGE_EMBEDDING_API_KEY
        ? { embeddingApiKey: parsed.KNOWLEDGE_EMBEDDING_API_KEY }
        : {}),
      embeddingModel: parsed.KNOWLEDGE_EMBEDDING_MODEL,
      embeddingDim: parsed.KNOWLEDGE_EMBEDDING_DIM,
      chunkSize: parsed.KNOWLEDGE_CHUNK_SIZE,
      chunkOverlap: parsed.KNOWLEDGE_CHUNK_OVERLAP,
    },
    publicBaseUrl: parsed.PUBLIC_BASE_URL ?? `http://localhost:${parsed.PORT}`,
    ...(parsed.BOOTSTRAP_ADMIN_EMAIL
      ? { bootstrapAdminEmail: parsed.BOOTSTRAP_ADMIN_EMAIL }
      : {}),
    ...(parsed.BOOTSTRAP_ADMIN_PASSWORD
      ? { bootstrapAdminPassword: parsed.BOOTSTRAP_ADMIN_PASSWORD }
      : {}),
    ...(parsed.BOOTSTRAP_ADMIN_NAME
      ? { bootstrapAdminName: parsed.BOOTSTRAP_ADMIN_NAME }
      : {}),
  };
}

export function engineConnectionFor(
  config: ServerConfig,
  tenantId: string,
): EngineConnectionConfig | undefined {
  return config.engines?.[tenantId] ?? config.engine;
}
