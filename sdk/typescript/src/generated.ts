// Generated from docs/openapi.json by scripts/generate-sdk.mjs. Do not edit.

export const openapiOperations = [
  {
    "method": "GET",
    "path": "/health",
    "description": null
  },
  {
    "method": "GET",
    "path": "/ready",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/agents",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/agents",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/agents/{id}",
    "description": null
  },
  {
    "method": "PATCH",
    "path": "/v1/agents/{id}",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/agents/{id}/versions",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/agents/{id}/deploy",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/tools",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/tools",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/conversations",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/conversations/{id}",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/conversations/{id}/messages",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/conversations/{id}/tree",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/conversations/{id}/events/stream",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/runs/{id}",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/runs/{id}/events",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/runs/{id}/events/stream",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/runs/{id}/cancel",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/runs/{id}/approve",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/conversations/{id}/sessions",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/sessions/{id}",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/sessions/{id}/messages",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/sessions/{id}/steer",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/sessions/{id}/ask",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/sessions/{id}/wait",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/sessions/{id}/resume",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/sessions/{id}/close",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/sessions/{id}/cancel",
    "description": null
  },
  {
    "method": "GET",
    "path": "/ui",
    "description": null
  }
] as const;

export type OpenAPIOperation = (typeof openapiOperations)[number];
export type OpenAPIPath = OpenAPIOperation["path"];

export interface GeneratedClientOptions {
  baseUrl: string;
  apiKey: string;
  fetchImpl?: typeof fetch;
}

export class GeneratedAgentServerClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: GeneratedClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, "");
    this.apiKey = options.apiKey;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async call(operation: OpenAPIOperation, body?: unknown): Promise<unknown> {
    const response = await this.fetchImpl(this.baseUrl + operation.path, {
      method: operation.method,
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok) throw new Error(`agent server ${response.status}`);
    return payload;
  }
}
