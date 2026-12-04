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
  engine?: {
    baseUrl: string;
    token: string;
    tenantId?: string;
    workerSecret?: string;
  };
}

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is required");
  return {
    port: Number(env.PORT ?? 3100),
    databaseUrl,
    apiKey: env.SERVER_API_KEY ?? "dev-key",
    tenantId: env.SERVER_TENANT_ID ?? "tenant-dev",
    principalId: env.SERVER_PRINCIPAL_ID ?? "principal-dev",
    tenantName: env.SERVER_TENANT_NAME ?? "Development tenant",
    principalName: env.SERVER_PRINCIPAL_NAME ?? "Development principal",
    executionMode: env.EXECUTION_MODE === "engine" ? "engine" : env.EXECUTION_MODE === "queue" ? "queue" : "inline",
    model: {
      apiKey: env.OPENAI_API_KEY ?? env.OPENROUTER_API_KEY ?? "",
      baseUrl: env.OPENAI_BASE_URL ?? (env.OPENROUTER_API_KEY ? "https://openrouter.ai/api/v1" : undefined),
      model: env.OPENAI_MODEL ?? env.KASIAI_MODEL ?? "openrouter/free",
    },
    workerId: env.WORKER_ID ?? `worker-${process.pid}`,
    rateLimitPerMinute: Number(env.RATE_LIMIT_PER_MINUTE ?? 600),
    ...(env.ENGINE_URL
      ? {
          engine: {
            baseUrl: env.ENGINE_URL,
            token: env.ENGINE_TOKEN ?? "",
            ...(env.ENGINE_TENANT_ID ? { tenantId: env.ENGINE_TENANT_ID } : {}),
            ...(env.ENGINE_WORKER_SECRET ? { workerSecret: env.ENGINE_WORKER_SECRET } : {}),
          },
        }
      : {}),
  };
}
