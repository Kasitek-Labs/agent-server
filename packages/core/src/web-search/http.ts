export class WebSearchProviderError extends Error {
  constructor(
    message: string,
    readonly code:
      | "WEB_SEARCH_PROVIDER_ERROR"
      | "WEB_SEARCH_RATE_LIMITED"
      | "WEB_SEARCH_TIMEOUT"
      | "WEB_SEARCH_AUTH_FAILED"
      | "WEB_SEARCH_OPTION_NOT_IN_PLAN",
    readonly status?: number,
    readonly retryable = false,
  ) {
    super(message);
    this.name = "WebSearchProviderError";
  }
}

export interface JsonResponse {
  body: unknown;
  status: number;
  headers: Headers;
}

export async function fetchJson(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs = 10_000,
): Promise<JsonResponse> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      ...init,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/abort|timeout/i.test(message)) {
      throw new WebSearchProviderError("Web search provider timed out", "WEB_SEARCH_TIMEOUT");
    }
    throw new WebSearchProviderError(
      `Web search provider request failed: ${message}`,
      "WEB_SEARCH_PROVIDER_ERROR",
      undefined,
      true,
    );
  }
  const text = await response.text();
  let body: unknown = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = { raw: text.slice(0, 500) };
    }
  }
  if (!response.ok) {
    const detail =
      body && typeof body === "object" && !Array.isArray(body)
        ? JSON.stringify(body).slice(0, 500)
        : text.slice(0, 500);
    if (response.status === 401 || response.status === 403) {
      throw new WebSearchProviderError(
        `Web search provider rejected the API key (HTTP ${response.status})`,
        "WEB_SEARCH_AUTH_FAILED",
        response.status,
      );
    }
    if (response.status === 429) {
      throw new WebSearchProviderError(
        `Web search provider rate limited the request: ${detail}`,
        "WEB_SEARCH_RATE_LIMITED",
        response.status,
        true,
      );
    }
    if (response.status >= 500) {
      throw new WebSearchProviderError(
        `Web search provider returned HTTP ${response.status}: ${detail}`,
        "WEB_SEARCH_PROVIDER_ERROR",
        response.status,
        true,
      );
    }
    if (detail.includes("OPTION_NOT_IN_PLAN")) {
      throw new WebSearchProviderError(
        "This provider plan does not include the requested search feature",
        "WEB_SEARCH_OPTION_NOT_IN_PLAN",
        response.status,
      );
    }
    throw new WebSearchProviderError(
      `Web search provider returned HTTP ${response.status}: ${detail}`,
      "WEB_SEARCH_PROVIDER_ERROR",
      response.status,
    );
  }
  return { body, status: response.status, headers: response.headers };
}

export function objectValue(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function arrayValue(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function trimSnippet(value: string, maxChars: number): string {
  const text = value.replace(/\s+/g, " ").trim();
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 1))}…`;
}
