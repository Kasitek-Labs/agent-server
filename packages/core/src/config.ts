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
  };
  workerId: string;
  rateLimitPerMinute: number;
  engine?: EngineConnectionConfig;
  /** Per-tenant engine deployments; falls back to `engine` when absent. */
  engines?: Record<string, EngineConnectionConfig>;
  ui?: UiConfig;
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
  OPENAI_BASE_URL: z.string().url().optional(),
  OPENAI_MODEL: z.string().min(1).optional(),
  KASIAI_MODEL: z.string().min(1).optional(),
  WORKER_ID: z.string().min(1).optional(),
  RATE_LIMIT_PER_MINUTE: z.coerce.number().int().nonnegative().default(600),
  ENGINE_URL: z.string().url().optional(),
  ENGINE_TOKEN: z.string().optional(),
  ENGINE_TENANT_ID: z.string().min(1).optional(),
  ENGINE_WORKER_SECRET: z.string().optional(),
  ENGINE_TENANTS_JSON: z.string().optional(),
  UI_SESSION_SECRET: z.string().min(32).optional(),
  UI_SESSION_TTL_SECONDS: z.coerce.number().int().positive().default(28_800),
  UI_SECURE_COOKIES: z.enum(["true", "false"]).optional(),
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
    },
    workerId: parsed.WORKER_ID ?? `worker-${process.pid}`,
    rateLimitPerMinute: parsed.RATE_LIMIT_PER_MINUTE,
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
  };
}

export function engineConnectionFor(
  config: ServerConfig,
  tenantId: string,
): EngineConnectionConfig | undefined {
  return config.engines?.[tenantId] ?? config.engine;
}
