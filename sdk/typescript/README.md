# @kasitek/agents-client

Server-side TypeScript client for **KasiTek Agents**, licensed under **Apache-2.0**.

## Install

```bash
pnpm add @kasitek/agents-client
```

## Security model

- Server-side only. Browser construction throws unless `allowBrowser: true`.
- HTTPS required outside localhost; `allowInsecureHttp` is for local tests only.
- Use `tokenProvider` for short-lived credentials or secret-manager lookups.
- Never embed a long-lived API key in a browser or mobile app.

## Typed client

`createOpenAPIClient` is generated from the committed OpenAPI schema and exposes
typed `client.GET/POST/...` calls. `AgentServerClient` adds token refresh,
pagination, retries, timeouts, and SSE helpers.

```ts
import { AgentServerClient, createOpenAPIClient } from "@kasitek/agents-client";

const client = new AgentServerClient({
  baseUrl: "https://agents.example.com",
  tokenProvider: async () => getShortLivedToken(),
});

for await (const event of client.streamRunEvents(runId, { lastEventId })) {
  console.log(event.type, event.data);
}
```
