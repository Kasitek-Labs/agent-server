import type {
  ModelGenerateOptions,
  ModelProviderPort,
  ModelRequest,
  ModelResponse,
} from "@kasitek/agent-runtime";

export const providerMetrics = {
  requests: 0,
  failures: 0,
  retries: 0,
  timeouts: 0,
  circuitOpens: 0,
  fallbacks: 0,
};

export interface ResilientModelOptions {
  timeoutMs?: number;
  maxRetries?: number;
  retryBaseMs?: number;
  circuitFailureThreshold?: number;
  circuitCooldownMs?: number;
  fallbackModel?: string;
}

/**
 * Bounded provider resilience: timeout, retry with backoff, circuit breaking,
 * and optional model fallback. Runtime budget enforcement still stops a run at
 * the next turn boundary; retries are capped here so a provider cannot loop.
 */
export class ResilientModelProvider implements ModelProviderPort {
  readonly id: string;
  readonly capabilities;
  readonly pricing;
  private failures = 0;
  private openUntil = 0;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryBaseMs: number;
  private readonly threshold: number;
  private readonly cooldownMs: number;
  private readonly fallbackModel?: string;
  private budgetGuard?: () => boolean | Promise<boolean>;

  setBudgetGuard(guard: () => boolean | Promise<boolean>): void {
    this.budgetGuard = guard;
  }

  private async budgetAllows(): Promise<boolean> {
    return this.budgetGuard ? this.budgetGuard() : true;
  }

  constructor(
    private readonly primary: ModelProviderPort,
    options: ResilientModelOptions = {},
  ) {
    this.id = `${primary.id}+resilient`;
    this.capabilities = primary.capabilities;
    this.pricing = primary.pricing;
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.maxRetries = options.maxRetries ?? 1;
    this.retryBaseMs = options.retryBaseMs ?? 250;
    this.threshold = options.circuitFailureThreshold ?? 5;
    this.cooldownMs = options.circuitCooldownMs ?? 30_000;
    this.fallbackModel = options.fallbackModel;
  }

  private async attempt(
    request: ModelRequest,
    options: ModelGenerateOptions | undefined,
    model: string,
  ): Promise<ModelResponse> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(new Error("provider timeout")), this.timeoutMs);
    const signal = options?.signal
      ? AbortSignal.any([options.signal, controller.signal])
      : controller.signal;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timedOut = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("provider timeout")), this.timeoutMs);
      });
      return await Promise.race([
        this.primary.generate({ ...request, model }, { ...options, signal }),
        timedOut,
      ]);
    } finally {
      clearTimeout(timeout);
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Use only the selected primary model. Summarization must not silently switch
   * to the fallback model; the runtime handles failure with its deterministic
   * checkpoint fallback.
   */
  async generatePrimary(
    request: ModelRequest,
    options?: ModelGenerateOptions,
  ): Promise<ModelResponse> {
    return this.attempt(request, options, request.model);
  }

  async generate(
    request: ModelRequest,
    options?: ModelGenerateOptions,
  ): Promise<ModelResponse> {
    providerMetrics.requests += 1;
    if (Date.now() < this.openUntil) {
      if (this.fallbackModel) {
        providerMetrics.fallbacks += 1;
        return this.attempt(request, options, this.fallbackModel);
      }
      throw new Error("model provider circuit is open");
    }

    let lastError: unknown;
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      try {
        const response = await this.attempt(request, options, request.model);
        this.failures = 0;
        return response;
      } catch (error) {
        lastError = error;
        providerMetrics.failures += 1;
        if (error instanceof Error && /timeout/i.test(error.message)) providerMetrics.timeouts += 1;
        if (attempt < this.maxRetries) {
          if (!(await this.budgetAllows())) {
            throw new Error("budget exhausted before provider retry", { cause: error });
          }
          providerMetrics.retries += 1;
          await new Promise((resolve) =>
            setTimeout(
              resolve,
              this.retryBaseMs * Math.pow(2, attempt) * (0.5 + Math.random()),
            ),
          );
        }
      }
    }

    this.failures += 1;
    if (this.failures >= this.threshold) {
      this.openUntil = Date.now() + this.cooldownMs;
      providerMetrics.circuitOpens += 1;
    }
    if (this.fallbackModel) {
      if (!(await this.budgetAllows())) {
        throw new Error("budget exhausted before provider failover");
      }
      providerMetrics.fallbacks += 1;
      return this.attempt(request, options, this.fallbackModel);
    }
    throw lastError instanceof Error ? lastError : new Error("model provider failed");
  }
}

export function createResilientModelProvider(
  primary: ModelProviderPort,
  options?: ResilientModelOptions,
): ModelProviderPort {
  return new ResilientModelProvider(primary, options);
}
