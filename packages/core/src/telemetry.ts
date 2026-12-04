import { randomBytes } from "node:crypto";

export interface SpanContext {
  traceId?: string;
  parentSpanId?: string;
}

export interface ServerSpan {
  readonly traceId: string;
  readonly spanId: string;
  setAttribute(key: string, value: string | number | boolean): void;
  end(): void;
}

export interface ServerTracer {
  startSpan(
    name: string,
    attributes?: Record<string, string | number | boolean>,
    context?: SpanContext,
  ): ServerSpan;
}

export function createTraceId(): string {
  return randomBytes(16).toString("hex");
}

export function createSpanId(): string {
  return randomBytes(8).toString("hex");
}

export function parseTraceparent(header: string | undefined): SpanContext | undefined {
  const match = header?.trim().match(/^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/i);
  if (!match) return undefined;
  return { traceId: match[1]!.toLowerCase(), parentSpanId: match[2]!.toLowerCase() };
}

export function createTraceparent(traceId: string, spanId: string): string {
  return `00-${traceId}-${spanId}-01`;
}

export const noopTracer: ServerTracer = {
  startSpan(_name, _attributes, context) {
    const traceId = context?.traceId ?? createTraceId();
    const spanId = createSpanId();
    return { traceId, spanId, setAttribute() {}, end() {} };
  },
};

export function createConsoleTracer(prefix = "otel"): ServerTracer {
  return {
    startSpan(name, attributes = {}, context) {
      const traceId = context?.traceId ?? createTraceId();
      const spanId = createSpanId();
      const started = Date.now();
      return {
        traceId,
        spanId,
        setAttribute(key, value) {
          attributes = { ...attributes, [key]: value };
        },
        end() {
          console.log(
            JSON.stringify({
              span: name,
              traceId,
              spanId,
              parentSpanId: context?.parentSpanId,
              attributes,
              durationMs: Date.now() - started,
              exporter: prefix,
            }),
          );
        },
      };
    },
  };
}

export interface OtlpTracerOptions {
  /** Head-based sample ratio, 0..1. Defaults to 1. */
  sampleRatio?: number;
  endpoint: string;
  serviceName?: string;
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
}

interface FinishedSpan {
  name: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  startTime: number;
  endTime: number;
  attributes: Record<string, string | number | boolean>;
}

function otlpValue(value: string | number | boolean): Record<string, unknown> {
  if (typeof value === "string") return { stringValue: value };
  if (typeof value === "number") return { doubleValue: value };
  return { boolValue: value };
}

/**
 * Minimal OTLP/HTTP JSON exporter. Avoids a dependency on the full
 * OpenTelemetry SDK while emitting standard OTLP trace payloads.
 */
export class OtlpHttpTracer implements ServerTracer {
  private readonly endpoint: string;
  private readonly serviceName: string;
  private readonly headers: Record<string, string>;
  private readonly fetchImpl: typeof fetch;
  private queue: FinishedSpan[] = [];
  private flushing: Promise<void> | undefined;
  private readonly sampleRatio: number;

  constructor(options: OtlpTracerOptions) {
    this.endpoint = options.endpoint.replace(/\/$/, "");
    this.serviceName = options.serviceName ?? "kasitek-agent-server";
    this.headers = options.headers ?? {};
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sampleRatio = Math.min(1, Math.max(0, options.sampleRatio ?? 1));
  }

  startSpan(
    name: string,
    attributes: Record<string, string | number | boolean> = {},
    context?: SpanContext,
  ): ServerSpan {
    const traceId = context?.traceId ?? createTraceId();
    const spanId = createSpanId();
    const startTime = Date.now();
    const sampled = this.shouldSample(traceId);
    return {
      traceId,
      spanId,
      setAttribute: (key, value) => {
        attributes[key] = value;
      },
      end: () => {
        if (!sampled) return;
        this.queue.push({
          name,
          traceId,
          spanId,
          ...(context?.parentSpanId ? { parentSpanId: context.parentSpanId } : {}),
          startTime,
          endTime: Date.now(),
          attributes,
        });
        void this.flush();
      },
    };
  }

  private shouldSample(traceId: string): boolean {
    if (this.sampleRatio >= 1) return true;
    if (this.sampleRatio <= 0) return false;
    const bucket = Number.parseInt(traceId.slice(0, 8), 16) / 0xffffffff;
    return bucket < this.sampleRatio;
  }

  private async flush(): Promise<void> {
    if (this.flushing) return;
    this.flushing = (async () => {
      while (this.queue.length > 0) {
        const spans = this.queue.splice(0, 100);
        const payload = {
          resourceSpans: [
            {
              resource: {
                attributes: [
                  { key: "service.name", value: { stringValue: this.serviceName } },
                ],
              },
              scopeSpans: [
                {
                  scope: { name: "kasitek-agent-server" },
                  spans: spans.map((span) => ({
                    traceId: span.traceId,
                    spanId: span.spanId,
                    ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
                    name: span.name,
                    kind: 1,
                    startTimeUnixNano: String(span.startTime * 1_000_000),
                    endTimeUnixNano: String(span.endTime * 1_000_000),
                    attributes: Object.entries(span.attributes).map(([key, value]) => ({
                      key,
                      value: otlpValue(value),
                    })),
                  })),
                },
              ],
            },
          ],
        };
        try {
          await this.fetchImpl(`${this.endpoint}/v1/traces`, {
            method: "POST",
            headers: { "content-type": "application/json", ...this.headers },
            body: JSON.stringify(payload),
          });
        } catch {
          // Telemetry export must never fail a request.
        }
      }
    })().finally(() => {
      this.flushing = undefined;
    });
    await this.flushing;
  }
}

export function tracerFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): ServerTracer | undefined {
  if (env.OTEL_TRACES === "console") return createConsoleTracer(env.OTEL_SERVICE_NAME ?? "agent-server");
  if (env.OTEL_TRACES === "otlp" && env.OTEL_EXPORTER_OTLP_ENDPOINT) {
    const headers = Object.fromEntries(
      (env.OTEL_EXPORTER_OTLP_HEADERS ?? "")
        .split(",")
        .map((entry) => entry.trim())
        .filter(Boolean)
        .map((entry) => {
          const index = entry.indexOf("=");
          return index > 0 ? [entry.slice(0, index), entry.slice(index + 1)] : [entry, ""];
        }),
    );
    const sampler = env.OTEL_TRACES_SAMPLER ?? "always_on";
    const sampleRatio =
      sampler === "always_off"
        ? 0
        : sampler === "traceidratio"
          ? Math.min(1, Math.max(0, Number(env.OTEL_TRACES_SAMPLER_ARG ?? "1") || 0))
          : 1;
    return new OtlpHttpTracer({
      endpoint: env.OTEL_EXPORTER_OTLP_ENDPOINT,
      serviceName: env.OTEL_SERVICE_NAME ?? "agent-server",
      headers,
      sampleRatio,
    });
  }
  return undefined;
}
