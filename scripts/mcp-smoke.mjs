import { createHash } from "node:crypto";
import pg from "pg";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required");
const baseUrl = (process.env.BASE_URL ?? "http://127.0.0.1:3100").replace(/\/$/, "");
const mcpUrl = process.env.MCP_URL ?? "http://mcp-mock:8766/mcp";
const tenantId = process.env.SERVER_TENANT_ID ?? "tenant-dev";
const apiKey = "smoke-admin-key";
const keyHash = createHash("sha256").update(apiKey).digest("hex");

const db = new pg.Client({ connectionString: databaseUrl });
await db.connect();

async function cleanupAdmin() {
  await db.query(`delete from api_keys where key_hash = $1`, [keyHash]).catch(() => undefined);
  await db.query(`delete from principals where id = 'smoke-admin' and tenant_id = $1`, [tenantId]).catch(() => undefined);
}

async function api(method, path, body) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${apiKey}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  let payload;
  try {
    payload = text ? JSON.parse(text) : undefined;
  } catch {
    payload = text;
  }
  if (!response.ok) {
    throw new Error(`${method} ${path} failed: HTTP ${response.status} ${text.slice(0, 300)}`);
  }
  return payload;
}

let connectionId;
try {
  await cleanupAdmin();
  await db.query(
    `insert into principals(id, tenant_id, name, grants, role)
     values ('smoke-admin', $1, 'MCP smoke admin', '[]'::jsonb, 'admin')
     on conflict (id) do update set role = 'admin'`,
    [tenantId],
  );
  await db.query(
    `insert into api_keys(key_hash, tenant_id, principal_id, label)
     values ($1, $2, 'smoke-admin', 'mcp-smoke')
     on conflict (key_hash) do update set revoked_at = null, expires_at = null`,
    [keyHash, tenantId],
  );

  const created = await api("POST", "/v1/mcp/connections", {
    name: `Compose smoke ${Date.now()}`,
    serverUrl: mcpUrl,
    authType: "oauth",
  });
  connectionId = created.connection.id;

  const started = await api("POST", `/v1/mcp/connections/${encodeURIComponent(connectionId)}/oauth/start`);
  if (!started.authorizationUrl) throw new Error("OAuth start did not return an authorization URL");

  const authorization = await fetch(started.authorizationUrl, { redirect: "manual" });
  const callbackLocation = authorization.headers.get("location");
  if (!callbackLocation) throw new Error("Mock authorization server did not redirect");

  const callback = await fetch(callbackLocation, { redirect: "manual" });
  if (callback.status !== 302) {
    throw new Error(`OAuth callback failed: HTTP ${callback.status} ${(await callback.text()).slice(0, 300)}`);
  }

  const connected = await api("GET", `/v1/mcp/connections/${encodeURIComponent(connectionId)}`);
  if (connected.connection.status !== "connected") {
    throw new Error(`Connection is ${connected.connection.status}: ${connected.connection.last_error ?? ""}`);
  }
  if (connected.connection.tool_count < 1) throw new Error("No MCP tools discovered");

  const discovered = await api("POST", `/v1/mcp/connections/${encodeURIComponent(connectionId)}/discover`);
  if (discovered.connection.status !== "connected") throw new Error("Discovery did not stay connected");

  const disconnected = await api("POST", `/v1/mcp/connections/${encodeURIComponent(connectionId)}/oauth/disconnect`);
  if (disconnected.connection.status !== "needs_auth") throw new Error("Disconnect did not require auth");

  const deleted = await api("DELETE", `/v1/mcp/connections/${encodeURIComponent(connectionId)}`);
  if (!deleted.deleted) throw new Error("Smoke connection was not deleted");
  connectionId = undefined;

  console.log(JSON.stringify({
    ok: true,
    serverUrl: mcpUrl,
    toolCount: connected.connection.tool_count,
    steps: ["create", "oauth-start", "oauth-callback", "discover", "disconnect", "delete"],
  }));
} finally {
  if (connectionId) {
    await api("DELETE", `/v1/mcp/connections/${encodeURIComponent(connectionId)}`).catch(() => undefined);
  }
  await cleanupAdmin();
  await db.end();
}
