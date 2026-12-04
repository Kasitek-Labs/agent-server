export interface ServerSpan {
  setAttribute(key: string, value: string | number | boolean): void;
  end(): void;
}

export interface ServerTracer {
  startSpan(name: string, attributes?: Record<string, string | number | boolean>): ServerSpan;
}

export const noopTracer: ServerTracer = {
  startSpan() {
    return { setAttribute() {}, end() {} };
  },
};

export function createConsoleTracer(prefix = "otel"): ServerTracer {
  return {
    startSpan(name, attributes = {}) {
      const started = Date.now();
      return {
        setAttribute() {},
        end() {
          console.log(JSON.stringify({ span: name, attributes, durationMs: Date.now() - started, exporter: prefix }));
        },
      };
    },
  };
}
